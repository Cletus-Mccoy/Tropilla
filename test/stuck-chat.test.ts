// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agentZero } from '../src/connectors/agent-zero.ts';
import type { AnyStoredEvent } from '../src/core/events.ts';
import { createHub } from '../src/server/index.ts';
import { Store } from '../src/server/store.ts';
import { fakeA0 } from './fake-a0.ts';

const until = async (f: () => boolean | Promise<boolean>, ms = 6000) => { const t0 = Date.now(); while (!(await f())) { if (Date.now() - t0 > ms) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 25)); } };

async function hub(a0url: string, store = new Store(':memory:'), idleSeconds = 0.08) {
  const { server } = await createHub({ host: '127.0.0.1', port: 0, dataDir: ':memory:', allowedHosts: [], staleRunMs: 0, agents: [{ id: 'a0', type: 'agent-zero', history: 'none', options: { baseUrl: a0url, username: 'u', password: 'p', pollMs: 15, idleSeconds, notTakenSeconds: 0.4 } }] }, { store });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const call = async (method: string, path: string, body?: unknown) => {
    const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, json: (await r.json().catch(() => ({}))) as any };
  };
  const types = (id: string) => store.events(id).map((e: AnyStoredEvent) => e.type);
  const idle = (id: string) => until(async () => !(await call('GET', '/api/threads')).json.find((t: any) => t.id === id)?.running);
  return { call, store, types, idle, close: () => { server.closeAllConnections(); server.close(); } };
}
const texts = (store: Store, id: string) => store.history(id).map((t) => `${t.role}:${t.text}`);

test('connector: a turn that another client finished (A0 idle, no finish marker) closes the run instead of polling for 15 minutes', async () => {
  const a0 = await fakeA0('taken');
  try {
    const c = agentZero({ id: 'a0', type: 'agent-zero', history: 'none', options: { baseUrl: a0.baseUrl, username: 'u', password: 'p', pollMs: 10, idleSeconds: 0.05 } });
    const evs: string[] = [];
    for await (const e of c.run({ threadId: 't', runId: 'r', message: 'hello', history: [], signal: new AbortController().signal })) evs.push(e.type === 'ACTIVITY' ? e.activity : e.type);
    assert.ok(evs.some((e) => /waiting for input/.test(e)), evs.join());
  } finally { a0.close(); }
});

test('connector: a message A0 never logged while it is idle fails with a clear reason; an A0 that is working is waited for', async () => {
  const ignore = await fakeA0('ignore');
  try {
    const c = agentZero({ id: 'a0', type: 'agent-zero', history: 'none', options: { baseUrl: ignore.baseUrl, username: 'u', password: 'p', pollMs: 10, idleSeconds: 0.05, notTakenSeconds: 0.3 } });
    await assert.rejects(async () => { for await (const _ of c.run({ threadId: 't', runId: 'r', message: 'x', history: [], signal: new AbortController().signal })) { /* drain */ } }, /did not take the message/);
  } finally { ignore.close(); }
  const stuck = await fakeA0('stuck');
  try {
    const c = agentZero({ id: 'a0', type: 'agent-zero', history: 'none', options: { baseUrl: stuck.baseUrl, username: 'u', password: 'p', pollMs: 10, idleSeconds: 0.05 } });
    const ac = new AbortController(); setTimeout(() => ac.abort(), 600);
    await assert.rejects(async () => { for await (const _ of c.run({ threadId: 't', runId: 'r', message: 'x', history: [], signal: ac.signal })) { /* drain */ } }, /cancel|abort/i, 'still running when we abort: it was not closed early');
    assert.equal((await c.state!('t')).working, true);
  } finally { stuck.close(); }
});

test('the reported sequence: hub run, the owner writes in A0 itself, sync pulls it in, and the hub can still send', async () => {
  const a0 = await fakeA0(), h = await hub(a0.baseUrl);
  try {
    const run1 = await h.call('POST', '/api/runs', { agentId: 'a0', message: 'first' }); assert.equal(run1.status, 202);
    const id = run1.json.threadId; await h.idle(id);
    a0.external('typed in Agent Zero', 'answered in Agent Zero');
    const sync = await h.call('POST', `/api/threads/${id}/sync`); assert.equal(sync.json.status, 'imported', JSON.stringify(sync.json));
    const state = await h.call('GET', `/api/threads/${id}/state`); assert.deepEqual([state.json.hubRun, state.json.agent], [false, 'idle']);
    const run2 = await h.call('POST', '/api/runs', { agentId: 'a0', threadId: id, message: 'second' }); assert.equal(run2.status, 202, JSON.stringify(run2.json));
    await h.idle(id);
    assert.deepEqual(texts(h.store, id).slice(-2), ['user:second', 'assistant:answer to second']);
  } finally { h.close(); a0.close(); }
});

