// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createConnection } from 'node:net';
import type { HubConfig } from '../src/core/config.ts';
import { Auth, inlineScriptHashes } from '../src/server/auth.ts';
import { createHub } from '../src/server/index.ts';
import { Store } from '../src/server/store.ts';
import { readFileSync } from 'node:fs';
import { test } from './harness.ts';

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
  assert.equal(a.clientKey(proxied('1.1.1.1, 198.51.100.4')), '10.0.0.5', 'no trusted proxy configured: the header is not believed, not even from a private peer');
  const behind = new Auth({ token: 'tok', store, trustedProxies: ['10.0.0.0/8'] });
  assert.equal(behind.clientKey(proxied('1.1.1.1, 198.51.100.4')), '198.51.100.4', 'a trusted proxy: the last entry, the one it added');
  assert.equal(behind.clientKey({ socket: { remoteAddress: '::ffff:10.0.0.5' }, headers: { 'x-forwarded-for': '198.51.100.4' } } as never), '198.51.100.4', 'an IPv4-mapped peer is the same proxy');
  assert.equal(behind.clientKey({ socket: { remoteAddress: '198.51.100.8' }, headers: { 'x-forwarded-for': '9.9.9.9' } } as never), '198.51.100.8', 'anyone else cannot choose its own address');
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

test('API token options: expiry, read-only (GET only, everything else 403), masked hint, listed without secrets; revoking works at once', async () => {
  const h = await hub();
  try {
    const mk = async (body: object) => (await (await h.req('POST', '/api/tokens', { headers: bearer, body })).json()) as any;
    const ro = await mk({ name: 'reader', readOnly: true, expiresInDays: 30 });
    assert.equal(ro.hint, ro.token.slice(-4)); assert.equal(ro.readOnly, true); assert.ok(ro.expiresAt > Date.now() + 29 * 86_400_000 && ro.expiresAt < Date.now() + 31 * 86_400_000);
    const as = (t: string) => ({ authorization: `Bearer ${t}` });
    assert.equal((await h.req('GET', '/api/agents', { headers: as(ro.token) })).status, 200, 'it can read');
    const w = await h.req('POST', '/api/projects', { headers: as(ro.token), body: { name: 'nope' } });
    assert.equal(w.status, 403); assert.match((await w.json() as any).error, /read-only/);
    assert.equal((await h.req('DELETE', '/api/projects/x', { headers: as(ro.token) })).status, 403);
    const rw = await mk({ name: 'writer' }); assert.equal(rw.expiresAt, null);
    assert.equal((await h.req('POST', '/api/projects', { headers: as(rw.token), body: { name: 'ok' } })).status, 201, 'a normal token can write');
    const list = await (await h.req('GET', '/api/tokens', { headers: bearer })).json() as any;
    const text = JSON.stringify(list);
    assert.ok(!text.includes(ro.token) && !text.includes(rw.token) && !/hash|tpk_/.test(text), 'a list never carries a token or its hash');
    assert.deepEqual(list.tokens.map((x: any) => [x.name, x.hint, x.readOnly, x.expired]), [['writer', rw.hint, false, false], ['reader', ro.hint, true, false]]);
    assert.equal((await h.req('DELETE', `/api/tokens/${ro.id}`, { headers: bearer })).status, 200);
    assert.equal((await h.req('GET', '/api/agents', { headers: as(ro.token) })).status, 401, 'revoked: rejected at once');
    assert.deepEqual(((await (await h.req('GET', '/api/tokens', { headers: bearer })).json()) as any).tokens.map((x: any) => x.name), ['writer'], 'and gone from the list');
    for (const bad of [{ name: 'x', expiresInDays: 0 }, { name: 'x', expiresInDays: 1.5 }, { name: 'x', expiresInDays: 4000 }, { name: 'x', readOnly: 'yes' }]) assert.equal((await h.req('POST', '/api/tokens', { headers: bearer, body: bad })).status, 400, JSON.stringify(bad));
    const cookie = h.cookieOf(await h.login());
    assert.equal((await h.req('GET', '/api/tokens', { headers: { cookie } })).status, 200, 'a browser session manages tokens too');
    assert.equal((await h.req('DELETE', `/api/tokens/${rw.id}`, { headers: { cookie, origin: h.base } })).status, 200);
  } finally { h.close(); }
});

