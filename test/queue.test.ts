// SPDX-License-Identifier: Apache-2.0
// The message queue (Tropilla#2, PR 2): a message sent while a reply runs waits in the chat's queue and goes out when the run ends.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AgentBusyError, type ConnectorFactory, type RunInput } from '../src/core/connector.ts';
import type { AnyStoredEvent, HubEventBody } from '../src/core/events.ts';
import { createHub } from '../src/server/index.ts';
import { Store } from '../src/server/store.ts';

const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
const until = async (f: () => boolean | Promise<boolean>, ms = 6000) => { const t0 = Date.now(); while (!(await f())) { if (Date.now() - t0 > ms) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 20)); } };

/**
 * A connector whose runs hold until the test releases them (or fails them); `busy` makes the next runs throw AgentBusyError first;
 * `working` is what the agent says about itself.
 */
function gate() {
  const runs: { message: string; release: () => void; fail: () => void }[] = [];
  let live = 0, maxLive = 0;
  const g = { runs, busy: 0, working: false, get maxLive() { return maxLive; }, starts: 0 };
  const factory: ConnectorFactory = () => ({
    async state() { return { working: g.working }; },
    async *run(input: RunInput): AsyncIterable<HubEventBody> {
      g.starts++;
      if (g.busy > 0) { g.busy--; throw new AgentBusyError('runner is full', 10); }
      live++; maxLive = Math.max(maxLive, live);
      try {
        let release!: () => void, boom = false;
        const held = new Promise<void>((r) => { release = r; input.signal.addEventListener('abort', () => r(), { once: true }); });
        runs.push({ message: input.message, release, fail: () => { boom = true; release(); } });
        const id = `m${runs.length}`;
        yield { type: 'TEXT_MESSAGE_START', messageId: id, role: 'assistant' };
        await held;
        if (input.signal.aborted) throw new Error('cancelled');
        if (boom) throw new Error('the agent broke');
        yield { type: 'TEXT_MESSAGE_CONTENT', messageId: id, delta: `answer to ${input.message}` };
        yield { type: 'TEXT_MESSAGE_END', messageId: id };
      } finally { live--; }
    },
  });
  return { g, factory };
}

async function hub(factory: ConnectorFactory, store = new Store(':memory:')) {
  const { server } = await createHub({ host: '127.0.0.1', port: 0, dataDir: ':memory:', allowedHosts: [], agents: [{ id: 'g', type: 'gate', options: {} }] } as never,
    { store, loaders: { gate: async () => factory }, updateDelayMs: 3_600_000, busyRetryMs: 10 });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const call = async (method: string, path: string, body?: unknown) => {
    const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, json: (await r.json().catch(() => ({}))) as any };
  };
  return { store, call, server, close: () => { (server as Server).closeAllConnections(); server.close(); } };
}

const userTexts = (s: Store, id: string) => s.events(id).filter((e) => e.type === 'USER_MESSAGE').map((e) => (e as { text: string }).text);
const closed = (s: Store, id: string) => s.events(id).filter((e) => e.type === 'RUN_FINISHED' || e.type === 'RUN_ERROR').length;

