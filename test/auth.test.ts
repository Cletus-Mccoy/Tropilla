// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createConnection } from 'node:net';
import { test } from 'node:test';
import type { HubConfig } from '../src/core/config.ts';
import { Auth, inlineScriptHashes } from '../src/server/auth.ts';
import { createHub } from '../src/server/index.ts';
import { Store } from '../src/server/store.ts';
import { readFileSync } from 'node:fs';

const TOKEN = 'homelab-token-123';
async function hub(extra: Partial<HubConfig> = {}, token: string | null = TOKEN) {
  const cfg: HubConfig = { host: '127.0.0.1', port: 0, dataDir: ':memory:', allowedHosts: [], agents: [{ id: 'd', type: 'demo', options: {} }], ...extra };
  const store = new Store(':memory:');
  const { server } = await createHub(cfg, { store, ...(token ? { token } : {}) });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port, base = `http://127.0.0.1:${port}`;
  const req = (method: string, path: string, o: { headers?: Record<string, string>; body?: unknown } = {}) =>
    fetch(base + path, { method, redirect: 'manual', headers: { ...(o.body !== undefined ? { 'content-type': 'application/json' } : {}), ...o.headers }, body: o.body === undefined ? undefined : JSON.stringify(o.body) });
  const cookieOf = (r: Response) => (r.headers.get('set-cookie') ?? '').split(';')[0]!;
  const login = async (given = TOKEN, headers: Record<string, string> = {}) => req('POST', '/api/login', { body: { token: given }, headers });
  return { base, port, store, req, cookieOf, login, close: () => { server.closeAllConnections(); server.close(); } };
}
const bearer = { authorization: `Bearer ${TOKEN}` };

test('migration: an existing TROPILLA_TOKEN deployment keeps working: the same token as a Bearer header, and as a login', async () => {
  const h = await hub();
  try {
    assert.equal((await h.req('GET', '/api/agents', { headers: bearer })).status, 200, 'scripts and the old CLI keep sending the header');
    assert.equal((await h.req('GET', '/api/agents')).status, 401);
    const r = await h.login();
    assert.equal(r.status, 200);
    assert.equal((await h.req('GET', '/api/agents', { headers: { cookie: h.cookieOf(r) } })).status, 200);
    assert.deepEqual(await (await h.req('GET', '/api/session', { headers: { cookie: h.cookieOf(r) } })).json(), { required: true, authenticated: true });
    assert.deepEqual(await (await h.req('GET', '/api/session')).json(), { required: true, authenticated: false });
  } finally { h.close(); }
});

test('a hub without a token (loopback) still needs nothing, and says so', async () => {
  const h = await hub({}, null);
  try {
    assert.equal((await h.req('GET', '/api/agents')).status, 200);
    assert.deepEqual(await (await h.req('GET', '/api/session')).json(), { required: false, authenticated: true });
    assert.equal((await h.login('anything')).status, 200);
  } finally { h.close(); }
});

test('the session cookie is HttpOnly, SameSite=Strict, scoped to /, and Secure only behind HTTPS; only a hash of the session is stored', async () => {
  const h = await hub();
  try {
    const r = await h.login(); const c = r.headers.get('set-cookie')!;
    assert.match(c, /^tropilla_session=[A-Za-z0-9_-]{40,}; Path=\/; HttpOnly; SameSite=Strict; Max-Age=\d+$/);
    assert.doesNotMatch(c, /Secure/);
    const s = await h.login(TOKEN, { 'x-forwarded-proto': 'https' }); assert.match(s.headers.get('set-cookie')!, /; Secure$/);
    const id = h.cookieOf(r).split('=')[1]!;
    const rows = (h.store as any).db.prepare('SELECT id_hash FROM auth_sessions').all() as { id_hash: string }[];
    assert.ok(rows.some((x) => x.id_hash === createHash('sha256').update(id).digest('hex')) && !rows.some((x) => x.id_hash === id), 'a hash, not the id');
    assert.equal((await h.req('GET', '/api/agents', { headers: { cookie: 'tropilla_session=forged' } })).status, 401);
  } finally { h.close(); }
});

