// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { test } from 'node:test';
import { hermesTurns } from '../src/connectors/hermes.ts';
import type { HubConfig } from '../src/core/config.ts';
import { createHub } from '../src/server/index.ts';
import { Store } from '../src/server/store.ts';

type Msg = { role: string; content: unknown; timestamp?: unknown };
/** A fake Hermes API server: chat completions with X-Hermes-Session-Id (explicit ids are kept as they are) and the sessions API. */
async function fakeHermes(shape: 'array' | 'object' = 'object') {
  const sessions = new Map<string, Msg[]>(); const foreign = new Set<string>(); const seen: { headers: Record<string, unknown>; body: any }[] = [];
  const server: Server = createServer(async (req, res) => {
    let s = ''; for await (const c of req) s += c;
    const url = req.url!;
    const m = url.match(/^\/api\/sessions\/([^/]+)\/messages$/);
    if (m) {
      const id = decodeURIComponent(m[1]!);
      if (foreign.has(id)) { res.writeHead(409, { 'content-type': 'application/json' }); return res.end('{"error":"permission_denied"}'); }
      if (!sessions.has(id)) { res.writeHead(404); return res.end('{}'); }
      res.writeHead(200, { 'content-type': 'application/json' }); const list = sessions.get(id)!;
      return res.end(JSON.stringify(shape === 'array' ? list : { messages: list }));
    }
    if (url === '/v1/chat/completions') {
      const body = JSON.parse(s); seen.push({ headers: req.headers, body });
      const id = String(req.headers['x-hermes-session-id'] ?? '');
      const log = sessions.get(id) ?? []; sessions.set(id, log);
      for (const msg of body.messages) log.push({ role: msg.role, content: msg.content });
      const answer = `echo: ${body.messages.at(-1).content}`; log.push({ role: 'assistant', content: [{ type: 'text', text: answer }], timestamp: 1_800_000_100 });
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: answer } }] })}\n\n`); res.write('data: [DONE]\n\n'); return res.end();
    }
    res.writeHead(404); res.end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { sessions, foreign, seen, baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`, close: () => { server.closeAllConnections(); server.close(); } };
}
async function hub(h: { baseUrl: string }, session = true) {
  const cfg: HubConfig = { host: '127.0.0.1', port: 0, dataDir: ':memory:', allowedHosts: [], agents: [{ id: 'hm', type: 'hermes', options: { baseUrl: h.baseUrl, model: 'hermes-agent', ...(session ? { session: true } : {}) } }] };
  const store = new Store(':memory:'); const { server } = await createHub(cfg, { store });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const call = async (method: string, path: string, body?: unknown) => { const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }); return { status: r.status, json: await r.json().catch(() => ({})) as any }; };
  return { store, call, close: () => { server.closeAllConnections(); server.close(); } };
}
const send = async (x: Awaited<ReturnType<typeof hub>>, message: string, threadId?: string) => {
  const r = await x.call('POST', '/api/runs', { agentId: 'hm', message, threadId }); const id = r.json.threadId as string;
  const t0 = Date.now(); while (Date.now() - t0 < 5000 && !x.store.events(id).some((e) => e.type === 'RUN_FINISHED' && e.runId === r.json.runId)) await new Promise((y) => setTimeout(y, 20));
  return id;
};

test('hermesTurns: array or wrapped, text parts, tool and system messages skipped, assistant text around tool calls joins, times normalised', () => {
  const body = [
    { role: 'system', content: 'be brief' }, { role: 'user', content: 'q1', created_at: 1_800_000_000 },
    { role: 'assistant', content: '', tool_calls: [{ id: 'x' }] }, { role: 'tool', content: 'output' },
    { role: 'assistant', content: [{ type: 'text', text: 'part one. ' }] }, { role: 'assistant', content: 'part two.', timestamp: '2027-01-15T08:00:00Z' },
    { role: 'user', content: [{ type: 'input_text', text: 'q2' }] },
  ];
  const want = [{ role: 'user', text: 'q1', ts: 1_800_000_000_000 }, { role: 'assistant', text: 'part one. part two.' }, { role: 'user', text: 'q2' }];
  assert.deepEqual(hermesTurns(body), want);
  assert.deepEqual(hermesTurns({ messages: body }), want);
  assert.deepEqual(hermesTurns({ data: body }), want);
  assert.deepEqual(hermesTurns('nonsense'), []);
});

