// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { cleanTitle } from '../src/core/manager.ts';
import type { HubConfig } from '../src/core/config.ts';
import type { AnyStoredEvent } from '../src/core/events.ts';
import type { AutoOptions } from '../src/server/auto-organize.ts';
import { createHub } from '../src/server/index.ts';
import { Store } from '../src/server/store.ts';
import { isPlaceholderTitle } from '../src/server/titles.ts';

/** A fake OpenAI-compatible endpoint. It answers a title request or a project request, and tracks how many calls overlap. */
async function fakeLlm(o: { title?: (body: any) => string; project?: string; status?: number; delay?: number } = {}) {
  const seen: any[] = [];
  let inflight = 0, maxInflight = 0;
  const server: Server = createServer(async (req, res) => {
    let s = ''; for await (const c of req) s += c;
    const body = JSON.parse(s);
    seen.push(body);
    inflight++; maxInflight = Math.max(maxInflight, inflight);
    if (o.delay) await new Promise((r) => setTimeout(r, o.delay));
    inflight--;
    if (o.status) { res.writeHead(o.status); return res.end('nope'); }
    const isTitle = String(body.messages?.[0]?.content).includes('You name chats');
    const content = isTitle ? (o.title ? o.title(body) : '{"title": "Fix nightly backup job"}') : (o.project ?? '{"projectId": null, "confidence": 0, "reason": ""}');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ model: 'fake-small', choices: [{ message: { role: 'assistant', content } }] }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { seen, maxInflight: () => maxInflight, titleCalls: () => seen.filter((b) => String(b.messages?.[0]?.content).includes('You name chats')).length, baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`, close: () => { server.closeAllConnections(); server.close(); } };
}

const until = async (f: () => boolean | Promise<boolean>, ms = 5000) => { const t0 = Date.now(); while (!(await f())) { if (Date.now() - t0 > ms) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 15)); } };
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const LONG = 'my nightly backup job keeps failing with a permission error on the remote share and I do not know where to look first';

/** A chat created the way the hub does it (the title is the first words of the message) with an assistant reply, stamped at ts. */
function seedChat(store: Store, id: string, message: string, o: { title?: string; reply?: boolean; ts?: number } = {}) {
  const ts = o.ts ?? 1000;
  store.createThread(id, 'a', o.title ?? message);
  store.append({ type: 'USER_MESSAGE', text: message, seq: store.nextSeq(id), threadId: id, runId: 'r', ts } as AnyStoredEvent);
  if (o.reply !== false) {
    store.append({ type: 'TEXT_MESSAGE_START', messageId: 'm', role: 'assistant', seq: store.nextSeq(id), threadId: id, runId: 'r', ts } as AnyStoredEvent);
    store.append({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'm', delta: 'an answer', seq: store.nextSeq(id), threadId: id, runId: 'r', ts } as AnyStoredEvent);
    store.append({ type: 'RUN_FINISHED', seq: store.nextSeq(id), threadId: id, runId: 'r', ts } as AnyStoredEvent);
  }
}

type HubOpts = { store?: Store; llm: { baseUrl: string }; titles?: boolean; organize?: boolean; auto?: AutoOptions; maxChars?: number };
async function hub(o: HubOpts) {
  const store = o.store ?? new Store(':memory:');
  if (!store.listProjects().length) store.createProject('p-back', 'Backups');
  store.setSetting('manager', JSON.stringify({ enabled: true, baseUrl: o.llm.baseUrl, model: 'small', retries: 0, maxChars: o.maxChars, autoTitle: o.titles !== false, autoOrganize: o.organize === true, autoThreshold: 90 }));
  const cfg: HubConfig = { host: '127.0.0.1', port: 0, dataDir: ':memory:', allowedHosts: [], agents: [] };
  const { server } = await createHub(cfg, { store, auto: { tickMs: 20, settleMs: 0, gapMs: 0, backoffBaseMs: 60_000, ...o.auto } });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const call = async (method: string, path: string, body?: unknown) => {
    const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, json: (await r.json()) as any };
  };
  return { call, store, close: () => { server.closeAllConnections(); server.close(); } };
}

test('cleanTitle: one line, no quotes or markdown, at most 6 words and 60 characters', () => {
  assert.equal(cleanTitle('"Fix the nightly backup job."'), 'Fix the nightly backup job');
  assert.equal(cleanTitle('**Nginx** redirect loop\nsecond line'), 'Nginx redirect loop');
  assert.equal(cleanTitle('“Waarom faalt mijn back-up?”'), 'Waarom faalt mijn back-up?', 'the language of the chat is kept');
  assert.equal(cleanTitle('one two three four five six seven eight'), 'one two three four five six');
  assert.equal(cleanTitle('x'.repeat(70)), undefined);
  for (const bad of ['', '   ', '""', null, 42, undefined]) assert.equal(cleanTitle(bad), undefined);
});

test('isPlaceholderTitle: generic, pasted, cut-off and long titles are placeholders; short real ones are not', () => {
  for (const t of ['New chat', 'untitled', 'Hello', '  hi ', '']) assert.equal(isPlaceholderTitle(t, 'anything'), true, `"${t}"`);
  assert.equal(isPlaceholderTitle(LONG.slice(0, 80), LONG), true, 'the first words of a longer first message');
  assert.equal(isPlaceholderTitle('a'.repeat(70), 'b'), true, 'longer than 60 characters');
  assert.equal(isPlaceholderTitle('line one\nline two', 'x'), true, 'multi-line');
  assert.equal(isPlaceholderTitle('fix nginx redirect', 'fix nginx redirect'), false, 'a short message that is its own title is fine');
  assert.equal(isPlaceholderTitle('Nginx redirect loop', 'fix the redirect loop in nginx please'), false, 'a real title');
  assert.equal(isPlaceholderTitle('one two three four five six seven eight', 'one two three four five six seven eight'), true, 'more than six words and just the message');
});

test('a settled chat with a placeholder title is renamed, logged, and marked as auto-titled', async () => {
  const llm = await fakeLlm();
  const store = new Store(':memory:');
  seedChat(store, 't1', LONG);
  const h = await hub({ store, llm });
  try {
    await until(() => store.getThread('t1')!.titleSource === 'auto');
    assert.equal(store.getThread('t1')!.title, 'Fix nightly backup job');
    const log = (await h.call('GET', '/api/auto/titles')).json.titles;
    assert.equal(log.length, 1);
    assert.deepEqual([log[0].threadId, log[0].oldTitle, log[0].newTitle, log[0].undoneAt], ['t1', LONG.slice(0, 80), 'Fix nightly backup job', null]);
    assert.equal((await h.call('GET', '/api/threads')).json.find((x: any) => x.id === 't1').titleSource, 'auto');
    assert.equal((await h.call('GET', '/api/settings')).json.manager.auto.renamed, 1);
  } finally { h.close(); llm.close(); }
});

test('titles that are fine, titles the user set, and chats without a reply are left alone and cost no model call', async () => {
  const llm = await fakeLlm();
  const store = new Store(':memory:');
  seedChat(store, 'fine', 'fix nginx redirect');                       // a short message that is its own title
  seedChat(store, 'real', 'please look at this', { title: 'Nginx redirect loop' });
  seedChat(store, 'mine', LONG);                                        // placeholder, but the user named it
  seedChat(store, 'noreply', LONG + ' again', { reply: false });
  store.setThreadTitle('mine', 'My own name'); // set by hand before the worker starts, so there is no race with it
  const h = await hub({ store, llm });
  try {
    await pause(400);
    assert.equal(llm.titleCalls(), 0, 'no model call for any of them');
    assert.deepEqual(['fine', 'real', 'mine', 'noreply'].map((id) => store.getThread(id)!.title), ['fix nginx redirect', 'Nginx redirect loop', 'My own name', (LONG + ' again').slice(0, 80)]);
    assert.deepEqual(store.listTitleChanges().length, 0);
  } finally { h.close(); llm.close(); }
});

test('a user rename is validated and always wins', async () => {
  const llm = await fakeLlm();
  const h = await hub({ llm, titles: false });
  try {
    seedChat(h.store, 't1', LONG);
    assert.equal((await h.call('PATCH', '/api/threads/t1', { title: '   ' })).status, 400);
    assert.equal((await h.call('PATCH', '/api/threads/t1', { title: 'x'.repeat(121) })).status, 400);
    assert.equal((await h.call('PATCH', '/api/threads/t1', { title: 7 })).status, 400);
    const ok = await h.call('PATCH', '/api/threads/t1', { title: '  Backup permissions  ' });
    assert.deepEqual([ok.json.title, ok.json.titleSource], ['Backup permissions', 'user']);
    assert.equal(h.store.autoTitle('t1', 'Something else'), undefined, 'the auto-titler refuses a user title');
  } finally { h.close(); llm.close(); }
});

test('with automatic renaming off nothing runs in the background, and the manual suggestion is only a suggestion', async () => {
  const llm = await fakeLlm({ title: () => '{"title": "Backup permission error"}' });
  const store = new Store(':memory:');
  seedChat(store, 't1', LONG);
  const h = await hub({ store, llm, titles: false });
  try {
    await pause(300);
    assert.equal(llm.seen.length, 0, 'the worker is off');
    const r = await h.call('POST', '/api/manage/suggest-title', { threadId: 't1' });
    assert.equal(r.status, 200);
    assert.equal(r.json.title, 'Backup permission error');
    assert.equal(store.getThread('t1')!.title, LONG.slice(0, 80), 'nothing was applied');
    assert.equal((await h.call('POST', '/api/manage/suggest-title', { threadId: 'nope' })).status, 404);
  } finally { h.close(); llm.close(); }
});

test('undo restores the old title, marks it as the user\'s so it is not renamed again, and cannot be repeated', async () => {
  const llm = await fakeLlm();
  const store = new Store(':memory:');
  seedChat(store, 't1', LONG);
  const h = await hub({ store, llm });
  try {
    await until(() => store.getThread('t1')!.titleSource === 'auto');
    const id = (await h.call('GET', '/api/auto/titles')).json.titles[0].id;
    const undo = await h.call('POST', `/api/auto/titles/${id}/undo`);
    assert.equal(undo.status, 200);
    assert.deepEqual([undo.json.thread.title, undo.json.thread.titleSource], [LONG.slice(0, 80), 'user']);
    assert.ok(undo.json.change.undoneAt);
    const calls = llm.seen.length;
    await pause(250);
    assert.equal(llm.seen.length, calls, 'not looked at again');
    assert.equal((await h.call('POST', `/api/auto/titles/${id}/undo`)).status, 409);
    assert.equal((await h.call('POST', '/api/auto/titles/999/undo')).status, 404);
  } finally { h.close(); llm.close(); }
});

test('undo refuses when the user has renamed the chat since', async () => {
  const llm = await fakeLlm();
  const store = new Store(':memory:');
  seedChat(store, 't1', LONG);
  const h = await hub({ store, llm });
  try {
    await until(() => store.getThread('t1')!.titleSource === 'auto');
    await h.call('PATCH', '/api/threads/t1', { title: 'Renamed by me' });
    const id = (await h.call('GET', '/api/auto/titles')).json.titles[0].id;
    assert.equal((await h.call('POST', `/api/auto/titles/${id}/undo`)).status, 409);
    assert.equal(store.getThread('t1')!.title, 'Renamed by me');
  } finally { h.close(); llm.close(); }
});

test('sorting and renaming share one queue: never two model calls at once, one rate limit', async () => {
  const llm = await fakeLlm({ delay: 40, project: '{"projectId": "p-back", "confidence": 0.5, "reason": "maybe"}' });
  const store = new Store(':memory:');
  for (let i = 0; i < 3; i++) seedChat(store, `t${i}`, `${LONG} number ${i}`);
  const h = await hub({ store, llm, organize: true, titles: true });
  try {
    await until(() => store.listTitleChanges().length === 3 && llm.seen.length >= 6);
    assert.equal(llm.maxInflight(), 1, 'concurrency 1');
  } finally { h.close(); llm.close(); }
});

test('a failing endpoint is counted and backed off for titles too', async () => {
  const llm = await fakeLlm({ status: 500 });
  const store = new Store(':memory:');
  seedChat(store, 't1', LONG); seedChat(store, 't2', LONG + ' two');
  const h = await hub({ store, llm });
  try {
    await until(() => llm.seen.length === 1);
    await pause(400);
    assert.equal(llm.seen.length, 1, 'one failed call, then it waits');
    const a = (await h.call('GET', '/api/settings')).json.manager.auto;
    assert.equal(a.failed, 1);
    assert.ok(a.backoffUntil > Date.now());
    assert.equal(store.getThread('t1')!.titleSource, 'default');
  } finally { h.close(); llm.close(); }
});

test('switching renaming off stops the worker', async () => {
  const llm = await fakeLlm({ delay: 250 });
  const store = new Store(':memory:');
  for (let i = 0; i < 4; i++) seedChat(store, `t${i}`, `${LONG} number ${i}`);
  const h = await hub({ store, llm });
  try {
    await until(() => llm.seen.length === 1);
    const off = await h.call('PUT', '/api/settings', { manager: { enabled: true, baseUrl: llm.baseUrl, model: 'small', autoTitle: false } });
    assert.equal(off.json.manager.autoTitle, false);
    await pause(600);
    assert.equal(llm.seen.length, 1, 'no further calls');
    assert.equal(store.listTitleChanges().length, 0, 'the answer that arrived after switching off was dropped');
  } finally { h.close(); llm.close(); }
});

test('settings: the title toggle defaults to off and persists', async () => {
  const llm = await fakeLlm();
  const h = await hub({ llm, titles: false });
  try {
    assert.equal((await h.call('GET', '/api/settings')).json.manager.autoTitle, false);
    const on = await h.call('PUT', '/api/settings', { manager: { enabled: true, baseUrl: llm.baseUrl, model: 'small', autoTitle: true } });
    assert.equal(on.json.manager.autoTitle, true);
    assert.equal((await h.call('GET', '/api/settings')).json.manager.autoTitle, true);
  } finally { h.close(); llm.close(); }
});

test('the title request respects data minimisation and carries no tools', async () => {
  const llm = await fakeLlm();
  const store = new Store(':memory:');
  seedChat(store, 't1', `secret-start ${'x'.repeat(3000)} secret-end`);
  const h = await hub({ store, llm, maxChars: 80 });
  try {
    await until(() => llm.titleCalls() === 1);
    const sent = JSON.stringify(llm.seen[0].messages);
    assert.ok(sent.includes('secret-start') && !sent.includes('secret-end'));
    assert.ok(!llm.seen[0].tools);
  } finally { h.close(); llm.close(); }
});

test('an older database gets the title columns in place and its chats count as default-titled', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tropilla-title-'));
  try {
    const old = new DatabaseSync(join(dir, 'hub.db'));
    old.exec(`CREATE TABLE threads (id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, title TEXT NOT NULL, created_at INTEGER NOT NULL, project_id TEXT);
      CREATE TABLE events (thread_id TEXT NOT NULL, seq INTEGER NOT NULL, run_id TEXT NOT NULL, type TEXT NOT NULL, json TEXT NOT NULL, ts INTEGER NOT NULL, PRIMARY KEY (thread_id, seq));
      CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO threads VALUES ('t-old', 'a', 'An old title', 5, NULL);`);
    old.close();
    const store = new Store(dir);
    assert.equal(store.getThread('t-old')!.titleSource, 'default');
    assert.equal(new Store(dir).listThreads().length, 1, 'opening it twice is fine');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