test('a token in the URL is refused on the API; an old /?token= bookmark logs in once and the address is cleaned', async () => {
  const h = await hub();
  try {
    const r = await h.req('GET', `/api/agents?token=${TOKEN}`);
    assert.equal(r.status, 401); assert.match((await r.json() as any).error, /not accepted/);
    const bm = await h.req('GET', `/?token=${TOKEN}`);
    assert.equal(bm.status, 303); assert.equal(bm.headers.get('location'), '/');
    assert.equal((await h.req('GET', '/api/agents', { headers: { cookie: h.cookieOf(bm) } })).status, 200, 'the cookie from the bookmark works');
    const wrong = await h.req('GET', '/?token=wrong');
    assert.equal(wrong.status, 200); assert.equal(wrong.headers.get('set-cookie'), null, 'a wrong token gets the login page, no session');
  } finally { h.close(); }
});

test('failed attempts back off per client: five free tries, then a growing lockout that also blocks the right token; success resets', () => {
  let now = 1_000_000; const store = new Store(':memory:'); const a = new Auth({ token: 'tok', store, now: () => now });
  const req = { socket: { remoteAddress: '203.0.113.9' }, headers: {} } as never;
  for (let i = 0; i < 5; i++) assert.equal(a.login(req, 'bad').ok, false);
  const locked = a.login(req, 'tok'); assert.deepEqual([locked.ok, (locked as { status?: number }).status], [false, 429], 'even the right token waits');
  now += 1500; assert.equal(a.login(req, 'tok').ok, true, 'one second later the lockout is over and a success clears the count');
  for (let i = 0; i < 11; i++) { now += a.lockedFor('203.0.113.9') * 1000 + 10; a.login(req, 'bad'); } // each time the lockout ends, another wrong try doubles it
  const long = a.lockedFor('203.0.113.9'); assert.ok(long >= 64, `repeated wrong tokens lock for a long while (${long} s)`);
  now += 400_000; assert.equal(a.lockedFor('203.0.113.9'), 0, 'capped at five minutes');
  const other = { socket: { remoteAddress: '203.0.113.77' }, headers: {} } as never; assert.equal(a.login(other, 'tok').ok, true, 'another address is not affected');
  const proxied = (xff: string) => ({ socket: { remoteAddress: '10.0.0.5' }, headers: { 'x-forwarded-for': xff } }) as never;
  assert.equal(a.clientKey(proxied('1.1.1.1, 198.51.100.4')), '198.51.100.4', 'behind a private proxy: the last entry, the one the proxy added');
  assert.equal(a.clientKey({ socket: { remoteAddress: '198.51.100.8' }, headers: { 'x-forwarded-for': '9.9.9.9' } } as never), '198.51.100.8', 'a public peer cannot choose its own address');
});

test('over HTTP: ten wrong bearer tokens lock the client out with Retry-After', async () => {
  const h = await hub();
  try {
    let last: Response | undefined;
    for (let i = 0; i < 7; i++) last = await h.req('GET', '/api/agents', { headers: { authorization: 'Bearer nope' } });
    assert.equal(last!.status, 429); assert.ok(Number(last!.headers.get('retry-after')) >= 1);
    assert.equal((await h.req('GET', '/api/agents', { headers: bearer })).status, 429, 'the right token is refused during the lockout');
  } finally { h.close(); }
});

