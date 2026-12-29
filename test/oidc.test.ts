// SPDX-License-Identifier: Apache-2.0
// Sign-in with OpenID Connect (card 52, docs/AUTH.md stage 3): a local fake provider issues signed tokens; nothing leaves loopback.
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkOidcConfig, loadConfig, type HubConfig, type OidcConfig } from '../src/core/config.ts';
import { createHub } from '../src/server/index.ts';
import { Store } from '../src/server/store.ts';
import { openIdToken, sealIdToken } from '../src/server/auth.ts';
import { fakeOidc, signIn } from './fake-oidc.ts';
import { test } from './harness.ts';

const TOKEN = 'oidc-test-access-token-0123456789';

async function setup(o: { oidc?: Partial<OidcConfig>; agents?: string[] } = {}) {
  const idp = await fakeOidc();
  const dir = mkdtempSync(join(tmpdir(), 'hub-oidc-'));
  const secretFile = join(dir, 'client-secret'); writeFileSync(secretFile, idp.clientSecret + '\n');
  const store = new Store(':memory:');
  const cfg: HubConfig = {
    host: '127.0.0.1', port: 0, dataDir: ':memory:', allowedHosts: [], agents: (o.agents ?? ['d']).map((id) => ({ id, type: 'demo', options: {} })),
    oidc: { issuer: idp.issuer, clientId: idp.clientId, clientSecretFile: secretFile, publicUrl: 'http://hub.test', label: 'Test IdP', allowHttp: true, ...o.oidc },
  };
  const { server } = await createHub(cfg, { store, token: TOKEN, auto: { tickMs: 60_000 } });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const call = (headers: Record<string, string>) => async (method: string, path: string, body?: unknown) => {
    const r = await fetch(base + path, { method, redirect: 'manual', headers: { ...headers, ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(method !== 'GET' ? { origin: base } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text(); let json: any; try { json = JSON.parse(text); } catch { json = undefined; }
    return { status: r.status, json, headers: r.headers };
  };
  const admin = call({ authorization: `Bearer ${TOKEN}` });
  const invite = async (userId: string, body: unknown = {}) => { const r = await admin('POST', `/api/users/${userId}/invite`, body); assert.equal(r.status, 201, JSON.stringify(r.json)); return new URL(r.json.url).searchParams.get('invite')!; };
  return { idp, store, base, admin, invite, asCookie: (cookie: string) => call({ cookie }), close: () => { idp.close(); server.closeAllConnections(); server.close(); } };
}
const auditKinds = async (h: Awaited<ReturnType<typeof setup>>) => ((await h.admin('GET', '/api/audit')).json.entries as { kind: string; detail: string }[]);

test('config: the oidc block is checked, and the TROPILLA_OIDC_* variables fill it in', () => {
  const ok = { issuer: 'https://id.example.test', clientId: 'c', publicUrl: 'https://hub.example.test/' };
  assert.equal(checkOidcConfig(ok).publicUrl, 'https://hub.example.test');
  assert.throws(() => checkOidcConfig({ ...ok, issuer: 'http://id.example.test' }), /https/);
  assert.doesNotThrow(() => checkOidcConfig({ ...ok, issuer: 'http://127.0.0.1:9', allowHttp: true }));
  assert.throws(() => checkOidcConfig({ ...ok, publicUrl: 'https://hub.example.test/sub' }), /origin/);
  assert.throws(() => checkOidcConfig({ ...ok, clientSecret: 'literal' }), /environment variable/, 'a secret in the config file is refused');
  assert.throws(() => checkOidcConfig({ ...ok, signup: 'open' }), /invite or approval/);
  assert.throws(() => checkOidcConfig({ ...ok, clientId: '' }), /clientId/);
  const dir = mkdtempSync(join(tmpdir(), 'hub-oidc-cfg-')), file = join(dir, 'c.json'); writeFileSync(file, '{}');
  const cfg = loadConfig(file, { TROPILLA_OIDC_ISSUER: 'https://id.example.test', TROPILLA_OIDC_CLIENT_ID: 'tropilla', TROPILLA_PUBLIC_URL: 'https://hub.example.test', TROPILLA_OIDC_SIGNUP: 'approval' });
  assert.deepEqual(cfg.oidc, { issuer: 'https://id.example.test', clientId: 'tropilla', publicUrl: 'https://hub.example.test', signup: 'approval' });
  assert.equal(loadConfig(file, {}).oidc, undefined, 'off unless configured');
});

test('the hub refuses oidc without an access token, and without a client secret', async () => {
  const idp = await fakeOidc();
  try {
    const base = { host: '127.0.0.1', port: 0, dataDir: ':memory:', allowedHosts: [], agents: [] } as HubConfig;
    const oidc = { issuer: idp.issuer, clientId: 'c', publicUrl: 'http://hub.test', allowHttp: true, clientSecretEnv: 'TROPILLA_TEST_NO_SUCH_SECRET' };
    await assert.rejects(createHub({ ...base, oidc }, { store: new Store(':memory:') }), /access token/);
    await assert.rejects(createHub({ ...base, oidc }, { store: new Store(':memory:'), token: TOKEN }), /client secret/);
  } finally { idp.close(); }
});

test('start: the browser goes to the provider with PKCE (S256), state and nonce; the state also sits in an HttpOnly cookie', async () => {
  const h = await setup();
  try {
    const s = await h.asCookie('')('GET', '/api/session');
    assert.deepEqual(s.json.oidc, { label: 'Test IdP' });
    const r = await fetch(`${h.base}/api/auth/oidc/start?return=https://evil.example/&next=//evil.example`, { redirect: 'manual' });
    assert.equal(r.status, 303);
    const loc = new URL(r.headers.get('location')!);
    assert.equal(loc.origin + loc.pathname, `${h.idp.issuer}/authorize`, 'only the provider, whatever the query says');
    const q = loc.searchParams;
    assert.equal(q.get('redirect_uri'), 'http://hub.test/api/auth/oidc/callback', 'derived from the public address, not the Host header');
    assert.equal(q.get('code_challenge_method'), 'S256'); assert.ok((q.get('code_challenge') ?? '').length >= 43);
    assert.ok((q.get('state') ?? '').length >= 32); assert.ok((q.get('nonce') ?? '').length >= 20);
    assert.deepEqual(q.get('scope')!.split(' ').sort(), ['email', 'openid', 'profile']);
    const c = r.headers.getSetCookie().find((x) => x.startsWith('tropilla_oidc='))!;
    assert.equal(c.split(';')[0], `tropilla_oidc=${q.get('state')}`);
    assert.match(c, /HttpOnly/); assert.match(c, /SameSite=Lax/); assert.match(c, /Path=\/api\/auth\/oidc\//); assert.doesNotMatch(c, /Secure/);
    assert.equal((await fetch(`${h.base}/api/auth/oidc/start`, { method: 'PUT', redirect: 'manual' })).status, 405);
    assert.equal((await fetch(`${h.base}/api/auth/oidc/callback`, { method: 'POST', redirect: 'manual' })).status, 405);
  } finally { h.close(); }
  const s = await setup({ oidc: { publicUrl: 'https://hub.test' } });
  try { assert.match((await fetch(`${s.base}/api/auth/oidc/start`, { redirect: 'manual' })).headers.getSetCookie().join(), /Secure/, 'Secure behind an https public address'); }
  finally { s.close(); }
});

test('an unknown identity is refused by default (invite only), and nothing is created', async () => {
  const h = await setup();
  try {
    const r = await signIn(h.base);
    assert.equal(r.status, 303); assert.equal(r.location, '/?signin=not-invited'); assert.equal(r.cookie, '');
    assert.equal(h.store.listUsers().length, 1, 'still only the owner');
    assert.ok((await auditKinds(h)).some((e) => e.kind === 'login_failed' && /unknown identity/.test(e.detail)));
  } finally { h.close(); }
});

test('the owner binds their provider login to the existing admin account with an invite, then signs in with it', async () => {
  const h = await setup();
  try {
    const owner = h.store.ownerId;
    const code = await h.invite(owner);
    const r = await signIn(h.base, { invite: code });
    assert.equal(r.status, 303); assert.equal(r.location, '/', 'always the page itself after a sign-in');
    assert.match(r.sessionHeader!, /HttpOnly/); assert.match(r.sessionHeader!, /SameSite=Strict/);
    const me = h.asCookie(r.cookie);
    assert.equal((await me('GET', '/api/users')).status, 200, 'signed in as the owner, an admin');
    const users = (await h.admin('GET', '/api/users')).json;
    assert.deepEqual(users.users[0].identities.map((i: any) => [i.issuer, i.subject, i.email]), [[h.idp.issuer, 'user-a', 'a@example.test']]);
    assert.equal(users.signup, 'invite');
    // The invite worked once.
    assert.equal((await signIn(h.base, { invite: code })).location, '/?signin=invite-invalid');
    // Without an invite the bound identity signs in as the owner again.
    const again = await signIn(h.base);
    assert.equal(again.location, '/'); assert.equal((await h.asCookie(again.cookie)('GET', '/api/users')).status, 200);
    const kinds = (await auditKinds(h)).map((e) => e.kind);
    for (const k of ['invite_created', 'identity_linked', 'login_ok']) assert.ok(kinds.includes(k), k);
    // Logout ends the session on the server.
    const out = await me('POST', '/api/logout');
    assert.equal(out.status, 200);
    assert.equal((await me('GET', '/api/threads')).status, 401, 'the old cookie no longer works');
  } finally { h.close(); }
});

test('users are matched on issuer and subject, never on e-mail; an identity cannot be taken over by another invite', async () => {
  const h = await setup();
  try {
    const bob = h.store.createUser({ name: 'Bob', role: 'member' }).id;
    h.idp.next = { sub: 'bob-sub', email: 'bob@example.test', email_verified: true };
    assert.equal((await signIn(h.base, { invite: await h.invite(bob) })).location, '/');
    // Someone else at the provider with the same address is still nobody here.
    h.idp.next = { sub: 'mallory-sub', email: 'bob@example.test', email_verified: true };
    assert.equal((await signIn(h.base)).location, '/?signin=not-invited');
    // Bob's identity, offered for another account's invite, is refused and stays Bob's.
    const carol = h.store.createUser({ name: 'Carol', role: 'member' }).id;
    h.idp.next = { sub: 'bob-sub', email: 'bob@example.test', email_verified: true };
    assert.equal((await signIn(h.base, { invite: await h.invite(carol) })).location, '/?signin=already-linked');
    assert.equal(h.store.identityUser(h.idp.issuer, 'bob-sub'), bob);
    // Unlinking: the next sign-in is nobody again.
    assert.equal((await h.admin('DELETE', `/api/users/${bob}/identities`)).json.removed, 1);
    assert.equal((await signIn(h.base)).location, '/?signin=not-invited');
  } finally { h.close(); }
});

test('an invite limited to an e-mail address completes only with that address, verified by the provider', async () => {
  const h = await setup();
  try {
    const dan = h.store.createUser({ name: 'Dan', role: 'member' }).id;
    assert.equal((await h.admin('POST', `/api/users/${dan}/invite`, { email: 'not an address' })).status, 400);
    const code = await h.invite(dan, { email: 'Dan@Example.test' });
    h.idp.next = { sub: 'eve', email: 'eve@example.test', email_verified: true };
    assert.equal((await signIn(h.base, { invite: code })).location, '/?signin=invite-invalid');
    h.idp.next = { sub: 'dan', email: 'dan@example.test', email_verified: false };
    assert.equal((await signIn(h.base, { invite: code })).location, '/?signin=invite-invalid', 'an unverified address does not count');
    h.idp.next = { sub: 'dan', email: 'dan@example.test', email_verified: true };
    assert.equal((await signIn(h.base, { invite: code })).location, '/', 'the right, verified address (case does not matter)');
    assert.equal(h.store.identityUser(h.idp.issuer, 'dan'), dan);
    assert.equal(h.store.identityUser(h.idp.issuer, 'eve'), undefined);
  } finally { h.close(); }
});

test('approval mode: a first sign-in creates a disabled member with no agents; it signs in once an admin enables it', async () => {
  const h = await setup({ agents: ['d', 'e'] });
  try {
    const set = await h.admin('PUT', '/api/auth/signup', { mode: 'approval' });
    assert.equal(set.status, 200); assert.equal((await h.admin('PUT', '/api/auth/signup', { mode: 'open' })).status, 400);
    h.idp.next = { sub: 'newbie', email: 'new@example.test', email_verified: true, name: 'New Person' };
    const r = await signIn(h.base);
    assert.equal(r.location, '/?signin=pending'); assert.equal(r.cookie, '');
    const u = h.store.listUsers().find((x) => x.name === 'New Person')!;
    assert.ok(u, 'the account exists'); assert.equal(u.role, 'member'); assert.ok(u.disabledAt, 'disabled until approved');
    assert.equal((await signIn(h.base)).location, '/?signin=disabled', 'still waiting');
    assert.equal((await h.admin('PATCH', `/api/users/${u.id}`, { disabled: false })).status, 200);
    const ok = await signIn(h.base);
    assert.equal(ok.location, '/');
    const me = h.asCookie(ok.cookie);
    assert.deepEqual((await me('GET', '/api/agents')).json, [], 'a member has no agents until an admin grants them');
    assert.equal((await me('GET', '/api/users')).status, 403, 'and is no admin');
    assert.equal((await me('POST', `/api/users/${u.id}/invite`, {})).status, 403, 'nor can invite anyone');
    await h.admin('PATCH', `/api/users/${u.id}`, { agents: ['e'] });
    assert.deepEqual((await me('GET', '/api/agents')).json.map((a: any) => a.id), ['e']);
    assert.ok((await auditKinds(h)).some((e) => e.kind === 'settings_changed' && /sign-up policy/.test(e.detail)));
  } finally { h.close(); }
});

test('the callback refuses a missing or foreign state, a provider error, and ID tokens with the wrong audience, issuer, nonce, key or expiry', async () => {
  type Case = [string, Parameters<typeof signIn>[1], ((idp: Awaited<ReturnType<typeof fakeOidc>>) => void)?];
  const cases: Case[] = [
    ['no state cookie (a callback planted in another browser)', { skipStateCookie: true }],
    ['a state that is not this browser’s', { mutateCallback: (u) => u.searchParams.set('state', 'x'.repeat(43)) }],
    ['the provider said no', { mutateCallback: (u) => { u.searchParams.delete('code'); u.searchParams.set('error', 'access_denied'); } }],
    ['wrong audience', {}, (idp) => { idp.tamper = (c) => { c.aud = 'someone-else'; }; }],
    ['wrong issuer', {}, (idp) => { idp.tamper = (c) => { c.iss = 'https://evil.example'; }; }],
    ['wrong nonce', {}, (idp) => { idp.tamper = (c) => { c.nonce = 'replayed'; }; }],
    ['expired', {}, (idp) => { idp.tamper = (c) => { c.exp = Math.floor(Date.now() / 1000) - 3600; c.iat = Math.floor(Date.now() / 1000) - 7200; }; }],
    ['signed with a key the provider does not publish', {}, (idp) => { idp.wrongKey = true; }],
  ];
  for (const [why, o, before] of cases) {
    const h = await setup(); // a fresh hub each time, so the failed-attempt back-off of one case does not hide the next
    try {
      await signIn(h.base, { invite: await h.invite(h.store.ownerId) }); // user-a is the owner's login: a pass would sign in
      before?.(h.idp);
      const r = await signIn(h.base, o);
      assert.equal(r.location, '/?signin=failed', why); assert.equal(r.cookie, '', `${why}: no session`);
      const failed = (await auditKinds(h)).filter((e) => e.kind === 'login_failed').map((e) => e.detail).join(' | ');
      assert.match(failed, /state mismatch|provider refused|token check failed/, why);
      assert.doesNotMatch(failed, /eyJ|code=|fake-client-secret/, 'no token, code or secret in the audit log');
    } finally { h.close(); }
  }
});

test('a callback works once, PKCE reaches the token endpoint, and repeated failures lock the client out like a wrong token', async () => {
  const h = await setup();
  try {
    await signIn(h.base, { invite: await h.invite(h.store.ownerId) });
    let first: URL | undefined;
    const r = await signIn(h.base, { mutateCallback: (u) => { first = new URL(u); } });
    assert.equal(r.location, '/');
    const replay = await fetch(new URL(first!.pathname + first!.search, h.base), { redirect: 'manual', headers: { cookie: r.stateCookie } });
    assert.equal(replay.headers.get('location'), '/?signin=failed', 'the same callback again is refused');
    assert.ok(h.idp.tokenSeen.length >= 2 && h.idp.tokenSeen.every((f) => (f.get('code_verifier') ?? '').length >= 43));
    for (let i = 0; i < 6; i++) await signIn(h.base, { skipStateCookie: true });
    const locked = await signIn(h.base);
    assert.equal(locked.location, '/?signin=failed', 'locked out: even a good sign-in waits'); assert.equal(locked.cookie, '');
    assert.ok(h.store.audit.list({}).some((e) => e.kind === 'login_locked'), 'audited (read from the store: the admin token is locked out from this address too)');
  } finally { h.close(); }
});

test('an unreachable provider sends the browser back with a message', async () => {
  const h = await setup({ oidc: { issuer: 'http://127.0.0.1:1' } });
  try {
    const r = await fetch(`${h.base}/api/auth/oidc/start`, { redirect: 'manual' });
    assert.equal(r.status, 303); assert.equal(r.headers.get('location'), '/?signin=unavailable');
  } finally { h.close(); }
});

test('invites and identities are admin business, and not for API tokens', async () => {
  const h = await setup();
  try {
    const t = await h.admin('POST', '/api/tokens', { name: 'script' });
    const viaToken = await fetch(`${h.base}/api/users/${h.store.ownerId}/invite`, { method: 'POST', headers: { authorization: `Bearer ${t.json.token}`, 'content-type': 'application/json' }, body: '{}' });
    assert.equal(viaToken.status, 403);
    assert.equal((await h.admin('POST', '/api/users/nobody/invite', {})).status, 404);
    assert.equal((await h.admin('GET', `/api/users/${h.store.ownerId}/identities`)).json.identities.length, 0);
    const a = await h.admin('GET', '/api/auth/signup'); assert.deepEqual(a.json, { oidc: true, mode: 'invite' });
  } finally { h.close(); }
});

test('without oidc the sign-in routes do not exist and the session says so', async () => {
  const store = new Store(':memory:');
  const { server } = await createHub({ host: '127.0.0.1', port: 0, dataDir: ':memory:', allowedHosts: [], agents: [] }, { store, token: TOKEN, auto: { tickMs: 60_000 } });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    assert.deepEqual(await (await fetch(`${base}/api/session`)).json(), { required: true, authenticated: false }, 'the session answer is unchanged');
    assert.equal((await fetch(`${base}/api/auth/oidc/start`, { redirect: 'manual' })).status, 401);
    const inv = await fetch(`${base}/api/users/${store.ownerId}/invite`, { method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }, body: '{}' });
    assert.equal(inv.status, 400);
  } finally { server.closeAllConnections(); server.close(); }
});

test('page: the sign-in screen has the provider button and a message for every outcome the callback can send back', async () => {
  const { readFileSync } = await import('node:fs');
  const { SIGNIN_OUTCOMES } = await import('../src/server/oidc-routes.ts');
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  assert.match(html, /id="oidcbtn"/); assert.match(html, /location\.href = '\/api\/auth\/oidc\/start'/);
  const block = html.slice(html.indexOf('const SIGNIN_MSG'), html.indexOf('const signinNote'));
  for (const k of SIGNIN_OUTCOMES) assert.ok(block.includes(`${/-/.test(k) ? `'${k}'` : k}:`), `a message for ${k}`);
  assert.match(html, /history\.replaceState\(null, '', location\.pathname \+ location\.hash\); return SIGNIN_MSG/, 'the outcome is dropped from the address bar');
});

// ---- Regression tests for the security review of PR 53 ----

test('review H1: an admin cannot invite the owner or another admin, and no one can invite an account that already has a linked login', async () => {
  const h = await setup();
  try {
    const owner = h.store.ownerId;
    const mallory = h.store.createUser({ name: 'Mallory', role: 'admin' }).id, other = h.store.createUser({ name: 'Other admin', role: 'admin' }).id;
    const member = h.store.createUser({ name: 'Member', role: 'member' }).id;
    h.idp.next = { sub: 'mallory', email: 'm@example.test', email_verified: true };
    const ms = await signIn(h.base, { invite: await h.invite(mallory) }); // the owner (access token) may invite an admin
    assert.equal(ms.location, '/');
    const asMallory = h.asCookie(ms.cookie);
    const toOwner = await asMallory('POST', `/api/users/${owner}/invite`, {});
    assert.equal(toOwner.status, 403); assert.equal(toOwner.json.code, 'OWNER_ONLY');
    assert.equal((await asMallory('POST', `/api/users/${other}/invite`, {})).status, 403, 'nor another admin');
    assert.equal((await asMallory('POST', `/api/users/${member}/invite`, {})).status, 201, 'a member, yes');
    // The takeover the reviewer showed: Mallory unlinks herself and tries to land in the owner's account. Refused at the invite.
    await h.admin('DELETE', `/api/users/${mallory}/identities`);
    assert.equal((await asMallory('POST', `/api/users/${owner}/invite`, {})).status, 401, 'her session ended with the unlink');
    // An account with a linked login gets no invite until the link is removed, explicitly and audited.
    await signIn(h.base, { invite: await h.invite(owner) });
    const again = await h.admin('POST', `/api/users/${owner}/invite`, {});
    assert.equal(again.status, 409); assert.equal(again.json.code, 'ALREADY_LINKED');
    assert.equal((await h.admin('DELETE', `/api/users/${owner}/identities`)).json.removed, 1);
    assert.equal((await h.admin('POST', `/api/users/${owner}/invite`, {})).status, 201);
    assert.ok(h.store.audit.list({}).some((e) => e.kind === 'identity_unlinked' && e.detail.startsWith(owner)));
  } finally { h.close(); }
});

test('review M2: the invite link first shows a page naming the account (escaped) and binds nothing; it expires after 72 hours; the Continue post must be same-origin', async () => {
  const h = await setup();
  try {
    const bo = h.store.createUser({ name: '<img src=x onerror=alert(1)>Bo', role: 'member' }).id;
    const made = await h.admin('POST', `/api/users/${bo}/invite`, { email: 'bo@example.test' });
    assert.ok(Math.abs(made.json.expiresAt - Date.now() - 72 * 3_600_000) < 60_000, '72 hours');
    assert.equal(made.json.emailRequired, true);
    const code = new URL(made.json.url).searchParams.get('invite')!;
    const page = await fetch(`${h.base}/api/auth/oidc/start?invite=${code}`, { redirect: 'manual' });
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;Bo/); assert.doesNotMatch(html, /<img src=x/, 'the name is escaped');
    assert.match(html, /completes only for the e-mail address/);
    assert.equal(h.store.userIdentities(bo).length, 0, 'nothing bound by looking at the page');
    assert.ok(h.store.openInvite((await import('../src/server/oidc-routes.ts')).inviteHash(code), Date.now()), 'and the invite is still open');
    const cross = await fetch(`${h.base}/api/auth/oidc/start`, { method: 'POST', redirect: 'manual', headers: { origin: 'https://evil.example', 'content-type': 'application/x-www-form-urlencoded' }, body: `invite=${code}` });
    assert.equal(cross.status, 403, 'another site cannot post an invite on');
    h.idp.next = { sub: 'bo', email: 'bo@example.test', email_verified: true };
    const r = await signIn(h.base, { invite: code });
    assert.match(r.confirmPage!, /Continue as/); assert.equal(r.location, '/');
  } finally { h.close(); }
});

test('review M3: provider sign-ins have their own back-off: a success never clears failed token attempts, and provider failures never lock the token out', async () => {
  const h = await setup();
  const login = (token: string) => fetch(`${h.base}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json', origin: h.base }, body: JSON.stringify({ token }) });
  try {
    await signIn(h.base, { invite: await h.invite(h.store.ownerId) });
    for (let i = 0; i < 4; i++) assert.equal((await login('wrong-token-0123456789')).status, 401);
    assert.equal((await signIn(h.base)).location, '/', 'a good provider sign-in');
    assert.equal((await login('wrong-token-0123456789')).status, 401, 'the fifth wrong token');
    assert.equal((await login(TOKEN)).status, 429, 'locked: the provider sign-in did not reset the count');
  } finally { h.close(); }
  const g = await setup();
  try {
    for (let i = 0; i < 7; i++) await signIn(g.base, { skipStateCookie: true });
    assert.equal((await signIn(g.base)).location, '/?signin=failed', 'the provider path is locked');
    const ok = await fetch(`${g.base}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json', origin: g.base }, body: JSON.stringify({ token: TOKEN }) });
    assert.equal(ok.status, 200, 'the access token still works');
  } finally { g.close(); }
});

test('review L4 and L5: unlinking ends the user’s sessions; a refused already-linked attempt leaves the invite for the right person', async () => {
  const h = await setup();
  try {
    const bob = h.store.createUser({ name: 'Bob', role: 'member' }).id, carol = h.store.createUser({ name: 'Carol', role: 'member' }).id;
    h.idp.next = { sub: 'bob', email: 'bob@example.test', email_verified: true };
    const bs = await signIn(h.base, { invite: await h.invite(bob) });
    const code = await h.invite(carol);
    assert.equal((await signIn(h.base, { invite: code })).location, '/?signin=already-linked', 'Bob’s login is not Carol’s');
    h.idp.next = { sub: 'carol', email: 'carol@example.test', email_verified: true };
    assert.equal((await signIn(h.base, { invite: code })).location, '/', 'the same invite still works for Carol');
    assert.equal((await h.asCookie(bs.cookie)('GET', '/api/threads')).status, 200);
    await h.admin('DELETE', `/api/users/${bob}/identities`);
    assert.equal((await h.asCookie(bs.cookie)('GET', '/api/threads')).status, 401, 'Bob’s session ended with the unlink');
  } finally { h.close(); }
});

test('review L6: approval mode caps the accounts waiting for an admin; an approved one no longer counts', async () => {
  const h = await setup({ oidc: { signup: 'approval', maxPendingSignups: 2 } });
  try {
    for (const sub of ['p1', 'p2']) { h.idp.next = { sub, name: sub }; assert.equal((await signIn(h.base)).location, '/?signin=pending'); }
    h.idp.next = { sub: 'p3', name: 'p3' };
    assert.equal((await signIn(h.base)).location, '/?signin=pending-full');
    assert.equal(h.store.listUsers().length, 3, 'the owner and two waiting');
    const p1 = h.store.listUsers().find((u) => u.name === 'p1')!;
    await h.admin('PATCH', `/api/users/${p1.id}`, { disabled: false });
    assert.equal((await signIn(h.base)).location, '/?signin=pending', 'room again');
    assert.throws(() => checkOidcConfig({ issuer: 'https://i.example', clientId: 'c', publicUrl: 'https://h.example', maxPendingSignups: 0 }), /maxPendingSignups/);
  } finally { h.close(); }
});

test('review nits: a subject over 255 characters is refused, not cut; an unverified address never replaces the stored one', async () => {
  const h = await setup();
  try {
    await signIn(h.base, { invite: await h.invite(h.store.ownerId) }); // user-a, verified a@example.test
    h.idp.next = { sub: 'user-a', email: 'spoofed@example.test', email_verified: false };
    assert.equal((await signIn(h.base)).location, '/');
    assert.equal(h.store.userIdentities(h.store.ownerId)[0]!.email, 'a@example.test');
    h.idp.next = { sub: 's'.repeat(256) };
    assert.equal((await signIn(h.base)).location, '/?signin=failed');
    assert.ok(h.store.audit.list({}).some((e) => e.kind === 'login_failed' && /subject too long/.test(e.detail)));
  } finally { h.close(); }
});

test('re-review 1 and 3: only the owner changes an admin’s role or unlinks the owner’s or another admin’s login; an admin unlinks their own or a member’s', async () => {
  const h = await setup();
  try {
    const owner = h.store.ownerId;
    const mallory = h.store.createUser({ name: 'Mallory', role: 'admin' }).id, victim = h.store.createUser({ name: 'Victim admin', role: 'admin' }).id;
    const member = h.store.createUser({ name: 'Member', role: 'member' }).id;
    h.idp.next = { sub: 'mallory', email: 'm@example.test', email_verified: true };
    const asMallory = h.asCookie((await signIn(h.base, { invite: await h.invite(mallory) })).cookie);
    h.idp.next = { sub: 'victim', email: 'v@example.test', email_verified: true };
    await signIn(h.base, { invite: await h.invite(victim) });
    h.idp.next = { sub: 'user-a', email: 'a@example.test', email_verified: true };
    await signIn(h.base, { invite: await h.invite(owner) });
    h.idp.next = { sub: 'member', email: 'mem@example.test', email_verified: true };
    await signIn(h.base, { invite: await h.invite(member) });
    // The takeover path: demote the other admin, invite them, complete it. The demotion is refused.
    const demote = await asMallory('PATCH', `/api/users/${victim}`, { role: 'member' });
    assert.equal(demote.status, 403); assert.equal(demote.json.code, 'OWNER_ONLY');
    assert.equal(h.store.getUser(victim)!.role, 'admin');
    assert.equal((await asMallory('PATCH', `/api/users/${victim}`, { name: 'renamed' })).status, 200, 'other changes to an admin stay possible');
    // Unlinking: not the owner's, not another admin's; a member's and her own, yes.
    assert.equal((await asMallory('DELETE', `/api/users/${owner}/identities`)).status, 403, 'the owner’s login: owner only (it would sign him out)');
    assert.equal((await asMallory('DELETE', `/api/users/${victim}/identities`)).status, 403, 'another admin’s login: owner only');
    assert.equal(h.store.userIdentities(owner).length, 1); assert.equal(h.store.userIdentities(victim).length, 1);
    assert.equal((await asMallory('DELETE', `/api/users/${member}/identities`)).json.removed, 1, 'a member’s login');
    // The owner may do all of it.
    assert.equal((await h.admin('PATCH', `/api/users/${victim}`, { role: 'member' })).status, 200);
    assert.equal((await h.admin('DELETE', `/api/users/${victim}/identities`)).json.removed, 1);
    assert.equal((await asMallory('DELETE', `/api/users/${mallory}/identities`)).json.removed, 1, 'her own login');
  } finally { h.close(); }
});

test('re-review 2: the invite page allows its form to go on to the provider’s authorization endpoint, runs no script, and sends its origin', async () => {
  const h = await setup();
  try {
    const code = await h.invite(h.store.ownerId);
    const r = await fetch(`${h.base}/api/auth/oidc/start?invite=${code}`);
    const csp = r.headers.get('content-security-policy')!;
    assert.match(csp, new RegExp(`form-action 'self' ${h.idp.issuer.replace(/[.:/]/g, '\\$&')}(;|$)`));
    assert.match(csp, /script-src 'none'/); assert.match(csp, /frame-ancestors 'none'/);
    assert.equal(r.headers.get('referrer-policy'), 'same-origin', 'with no-referrer the form post would carry Origin: null');
    const page = await fetch(`${h.base}/`);
    assert.match(page.headers.get('content-security-policy')!, /form-action 'self';/, 'the rest of the hub keeps form-action self');
  } finally { h.close(); }
});

test('final review: a role change or disabling voids open invites; the callback honours an invite for an admin only when the owner made it', async () => {
  const h = await setup();
  try {
    const mallory = h.store.createUser({ name: 'Mallory', role: 'admin' }).id;
    h.idp.next = { sub: 'mallory', email: 'm@example.test', email_verified: true };
    const asMallory = h.asCookie((await signIn(h.base, { invite: await h.invite(mallory) })).cookie);
    const codeOf = (r: { json: { url: string } }) => new URL(r.json.url).searchParams.get('invite')!;
    // Mallory invites a member; the owner then makes that member an admin: the invite is void.
    const mem = h.store.createUser({ name: 'Soon admin', role: 'member' }).id;
    const code = codeOf(await asMallory('POST', `/api/users/${mem}/invite`, {}));
    assert.equal((await h.admin('PATCH', `/api/users/${mem}`, { role: 'admin' })).status, 200);
    h.idp.next = { sub: 'stranger', email: 's@example.test', email_verified: true };
    assert.equal((await signIn(h.base, { invite: code })).location, '/?signin=invite-invalid', 'voided by the role change');
    // Disabling voids too.
    const mem2 = h.store.createUser({ name: 'To disable', role: 'member' }).id;
    const code2 = codeOf(await asMallory('POST', `/api/users/${mem2}/invite`, {}));
    await h.admin('PATCH', `/api/users/${mem2}`, { disabled: true });
    assert.equal((await signIn(h.base, { invite: code2 })).location, '/?signin=invite-invalid');
    // Even if an invite survived (the role changed some other way), the callback checks who made it against the account as it is now.
    const mem3 = h.store.createUser({ name: 'Promoted elsewhere', role: 'member' }).id;
    const code3 = codeOf(await asMallory('POST', `/api/users/${mem3}/invite`, {}));
    h.store.updateUser(mem3, { role: 'admin' });
    const r = await signIn(h.base, { invite: code3 });
    assert.equal(r.location, '/?signin=invite-invalid'); assert.equal(h.store.userIdentities(mem3).length, 0);
    // The owner's own invite for an admin still works.
    h.idp.next = { sub: 'promoted', email: 'p@example.test', email_verified: true };
    assert.equal((await signIn(h.base, { invite: await h.invite(mem3) })).location, '/');
  } finally { h.close(); }
});

test('revoking an invite: the link stops working, it is audited, and the owner-only rule holds (card 53)', async () => {
  const h = await setup();
  try {
    const m = (await h.admin('POST', '/api/users', { name: 'Robin' })).json, row = async () => (await h.admin('GET', '/api/users')).json.users.find((u: any) => u.id === m.id);
    assert.deepEqual([m.pending, m.invite], [false, null]);
    const code = await h.invite(m.id, { email: 'a@example.test' }), listed = await row();
    assert.equal(listed.invite.email, 'a@example.test'); assert.ok(listed.invite.expiresAt > Date.now());
    assert.ok(!JSON.stringify(listed).includes(code), 'the list never carries the code');
    assert.deepEqual((await h.admin('DELETE', `/api/users/${m.id}/invite`)).json, { removed: 1 });
    assert.deepEqual((await h.admin('DELETE', `/api/users/${m.id}/invite`)).json, { removed: 0 }, 'nothing left to revoke');
    assert.equal((await row()).invite, null);
    assert.equal((await fetch(`${h.base}/api/auth/oidc/start?invite=${code}`, { redirect: 'manual' })).headers.get('location'), '/?signin=invite-invalid');
    assert.deepEqual((await auditKinds(h)).filter((e) => e.kind === 'invite_revoked').map((e) => e.detail), [m.id], 'one row, by id');
    assert.equal((await h.admin('DELETE', '/api/users/nobody/invite')).status, 404);
    // Another admin (signed in with the provider) cannot take back the owner's invite; a member's they can.
    const second = (await h.admin('POST', '/api/users', { name: 'Second', role: 'admin' })).json;
    h.idp.next = { sub: 'user-second', name: 'Second' };
    const as = h.asCookie((await signIn(h.base, { invite: await h.invite(second.id) })).cookie);
    await h.invite(h.store.ownerId); await h.invite(m.id);
    const no = await as('DELETE', `/api/users/${h.store.ownerId}/invite`);
    assert.deepEqual([no.status, no.json.code], [403, 'OWNER_ONLY']); assert.ok(h.store.userInvite(h.store.ownerId));
    assert.equal((await as('DELETE', `/api/users/${m.id}/invite`)).status, 200);
    // A sign-up in approval mode is marked as waiting until an admin lets it in.
    const w = h.store.createPendingMember('Sam', h.idp.issuer, 'user-sam', undefined, 20) as { userId: string };
    assert.equal((await h.admin('GET', '/api/users')).json.users.find((u: any) => u.id === w.userId).pending, true);
    assert.equal((await h.admin('PATCH', `/api/users/${w.userId}`, { disabled: false })).json.pending, false);
  } finally { h.close(); }
});

test('providerSignOut: Sign out ends the hub session and names the provider\'s sign-out address, with the ID token as the hint (card 54)', async () => {
  const h = await setup({ oidc: { providerSignOut: true } });
  try {
    const r = await signIn(h.base, { invite: await h.invite(h.store.ownerId) }), me = h.asCookie(r.cookie), idToken = h.idp.lastIdToken;
    const stored = (h.store as any).db.prepare('SELECT id_token FROM auth_sessions').get().id_token as string;
    assert.ok(stored && !stored.includes(idToken) && !idToken.includes(stored), 'the ID token is not stored readable');
    const out = await me('POST', '/api/logout');
    assert.equal(out.status, 200); assert.match(out.headers.getSetCookie().join(), /tropilla_session=;.*Max-Age=0/);
    const next = new URL(out.json.next);
    assert.equal(next.origin + next.pathname, `${h.idp.issuer}/end-session`);
    assert.equal(next.searchParams.get('id_token_hint'), idToken);
    assert.equal(next.searchParams.get('client_id'), h.idp.clientId);
    assert.equal(next.searchParams.get('post_logout_redirect_uri'), 'http://hub.test/', 'the public address, not the Host header');
    assert.equal((await me('GET', '/api/users')).status, 401, 'the hub session is over');
    assert.equal(h.store.authSessionCount(), 0);
    assert.deepEqual((await me('POST', '/api/logout')).json, { ok: true }, 'a second sign-out has nothing to end');
  } finally { h.close(); }
});

test('providerSignOut: off by default, not for the access token, and Sign out never depends on the provider', async () => {
  const off = await setup();
  try {
    const r = await signIn(off.base, { invite: await off.invite(off.store.ownerId) });
    assert.equal((off.store as any).db.prepare('SELECT id_token FROM auth_sessions').get().id_token, null, 'nothing is kept when it is off');
    assert.deepEqual((await off.asCookie(r.cookie)('POST', '/api/logout')).json, { ok: true });
  } finally { off.close(); }

  const on = await setup({ oidc: { providerSignOut: true } });
  try {
    const login = await fetch(`${on.base}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: TOKEN }) });
    const cookie = login.headers.getSetCookie()[0]!.split(';')[0]!;
    assert.deepEqual((await on.asCookie(cookie)('POST', '/api/logout')).json, { ok: true }, 'the owner signed in with the token: no provider session to end');
  } finally { on.close(); }

  const bare = await fakeOidc(); bare.endSession = false;
  const h = await setup({ oidc: { providerSignOut: true, issuer: bare.issuer } });
  try {
    const r = await signIn(h.base, { invite: await h.invite(h.store.ownerId) }), me = h.asCookie(r.cookie);
    assert.ok(r.cookie);
    assert.deepEqual((await me('POST', '/api/logout')).json, { ok: true }, 'a provider without the endpoint: the hub only');
    assert.equal((await me('GET', '/api/users')).status, 401);
  } finally { h.close(); bare.close(); }
});

test('providerSignOut: the config key and TROPILLA_OIDC_PROVIDER_SIGN_OUT', () => {
  const ok = { issuer: 'https://id.example.test', clientId: 'c', publicUrl: 'https://hub.example.test' };
  assert.equal(checkOidcConfig(ok).providerSignOut, undefined);
  assert.equal(checkOidcConfig({ ...ok, providerSignOut: true }).providerSignOut, true);
  assert.throws(() => checkOidcConfig({ ...ok, providerSignOut: 'yes' }), /providerSignOut/);
  const dir = mkdtempSync(join(tmpdir(), 'hub-oidc-cfg-')), file = join(dir, 'c.json'); writeFileSync(file, JSON.stringify({ oidc: { ...ok, providerSignOut: true } }));
  assert.equal(loadConfig(file, {}).oidc!.providerSignOut, true);
  assert.equal(loadConfig(file, { TROPILLA_OIDC_PROVIDER_SIGN_OUT: 'false' }).oidc!.providerSignOut, undefined, 'the variable wins');
  assert.throws(() => loadConfig(file, { TROPILLA_OIDC_PROVIDER_SIGN_OUT: 'on' }), /true or false/);
});

test('the stored ID token opens only with its own session id', () => {
  const sealed = sealIdToken('session-a', 'header.payload.signature');
  assert.equal(openIdToken('session-a', sealed), 'header.payload.signature');
  assert.equal(openIdToken('session-b', sealed), undefined);
  assert.equal(openIdToken('session-a', 'x'), undefined);
});
