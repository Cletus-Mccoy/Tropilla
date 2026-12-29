// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { loadConfig, resolveToken } from '../src/core/config.ts';
import { createHub } from '../src/server/index.ts';
import { Store } from '../src/server/store.ts';
import { test } from './harness.ts';

test('the access token resolves from any supported name; the legacy AGENT_HUB_TOKEN wins, a named-but-unset variable falls back', () => {
  assert.equal(resolveToken(undefined, {}), undefined);
  assert.equal(resolveToken(undefined, { AGENT_HUB_TOKEN: 'legacy' }), 'legacy');
  assert.equal(resolveToken('TROPILLA_TOKEN', { AGENT_HUB_TOKEN: 'legacy' }), 'legacy', 'the config names a variable the environment does not have');
  assert.equal(resolveToken('MY_TOKEN', { MY_TOKEN: 'mine', AGENT_HUB_TOKEN: 'legacy' }), 'mine', 'an explicitly named variable that is set is used');
  assert.equal(resolveToken(undefined, { REMUDA_TOKEN: 'old' }), 'old');
  assert.equal(resolveToken(undefined, { AGENT_HUB_TOKEN: 'a', TROPILLA_TOKEN: 'b' }), 'a');
  assert.equal(loadConfig(undefined, { AGENT_HUB_TOKEN: 'x' }).tokenEnv, 'AGENT_HUB_TOKEN');
});

for (const tokenEnv of [undefined, 'TROPILLA_TOKEN']) {
  test(`legacy env name only (config tokenEnv ${tokenEnv ?? 'unset'}): the hub requires login and API tokens can be created, listed and revoked`, async () => {
    const saved = { ...process.env }; for (const k of ['TROPILLA_TOKEN', 'REMUDA_TOKEN', 'AGENT_HUB_TOKEN']) delete process.env[k];
    process.env.AGENT_HUB_TOKEN = 'legacy-secret-token-1';
    const { server } = await createHub({ host: '127.0.0.1', port: 0, dataDir: ':memory:', allowedHosts: [], updateCheck: false, ...(tokenEnv ? { tokenEnv } : {}), agents: [{ id: 'demo', type: 'demo', options: {} }] }, { store: new Store(':memory:') });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const call = async (method: string, path: string, body?: unknown, bearer = 'legacy-secret-token-1') => {
      const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: r.status, json: (await r.json().catch(() => ({}))) as any };
    };
    try {
      assert.equal((await call('GET', '/api/session', undefined, '')).json.required, true, 'the Security tab sees an access token');
      assert.equal((await call('GET', '/api/agents', undefined, '')).status, 401, 'login is required');
      assert.equal((await call('GET', '/api/agents')).status, 200);
      const made = await call('POST', '/api/tokens', { name: 'script', expiresInDays: 30 }); assert.equal(made.status, 201, JSON.stringify(made.json));
      const listed = await call('GET', '/api/tokens'); assert.equal(listed.json.tokens.length, 1);
      assert.equal((await call('GET', '/api/agents', undefined, made.json.token)).status, 200, 'the new API token works');
      assert.equal((await call('DELETE', `/api/tokens/${made.json.id}`)).status, 200);
      assert.equal((await call('GET', '/api/agents', undefined, made.json.token)).status, 401, 'and stops working once revoked');
      assert.equal((await call('GET', '/api/tokens')).json.tokens.length, 0);
    } finally { server.closeAllConnections(); server.close(); for (const k of ['TROPILLA_TOKEN', 'REMUDA_TOKEN', 'AGENT_HUB_TOKEN']) delete process.env[k]; Object.assign(process.env, saved); }
  });
}

test('the Security tab says plainly when API tokens are unavailable, and its cards share the tab gap', () => {
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  assert.match(html, /API tokens are only available when the hub has an access token \(TROPILLA_TOKEN\)\./);
  assert.match(html, /#secOn \{ display:contents; \}/, 'the wrapper must not swallow the tab gap');
});