test('queue: messages sent while a reply runs are queued (202, not 409) and go out one at a time, in order', async () => {
  const { g, factory } = gate();
  const h = await hub(factory);
  try {
    const first = await h.call('POST', '/api/runs', { agentId: 'g', message: 'one' });
    assert.equal(first.status, 202);
    const id = first.json.threadId as string;
    await until(() => g.runs.length === 1);
    const two = await h.call('POST', '/api/runs', { agentId: 'g', threadId: id, message: 'two' });
    const three = await h.call('POST', '/api/runs', { agentId: 'g', threadId: id, message: 'three' });
    assert.equal(two.status, 202); assert.equal(three.status, 202);
    assert.equal(two.json.queued.text, 'two');
    assert.deepEqual((await h.call('GET', `/api/threads/${id}/queue`)).json.queue.map((q: any) => q.text), ['two', 'three']);
    assert.deepEqual(userTexts(h.store, id), ['one'], 'a queued message is not in the conversation yet');
    assert.equal(h.store.events(id).filter((e) => e.type === 'MESSAGE_QUEUED').length, 2);

    g.runs[0]!.release();
    await until(() => g.runs.length === 2);
    assert.equal(g.runs[1]!.message, 'two');
    assert.deepEqual((await h.call('GET', `/api/threads/${id}/queue`)).json.queue.map((q: any) => q.text), ['three']);
    g.runs[1]!.release();
    await until(() => g.runs.length === 3);
    g.runs[2]!.release();
    await until(() => closed(h.store, id) === 3);
    assert.deepEqual(userTexts(h.store, id), ['one', 'two', 'three']);
    assert.equal(g.maxLive, 1, 'never two runs at once in one chat');
    assert.deepEqual(h.store.queue(id), []);
    const last = h.store.events(id).filter((e) => e.type === 'QUEUE_CHANGED').at(-1) as Extract<AnyStoredEvent, { type: 'QUEUE_CHANGED' }>;
    assert.deepEqual(last.queue, [], 'the latest QUEUE_CHANGED is the empty queue');
    // the history sent to the agent holds only real turns, no queue events
    assert.deepEqual(h.store.history(id).map((t) => t.role), ['user', 'assistant', 'user', 'assistant', 'user', 'assistant']);
  } finally { for (const r of g.runs) r.release(); h.close(); }
});

test('queue: the race at run end: messages sent while the run closes are never lost, doubled or run in parallel', async () => {
  const { g, factory } = gate();
  const h = await hub(factory);
  try {
    const id = (await h.call('POST', '/api/runs', { agentId: 'g', message: 'm0' })).json.threadId as string;
    await until(() => g.runs.length === 1);
    const sends: Promise<{ status: number }>[] = [];
    g.runs[0]!.release(); // the run ends while these arrive
    for (let i = 1; i <= 8; i++) sends.push(h.call('POST', '/api/runs', { agentId: 'g', threadId: id, message: `m${i}` }));
    const st = await Promise.all(sends);
    assert.ok(st.every((r) => r.status === 202), `all accepted: ${st.map((r) => r.status).join(',')}`);
    for (let i = 1; i <= 8; i++) { await until(() => g.runs.length > i); g.runs[i]!.release(); }
    await until(() => closed(h.store, id) === 9);
    assert.deepEqual(userTexts(h.store, id), Array.from({ length: 9 }, (_, i) => `m${i}`), 'each message once, in the order sent');
    assert.equal(g.maxLive, 1);
  } finally { for (const r of g.runs) r.release(); h.close(); }
});

test('queue: edit and cancel a queued message; a message already sent cannot be changed', async () => {
  const { g, factory } = gate();
  const h = await hub(factory);
  try {
    const id = (await h.call('POST', '/api/runs', { agentId: 'g', message: 'first' })).json.threadId as string;
    await until(() => g.runs.length === 1);
    const a = (await h.call('POST', '/api/runs', { agentId: 'g', threadId: id, message: 'draft' })).json.queued.id as string;
    const b = (await h.call('POST', '/api/runs', { agentId: 'g', threadId: id, message: 'never mind' })).json.queued.id as string;
    assert.equal((await h.call('PATCH', `/api/threads/${id}/queue/${a}`, { text: '' })).status, 400);
    const ed = await h.call('PATCH', `/api/threads/${id}/queue/${a}`, { text: 'final wording' });
    assert.equal(ed.status, 200);
    assert.deepEqual(ed.json.queue.map((q: any) => q.text), ['final wording', 'never mind']);
    assert.equal((await h.call('DELETE', `/api/threads/${id}/queue/${b}`)).status, 200);
    assert.equal((await h.call('DELETE', `/api/threads/${id}/queue/${b}`)).status, 404, 'removed once');
    assert.equal((await h.call('DELETE', `/api/threads/nope/queue/${a}`)).status, 404);
    g.runs[0]!.release();
    await until(() => g.runs.length === 2);
    assert.equal(g.runs[1]!.message, 'final wording');
    assert.equal((await h.call('PATCH', `/api/threads/${id}/queue/${a}`, { text: 'too late' })).status, 404, 'sent: no longer queued');
    g.runs[1]!.release();
    await until(() => closed(h.store, id) === 2);
    assert.deepEqual(userTexts(h.store, id), ['first', 'final wording']);
  } finally { for (const r of g.runs) r.release(); h.close(); }
});

