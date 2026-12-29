// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import type { HubConfig } from '../src/core/config.ts';
import { createHub } from '../src/server/index.ts';
import { RateLimiter, limitsFromEnv, DEFAULT_LIMITS } from '../src/server/ratelimit.ts';
import { Store } from '../src/server/store.ts';
import { test } from './harness.ts';

const TOKEN = 'limits-test-fixture-value';
async function hub(extra: Partial<HubConfig> = {}) {
  const cfg: HubConfig = { host: '127.0.0.1', port: 0, dataDir: ':memory:', allowedHosts: [], agents: [{ id: 'd', type: 'demo', options: {} }], ...extra };
  const store = new Store(':memory:');
  const { server } = await createHub(cfg, { store, token: TOKEN });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const req = (method: string, path: string, o: { body?: unknown; headers?: Record<string, string>; auth?: boolean } = {}) =>
    fetch(base + path, { method, headers: { ...(o.auth === false ? {} : { authorization: `Bearer ${TOKEN}` }), ...(o.body !== undefined ? { 'content-type': 'application/json' } : {}), ...o.headers }, body: o.body === undefined ? undefined : JSON.stringify(o.body) });
  return { store, req, close: () => { server.closeAllConnections(); server.close(); } };
}

test('RateLimiter: a bucket starts full, refills with time, is per class and per client, and 0 switches a class off', () => {
  let t = 1_000_000; const l = new RateLimiter({ api: 3, login: 0, write: 2, now: () => t });
  for (let i = 0; i < 3; i++) assert.equal(l.take('api', 'a').ok, true);
  const r = l.take('api', 'a'); assert.equal(r.ok, false); assert.equal((r as { retryAfter: number }).retryAfter, 20, '3 a minute = one every 20 s');
  assert.equal(l.take('api', 'b').ok, true, 'another client has its own bucket');
  assert.equal(l.take('write', 'a').ok, true, 'another class too');
  t += 20_000; assert.equal(l.take('api', 'a').ok, true, 'one token is back after 20 s'); assert.equal(l.take('api', 'a').ok, false);
  for (let i = 0; i < 50; i++) assert.equal(l.take('login', 'a').ok, true, 'off');
  t += 10 * 60_000; for (let i = 0; i < 3; i++) assert.equal(l.take('api', 'a').ok, true, 'never refills past the cap'); assert.equal(l.take('api', 'a').ok, false);
});

test('RateLimiter: the number of tracked clients is bounded', () => {
  const l = new RateLimiter({ api: 1 });
  for (let i = 0; i < 12_000; i++) l.take('api', `10.0.${i >> 8}.${i & 255}`);
  assert.ok((l as unknown as { buckets: Map<string, unknown> }).buckets.size <= 5000);
});

test('limits come from the environment: whole numbers from 0, anything else is ignored; the defaults are generous for the page and tight for sign-ins', () => {
  assert.deepEqual(limitsFromEnv({ TROPILLA_RATE_LIMIT: '120', TROPILLA_LOGIN_RATE_LIMIT: '0', TROPILLA_WRITE_RATE_LIMIT: 'x' }), { api: 120, login: 0, write: undefined });
  assert.deepEqual(limitsFromEnv({ TROPILLA_RATE_LIMIT: '-5' }), { api: undefined, login: undefined, write: undefined });
  assert.deepEqual(DEFAULT_LIMITS, { api: 600, login: 20, write: 60 });
});

test('the hub answers 429 with Retry-After over the API limit, keeps health and the page open, and writes one folded audit row', async () => {
  const h = await hub({ rateLimits: { api: 5 } });
  try {
    for (let i = 0; i < 5; i++) assert.equal((await h.req('GET', '/api/agents')).status, 200);
    const r = await h.req('GET', '/api/agents'); assert.equal(r.status, 429);
    assert.ok(Number(r.headers.get('retry-after')) >= 1); assert.equal(((await r.json()) as { error: string }).error, 'too many requests');
    assert.equal((await h.req('GET', '/api/agents')).status, 429);
    assert.equal((await h.req('GET', '/healthz', { auth: false })).status, 200, 'health is never limited');
    assert.equal((await h.req('GET', '/', { auth: false })).status, 200, 'neither is the page');
    const rows = h.store.audit.list({ kind: 'rate_limited' });
    assert.equal(rows.length, 1); assert.equal(rows[0]!.count, 2); assert.match(rows[0]!.detail, /^api: GET \/api\/agents$/);
  } finally { h.close(); }
});

