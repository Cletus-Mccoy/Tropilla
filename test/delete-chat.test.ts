// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { AnyStoredEvent, HubEventBody } from '../src/core/events.ts';
import { createHub } from '../src/server/index.ts';
import { Store } from '../src/server/store.ts';

const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
const until = async (f: () => boolean | Promise<boolean>, ms = 6000) => { const t0 = Date.now(); while (!(await f())) { if (Date.now() - t0 > ms) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 25)); } };

let n = 0;
function chat(s: Store, id: string, words: string) {
  s.createThread(id, 'a1', `Chat ${id}`);
  const bodies: (HubEventBody | { type: 'USER_MESSAGE'; text: string })[] = [
    { type: 'USER_MESSAGE', text: `question about ${words}` }, { type: 'RUN_STARTED' },
    { type: 'TEXT_MESSAGE_START', messageId: `m-${id}`, role: 'assistant' }, { type: 'TEXT_MESSAGE_CONTENT', messageId: `m-${id}`, delta: `answer about ${words}` },
    { type: 'TEXT_MESSAGE_END', messageId: `m-${id}` }, { type: 'RUN_FINISHED' },
  ];
  for (const b of bodies) s.append({ ...b, seq: s.nextSeq(id), threadId: id, runId: 'r1', ts: 1000 + ++n } as AnyStoredEvent);
}

test('store: deleting a chat removes its thread, events, search index and per-chat rows, keeps usage numbers and leaves other chats alone', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tropilla-del-'));
  const s = new Store(dir);
  chat(s, 'gone', 'pelicans'); chat(s, 'kept', 'herons');
  for (const id of ['gone', 'kept']) {
    s.autoTitle(id, `Auto ${id}`);
    const p = s.createProject(`p-${id}`, `Project ${id}`); s.autoMove(id, p.id, 0.9, 'fits');
    s.importTurns(id, [{ role: 'user', text: `typed in the agent ${id}` }]);
    s.stats.recordActivity('chat_created', 'a1', id);
    s.stats.recordRun({ runId: `run-${id}`, threadId: id, agentId: 'a1', ts: Date.now(), model: null, durationMs: 10, ttftMs: 1, outChars: 5, promptTokens: 1, completionTokens: 1, estimated: false, toolCalls: 0, status: 'ok' });
  }
  assert.ok(s.search('pelicans').length > 0);

  assert.equal(s.deleteThread('gone'), true);
  assert.equal(s.deleteThread('gone'), false, 'a second delete finds nothing');
  assert.equal(s.getThread('gone'), undefined);
  assert.deepEqual(s.events('gone'), []);
  assert.deepEqual(s.search('pelicans'), [], 'no search hit for a deleted chat');
  assert.equal(s.listTitleChanges().some((c) => c.threadId === 'gone'), false);
  assert.equal(s.listAutoMoves().some((m) => m.threadId === 'gone'), false);
  assert.equal(s.stats.activity().some((a) => a.threadId === 'gone'), false);
  assert.equal(s.stats.runsForThread('gone').length, 1, 'usage numbers (no text) are kept so the totals stay right');

  const db = new DatabaseSync(join(dir, 'hub.db'));
  for (const t of ['events', 'title_changes', 'auto_moves', 'sync_batches', 'search_docs', 'search_state']) {
    assert.equal((db.prepare(`SELECT COUNT(*) AS c FROM ${t} WHERE thread_id='gone'`).get() as { c: number }).c, 0, `${t} has no rows of the deleted chat`);
    assert.ok((db.prepare(`SELECT COUNT(*) AS c FROM ${t} WHERE thread_id='kept'`).get() as { c: number }).c > 0, `${t} still has the other chat's rows`);
  }
  db.close();
  assert.ok(s.getThread('kept'));
  assert.ok(s.search('herons').length > 0);
  assert.ok(s.events('kept').length > 0);
});

/** An OpenAI-style agent that starts a reply and then holds the stream open until released. */
async function slowAgent() {
  const open: ServerResponse[] = [];
  const server = createServer(async (req, res) => {
    for await (const _ of req) void _;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'thinking' }, finish_reason: null }] })}\n\n`);
    open.push(res);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
    release: () => { for (const r of open.splice(0)) { r.write('data: [DONE]\n\n'); r.end(); } },
    close: () => { server.closeAllConnections(); server.close(); },
  };
}

async function hub(baseUrl: string, token?: string) {
  const store = new Store(':memory:');
  const { server } = await createHub({ host: '127.0.0.1', port: 0, dataDir: ':memory:', allowedHosts: [], agents: [{ id: 'slow', type: 'openai-compat', options: { baseUrl } }] }, { store, ...(token ? { token } : {}) });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const call = async (method: string, path: string, body?: unknown, auth = token) => {
    const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(auth ? { authorization: `Bearer ${auth}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, json: (await r.json().catch(() => ({}))) as any };
  };
  return { store, call, close: () => { server.closeAllConnections(); server.close(); } };
}

