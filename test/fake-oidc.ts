// SPDX-License-Identifier: Apache-2.0
// A local OpenID Connect provider for tests: discovery, a key set, an authorize endpoint that signs in whoever `next` names at once, and a
// token endpoint that checks the client secret, the redirect URL and PKCE before it issues an RS256-signed ID token. No network beyond loopback.
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { createServer, type Server } from 'node:http';

export type FakeUser = { sub: string; email?: string; email_verified?: boolean; name?: string };
type Grant = { user: FakeUser; nonce: string; challenge: string; redirectUri: string; clientId: string };

const b64u = (b: Buffer | string) => Buffer.from(b).toString('base64url');

export async function fakeOidc(o: { clientId?: string; clientSecret?: string } = {}) {
  const clientId = o.clientId ?? 'tropilla-test', clientSecret = o.clientSecret ?? 'fake-client-secret-for-tests';
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const other = generateKeyPairSync('rsa', { modulusLength: 2048 }); // a key the provider does not publish
  const kid = 'k1';
  const codes = new Map<string, Grant>();
  const p = {
    issuer: '', clientId, clientSecret,
    /** Who the next authorize request signs in. */
    next: { sub: 'user-a', email: 'a@example.test', email_verified: true, name: 'Alice' } as FakeUser,
    /** Change the claims of the next ID token (wrong audience, issuer, nonce, expiry...). */
    tamper: undefined as undefined | ((claims: Record<string, unknown>) => void),
    /** Sign the next ID token with a key that is not in the key set. */
    wrongKey: false,
    /** Every authorize request seen (its query), and every token request (its form). */
    authorizeSeen: [] as URLSearchParams[],
    tokenSeen: [] as URLSearchParams[],
    /** Whether discovery names an end_session_endpoint, and every request to it. */
    endSession: true,
    endSessionSeen: [] as URLSearchParams[],
    lastIdToken: '',
    close: () => {},
  };
  const idToken = (g: Grant) => {
    const now = Math.floor(Date.now() / 1000);
    const claims: Record<string, unknown> = { iss: p.issuer, aud: g.clientId, sub: g.user.sub, nonce: g.nonce, iat: now, exp: now + 300, ...(g.user.email ? { email: g.user.email, email_verified: g.user.email_verified ?? false } : {}), ...(g.user.name ? { name: g.user.name } : {}) };
    p.tamper?.(claims); p.tamper = undefined;
    const data = `${b64u(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid }))}.${b64u(JSON.stringify(claims))}`;
    const sig = sign('sha256', Buffer.from(data), p.wrongKey ? other.privateKey : privateKey); p.wrongKey = false;
    return (p.lastIdToken = `${data}.${b64u(sig)}`);
  };
  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url!, p.issuer);
    const json = (code: number, body: unknown) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (url.pathname === '/.well-known/openid-configuration') {
      return json(200, {
        issuer: p.issuer, authorization_endpoint: `${p.issuer}/authorize`, token_endpoint: `${p.issuer}/token`, jwks_uri: `${p.issuer}/jwks`,
        response_types_supported: ['code'], subject_types_supported: ['public'], id_token_signing_alg_values_supported: ['RS256'],
        code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['client_secret_basic'], scopes_supported: ['openid', 'profile', 'email'],
        ...(p.endSession ? { end_session_endpoint: `${p.issuer}/end-session` } : {}),
      });
    }
    if (url.pathname === '/jwks') return json(200, { keys: [{ ...publicKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' }] });
    if (url.pathname === '/end-session') { p.endSessionSeen.push(url.searchParams); res.writeHead(302, { location: url.searchParams.get('post_logout_redirect_uri') ?? '/' }); return res.end(); }
    if (url.pathname === '/authorize') {
      const q = url.searchParams; p.authorizeSeen.push(q);
      const back = new URL(q.get('redirect_uri')!);
      if (q.get('client_id') !== clientId || q.get('response_type') !== 'code' || q.get('code_challenge_method') !== 'S256' || !q.get('code_challenge') || !q.get('nonce') || !q.get('state')) {
        back.searchParams.set('error', 'invalid_request'); if (q.get('state')) back.searchParams.set('state', q.get('state')!);
      } else {
        const code = randomBytes(16).toString('hex');
        codes.set(code, { user: { ...p.next }, nonce: q.get('nonce')!, challenge: q.get('code_challenge')!, redirectUri: back.href, clientId });
        back.searchParams.set('code', code); back.searchParams.set('state', q.get('state')!);
      }
      res.writeHead(302, { location: back.href }); return res.end();
    }
    if (url.pathname === '/token' && req.method === 'POST') {
      let body = ''; for await (const c of req) body += c;
      const f = new URLSearchParams(body); p.tokenSeen.push(f);
      const basic = /^Basic (.+)$/.exec(String(req.headers.authorization ?? ''))?.[1];
      const [id, secret] = basic ? Buffer.from(basic, 'base64').toString().split(':').map(decodeURIComponent) : [];
      if (id !== clientId || secret !== clientSecret) return json(401, { error: 'invalid_client' });
      const g = codes.get(f.get('code') ?? ''); codes.delete(f.get('code') ?? '');
      if (!g || f.get('grant_type') !== 'authorization_code') return json(400, { error: 'invalid_grant' });
      if (f.get('redirect_uri') !== g.redirectUri.replace(/\?.*$/, '')) return json(400, { error: 'invalid_grant', error_description: 'redirect_uri' });
      if (createHash('sha256').update(f.get('code_verifier') ?? '').digest('base64url') !== g.challenge) return json(400, { error: 'invalid_grant', error_description: 'pkce' });
      return json(200, { access_token: randomBytes(16).toString('hex'), token_type: 'Bearer', expires_in: 300, id_token: idToken(g) });
    }
    json(404, { error: 'not found' });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  p.issuer = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  p.close = () => { server.closeAllConnections(); server.close(); };
  return p;
}

/**
 * Walk a browser through a sign-in: the hub's start route (with an optional invite), the provider, the hub's callback. Returns the hub's
 * final answer, its location, and the session cookie it set (if any). `mutateCallback` may change the callback URL before it is followed.
 */
export async function signIn(base: string, o: { invite?: string; cookieJar?: string; mutateCallback?: (u: URL) => void; skipStateCookie?: boolean } = {}) {
  let start = await fetch(`${base}/api/auth/oidc/start${o.invite ? `?invite=${encodeURIComponent(o.invite)}` : ''}`, { redirect: 'manual' });
  let confirmPage: string | undefined;
  if (o.invite && start.status === 200) { // the invite page names the account; its Continue button posts the invite on
    confirmPage = await start.text();
    start = await fetch(`${base}/api/auth/oidc/start`, { method: 'POST', redirect: 'manual', headers: { origin: base, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ invite: o.invite }).toString() });
  }
  const startLoc = start.headers.get('location') ?? '';
  const stateCookie = (start.headers.getSetCookie().find((c) => c.startsWith('tropilla_oidc=')) ?? '').split(';')[0]!;
  if (!startLoc.startsWith('http')) return { status: start.status, location: startLoc, cookie: '', stateCookie, startHeaders: start.headers, confirmPage };
  const auth = await fetch(startLoc, { redirect: 'manual' });
  const cb = new URL(auth.headers.get('location')!);
  o.mutateCallback?.(cb);
  const cookies = [o.skipStateCookie ? '' : stateCookie, o.cookieJar ?? ''].filter(Boolean).join('; ');
  // The provider sends the browser to the configured public address; the test hub listens on a loopback port, so the path goes there.
  const done = await fetch(new URL(cb.pathname + cb.search, base), { redirect: 'manual', headers: cookies ? { cookie: cookies } : {} });
  const session = (done.headers.getSetCookie().find((c) => c.startsWith('tropilla_session=')) ?? '');
  return { status: done.status, location: done.headers.get('location') ?? '', cookie: session.split(';')[0]!, sessionHeader: session, stateCookie, callbackUrl: cb, startHeaders: start.headers, confirmPage };
}
