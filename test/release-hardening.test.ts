// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHub } from '../src/server/index.ts';
import { Store } from '../src/server/store.ts';
import { Audit } from '../src/server/audit.ts';
import { Auth } from '../src/server/auth.ts';
import { guardedFetch } from '../src/core/netguard.ts';
import { loadConfig, type HubConfig } from '../src/core/config.ts';
import { underBaseUrl } from '../src/runner/server.ts';
import { DatabaseSync } from 'node:sqlite';
import { test } from './harness.ts';

const listen = async (h: (req: IncomingMessage, res: ServerResponse) => void) => {
  const server = createServer(h);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, close: () => { server.closeAllConnections(); server.close(); } };
};
const hub = async (extra: Partial<HubConfig> = {}, store = new Store(':memory:')) => {
  const cfg: HubConfig = { host: '127.0.0.1', port: 0, dataDir: ':memory:', allowedHosts: [], agents: [{ id: 'demo', name: 'Demo', type: 'demo', options: {} }], ...extra };
  const { server } = await createHub(cfg, { store });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { base: `http://127.0.0.1:${(server.address() as { port: number }).port}`, store, close: () => { server.closeAllConnections(); server.close(); } };
};
const withToken = async (token: string, fn: () => Promise<void>) => {
  process.env.TROPILLA_HARDENING_TOKEN = token;
  try { await fn(); } finally { delete process.env.TROPILLA_HARDENING_TOKEN; }
};
const JSON_TYPE = { 'content-type': 'application/json' };

test('a hub without a token refuses state changes from other web pages and bodies that do not say they are JSON', async () => {
  const h = await hub();
  try {
    const post = (headers: Record<string, string>, body = JSON.stringify({ agentId: 'demo', message: 'hi' })) => fetch(`${h.base}/api/runs`, { method: 'POST', headers, body });
    assert.equal((await post({ ...JSON_TYPE, origin: 'https://evil.example' })).status, 403);
    assert.equal((await post({ ...JSON_TYPE, 'sec-fetch-site': 'cross-site' })).status, 403);
    assert.equal((await post({ ...JSON_TYPE, 'sec-fetch-site': 'same-site' })).status, 403);
    assert.equal((await post({ 'content-type': 'text/plain' })).status, 415);
    assert.equal((await post({ ...JSON_TYPE, origin: h.base })).status, 202, 'the page itself');
    assert.equal((await post(JSON_TYPE)).status, 202, 'a script');
    assert.equal((await fetch(`${h.base}/api/stats`, { method: 'DELETE' })).status, 200, 'no body, no content type needed');
    assert.equal((await fetch(`${h.base}/api/agents`, { headers: { origin: 'https://evil.example' } })).status, 200, 'reads are protected by the browser (no CORS header)');
  } finally { h.close(); }
});

test('the Wrangler key: only listed variable names, and the stored key never follows the address to another server', async () => {
  const seen: (string | undefined)[] = [];
  const handler = (req: IncomingMessage, res: ServerResponse) => { seen.push(req.headers.authorization); res.writeHead(200, JSON_TYPE); res.end(JSON.stringify({ model: 'm', choices: [{ message: { content: 'ok' } }] })); };
  const mine = await listen(handler), other = await listen(handler);
  process.env.HARDENING_PRIVATE = 'must-not-leave';
  const h = await hub();
  try {
    const call = async (method: string, path: string, body: unknown) => { const r = await fetch(h.base + path, { method, headers: JSON_TYPE, body: JSON.stringify(body) }); return { status: r.status, json: (await r.json()) as any }; };
    const m = { enabled: true, baseUrl: mine.url, model: 'm' };
    assert.equal((await call('POST', '/api/manage/test', { manager: { ...m, apiKeyEnv: 'HARDENING_PRIVATE' } })).status, 400);
    assert.equal((await call('PUT', '/api/settings', { manager: { ...m, apiKeyEnv: 'HARDENING_PRIVATE' } })).status, 400);
    assert.equal((await call('PUT', '/api/settings', { manager: { ...m, apiKey: 'stored-value-1' } })).status, 200);
    await call('POST', '/api/manage/test', { manager: m });
    assert.equal(seen.at(-1), 'Bearer stored-value-1', 'the server the key was saved for');
    await call('POST', '/api/manage/test', { manager: { ...m, baseUrl: other.url } });
    assert.equal(seen.at(-1), undefined, 'another server gets no stored key');
    const moved = await call('PUT', '/api/settings', { manager: { ...m, baseUrl: other.url } });
    assert.equal(moved.status, 400); assert.match(moved.json.error, /address changed/);
    assert.equal((await call('PUT', '/api/settings', { manager: { ...m, baseUrl: other.url, apiKey: 'stored-value-2' } })).status, 200);
    h.store.setSetting('manager', JSON.stringify({ ...m, baseUrl: other.url, apiKeyEnv: 'HARDENING_PRIVATE' }));
    const view = (await (await fetch(`${h.base}/api/settings`)).json()) as any;
    assert.equal(view.manager.apiKeyEnv, '', 'a saved name that is not listed is not read');
    assert.ok(!seen.includes('Bearer must-not-leave'));
  } finally { h.close(); mine.close(); other.close(); delete process.env.HARDENING_PRIVATE; }
});