test('queue: a restart keeps queued messages and sends them, in order, once the hub is back', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tropilla-queue-'));
  const one = gate();
  const h1 = await hub(one.factory, new Store(dir));
  let id: string;
  try {
    id = (await h1.call('POST', '/api/runs', { agentId: 'g', message: 'before' })).json.threadId as string;
    await until(() => one.g.runs.length === 1);
    await h1.call('POST', '/api/runs', { agentId: 'g', threadId: id, message: 'queued a' });
    await h1.call('POST', '/api/runs', { agentId: 'g', threadId: id, message: 'queued b' });
  } finally { h1.close(); } // the hub stops with a run open and two messages waiting
  const two = gate();
  const h2 = await hub(two.factory, new Store(dir));
  try {
    await until(() => two.g.runs.length === 1);
    assert.equal(two.g.runs[0]!.message, 'queued a');
    assert.ok(h2.store.events(id).some((e) => e.type === 'RUN_ERROR' && (e as { message: string }).message === 'interrupted'), 'the run lost in the restart is closed first');
    two.g.runs[0]!.release();
    await until(() => two.g.runs.length === 2);
    assert.equal(two.g.runs[1]!.message, 'queued b');
    two.g.runs[1]!.release();
    await until(() => h2.store.queue(id).length === 0 && closed(h2.store, id) === 3);
    assert.deepEqual(userTexts(h2.store, id), ['before', 'queued a', 'queued b']);
  } finally { for (const r of two.g.runs) r.release(); h2.close(); } // the first hub's run stays held: it belongs to a hub that is gone
});

test('queue: a message sent during a stale-run reset is queued behind it, never dropped', async () => {
  const { g, factory } = gate();
  const store = new Store(':memory:');
  const { server } = await createHub({ host: '127.0.0.1', port: 0, dataDir: ':memory:', allowedHosts: [], staleRunMs: 0, agents: [{ id: 'g', type: 'gate', options: {} }] } as never,
    { store, loaders: { gate: async () => factory }, updateDelayMs: 3_600_000 });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const post = (body: unknown) => fetch(base + '/api/runs', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.status);
  try {
    const id = (await (await fetch(base + '/api/runs', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ agentId: 'g', message: 'stuck' }) })).json()).threadId as string;
    await until(() => g.runs.length === 1);
    // the agent says it is idle and the run is "old": both sends see a stale run; one resets it, neither message is lost
    const [a, b] = await Promise.all([post({ agentId: 'g', threadId: id, message: 'x' }), post({ agentId: 'g', threadId: id, message: 'y' })]);
    assert.equal(a, 202); assert.equal(b, 202);
    for (let i = 0; i < 6; i++) { for (const r of g.runs) r.release(); await new Promise((r) => setTimeout(r, 50)); }
    await until(() => store.queue(id).length === 0 && userTexts(store, id).length === 3);
    assert.deepEqual(userTexts(store, id).slice(1).sort(), ['x', 'y']);
  } finally { for (const r of g.runs) r.release(); server.closeAllConnections(); server.close(); }
});