test('CSRF: a state-changing request on the cookie from another origin is refused; same origin, a header token and a proxy-forwarded host are fine', async () => {
  const h = await hub();
  try {
    const cookie = h.cookieOf(await h.login());
    const post = (headers: Record<string, string>) => h.req('POST', '/api/projects', { body: { name: 'P' }, headers: { cookie, ...headers } });
    assert.equal((await post({ origin: 'https://evil.example' })).status, 403, 'a cross-site form or fetch');
    assert.equal((await post({ 'sec-fetch-site': 'cross-site' })).status, 403, 'no Origin, but the browser says cross-site');
    assert.equal((await post({ origin: h.base })).status, 201, 'same origin');
    assert.equal((await post({ origin: 'https://hub.example.com', 'x-forwarded-host': 'hub.example.com' })).status, 201, 'behind a proxy that rewrites Host');
    assert.equal((await post({ 'sec-fetch-site': 'same-origin' })).status, 201);
    const viaHeader = await h.req('POST', '/api/projects', { body: { name: 'Q' }, headers: { ...bearer, origin: 'https://evil.example' } });
    assert.equal(viaHeader.status, 201, 'a Bearer header is not an ambient credential: the check is for cookies');
    assert.equal((await h.login(TOKEN, { origin: 'https://evil.example' })).status, 403, 'login itself is not a cross-site target either');
    assert.equal((await h.req('GET', '/api/agents', { headers: { cookie, origin: 'https://evil.example' } })).status, 200, 'reads are not state changes');
  } finally { h.close(); }
  const proxied = await hub({ allowedOrigins: ['https://hub.example.com'] });
  try {
    const cookie = proxied.cookieOf(await proxied.login());
    assert.equal((await proxied.req('POST', '/api/projects', { body: { name: 'P' }, headers: { cookie, origin: 'https://hub.example.com' } })).status, 201, 'allowedOrigins');
  } finally { proxied.close(); }
});

test('logout ends the session on the server, not just in the browser', async () => {
  const h = await hub();
  try {
    const cookie = h.cookieOf(await h.login());
    const out = await h.req('POST', '/api/logout', { headers: { cookie } });
    assert.match(out.headers.get('set-cookie')!, /Max-Age=0/);
    assert.equal((await h.req('GET', '/api/agents', { headers: { cookie } })).status, 401, 'the old cookie is dead');
  } finally { h.close(); }
});

test('sessions expire and slide: an expired one is refused and a used one is extended (once a day)', () => {
  let now = 1_000_000_000; const store = new Store(':memory:'); const a = new Auth({ token: 'tok', store, now: () => now });
  const req = (c: string) => ({ socket: { remoteAddress: '1.2.3.4' }, headers: { cookie: c } }) as never;
  const r = a.login({ socket: { remoteAddress: '1.2.3.4' }, headers: {} } as never, 'tok'); assert.ok(r.ok);
  const cookie = (r as { cookie: string }).cookie.split(';')[0]!;
  assert.equal(a.check(req(cookie)).ok, true);
  now += 25 * 86_400_000; assert.equal(a.check(req(cookie)).ok, true, 'still valid, and this use extends it');
  now += 25 * 86_400_000; assert.equal(a.check(req(cookie)).ok, true, 'extended 25 days ago, so 25 more days is still inside');
  now += 31 * 86_400_000; assert.equal(a.check(req(cookie)).ok, false, 'unused for 31 days: expired');
});

test('security headers: a CSP that holds the page to the hash of its own script, no framing, no sniffing, no referrer, and no caching of API answers', async () => {
  const h = await hub();
  try {
    const page = await h.req('GET', '/');
    const csp = page.headers.get('content-security-policy')!, html = await page.text();
    const hashes = inlineScriptHashes(readFileSync(new URL('../web/index.html', import.meta.url), 'utf8'));
    assert.equal(hashes.length, 1); assert.ok(csp.includes(`script-src 'sha256-${hashes[0]}'`), 'the page script is allowed by hash, nothing else');
    assert.doesNotMatch(csp, /script-src[^;]*'unsafe-inline'/); assert.match(csp, /frame-ancestors 'none'/); assert.match(csp, /object-src 'none'/); assert.match(csp, /base-uri 'none'/);
    assert.ok(html.includes('<title>'));
    for (const r of [page, await h.req('GET', '/api/agents', { headers: bearer }), await h.req('GET', '/healthz')]) {
      assert.equal(r.headers.get('x-content-type-options'), 'nosniff'); assert.equal(r.headers.get('x-frame-options'), 'DENY'); assert.equal(r.headers.get('referrer-policy'), 'no-referrer');
    }
    assert.equal((await h.req('GET', '/api/agents', { headers: bearer })).headers.get('cache-control'), 'no-store');
  } finally { h.close(); }
});