test('an API token cannot change settings, credentials or run a connection test', async () => {
  await withToken('a-long-enough-token-1', async () => {
    const h = await hub({ tokenEnv: 'TROPILLA_HARDENING_TOKEN' });
    try {
      const master = { ...JSON_TYPE, authorization: 'Bearer a-long-enough-token-1' };
      const made = (await (await fetch(`${h.base}/api/tokens`, { method: 'POST', headers: master, body: JSON.stringify({ name: 'script' }) })).json()) as { token: string };
      const api = { ...JSON_TYPE, authorization: `Bearer ${made.token}` };
      for (const [method, path] of [['PUT', '/api/settings'], ['POST', '/api/manage/test'], ['PUT', '/api/update'], ['PUT', '/api/stats/settings'], ['PUT', '/api/agents/demo/settings'], ['PUT', '/api/agents/demo/secrets/apiKey'], ['DELETE', '/api/agents/demo/secrets/apiKey']] as const) {
        assert.equal((await fetch(h.base + path, { method, headers: api, body: '{}' })).status, 403, `${method} ${path}`);
      }
      assert.equal((await fetch(`${h.base}/api/settings`, { headers: api })).status, 200, 'reading is still allowed');
      assert.equal((await fetch(`${h.base}/api/runs`, { method: 'POST', headers: api, body: JSON.stringify({ agentId: 'demo', message: 'hi' }) })).status, 202, 'chatting is still allowed');
    } finally { h.close(); }
  });
});

test('changing the access token signs sessions out and revokes API tokens; the same token keeps them', () => {
  const store = new Store(':memory:');
  const req = { socket: { remoteAddress: '203.0.113.5' }, headers: {} } as never;
  const first = new Auth({ token: 'first-token-long-enough', store });
  const login = first.login(req, 'first-token-long-enough'); assert.ok(login.ok);
  const api = first.newApiToken('script');
  const cookie = (login as { cookie: string }).cookie.split(';')[0]!;
  const withCookie = { socket: { remoteAddress: '203.0.113.5' }, headers: { cookie } } as never;
  const withApi = { socket: { remoteAddress: '203.0.113.5' }, headers: { authorization: `Bearer ${api.token}` } } as never;
  const same = new Auth({ token: 'first-token-long-enough', store });
  assert.ok(same.check(withCookie).ok && same.check(withApi).ok, 'a restart changes nothing');
  const rotated = new Auth({ token: 'second-token-long-enough', store });
  assert.equal(rotated.check(withCookie).ok, false);
  assert.equal(rotated.check(withApi).ok, false);
  assert.ok(!String(store.getSetting('tokenFingerprint')).includes('second-token'), 'a salted hash is kept, not the token');
});

test('a short access token is warned about', () => {
  const warnings: string[] = []; const real = console.warn; console.warn = (m: unknown) => { warnings.push(String(m)); };
  try { new Auth({ token: 'short', store: new Store(':memory:') }); } finally { console.warn = real; }
  assert.ok(warnings.some((w) => /shorter than 16/.test(w)));
});

