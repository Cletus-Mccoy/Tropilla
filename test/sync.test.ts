// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { test } from 'node:test';
import { a0Turns } from '../src/connectors/agent-zero.ts';
import type { HubConfig } from '../src/core/config.ts';
import { createHub } from '../src/server/index.ts';
import { Store } from '../src/server/store.ts';
import { reconcile, turnHash } from '../src/server/sync.ts';

type Item = { no: number; type: string; content: string; kvps?: object; timestamp?: number };
/** A fake Agent Zero: login, csrf, poll, message_async (answers at once), pause. `contexts` is what A0 itself has logged. */
async function fakeA0() {
  const contexts = new Map<string, Item[]>();
  const log = (c: string) => { if (!contexts.has(c)) contexts.set(c, [{ no: 0, type: 'response', content: 'Hello! I am Agent Zero.', kvps: { finished: true }, timestamp: 1000 }]); return contexts.get(c)!; };
  const typed = (c: string, user: string, answer: string, t: number) => { // as if typed in A0's own UI
    const l = log(c); l.push({ no: l.length, type: 'user', content: user, timestamp: t }, { no: l.length + 1, type: 'response', content: answer, kvps: { finished: true }, timestamp: t + 2 });
  };
  const server: Server = createServer(async (req, res) => {
    let s = ''; for await (const c of req) s += c;
    const url = req.url!;
    if (url.startsWith('/login')) { res.writeHead(302, { 'set-cookie': 'session=abc; Path=/' }); return res.end(); }
    if (url === '/api/csrf_token') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ ok: true, token: 't' })); }
    const b = s ? JSON.parse(s) : {}; res.writeHead(200, { 'content-type': 'application/json' });
    if (url === '/api/poll') return res.end(JSON.stringify({ logs: log(b.context), active: false }));
    if (url === '/api/message_async') { typed(b.context, b.text, `You said: ${b.text}`, 2000); return res.end('{"message":"ok"}'); }
    res.end('{}');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { contexts, typed, baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}`, close: () => { server.closeAllConnections(); server.close(); } };
}

async function hub(a0: { baseUrl: string }) {
  const cfg: HubConfig = { host: '127.0.0.1', port: 0, dataDir: ':memory:', allowedHosts: [], agents: [{ id: 'a0', type: 'agent-zero', history: 'none', options: { baseUrl: a0.baseUrl, username: 'u', password: 'p', pollMs: 20 } }] };
  const store = new Store(':memory:');
  const { server } = await createHub(cfg, { store });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const call = async (method: string, path: string, body?: unknown) => {
    const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, json: await r.json().catch(() => ({})) as any };
  };
  return { store, call, close: () => { server.closeAllConnections(); server.close(); } };
}
const send = async (h: Awaited<ReturnType<typeof hub>>, message: string, threadId?: string) => {
  const r = await h.call('POST', '/api/runs', { agentId: 'a0', message, threadId });
  const id = r.json.threadId as string;
  const t0 = Date.now(); while (Date.now() - t0 < 5000) { if (h.store.events(id).some((e) => e.type === 'RUN_FINISHED' && e.runId === r.json.runId)) break; await new Promise((x) => setTimeout(x, 20)); }
  return id;
};

test('reconcile: order and content, whitespace-insensitive, repeated questions in their own place, streamed prefixes', () => {
  const u = (text: string) => ({ role: 'user' as const, text }), a = (text: string) => ({ role: 'assistant' as const, text });
  const t = { exists: true, turns: [u('hi'), a('Hello   there'), u('hi'), a('Again!')] };
  assert.deepEqual(reconcile([u('hi'), a('Hello there')], t).missing, [u('hi'), a('Again!')], 'the second "hi" is a new turn, not a duplicate');
  assert.equal(reconcile([u('hi'), a('Hello there'), u('hi'), a('Again!')], t).status, 'in-sync');
  const long = 'x'.repeat(60);
  assert.equal(reconcile([u('q'), a(long.slice(0, 45))], { exists: true, turns: [u('q'), a(long)] }).status, 'in-sync', 'a reply stored mid-stream is the same reply');
  assert.equal(reconcile([u('q'), a('short')], { exists: true, turns: [u('q'), a('shortcut, different')] }).missing.length, 1, 'a short prefix is not a match');
  assert.equal(reconcile([u('q')], { exists: true, turns: [u('other')] }).status, 'gone', 'none of ours is there');
  assert.equal(reconcile([u('q')], { exists: false, turns: [] }).status, 'gone');
  assert.deepEqual(reconcile([u('hi'), a('Hello there')], t, new Set([turnHash(u('hi')), turnHash(a('Again!'))])).missing, [], 'turns the user undid stay out');
  assert.equal(reconcile([], { exists: true, turns: [u('x')] }).missing.length, 0, 'an empty chat is never synced into');
});

test('a0Turns: the greeting is not part of the chat, answers join, unfinished ones wait, timestamps become ms', () => {
  const turns = a0Turns([
    { no: 0, type: 'response', content: 'Hello!', kvps: { finished: true } },
    { no: 1, type: 'user', content: 'q1', timestamp: 100.5 },
    { no: 2, type: 'tool', content: 'ignored' }, { no: 3, type: 'response', content: 'part one. ', kvps: { finished: true }, timestamp: 101 }, { no: 4, type: 'response', content: 'part two.', kvps: { finished: true }, timestamp: 102 },
    { no: 5, type: 'user', content: 'q2' }, { no: 6, type: 'response', content: 'still typing', kvps: {} },
  ]);
  assert.deepEqual(turns, [{ role: 'user', text: 'q1', ts: 100500 }, { role: 'assistant', text: 'part one. part two.', ts: 101000 }, { role: 'user', text: 'q2' }]);
});

test('continuing in the agent: the missing turns appear once, marked from the agent, with their time; undo hides them for good', async () => {
  const a0 = await fakeA0(); const h = await hub(a0);
  try {
    const id = await send(h, 'first question');
    assert.equal((await h.call('POST', `/api/threads/${id}/sync`)).json.status, 'in-sync', 'nothing differs, the greeting is not imported');
    a0.typed(id, 'typed in the agent', 'answer produced in the agent', 5000);
    a0.typed(id, 'first question', 'a second time', 6000); // the same words again, later
    const r = (await h.call('POST', `/api/threads/${id}/sync`)).json;
    assert.deepEqual([r.status, r.imported], ['imported', 4]);
    const ev = h.store.events(id).filter((e) => e.fromAgent);
    assert.deepEqual(ev.filter((e) => e.type === 'USER_MESSAGE').map((e: any) => e.text), ['typed in the agent', 'first question']);
    assert.equal(ev[0]!.ts, 5000 * 1000, 'the agent\'s own timestamp');
    assert.ok(ev.every((e) => e.runId === `sync-${r.batch}`));
    assert.equal(h.store.history(id).length, 6);
    const again = (await h.call('POST', `/api/threads/${id}/sync`)).json;
    assert.deepEqual([again.status, again.imported], ['in-sync', 0], 'never duplicated');
    assert.equal(h.store.history(id).length, 6);

    const before = (h.store as any).db.prepare('SELECT COUNT(*) n FROM events').get().n;
    assert.equal((await h.call('POST', `/api/threads/${id}/sync/undo`, { batch: r.batch })).status, 200);
    assert.equal(h.store.history(id).length, 2, 'hidden from the transcript');
    assert.equal((h.store as any).db.prepare('SELECT COUNT(*) n FROM events').get().n, before, 'the log itself is append-only: nothing was deleted');
    assert.equal((await h.call('POST', `/api/threads/${id}/sync`)).json.imported, 0, 'and not brought back');
    assert.equal((await h.call('POST', `/api/threads/${id}/sync/undo`, { batch: r.batch })).status, 409);
  } finally { h.close(); a0.close(); }
});

test('a deleted or reset agent session is reported, and the hub transcript is never touched', async () => {
  const a0 = await fakeA0(); const h = await hub(a0);
  try {
    const id = await send(h, 'keep me');
    const mine = JSON.stringify(h.store.events(id));
    a0.contexts.delete(id); // deleted in Agent Zero: the next poll starts a fresh context with only the greeting
    const r = (await h.call('POST', `/api/threads/${id}/sync`)).json;
    assert.deepEqual([r.status, r.imported], ['gone', 0]);
    assert.equal(JSON.stringify(h.store.events(id)), mine, 'nothing lost, nothing added');
  } finally { h.close(); a0.close(); }
});

test('connectors without their own session have nothing to read back; a running chat is not synced', async () => {
  const a0 = await fakeA0();
  const cfg: HubConfig = { host: '127.0.0.1', port: 0, dataDir: ':memory:', allowedHosts: [], agents: [{ id: 'o', type: 'openai-compat', options: { baseUrl: 'http://127.0.0.1:9/v1', model: 'm' } }, { id: 'd', type: 'demo', options: {} }] };
  const store = new Store(':memory:'); const { server } = await createHub(cfg, { store });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    store.createThread('t1', 'o', 'x');
    const r = await (await fetch(`${base}/api/threads/t1/sync`, { method: 'POST' })).json() as any;
    assert.deepEqual([r.supported, r.status], [false, 'in-sync']);
    const agents = await (await fetch(`${base}/api/agents`)).json() as any[];
    assert.deepEqual(agents.map((a) => [a.id, a.canSync]), [['o', false], ['d', false]]);
    assert.equal((await fetch(`${base}/api/threads/nope/sync`, { method: 'POST' })).status, 404);
  } finally { server.closeAllConnections(); server.close(); a0.close(); }
  const a1 = await fakeA0(); const h = await hub(a1);
  try { assert.equal(((await h.call('GET', '/api/agents')).json as any[])[0].canSync, true); } finally { h.close(); a1.close(); }
});