test('an expired token is rejected and shown as expired; last use is recorded at most once a minute', () => {
  const s = new Store(':memory:'); const now = 1_000_000_000_000;
  const id = s.createApiToken('old', 'h1', now - 100 * 86_400_000, { expiresAt: now - 1000, hint: 'abcd' });
  assert.equal(s.useApiToken('h1', now), undefined, 'rejected');
  assert.deepEqual(s.listApiTokens(now).map((t) => [t.id, t.expired]), [[id, true]], 'still listed, as expired, until revoked');
  const live = s.createApiToken('live', 'h2', now, { expiresAt: now + 86_400_000 });
  assert.ok(s.useApiToken('h2', now)); assert.equal(s.listApiTokens(now).find((t) => t.id === live)!.lastUsed, now);
  s.useApiToken('h2', now + 30_000); assert.equal(s.listApiTokens(now).find((t) => t.id === live)!.lastUsed, now, 'not rewritten within a minute');
  s.useApiToken('h2', now + 61_000); assert.equal(s.listApiTokens(now).find((t) => t.id === live)!.lastUsed, now + 61_000, 'updated after a minute');
  assert.equal(s.useApiToken('h2', now + 2 * 86_400_000), undefined, 'expiry applies from its moment');
});

test('an older database gets the new token columns in place and its token keeps working', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-tok-')); const db = new DatabaseSync(join(dir, 'hub.db'));
  db.exec("CREATE TABLE api_tokens (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, hash TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL, last_used INTEGER, revoked_at INTEGER); INSERT INTO api_tokens (name, hash, created_at) VALUES ('legacy', 'hh', 1)");
  db.close();
  const s = new Store(dir);
  assert.deepEqual(s.listApiTokens().map((x) => [x.name, x.readOnly, x.expiresAt, x.hint, x.expired]), [['legacy', false, null, null, false]]);
  assert.deepEqual(s.useApiToken('hh', Date.now()), { id: 1, readOnly: false, userId: s.ownerId }, 'a token from before accounts acts as the owner');
  new Store(dir); // opening twice must not fail on the existing columns
});

import { request as httpRequest } from 'node:http';
const rawGet = (port: number, path: string, host: string) => new Promise<{ status: number; body: string }>((resolve, reject) => {
  const r = httpRequest({ host: '127.0.0.1', port, path, method: 'GET', headers: { host } }, (res) => { let b = ''; res.on('data', (d) => (b += d)); res.on('end', () => resolve({ status: res.statusCode!, body: b })); });
  r.on('error', reject); r.end();
});

test('DNS rebinding: a hub with no token answers 421 to a Host that is not localhost, an IP or listed', async () => {
  const h = await hub({ allowedOrigins: ['https://hub.example.com', 'tropilla.lan'] }, null);
  try {
    for (const host of ['evil.example', 'evil.example:8787', 'localhost.evil.example', 'hub.example.com.evil.example']) {
      const r = await rawGet(h.port, '/api/agents', host);
      assert.equal(r.status, 421, `Host "${host}" must be refused`);
      assert.match(r.body, /host not allowed/);
    }
    const page = await rawGet(h.port, '/', 'evil.example'); assert.equal(page.status, 421, 'the page too');
    for (const host of ['localhost', 'localhost:8787', '127.0.0.1:8787', '[::1]:8787', '192.168.1.10:8787', 'app.localhost', 'hub.example.com', 'HUB.example.com:443', 'tropilla.lan']) {
      assert.equal((await rawGet(h.port, '/api/agents', host)).status, 200, `Host "${host}" must pass`);
    }
    assert.equal((await rawGet(h.port, '/healthz', '127.0.0.1:8787')).status, 200, 'the container health check keeps working');
    assert.ok(h.store.audit.list({ limit: 50 }).some((r: { detail?: string }) => /host not allowed: evil\.example/.test(r.detail ?? '')), 'the refusal is in the audit log');
  } finally { h.close(); }
});

test('with a token set, any Host passes the allow-list (a credential is needed anyway): a proxy or tailnet name keeps working', async () => {
  const h = await hub();
  try {
    assert.equal((await rawGet(h.port, '/healthz', 'hub.tailnet.ts.net')).status, 200);
    assert.equal((await rawGet(h.port, '/api/agents', 'hub.tailnet.ts.net')).status, 401, 'still needs the credential');
  } finally { h.close(); }
});

test('TROPILLA_ALLOWED_ORIGINS adds to allowedOrigins', async () => {
  const { loadConfig } = await import('../src/core/config.ts');
  const c = loadConfig(undefined, { TROPILLA_ALLOWED_ORIGINS: 'https://a.example, b.example ,' } as NodeJS.ProcessEnv);
  assert.deepEqual(c.allowedOrigins, ['https://a.example', 'b.example']);
});