test('the failure map and the audit log have a ceiling', () => {
  const a = new Auth({ token: 'a-long-enough-token-2', store: new Store(':memory:') });
  for (let i = 0; i < 6000; i++) a.recordFail(`198.51.${i >> 8}.${i & 255}`);
  assert.equal(a.failureKeys, 5000);
  const audit = new Audit(new DatabaseSync(':memory:'), 1000);
  audit.record('login_ok', { ip: 'keep' });
  for (let i = 0; i < 2000; i++) audit.record('auth_failed', { ip: `ip-${i}` });
  assert.ok(audit.count() <= 1500, String(audit.count()));
  assert.equal(audit.list({ kind: 'login_ok' }).length, 1, 'failure rows go first');
});

test('trusted proxies come from the config and TROPILLA_TRUSTED_PROXIES', () => {
  assert.deepEqual(loadConfig(undefined, { TROPILLA_TRUSTED_PROXIES: '10.0.0.2, 172.18.0.0/16' }).trustedProxies, ['10.0.0.2', '172.18.0.0/16']);
});

test('a redirect to another server does not take credentials or a body with it', async () => {
  const got: Record<string, unknown>[] = [];
  const target = await listen((req, res) => { got.push(req.headers); res.end('there'); });
  const source = await listen((req, res) => { res.writeHead(req.url === '/307' ? 307 : 302, { location: `${target.url}/x` }); res.end(); });
  const policy = { allowPrivate: true, allowedHosts: [] };
  try {
    await assert.rejects(guardedFetch(`${source.url}/302`, { headers: { authorization: 'Bearer k' } }, { policy }), /another server/);
    await assert.rejects(guardedFetch(`${source.url}/302`, { headers: { 'x-api-key': 'k' } }, { policy }), /another server/);
    await assert.rejects(guardedFetch(`${source.url}/307`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"k":1}' }, { policy }), /another server/);
    assert.equal(got.length, 0, 'nothing reached the other server');
    assert.equal(await (await guardedFetch(`${source.url}/302`, { headers: { accept: 'application/json' } }, { policy })).text(), 'there', 'a plain download still follows');
  } finally { source.close(); target.close(); }
});

test('the runner allow-list compares server and path, not a string prefix', () => {
  const allowed = 'http://litellm:4000';
  assert.ok(underBaseUrl('http://litellm:4000', allowed) && underBaseUrl('http://litellm:4000/v1', allowed));
  assert.equal(underBaseUrl('http://litellm:4000.evil.example/v1', allowed), false);
  assert.equal(underBaseUrl('http://litellm:40001/v1', allowed), false);
  assert.equal(underBaseUrl('http://user:pw@litellm:4000/v1', allowed), false);
  assert.ok(underBaseUrl('http://gw.local/api/v1', 'http://gw.local/api'));
  assert.equal(underBaseUrl('http://gw.local/apix', 'http://gw.local/api'), false);
  assert.equal(underBaseUrl('http://gw.local/api/../admin', 'http://gw.local/api'), false);
});

test('the database is readable by its owner only', { skip: process.platform === 'win32' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'tropilla-perm-'));
  try {
    new Store(join(dir, 'data'));
    assert.equal(statSync(join(dir, 'data')).mode & 0o777, 0o700);
    assert.equal(statSync(join(dir, 'data', 'hub.db')).mode & 0o777, 0o600);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('forge CI: secrets reach only the step that publishes the images, and that one only on a push to main that asks for it (card 31)', async () => {
  const { readFileSync } = await import('node:fs');
  const steps = readFileSync(new URL('../.forgejo/workflows/ci.yml', import.meta.url), 'utf8').split(/^ {6}- name: /m).slice(1);
  const withSecrets = steps.filter((s) => s.includes('secrets.') || /docker (push|login)/.test(s));
  assert.equal(withSecrets.length, 1);
  assert.match(withSecrets[0]!, /\n {8}if: github\.event_name == 'push' && github\.ref == 'refs\/heads\/main' && vars\.PUBLISH_FORGE_PACKAGE == 'true'\n/);
  assert.match(withSecrets[0]!, /for name in tropilla tropilla-runner; do/, 'both images');
});