test('DELETE /api/threads/:id: 404 for an unknown chat, 409 while a reply runs, 200 once stopped; the chat is gone from the list and the log, and audited', async () => {
  const agent = await slowAgent();
  const h = await hub(agent.baseUrl);
  try {
    assert.equal((await h.call('DELETE', '/api/threads/nope')).status, 404);
    const run = await h.call('POST', '/api/runs', { agentId: 'slow', message: 'hello there' });
    assert.equal(run.status, 202);
    const id = run.json.threadId as string;
    await until(async () => !!(await h.call('GET', '/api/threads')).json.find((t: any) => t.id === id)?.running);

    const busy = await h.call('DELETE', `/api/threads/${id}`);
    assert.equal(busy.status, 409);
    assert.equal(busy.json.code, 'RUN_ACTIVE');
    assert.match(busy.json.error, /stop it first/);
    assert.ok(h.store.getThread(id), 'a refused delete keeps the chat');

    assert.equal((await h.call('POST', `/api/threads/${id}/cancel`)).status, 202);
    await until(async () => !(await h.call('GET', '/api/threads')).json.find((t: any) => t.id === id)?.running);
    const del = await h.call('DELETE', `/api/threads/${id}`);
    assert.equal(del.status, 200);
    assert.deepEqual(del.json, { ok: true });
    assert.equal((await h.call('GET', '/api/threads')).json.some((t: any) => t.id === id), false);
    assert.equal((await h.call('GET', `/api/threads/${id}/events`)).status, 404);
    assert.equal((await h.call('POST', '/api/runs', { agentId: 'slow', threadId: id, message: 'again' })).status, 404, 'a deleted chat takes no new message');
    assert.deepEqual(h.store.events(id), []);
    const audit = h.store.audit.list({ kind: 'thread_deleted' });
    assert.equal(audit.length, 1);
    assert.equal(audit[0]!.detail, `chat ${id}`, 'the id only, never the title');
    assert.equal((await h.call('DELETE', `/api/threads/${id}`)).status, 404);
  } finally { agent.release(); h.close(); agent.close(); }
});

test('DELETE /api/threads/:id: a read-only API token cannot delete a chat', async () => {
  const agent = await slowAgent();
  const h = await hub(agent.baseUrl, 'hub-test-token');
  try {
    h.store.createThread('t1', 'slow', 'Keep me');
    const tok = await h.call('POST', '/api/tokens', { name: 'ro', readOnly: true });
    assert.equal(tok.status, 201);
    assert.equal((await h.call('DELETE', '/api/threads/t1', undefined, tok.json.token)).status, 403);
    assert.ok(h.store.getThread('t1'));
    assert.equal((await h.call('DELETE', '/api/threads/t1')).status, 200);
  } finally { h.close(); agent.close(); }
});

test('page: delete has a confirm step that says the agent session is kept, handles a running reply, and other tabs drop a deleted chat', () => {
  assert.match(html, /<button id="delbtn" class="ghost mini iconbtn" hidden aria-label="Delete chat"/);
  assert.match(html, /<div id="delbar" hidden role="alert"><span id="deltx"><\/span><button id="delok"[^>]*>Delete chat<\/button><button id="delno"[^>]*>Keep it<\/button>/);
  assert.match(html, /The agent's own copy of the conversation \(its session in the agent\) is not deleted\./);
  assert.match(html, /Stop it first, then delete the chat\./);
  assert.match(html, /api\(`\/api\/threads\/\$\{id\}`, \{ method: 'DELETE' \}\)/);
  assert.match(html, /j\.code === 'RUN_ACTIVE'/);
  assert.match(html, /const gone = threadId && threadList\.some\(\(t\) => t\.id === threadId\) && !list\.some\(\(t\) => t\.id === threadId\)/, 'a chat that was listed and no longer is closes in this tab');
  assert.match(html, /if \(n !== refreshN\) return;/, 'a stale list answer cannot close a chat made since');
  assert.match(html, /del\.onclick = \(e\) => \{ e\.stopPropagation\(\);/, 'the sidebar delete does not also open the row twice');
  assert.match(html, /thread_deleted: 'Chat deleted'/);
});