test('busy agent: AgentBusyError before any event keeps the run waiting and retries; it is not a run error', async () => {
  const { g, factory } = gate();
  const h = await hub(factory);
  try {
    g.busy = 3;
    const id = (await h.call('POST', '/api/runs', { agentId: 'g', message: 'when you can' })).json.threadId as string;
    await until(() => g.runs.length === 1);
    assert.equal(g.starts, 4, 'three refusals, then the run starts');
    const acts = h.store.events(id).filter((e) => e.type === 'ACTIVITY');
    assert.equal(acts.length, 1, 'the wait is shown once, not per retry');
    assert.equal(h.store.events(id).some((e) => e.type === 'RUN_ERROR'), false);
    assert.equal(h.store.events(id).filter((e) => e.type === 'USER_MESSAGE').length, 1, 'the message is stored once');
    g.runs[0]!.release();
    await until(() => h.store.events(id).some((e) => e.type === 'RUN_FINISHED'));
  } finally { for (const r of g.runs) r.release(); h.close(); }
});

test('busy agent: Stop ends a run that is waiting for a busy agent', async () => {
  const { g, factory } = gate();
  const h = await hub(factory);
  try {
    g.busy = 1_000_000;
    const id = (await h.call('POST', '/api/runs', { agentId: 'g', message: 'hold on' })).json.threadId as string;
    await until(() => h.store.events(id).some((e) => e.type === 'ACTIVITY'));
    assert.equal((await h.call('POST', `/api/threads/${id}/cancel`)).status, 202);
    await until(() => h.store.events(id).some((e) => e.type === 'RUN_ERROR'));
    assert.equal((h.store.events(id).find((e) => e.type === 'RUN_ERROR') as { message: string }).message, 'cancelled');
  } finally { h.close(); }
});

test('store: deleting a chat removes its queued messages', () => {
  const s = new Store(':memory:');
  s.createThread('t', 'g', 'T');
  s.enqueue('t', 'q1', 'later', 1);
  assert.deepEqual(s.queuedThreads(), ['t']);
  s.deleteThread('t');
  assert.deepEqual(s.queuedThreads(), []);
  assert.deepEqual(s.queue('t'), []);
});

test('page: the composer stays usable during a reply, and queued messages show under the log with Edit and Remove', () => {
  assert.doesNotMatch(html, /if \(!message \|\| runOpen\) return;/, 'Send is not blocked while a reply runs');
  assert.match(html, /<div id="queue" role="list" aria-label="Queued messages" hidden><\/div>/);
  assert.match(html, /case 'MESSAGE_QUEUED':/);
  assert.match(html, /case 'QUEUE_CHANGED': queued = Array\.isArray\(e\.queue\) \? e\.queue : \[\]; queuePause = e\.paused \|\| null; drawQueue\(\);/);
  assert.match(html, /\$\('send'\)\.textContent = q \? 'Queue' : 'Send'/);
  assert.match(html, /api\(`\/api\/threads\/\$\{threadId\}\/queue\/\$\{q\.id\}`, \{ method: 'DELETE' \}\)/);
  assert.match(html, /method: 'PATCH', body: JSON\.stringify\(\{ text \}\)/);
  assert.doesNotMatch(html, /\$\('send'\)\.hidden = true/, 'the Send button is not hidden during a run');
});

const lastQueueEvent = (s: Store, id: string) => s.events(id).filter((e) => e.type === 'QUEUE_CHANGED').at(-1) as Extract<AnyStoredEvent, { type: 'QUEUE_CHANGED' }> | undefined;