test('sign-ins are limited on their own, and starting work (runs, API tokens) has a tighter limit than reading', async () => {
  const h = await hub({ rateLimits: { login: 3, write: 2 } });
  try {
    for (let i = 0; i < 3; i++) assert.equal((await h.req('POST', '/api/login', { body: { token: TOKEN }, auth: false })).status, 200);
    assert.equal((await h.req('POST', '/api/login', { body: { token: TOKEN }, auth: false })).status, 429, 'even a correct token once the sign-in budget is spent');
    assert.equal((await h.req('POST', '/api/tokens', { body: { name: 'a' } })).status, 201); assert.equal((await h.req('POST', '/api/tokens', { body: { name: 'b' } })).status, 201);
    assert.equal((await h.req('POST', '/api/tokens', { body: { name: 'c' } })).status, 429);
    assert.equal((await h.req('GET', '/api/agents')).status, 200, 'reading is not affected');
  } finally { h.close(); }
});

test('the environment overrides the config for the limits', async () => {
  process.env.TROPILLA_RATE_LIMIT = '2';
  const h = await hub({ rateLimits: { api: 1000 } });
  try {
    assert.equal((await h.req('GET', '/api/agents')).status, 200); assert.equal((await h.req('GET', '/api/agents')).status, 200); assert.equal((await h.req('GET', '/api/agents')).status, 429);
  } finally { delete process.env.TROPILLA_RATE_LIMIT; h.close(); }
});

test('docs/AUTH.md checklist: every route except the page, health, version and the session endpoints answers 401 without credentials, for every method (the provider sign-in routes too, when no provider is configured)', async () => {
  const h = await hub({ rateLimits: { api: 0 } });
  try {
    const routes = ['/api/activity', '/api/agents', '/api/audit', '/api/auto/moves', '/api/auto/titles', '/api/connectors', '/api/manage/proposals', '/api/manage/suggest-project', '/api/manage/suggest-title', '/api/manage/test',
      '/api/overview', '/api/projects', '/api/runs', '/api/search', '/api/settings', '/api/stats', '/api/stats/settings', '/api/threads', '/api/tokens', '/api/update', '/api/agents/d/prefs', '/api/agents/d/secrets', '/api/agents/d/secrets/apiKey',
      '/api/auto/moves/1/undo', '/api/auto/titles/1/undo', '/api/connectors/d/check', '/api/manage/jobs', '/api/manage/jobs/x', '/api/manage/jobs/x/cancel', '/api/manage/proposals/x/accept', '/api/projects/x', '/api/threads/x', '/api/threads/x/events',
      '/api/threads/x/cancel', '/api/threads/x/nudge', '/api/threads/x/reset', '/api/threads/x/state', '/api/threads/x/stats', '/api/threads/x/sync', '/api/tokens/1', '/api/users', '/api/users/x', '/api/users/x/invite', '/api/users/x/identities', '/api/auth/signup', '/api/auth/oidc/start', '/api/auth/oidc/callback', '/api/anything-new'];
    for (const p of routes) for (const m of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']) {
      const r = await h.req(m, p, { auth: false, ...(m === 'GET' ? {} : { body: {} }) }); assert.equal(r.status, 401, `${m} ${p} answered ${r.status} without credentials`);
    }
    for (const p of ['/healthz', '/api/health', '/api/version', '/api/session', '/']) assert.equal((await h.req('GET', p, { auth: false })).status, 200, `${p} is public`);
  } finally { h.close(); }
});

test('docs/AUTH.md checklist: no CORS headers are ever sent, a foreign Origin cannot change state through the cookie, and an oversized body is refused with 413', async () => {
  const h = await hub({ rateLimits: { api: 0 }, maxBodyBytes: 2000 });
  try {
    const r = await h.req('GET', '/api/agents', { headers: { origin: 'https://evil.example' } });
    assert.equal(r.headers.get('access-control-allow-origin'), null); assert.equal(r.headers.get('access-control-allow-credentials'), null);
    const pre = await h.req('OPTIONS', '/api/agents', { auth: false, headers: { origin: 'https://evil.example', 'access-control-request-method': 'POST' } });
    assert.equal(pre.headers.get('access-control-allow-origin'), null);
    const login = await h.req('POST', '/api/login', { body: { token: TOKEN }, auth: false }); const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0]!;
    const cross = await h.req('POST', '/api/projects', { auth: false, headers: { cookie, origin: 'https://evil.example' }, body: { name: 'x' } }); assert.equal(cross.status, 403);
    assert.equal((await h.req('POST', '/api/projects', { body: { name: 'y'.repeat(5000) } })).status, 413);
  } finally { h.close(); }
});
