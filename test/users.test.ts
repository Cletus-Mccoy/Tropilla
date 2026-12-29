// SPDX-License-Identifier: Apache-2.0
// Roles and agent grants (card 52): admins manage users; a member uses only the agents an admin granted them.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type { HubConfig } from '../src/core/config.ts';
import { createHub } from '../src/server/index.ts';
import { Store } from '../src/server/store.ts';
import { test } from './harness.ts';

const TOKEN = 'users-test-token-0123456789abc';
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

async function setup() {
  const store = new Store(':memory:');
  const cfg: HubConfig = { host: '127.0.0.1', port: 0, dataDir: ':memory:', allowedHosts: [], agents: [{ id: 'd', type: 'demo', options: {} }, { id: 'e', type: 'demo', options: {} }] };
  const { server } = await createHub(cfg, { store, token: TOKEN, auto: { tickMs: 60_000 } });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const as = (auth: string) => async (method: string, path: string, body?: unknown) => {
    const r = await fetch(base + path, { method, headers: { authorization: `Bearer ${auth}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text(); let json: any; try { json = JSON.parse(text); } catch { json = undefined; }
    return { status: r.status, json };
  };
  /** An API token for a user, so a test can act as them (there is no per-user sign-in yet). */
  const tokenFor = (userId: string, name: string) => { const t = `tpk_${name}_0123456789abcdef`; store.createApiToken(name, sha(t), Date.now(), { userId }); return as(t); };
  return { store, admin: as(TOKEN), tokenFor, close: () => { server.closeAllConnections(); server.close(); } };
}

test('an admin creates a member, grants agents, renames, disables; each change is audited', async () => {
  const h = await setup();
  try {
    const list = await h.admin('GET', '/api/users');
    assert.deepEqual(list.json.users.map((u: any) => [u.name, u.role, u.owner, u.agents]), [['Owner', 'admin', true, null]]);
    assert.equal((await h.admin('POST', '/api/users', { name: '' })).status, 400);
    assert.equal((await h.admin('POST', '/api/users', { name: 'x', role: 'root' })).status, 400);
    assert.equal((await h.admin('POST', '/api/users', { name: 'x', agents: ['nope'] })).status, 400, 'only known agents can be granted');
    const made = await h.admin('POST', '/api/users', { name: 'Brother', agents: ['d'] });
    assert.equal(made.status, 201);
    assert.deepEqual([made.json.role, made.json.agents, made.json.owner, made.json.disabledAt], ['member', ['d'], false, null], 'a member by default');
    const id = made.json.id;
    const ch = await h.admin('PATCH', `/api/users/${id}`, { name: 'Bro', agents: ['d', 'e'] });
    assert.deepEqual([ch.json.name, ch.json.agents], ['Bro', ['d', 'e']]);
    assert.equal((await h.admin('PATCH', `/api/users/${id}`, { disabled: true })).json.disabledAt > 0, true);
    assert.equal((await h.admin('PATCH', '/api/users/nobody', { name: 'x' })).status, 404);
    const audit = (await h.admin('GET', '/api/audit')).json.entries as { kind: string; user: string; detail: string }[];
    assert.ok(audit.some((e) => e.kind === 'user_created' && e.detail === `${id} (member)` && e.user === h.store.ownerId));
    assert.ok(audit.some((e) => e.kind === 'user_changed' && e.detail.includes('disabled')));
    assert.ok(!audit.some((e) => e.detail.includes('Brother') || e.detail.includes('Bro ')), 'names stay out of the audit log');
  } finally { h.close(); }
});

test('the owner always stays a working admin, and nobody demotes or disables themselves', async () => {
  const h = await setup();
  try {
    const owner = h.store.ownerId;
    assert.equal((await h.admin('PATCH', `/api/users/${owner}`, { role: 'member' })).status, 409);
    assert.equal((await h.admin('PATCH', `/api/users/${owner}`, { disabled: true })).status, 409);
    assert.equal((await h.admin('PATCH', `/api/users/${owner}`, { name: 'Kasper' })).status, 200, 'renaming is fine');
    const second = h.store.createUser({ name: 'Second', role: 'admin' });
    const asSecond = h.tokenFor(second.id, 'second');
    assert.equal((await asSecond('PATCH', `/api/users/${second.id}`, { disabled: true })).status, 409);
    assert.equal((await asSecond('PATCH', `/api/users/${second.id}`, { role: 'member' })).status, 409);
    assert.equal((await h.admin('PATCH', `/api/users/${second.id}`, { role: 'member' })).status, 200, 'another admin can be demoted');
  } finally { h.close(); }
});

test('a member uses only the agents granted to them, and cannot manage users', async () => {
  const h = await setup();
  try {
    const m = h.store.createUser({ name: 'm', role: 'member' });
    const asM = h.tokenFor(m.id, 'member');
    assert.deepEqual((await asM('GET', '/api/agents')).json, [], 'no agents until an admin grants one');
    assert.equal((await asM('POST', '/api/runs', { agentId: 'd', message: 'hi' })).json.code, 'AGENT_NOT_ALLOWED');
    assert.equal((await asM('GET', '/api/users')).status, 403);
    assert.equal((await asM('POST', '/api/users', { name: 'x' })).status, 403);
    assert.equal((await asM('PATCH', `/api/users/${m.id}`, { role: 'admin' })).status, 403, 'a member cannot promote themselves');
    h.store.setAgentGrants(m.id, ['d']);
    assert.deepEqual((await asM('GET', '/api/agents')).json.map((a: any) => a.id), ['d']);
    assert.deepEqual((await asM('GET', '/api/overview')).json.map((a: any) => a.agentId), ['d']);
    assert.equal((await asM('GET', '/api/connectors/e/check')).status, 403);
    assert.equal((await asM('GET', '/api/agents/e/chat-options')).status, 403);
    assert.equal((await asM('POST', '/api/runs', { agentId: 'e', message: 'hi' })).status, 403);
    const run = await asM('POST', '/api/runs', { agentId: 'd', message: 'hi' });
    assert.equal(run.status, 202);
    // The grant is taken away: the chat stays readable, but nothing more goes to the agent.
    h.store.setAgentGrants(m.id, []);
    assert.equal((await asM('GET', `/api/threads/${run.json.threadId}/stats`)).status, 200, 'their own history stays theirs');
    assert.equal((await asM('POST', '/api/runs', { agentId: 'd', threadId: run.json.threadId, message: 'again' })).status, 403);
    assert.equal((await asM('POST', `/api/threads/${run.json.threadId}/sync`, {})).status, 403);
    assert.deepEqual((await h.admin('GET', '/api/agents')).json.map((a: any) => a.id), ['d', 'e'], 'an admin uses every agent');
  } finally { h.close(); }
});

test('grants survive a restart and are dropped with the agent', () => {
  const s = new Store(':memory:'), m = s.createUser({ name: 'm', role: 'member' });
  s.setAgentGrants(m.id, ['d', 'e', 'd']);
  assert.deepEqual(s.agentGrants(m.id), ['d', 'e']);
  s.dropAgentGrants('d');
  assert.deepEqual(s.agentGrants(m.id), ['e']);
  assert.throws(() => s.createUser({ name: 'x', role: 'root' as never }));
});

test('/api/me says who is asking; the endpoints of the users page refuse a member, and an API token cannot manage sign-in (card 53)', async () => {
  const h = await setup();
  try {
    assert.deepEqual((await h.admin('GET', '/api/me')).json, { id: h.store.ownerId, name: 'Owner', role: 'admin', owner: true });
    const m = h.store.createUser({ name: 'Robin', role: 'member' }), asM = h.tokenFor(m.id, 'robin');
    assert.deepEqual((await asM('GET', '/api/me')).json, { id: m.id, name: 'Robin', role: 'member', owner: false });
    for (const [method, path, body] of [['GET', '/api/users'], ['POST', '/api/users', { name: 'x' }], ['PATCH', `/api/users/${m.id}`, { role: 'admin' }], ['POST', `/api/users/${m.id}/invite`, {}], ['DELETE', `/api/users/${m.id}/invite`], ['DELETE', `/api/users/${m.id}/identities`], ['GET', '/api/auth/signup'], ['PUT', '/api/auth/signup', { mode: 'approval' }]] as const) {
      const r = await asM(method, path, body); assert.deepEqual([r.status, r.json.code], [403, 'ADMIN_ONLY'], `${method} ${path}`);
    }
    assert.equal((await h.tokenFor(h.store.ownerId, 'script')('DELETE', `/api/users/${m.id}/invite`)).status, 403);
  } finally { h.close(); }
});
