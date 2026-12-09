// SPDX-License-Identifier: Apache-2.0
// Card 28 (docs/AGENT-LIFECYCLE-DESIGN.md): agents switched on and off at runtime, lazy connector loading, failure isolation.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { builtinConnectors } from '../src/connectors/index.ts';
import { builtinLoaders } from '../src/connectors/loaders.ts';
import { loadConfig, type HubConfig } from '../src/core/config.ts';
import type { AgentConfig, Connector, ConnectorFactory, RunInput } from '../src/core/connector.ts';
import type { HubEventBody } from '../src/core/events.ts';
import { createHub } from '../src/server/index.ts';
import { Store } from '../src/server/store.ts';

/** A connector that answers once, or (slow) waits until its run is aborted. Counts builds and closes. */
function probe(o: { slow?: boolean } = {}) {
  const n = { loads: 0, builds: 0, closes: 0 };
  const factory: ConnectorFactory = (_a: AgentConfig): Connector => {
    n.builds++;
    return {
      async *run(input: RunInput): AsyncGenerator<HubEventBody> {
        if (o.slow) await new Promise<void>((_r, rej) => input.signal.addEventListener('abort', () => rej(new Error('aborted')), { once: true }));
        yield { type: 'TEXT_MESSAGE_START', messageId: 'm', role: 'assistant' } as HubEventBody;
        yield { type: 'TEXT_MESSAGE_CONTENT', messageId: 'm', delta: 'hi' } as HubEventBody;
        yield { type: 'TEXT_MESSAGE_END', messageId: 'm' } as HubEventBody;
      },
      close: () => { n.closes++; },
    };
  };
  return { n, load: async () => { n.loads++; return factory; } };
}

async function hub(agents: HubConfig['agents'], loaders: Record<string, () => Promise<ConnectorFactory>>) {
  const store = new Store(':memory:');
  const { server } = await createHub({ host: '127.0.0.1', port: 0, dataDir: ':memory:', allowedHosts: [], agents } as HubConfig, { store, loaders, updateDelayMs: 3_600_000 });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const call = async (method: string, path: string, body?: unknown) => {
    const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: r.status, j: await r.json().catch(() => ({})) as any };
  };
  const agent = async (id: string) => (await call('GET', '/api/agents')).j.find((a: any) => a.id === id);
  const done = async (threadId: string) => { for (let i = 0; i < 100; i++) { const ev = store.events(threadId) as { type: string }[]; const last = ev.filter((e) => /^RUN_(FINISHED|ERROR)$/.test(e.type)).pop(); if (last) return last.type; await new Promise((r) => setTimeout(r, 20)); } return 'open'; };
  return { store, server, call, agent, done, close: () => { server.closeAllConnections(); server.close(); } };
}

test('only the connector types of agents that are on are loaded, once each (lazy loading)', async () => {
  const on = probe(), off = probe();
  const h = await hub([{ id: 'a', type: 'p-on', options: {} }, { id: 'b', type: 'p-off', options: {}, enabled: false }], { 'p-on': on.load, 'p-off': off.load });
  try {
    assert.deepEqual([on.n.loads, off.n.loads], [1, 0], 'the type of an agent that is off is not imported');
    assert.equal((await h.agent('b')).state, 'off');
    assert.equal((await h.call('PUT', '/api/agents/b/enabled', { enabled: true })).j.state, 'on');
    await h.call('PUT', '/api/agents/b/enabled', { enabled: false });
    await h.call('PUT', '/api/agents/b/enabled', { enabled: true });
    assert.equal(off.n.loads, 1, 'imported once, however often it is switched');
    assert.equal(off.n.builds, 2, 'a new connector each time it comes on');
    assert.equal(off.n.closes, 1, 'the connector is closed when switched off');
  } finally { h.close(); }
});