test('queue: Stop just stops: the queue pauses, nothing more is sent, and Resume sends the next message', async () => {
  const { g, factory } = gate();
  const h = await hub(factory);
  try {
    const id = (await h.call('POST', '/api/runs', { agentId: 'g', message: 'long job' })).json.threadId as string;
    await until(() => g.runs.length === 1);
    await h.call('POST', '/api/runs', { agentId: 'g', threadId: id, message: 'next a' });
    await h.call('POST', '/api/runs', { agentId: 'g', threadId: id, message: 'next b' });
    assert.equal((await h.call('POST', `/api/threads/${id}/cancel`)).status, 202);
    await until(() => closed(h.store, id) === 1);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(g.runs.length, 1, 'nothing was sent after Stop');
    assert.equal(lastQueueEvent(h.store, id)?.paused, 'stopped');
    const q = await h.call('GET', `/api/threads/${id}/queue`);
    assert.equal(q.json.paused, 'stopped'); assert.deepEqual(q.json.queue.map((x: any) => x.text), ['next a', 'next b']);
    // a message sent to a paused queue waits at its end
    assert.equal((await h.call('POST', '/api/runs', { agentId: 'g', threadId: id, message: 'next c' })).status, 202);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(g.runs.length, 1);
    assert.equal((await h.call('POST', `/api/threads/${id}/queue/resume`)).status, 200);
    await until(() => g.runs.length === 2);
    assert.equal(g.runs[1]!.message, 'next a');
    assert.equal(lastQueueEvent(h.store, id)?.paused, undefined, 'resumed');
    g.runs[1]!.release(); await until(() => g.runs.length === 3); g.runs[2]!.release(); await until(() => g.runs.length === 4); g.runs[3]!.release();
    await until(() => closed(h.store, id) === 4);
    assert.deepEqual(userTexts(h.store, id), ['long job', 'next a', 'next b', 'next c']);
    assert.equal(h.store.queuePaused(id), undefined);
  } finally { for (const r of g.runs) r.release(); h.close(); }
});

test('queue: Send now stops the running reply and sends the chosen queued message at once; the rest carries on after it', async () => {
  const { g, factory } = gate();
  const h = await hub(factory);
  try {
    const id = (await h.call('POST', '/api/runs', { agentId: 'g', message: 'wrong track' })).json.threadId as string;
    await until(() => g.runs.length === 1);
    await h.call('POST', '/api/runs', { agentId: 'g', threadId: id, message: 'later' });
    const urgent = (await h.call('POST', '/api/runs', { agentId: 'g', threadId: id, message: 'do this instead' })).json.queued.id as string;
    const r = await h.call('POST', `/api/threads/${id}/queue/send-now`, { id: urgent });
    assert.equal(r.status, 202); assert.ok(r.json.runId);
    await until(() => g.runs.length === 2);
    assert.equal(g.runs[1]!.message, 'do this instead');
    assert.equal((h.store.events(id).find((e) => e.type === 'RUN_ERROR') as { message: string }).message, 'cancelled', 'the running reply was stopped');
    assert.equal(h.store.queuePaused(id), undefined, 'Send now does not pause the queue');
    assert.deepEqual(h.store.queue(id).map((q) => q.text), ['later']);
    g.runs[1]!.release();
    await until(() => g.runs.length === 3);
    assert.equal(g.runs[2]!.message, 'later');
    g.runs[2]!.release();
    await until(() => closed(h.store, id) === 3);
    assert.deepEqual(userTexts(h.store, id), ['wrong track', 'do this instead', 'later']);
    assert.equal(g.maxLive, 1);
    assert.equal((await h.call('POST', `/api/threads/${id}/queue/send-now`, {})).status, 404, 'nothing left to send');
  } finally { for (const r of g.runs) r.release(); h.close(); }
});

test('queue: a run error pauses the queue; Send now on a paused queue sends one message and the rest stays paused', async () => {
  const { g, factory } = gate();
  const h = await hub(factory);
  try {
    const id = (await h.call('POST', '/api/runs', { agentId: 'g', message: 'one' })).json.threadId as string;
    await until(() => g.runs.length === 1);
    await h.call('POST', '/api/runs', { agentId: 'g', threadId: id, message: 'two' });
    await h.call('POST', '/api/runs', { agentId: 'g', threadId: id, message: 'three' });
    g.runs[0]!.fail();
    await until(() => closed(h.store, id) === 1);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(g.runs.length, 1, 'nothing is sent into a failing agent');
    assert.equal(h.store.queuePaused(id), 'error');
    assert.equal(lastQueueEvent(h.store, id)?.paused, 'error');
    assert.equal((await h.call('POST', `/api/threads/${id}/queue/send-now`, {})).status, 202);
    await until(() => g.runs.length === 2);
    assert.equal(g.runs[1]!.message, 'two');
    g.runs[1]!.release();
    await until(() => closed(h.store, id) === 2);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(g.runs.length, 2, 'still paused');
    assert.deepEqual(h.store.queue(id).map((q) => q.text), ['three']);
    await h.call('POST', `/api/threads/${id}/queue/resume`);
    await until(() => g.runs.length === 3);
    g.runs[2]!.release();
    await until(() => closed(h.store, id) === 3 && h.store.queuePaused(id) === undefined);
  } finally { for (const r of g.runs) r.release(); h.close(); }
});

