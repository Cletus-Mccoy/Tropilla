// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import type { HubConfig } from '../src/core/config.ts';
import { Audit, auditRetentionDays } from '../src/server/audit.ts';
import { createHub } from '../src/server/index.ts';
import { Store } from '../src/server/store.ts';
import { test } from './harness.ts';

const TOKEN = 'audit-test-fixture-value';
const SECRET_VALUE = 'sk-must-never-be-logged-0123456789';
async function hub() {
  const cfg: HubConfig = { host: '127.0.0.1', port: 0, dataDir: ':memory:', allowedHosts: [], agents: [{ id: 'd', type: 'openai-compat', options: { baseUrl: 'http://127.0.0.1:9/v1', model: 'm' } }] };
  const store = new Store(':memory:');
  const { server } = await createHub(cfg, { store, token: TOKEN });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const bearer = { authorization: `Bearer ${TOKEN}` };
  const req = (method: string, path: string, body?: unknown, headers: Record<string, string> = bearer) =>
    fetch(base + path, { method, headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  const audit = async (q = '') => (await (await req('GET', '/api/audit' + q)).json()) as { entries: { kind: string; actor: string; ip: string; detail: string; count: number; id: number }[]; total: number; retentionDays: number };
  return { store, req, audit, close: () => { server.closeAllConnections(); server.close(); } };
}

test('Audit: record, list newest first, filter by group and kind, page with before, and only short single-line facts are kept', () => {
  const a = new Audit(new DatabaseSync(':memory:'));
  a.record('login_ok', { actor: 'token', ip: '10.0.0.1' }, 1000);
  a.record('token_created', { actor: 'session', ip: '10.0.0.1', detail: 'ci\nbackup' + 'x'.repeat(400) }, 2000);
  a.record('secret_set', { actor: 'session', detail: 'd apiKey' }, 3000);
  const all = a.list();
  assert.deepEqual(all.map((e) => e.kind), ['secret_set', 'token_created', 'login_ok']);
  assert.ok(!all[1]!.detail.includes('\n') && all[1]!.detail.length <= 160);
  assert.deepEqual(a.list({ group: 'tokens' }).map((e) => e.kind), ['token_created']);
  assert.deepEqual(a.list({ kind: 'login_ok' }).map((e) => e.kind), ['login_ok']);
  assert.deepEqual(a.list({ group: 'nonsense' }).length, 3, 'an unknown group is ignored by the store (the API rejects it)');
  assert.deepEqual(a.list({ before: all[0]!.id, limit: 1 }).map((e) => e.kind), ['token_created']);
  assert.equal(a.count(), 3);
});

test('Audit: repeated failures from one client fold into one row with a count; a different client or a later minute is a new row', () => {
  const a = new Audit(new DatabaseSync(':memory:'));
  for (let i = 0; i < 5; i++) a.record('login_failed', { ip: '1.2.3.4' }, 10_000 + i * 1000);
  a.record('login_failed', { ip: '5.6.7.8' }, 16_000);
  a.record('login_failed', { ip: '1.2.3.4' }, 10_000 + 5 * 60_000);
  const rows = a.list();
  assert.equal(rows.length, 3);
  assert.equal(rows.find((r) => r.ip === '1.2.3.4' && r.count === 5) !== undefined, true);
  a.record('login_ok', { ip: '1.2.3.4' }, 20_000); a.record('login_ok', { ip: '1.2.3.4' }, 21_000);
  assert.equal(a.list({ kind: 'login_ok' }).length, 2, 'successes are never folded');
});

test('Audit: prune removes only rows older than the retention; the retention comes from TROPILLA_AUDIT_DAYS within 30 to 3650', () => {
  const a = new Audit(new DatabaseSync(':memory:')), now = Date.UTC(2026, 10, 10);
  a.record('login_ok', {}, now - 400 * 86_400_000); a.record('login_ok', {}, now - 10 * 86_400_000);
  assert.equal(a.prune(365, now), 1); assert.equal(a.count(), 1);
  assert.equal(auditRetentionDays({}), 365); assert.equal(auditRetentionDays({ TROPILLA_AUDIT_DAYS: '90' }), 90);
  assert.equal(auditRetentionDays({ TROPILLA_AUDIT_DAYS: '5' }), 365); assert.equal(auditRetentionDays({ TROPILLA_AUDIT_DAYS: 'x' }), 365);
});

test('the hub records logins, failed attempts, token create and revoke, secret changes, settings and a stats clear, and never a value', async () => {
  const h = await hub();
  try {
    const login = (given: string) => h.req('POST', '/api/login', { token: given }, {});
    assert.equal((await login('wrong')).status, 401); assert.equal((await login('wrong')).status, 401);
    assert.equal((await login(TOKEN)).status, 200);
    assert.equal((await h.req('GET', '/api/agents', undefined, { authorization: 'Bearer nope' })).status, 401);
    const made = await (await h.req('POST', '/api/tokens', { name: 'ci script', expiresInDays: 30, readOnly: true })).json() as { id: number; token: string };
    assert.equal((await h.req('DELETE', `/api/tokens/${made.id}`)).status, 200);
    assert.equal((await h.req('PUT', '/api/agents/d/secrets/apiKey', { value: SECRET_VALUE })).status, 200);
    assert.equal((await h.req('DELETE', '/api/agents/d/secrets/apiKey')).status, 200);
    assert.equal((await h.req('PUT', '/api/settings', { manager: { baseUrl: 'http://127.0.0.1:9/v1', model: 'm', apiKey: SECRET_VALUE } })).status, 200);
    assert.equal((await h.req('PUT', '/api/stats/settings', { retentionDays: 30 })).status, 200);
    assert.equal((await h.req('DELETE', '/api/stats')).status, 200);
    assert.equal((await h.req('PUT', '/api/agents/d/prefs', { color: '#336699' })).status, 200);

    const j = await h.audit();
    const kinds = j.entries.map((e) => e.kind);
    for (const k of ['login_failed', 'login_ok', 'auth_failed', 'token_created', 'token_revoked', 'secret_set', 'secret_cleared', 'settings_changed', 'stats_retention_changed', 'stats_cleared', 'agent_prefs_changed']) assert.ok(kinds.includes(k), `missing ${k}: ${kinds.join(',')}`);
    assert.equal(j.entries.find((e) => e.kind === 'login_failed')!.count, 2, 'two failures from one client are one row');
    assert.equal(j.entries.find((e) => e.kind === 'token_created')!.detail, 'ci script, read-only, 30 days');
    assert.equal(j.entries.find((e) => e.kind === 'secret_set' && e.detail.startsWith('d '))!.detail, 'd apiKey');
    assert.equal(j.entries.find((e) => e.kind === 'token_created')!.actor, 'token');
    assert.equal(j.retentionDays, 365);
    const text = JSON.stringify(j);
    assert.ok(!text.includes(SECRET_VALUE) && !text.includes(made.token) && !text.includes(TOKEN), 'no secret, token or key value is ever in the log');
    assert.deepEqual((await h.audit('?group=tokens')).entries.map((e) => e.kind).sort(), ['token_created', 'token_revoked']);
    assert.equal((await h.req('GET', '/api/audit?group=bogus')).status, 400);
    assert.equal((await h.req('GET', '/api/audit', undefined, {})).status, 401, 'the log needs a login');
  } finally { h.close(); }
});

test('the audit log survives Clear stats and an API token cannot read it', async () => {
  const h = await hub();
  try {
    const made = await (await h.req('POST', '/api/tokens', { name: 'reader' })).json() as { token: string };
    await h.req('DELETE', '/api/stats');
    assert.ok((await h.audit()).entries.some((e) => e.kind === 'token_created'), 'still there after clearing the usage numbers');
    assert.equal((await h.req('GET', '/api/audit', undefined, { authorization: `Bearer ${made.token}` })).status, 403);
  } finally { h.close(); }
});