test('switching an agent off stops its running reply, keeps its chats, and refuses new runs until it is on again', async () => {
  const slow = probe({ slow: true });
  const h = await hub([{ id: 's', type: 'slow', options: {} }], { slow: slow.load });
  try {
    const { j } = await h.call('POST', '/api/runs', { agentId: 's', message: 'go' });
    await new Promise((r) => setTimeout(r, 50));
    const off = await h.call('PUT', '/api/agents/s/enabled', { enabled: false });
    assert.equal(off.j.state, 'off'); assert.equal(off.j.enabledSource, 'ui');
    assert.equal(await h.done(j.threadId), 'RUN_ERROR', 'the running reply was stopped');
    assert.ok((h.store.events(j.threadId) as { type: string }[]).some((e) => e.type === 'USER_MESSAGE'), 'the chat is kept');
    const r = await h.call('POST', '/api/runs', { agentId: 's', threadId: j.threadId, message: 'again' });
    assert.equal(r.status, 409); assert.equal(r.j.code, 'AGENT_UNAVAILABLE'); assert.match(r.j.error, /switched off/);
    assert.equal((await h.call('PUT', '/api/agents/s/enabled', { enabled: true })).j.state, 'on');
    assert.equal((await h.call('POST', '/api/runs', { agentId: 's', threadId: j.threadId, message: 'back' })).status, 202);
  } finally { h.close(); }
});

test('the config gives the starting value, the switch overrides it, and reset goes back to the config', async () => {
  const p = probe();
  const h = await hub([{ id: 'x', type: 'p', options: {}, enabled: false }], { p: p.load });
  try {
    let a = await h.agent('x'); assert.deepEqual([a.enabled, a.state, a.enabledSource], [false, 'off', 'config']);
    await h.call('PUT', '/api/agents/x/enabled', { enabled: true });
    a = await h.agent('x'); assert.deepEqual([a.enabled, a.state, a.enabledSource], [true, 'on', 'ui']);
    const reset = await h.call('DELETE', '/api/agents/x/enabled');
    assert.deepEqual([reset.j.enabled, reset.j.state, reset.j.enabledSource], [false, 'off', 'config']);
    assert.equal((await h.call('PUT', '/api/agents/x/enabled', { enabled: 'yes' })).status, 400);
    assert.equal((await h.call('PUT', '/api/agents/nope/enabled', { enabled: true })).status, 404);
    const conn = (await h.call('GET', '/api/connectors')).j.find((c: any) => c.id === 'x');
    assert.deepEqual([conn.enabled, conn.state], [false, 'off'], 'Settings sees the same state');
  } finally { h.close(); }
});

test('a broken agent never stops the hub: unknown type, failing import, throwing factory; a failed import is retried', async () => {
  let fail = true; const good = probe();
  const flaky = async () => { if (fail) throw new Error('module failed to load'); return good.load(); };
  const throwing = async (): Promise<ConnectorFactory> => () => { throw new Error('options refused'); };
  const ok = probe();
  const h = await hub([
    { id: 'u', type: 'nope', options: {} }, { id: 'f', type: 'flaky', options: {} }, { id: 't', type: 'throwing', options: {} }, { id: 'o', type: 'ok', options: {} },
  ], { flaky, throwing, ok: ok.load });
  try {
    assert.match((await h.agent('u')).error, /unknown connector type "nope"/);
    assert.match((await h.agent('f')).error, /module failed to load/);
    assert.match((await h.agent('t')).error, /options refused/);
    assert.equal((await h.agent('o')).state, 'on', 'the others work');
    assert.equal((await h.call('POST', '/api/runs', { agentId: 'o', message: 'hi' })).status, 202);
    fail = false;
    await h.call('PUT', '/api/agents/f/enabled', { enabled: false });
    assert.equal((await h.call('PUT', '/api/agents/f/enabled', { enabled: true })).j.state, 'on', 'the failed import was not cached');
  } finally { h.close(); }
});

test('the config refuses a non-boolean enabled', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tropilla-cfg-')), file = join(dir, 'config.json');
  writeFileSync(file, JSON.stringify({ agents: [{ id: 'a', type: 'demo', options: {}, enabled: 'yes' }] }));
  assert.throws(() => loadConfig(file, {}), /agent a: enabled must be true or false/);
  writeFileSync(file, JSON.stringify({ agents: [{ id: 'a', type: 'demo', options: {}, enabled: false }] }));
  assert.equal(loadConfig(file, {}).agents[0]!.enabled, false);
});

test('the server reaches connector code only through the lazy loaders, which list every built-in', () => {
  assert.deepEqual(Object.keys(builtinLoaders).sort(), Object.keys(builtinConnectors).sort());
  const dir = join(process.cwd(), 'src/server');
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.ts'))) {
    const src = readFileSync(join(dir, f), 'utf8');
    for (const m of src.matchAll(/from '\.\.\/connectors\/([\w.-]+)'/g)) assert.ok(['loaders.ts', 'schemas.ts'].includes(m[1]!), `${f} imports ../connectors/${m[1]}`);
  }
});