test('the detached variant: the run was still open when the owner finished the turn in A0; the hub closes it by itself and the next send works', async () => {
  const a0 = await fakeA0('taken'), h = await hub(a0.baseUrl);
  try {
    const run1 = await h.call('POST', '/api/runs', { agentId: 'a0', message: 'first' }); const id = run1.json.threadId;
    await h.idle(id); // closed by the idle rule, not left polling
    assert.equal(h.types(id).at(-1), 'RUN_FINISHED');
    a0.s.mode = 'normal';
    const run2 = await h.call('POST', '/api/runs', { agentId: 'a0', threadId: id, message: 'again' }); assert.equal(run2.status, 202);
    await h.idle(id); assert.equal(texts(h.store, id).at(-1), 'assistant:answer to again');
  } finally { h.close(); a0.close(); }
});

test('a run left open in the log by a restart is closed with an event at startup, on replay, and by Stop', async () => {
  const a0 = await fakeA0(), store = new Store(':memory:');
  store.createThread('t1', 'a0', 'Old chat'); store.append({ type: 'USER_MESSAGE', text: 'hi', seq: 1, threadId: 't1', runId: 'r1', ts: 1 } as AnyStoredEvent); store.append({ type: 'RUN_STARTED', seq: 2, threadId: 't1', runId: 'r1', ts: 2 } as AnyStoredEvent);
  const h = await hub(a0.baseUrl, store);
  try {
    assert.deepEqual(h.types('t1'), ['USER_MESSAGE', 'RUN_STARTED', 'RUN_ERROR']);
    assert.equal((store.events('t1').at(-1) as { message?: string }).message, 'interrupted');
    store.append({ type: 'RUN_STARTED', seq: 4, threadId: 't1', runId: 'r2', ts: 4 } as AnyStoredEvent); // opened behind the hub's back
    await h.call('POST', '/api/threads/t1/cancel');
    assert.equal(h.types('t1').at(-1), 'RUN_ERROR');
    const send = await h.call('POST', '/api/runs', { agentId: 'a0', threadId: 't1', message: 'works' }); assert.equal(send.status, 202);
  } finally { h.close(); a0.close(); }
});

test('A0 still working elsewhere is reported, and Reset clears the hub side only; a stale open run with an idle agent is closed on the next state check or send', async () => {
  const a0 = await fakeA0('stuck'), h = await hub(a0.baseUrl);
  try {
    const run1 = await h.call('POST', '/api/runs', { agentId: 'a0', message: 'long job' }); const id = run1.json.threadId;
    await until(() => a0.s.logs.length > 0);
    const st = await h.call('GET', `/api/threads/${id}/state`); assert.deepEqual([st.json.hubRun, st.json.agent], [true, 'working']);
    const queued = await h.call('POST', '/api/runs', { agentId: 'a0', threadId: id, message: 'too soon' }); // a message during a run waits in the queue
    assert.equal(queued.status, 202); assert.equal(queued.json.queued.text, 'too soon');
    assert.equal((await h.call('DELETE', `/api/threads/${id}/queue/${queued.json.queued.id}`)).status, 200); // taken out again: this test is about Reset
    a0.s.calls.length = 0;
    const reset = await h.call('POST', `/api/threads/${id}/reset`); assert.equal(reset.json.closed, true);
    assert.ok(!a0.s.calls.includes('pause'), 'Reset does not tell the agent to stop');
    assert.equal(h.types(id).at(-1), 'RUN_ERROR'); assert.equal((await h.call('GET', `/api/threads/${id}/state`)).json.hubRun, false);
    // stale: the hub run is open, the agent has meanwhile gone idle (and the run's own idle rule is made slow by a long poll)
    a0.s.mode = 'normal'; a0.s.active = false;
    const again = await h.call('POST', '/api/runs', { agentId: 'a0', threadId: id, message: 'now' }); assert.equal(again.status, 202);
    await h.idle(id);
  } finally { h.close(); a0.close(); }
});

test('a stale hub run that the connector has not noticed (idle rule slow) is closed from the agent\'s real state: on a state check, a sync and a send', async () => {
  for (const via of ['state', 'sync', 'send'] as const) {
    const a0 = await fakeA0('stuck'), h = await hub(a0.baseUrl, new Store(':memory:'), 600);
    try {
      const id = (await h.call('POST', '/api/runs', { agentId: 'a0', message: 'job' })).json.threadId;
      await until(() => a0.s.logs.length > 0 && h.types(id).includes('RUN_STARTED'));
      a0.s.active = false; a0.s.mode = 'normal'; // the turn was finished elsewhere
      if (via === 'state') { const s = await h.call('GET', `/api/threads/${id}/state`); assert.equal(s.json.closed, true); }
      else if (via === 'sync') { await h.call('POST', `/api/threads/${id}/sync`); }
      else { const r = await h.call('POST', '/api/runs', { agentId: 'a0', threadId: id, message: 'next' }); assert.equal(r.status, 202); await h.idle(id); }
      await until(() => h.types(id).includes('RUN_ERROR') || h.types(id).includes('RUN_FINISHED'));
      assert.equal((await h.call('GET', '/api/threads')).json.find((t: any) => t.id === id).running && via !== 'send', false, via);
    } finally { h.close(); a0.close(); }
  }
});