test('request limits: an oversized body gets 413 (declared or streamed), broken JSON 400, and open event streams are capped', async () => {
  const h = await hub({ maxBodyBytes: 2000, maxStreams: 1 });
  try {
    const big = await h.req('POST', '/api/projects', { headers: bearer, body: { name: 'x'.repeat(5000) } });
    assert.equal(big.status, 413);
    // streamed without a Content-Length: the limit still holds
    const status = await new Promise<number>((resolve) => {
      const s = createConnection(h.port, '127.0.0.1');
      s.write(`POST /api/projects HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${TOKEN}\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n`);
      const chunk = '{"name":"' + 'y'.repeat(1500) + '"';
      s.write(`${chunk.length.toString(16)}\r\n${chunk}\r\n`); s.write(`${chunk.length.toString(16)}\r\n${chunk}\r\n`); s.write('0\r\n\r\n');
      let data = ''; s.on('data', (d) => { data += d; const m = /HTTP\/1\.1 (\d+)/.exec(data); if (m) { s.destroy(); resolve(Number(m[1])); } }); s.on('error', () => resolve(0));
    });
    assert.equal(status, 413);
    const bad = await fetch(h.base + '/api/projects', { method: 'POST', headers: { ...bearer, 'content-type': 'application/json' }, body: '{nope' });
    assert.equal(bad.status, 400);
    const th = (await (await h.req('POST', '/api/runs', { headers: bearer, body: { agentId: 'd', message: 'hi' } })).json() as any).threadId;
    const first = await fetch(`${h.base}/api/threads/${th}/events`, { headers: bearer }); assert.equal(first.status, 200);
    const second = await h.req('GET', `/api/threads/${th}/events`, { headers: bearer }); assert.equal(second.status, 503);
    await first.body!.cancel();
  } finally { h.close(); }
});

test('API tokens: shown once, stored hashed, usable as a Bearer, revocable, and unable to manage tokens', async () => {
  const h = await hub();
  try {
    const made = await (await h.req('POST', '/api/tokens', { headers: bearer, body: { name: 'ci script' } })).json() as any;
    assert.match(made.token, /^tpk_/); assert.equal(made.name, 'ci script');
    const list = JSON.stringify(await (await h.req('GET', '/api/tokens', { headers: bearer })).json());
    assert.ok(list.includes('ci script') && !list.includes(made.token), 'the list never shows the secret');
    assert.ok(!JSON.stringify((h.store as any).db.prepare('SELECT * FROM api_tokens').all()).includes(made.token), 'only a hash is stored');
    const use = (t: string) => h.req('GET', '/api/agents', { headers: { authorization: `Bearer ${t}` } });
    assert.equal((await use(made.token)).status, 200);
    assert.equal((await h.req('POST', '/api/tokens', { headers: { authorization: `Bearer ${made.token}` }, body: { name: 'x' } })).status, 403, 'an API token cannot mint another');
    assert.equal((await h.req('DELETE', `/api/tokens/${made.id}`, { headers: { authorization: `Bearer ${made.token}` } })).status, 403);
    assert.equal((await h.req('DELETE', `/api/tokens/${made.id}`, { headers: bearer })).status, 200);
    assert.equal((await use(made.token)).status, 401, 'revoked');
    assert.equal((await h.req('DELETE', `/api/tokens/${made.id}`, { headers: bearer })).status, 404);
    assert.equal((await h.req('POST', '/api/tokens', { headers: bearer, body: { name: '' } })).status, 400);
  } finally { h.close(); }
  const open = await hub({}, null);
  try { assert.equal((await open.req('POST', '/api/tokens', { body: { name: 'x' } })).status, 400, 'tokens mean nothing without an authenticated hub'); } finally { open.close(); }
});