test('session mode: the hub thread id is the Hermes session, only the new message is sent, and the transcript matches the hub (nothing to import)', async () => {
  const hm = await fakeHermes(); const x = await hub(hm);
  try {
    const id = await send(x, 'hello'); await send(x, 'again', id);
    assert.equal(hm.seen[0]!.headers['x-hermes-session-id'], id);
    assert.deepEqual(hm.seen[1]!.body.messages, [{ role: 'user', content: 'again' }], 'no history resent: Hermes holds it');
    assert.equal(((await x.call('GET', '/api/agents')).json as any[])[0].canSync, true);
    assert.deepEqual([(await x.call('POST', `/api/threads/${id}/sync`)).json.status, x.store.history(id).length], ['in-sync', 4]);
  } finally { x.close(); hm.close(); }
});

test('typed elsewhere in the same session: imported once, tagged, undoable, wrapped or bare body alike', async () => {
  for (const shape of ['object', 'array'] as const) {
    const hm = await fakeHermes(shape); const x = await hub(hm);
    try {
      const id = await send(x, 'hello');
      hm.sessions.get(id)!.push({ role: 'user', content: 'typed in the Hermes CLI', timestamp: 1_800_000_200 }, { role: 'assistant', content: 'CLI answer', timestamp: 1_800_000_205 });
      const r = (await x.call('POST', `/api/threads/${id}/sync`)).json;
      assert.deepEqual([r.status, r.imported], ['imported', 2]);
      const ev = x.store.events(id).filter((e) => e.fromAgent);
      assert.equal(ev[0]!.ts, 1_800_000_200_000);
      assert.equal(x.store.history(id).length, 4);
      assert.equal((await x.call('POST', `/api/threads/${id}/sync`)).json.imported, 0, 'never duplicated');
      assert.equal((await x.call('POST', `/api/threads/${id}/sync/undo`, { batch: r.batch })).status, 200);
      assert.equal((await x.call('POST', `/api/threads/${id}/sync`)).json.imported, 0, 'and not brought back');
    } finally { x.close(); hm.close(); }
  }
});

test('deleted session: reported as gone, transcript untouched. A session owned by another surface (409): reported, nothing imported, nothing lost', async () => {
  const hm = await fakeHermes(); const x = await hub(hm);
  try {
    const id = await send(x, 'keep me'); const mine = JSON.stringify(x.store.events(id));
    hm.sessions.delete(id);
    assert.equal((await x.call('POST', `/api/threads/${id}/sync`)).json.status, 'gone');
    hm.foreign.add(id);
    const r = (await x.call('POST', `/api/threads/${id}/sync`)).json;
    assert.equal(r.status, 'unavailable'); assert.match(r.reason, /another surface/);
    assert.equal(JSON.stringify(x.store.events(id)), mine);
  } finally { x.close(); hm.close(); }
});

test('a chat that was hub-sent before gets its history sent once when session mode starts; without session: true nothing changes', async () => {
  const hm = await fakeHermes(); const x = await hub(hm, false);
  try {
    const id = await send(x, 'old one'); // hub-sent: history in every request, no session header
    assert.equal(hm.seen[0]!.headers['x-hermes-session-id'], undefined);
    assert.equal(((await x.call('GET', '/api/agents')).json as any[])[0].canSync, false);
    assert.equal((await x.call('POST', `/api/threads/${id}/sync`)).json.supported, false);
  } finally { x.close(); hm.close(); }
  const hm2 = await fakeHermes(); const y = await hub(hm2, true);
  try {
    y.store.createThread('t1', 'hm', 'earlier chat'); // a hub chat from before session mode, with history, unknown to Hermes
    y.store.append({ type: 'USER_MESSAGE', text: 'earlier question', seq: 1, threadId: 't1', runId: 'r0', ts: 1 } as any);
    y.store.append({ type: 'TEXT_MESSAGE_START', messageId: 'm', role: 'assistant', seq: 2, threadId: 't1', runId: 'r0', ts: 1 } as any);
    y.store.append({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'm', delta: 'earlier answer', seq: 3, threadId: 't1', runId: 'r0', ts: 1 } as any);
    y.store.append({ type: 'RUN_FINISHED', seq: 4, threadId: 't1', runId: 'r0', ts: 1 } as any);
    await send(y, 'continue', 't1');
    assert.deepEqual(hm2.seen[0]!.body.messages.map((m: any) => m.content), ['earlier question', 'earlier answer', 'continue'], 'seeded once');
    await send(y, 'more', 't1');
    assert.deepEqual(hm2.seen[1]!.body.messages.map((m: any) => m.content), ['more'], 'then only the new message');
  } finally { y.close(); hm2.close(); }
});