test('queue: an agent switched back on sends its waiting messages without a new send', async () => {
  const { g, factory } = gate();
  const h = await hub(factory);
  try {
    const id = (await h.call('POST', '/api/runs', { agentId: 'g', message: 'one' })).json.threadId as string;
    await until(() => g.runs.length === 1);
    await h.call('POST', '/api/runs', { agentId: 'g', threadId: id, message: 'waiting' });
    assert.equal((await h.call('PUT', '/api/agents/g/enabled', { enabled: false })).status, 200);
    await until(() => closed(h.store, id) === 1);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(g.runs.length, 1, 'an agent switched off gets nothing');
    assert.deepEqual(h.store.queue(id).map((q) => q.text), ['waiting']);
    assert.equal(h.store.queuePaused(id), undefined, 'switching an agent off is not a pause');
    assert.equal((await h.call('PUT', '/api/agents/g/enabled', { enabled: true })).status, 200);
    await until(() => g.runs.length === 2);
    assert.equal(g.runs[1]!.message, 'waiting');
    g.runs[1]!.release();
    await until(() => closed(h.store, id) === 2);
  } finally { for (const r of g.runs) r.release(); h.close(); }
});

test('queue: while the agent says it is working the queue keeps waiting, then sends', async () => {
  const { g, factory } = gate();
  const h = await hub(factory);
  try {
    const id = (await h.call('POST', '/api/runs', { agentId: 'g', message: 'one' })).json.threadId as string;
    await until(() => g.runs.length === 1);
    await h.call('POST', '/api/runs', { agentId: 'g', threadId: id, message: 'two' });
    g.working = true;
    g.runs[0]!.release();
    await until(() => closed(h.store, id) === 1);
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(g.runs.length, 1, 'not sent while the agent says it is working');
    g.working = false;
    await until(() => g.runs.length === 2);
    g.runs[1]!.release();
    await until(() => closed(h.store, id) === 2);
  } finally { for (const r of g.runs) r.release(); h.close(); }
});

test('store: a paused queue is unpaused when it empties and deleted with its chat', () => {
  const s = new Store(':memory:');
  s.createThread('t', 'g', 'T');
  assert.equal(s.pauseQueue('t', 'stopped', 1), false, 'an empty queue is not paused');
  s.enqueue('t', 'q1', 'later', 1);
  assert.equal(s.pauseQueue('t', 'error', 2), true);
  assert.equal(s.queuePaused('t'), 'error');
  s.unqueue('t', 'q1');
  assert.equal(s.queuePaused('t'), undefined);
  s.enqueue('t', 'q2', 'again', 3); s.pauseQueue('t', 'stopped', 4);
  s.deleteThread('t');
  assert.equal(s.queuePaused('t'), undefined);
});

test('page: a paused queue shows Resume, and each queued message has Send now', () => {
  assert.match(html, /\/queue\/resume`, \{ method: 'POST' \}/);
  assert.match(html, /\/queue\/send-now`, \{ method: 'POST', body: JSON\.stringify\(\{ id: q\.id \}\) \}/);
  assert.match(html, /Queue paused: you stopped the reply\./);
  assert.match(html, /Queue paused: the last reply failed\./);
});
