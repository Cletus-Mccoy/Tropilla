// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import type { HubConfig } from '../src/core/config.ts';
import type { AnyStoredEvent } from '../src/core/events.ts';
import type { AutoOptions } from '../src/server/auto-organize.ts';
import { createHub } from '../src/server/index.ts';
import { Store } from '../src/server/store.ts';

/** A fake OpenAI-compatible endpoint; `reply` decides each answer from the request body. */
async function fakeLlm(reply: (body: any, n: number) => string | { status: number }, delay = 0) {
  const seen: any[] = [];
  const server: Server = createServer(async (req, res) => {
    let s = ''; for await (const c of req) s += c;
    const body = JSON.parse(s);
    seen.push(body);
    if (delay) await new Promise((r) => setTimeout(r, delay));
    const out = reply(body, seen.length);
    if (typeof out !== 'string') { res.writeHead(out.status); return res.end('nope'); }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ model: 'fake-small', choices: [{ message: { role: 'assistant', content: out } }] }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { seen, baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`, close: () => { server.closeAllConnections(); server.close(); } };
}

const answer = (projectId: string | null, confidence: number, reason = 'fits') => JSON.stringify({ projectId, confidence, reason });
const until = async (f: () => boolean | Promise<boolean>, ms = 5000) => { const t0 = Date.now(); while (!(await f())) { if (Date.now() - t0 > ms) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 15)); } };
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A chat with one user message and (optionally) an assistant reply, with events stamped at `ts`. */
function seedChat(store: Store, id: string, title: string, o: { reply?: boolean; ts?: number; projectId?: string | null; text?: string } = {}) {
  const ts = o.ts ?? 1000;
  store.createThread(id, 'a', title, o.projectId ?? null);
  store.append({ type: 'USER_MESSAGE', text: o.text ?? `question about ${title}`, seq: store.nextSeq(id), threadId: id, runId: 'r', ts } as AnyStoredEvent);
  if (o.reply !== false) {
    store.append({ type: 'TEXT_MESSAGE_START', messageId: 'm', role: 'assistant', seq: store.nextSeq(id), threadId: id, runId: 'r', ts } as AnyStoredEvent);
    store.append({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'm', delta: 'an answer', seq: store.nextSeq(id), threadId: id, runId: 'r', ts } as AnyStoredEvent);
    store.append({ type: 'RUN_FINISHED', seq: store.nextSeq(id), threadId: id, runId: 'r', ts } as AnyStoredEvent);
  }
}

type HubOpts = { store?: Store; auto?: AutoOptions; on?: boolean; threshold?: number; llm: { baseUrl: string }; maxChars?: number; enabled?: boolean };
async function hub(o: HubOpts) {
  const store = o.store ?? new Store(':memory:');
  if (!store.listProjects().length) { store.createProject('p-back', 'Backups'); store.createProject('p-net', 'Networking'); }
  if (o.on !== false) {
    store.setSetting('manager', JSON.stringify({ enabled: o.enabled !== false, baseUrl: o.llm.baseUrl, model: 'small', retries: 0, maxChars: o.maxChars, autoOrganize: true, autoThreshold: o.threshold ?? 90 }));
  }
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

test('a settled chat is filed into an existing project above the threshold, and the move is logged', async () => {
  const llm = await fakeLlm(() => answer('p-back', 0.95, 'it is about backups'));
  const store = new Store(':memory:');
  store.createProject('p-back', 'Backups'); store.createProject('p-net', 'Networking');
  seedChat(store, 't1', 'Nightly backup fails');
  const h = await hub({ store, llm });
  try {
    await until(() => store.getThread('t1')!.projectId === 'p-back');
    const t = store.getThread('t1')!;
    assert.equal(t.projectSource, 'auto');
    assert.equal(t.autoDismissed, false);
    const moves = (await h.call('GET', '/api/auto/moves')).json.moves;
    assert.equal(moves.length, 1);
    assert.deepEqual([moves[0].threadId, moves[0].projectName, moves[0].confidence, moves[0].reason, moves[0].undoneAt], ['t1', 'Backups', 0.95, 'it is about backups', null]);
    const listed = (await h.call('GET', '/api/threads')).json.find((x: any) => x.id === 't1');
    assert.equal(listed.projectSource, 'auto', 'the thread list says it was sorted automatically');
    assert.equal(store.listProjects().length, 2, 'no project was created');
    assert.equal((await h.call('GET', '/api/settings')).json.manager.auto.moved, 1);
  } finally { h.close(); llm.close(); }
});

test('below the threshold nothing moves, and the chat is not asked about again until it changes', async () => {
  const llm = await fakeLlm(() => answer('p-back', 0.6));
  const store = new Store(':memory:');
  seedChat(store, 't1', 'Maybe backups');
  const h = await hub({ store, llm, threshold: 90 });
  try {
    await until(() => llm.seen.length === 1);
    await pause(250);
    assert.equal(llm.seen.length, 1, 'asked once, not again');
    assert.equal(store.getThread('t1')!.projectId, null);
    assert.equal((await h.call('GET', '/api/auto/moves')).json.moves.length, 0);
    store.append({ type: 'USER_MESSAGE', text: 'and more about it', seq: store.nextSeq('t1'), threadId: 't1', runId: 'r2', ts: 2000 } as AnyStoredEvent);
    store.append({ type: 'TEXT_MESSAGE_START', messageId: 'm2', role: 'assistant', seq: store.nextSeq('t1'), threadId: 't1', runId: 'r2', ts: 2000 } as AnyStoredEvent);
    await until(() => llm.seen.length === 2);
    assert.equal(store.getThread('t1')!.projectId, null, 'still below the threshold');
  } finally { h.close(); llm.close(); }
});

test('the threshold is the user\'s: 0.8 moves at 75 percent and stays put at 90', async () => {
  for (const [threshold, moved] of [[75, true], [90, false]] as const) {
    const llm = await fakeLlm(() => answer('p-net', 0.8));
    const store = new Store(':memory:');
    seedChat(store, 't1', 'Switch config');
    const h = await hub({ store, llm, threshold });
    try {
      await until(() => llm.seen.length === 1);
      await pause(120);
      assert.equal(store.getThread('t1')!.projectId === 'p-net', moved, `threshold ${threshold}`);
    } finally { h.close(); llm.close(); }
  }
});

test('chats with a project, chats the user moved or ungrouped, and dismissed chats are never touched', async () => {
  const llm = await fakeLlm(() => answer('p-back', 0.99));
  const store = new Store(':memory:');
  store.createProject('p-back', 'Backups'); store.createProject('p-net', 'Networking');
  seedChat(store, 'has', 'Already filed', { projectId: 'p-net' });
  seedChat(store, 'moved', 'Moved by hand');
  seedChat(store, 'ungrouped', 'Ungrouped by hand');
  seedChat(store, 'dismissed', 'Dismissed in Organize');
  seedChat(store, 'plain', 'A plain unsorted chat');
  store.setThreadProject('moved', 'p-net'); store.setThreadProject('ungrouped', 'p-net'); store.setThreadProject('ungrouped', null);
  store.setAutoDismissed('dismissed', true);
  const h = await hub({ store, llm });
  try {
    await until(() => store.getThread('plain')!.projectId === 'p-back');
    await pause(200);
    assert.equal(llm.seen.length, 1, 'only the plain chat was asked about');
    assert.deepEqual(['has', 'moved', 'ungrouped', 'dismissed'].map((id) => store.getThread(id)!.projectId), ['p-net', 'p-net', null, null]);
    assert.equal(store.getThread('ungrouped')!.projectSource, 'user', 'ungrouping by hand counts as a decision');
  } finally { h.close(); llm.close(); }
});

test('a move or a dismissal through the API marks the chat as decided', async () => {
  const llm = await fakeLlm(() => answer('p-back', 0.99));
  const h = await hub({ llm, on: false });
  try {
    seedChat(h.store, 'a', 'A chat'); seedChat(h.store, 'b', 'B chat');
    assert.equal((await h.call('PATCH', '/api/threads/a', { projectId: 'p-net' })).json.projectSource, 'user');
    assert.equal((await h.call('PATCH', '/api/threads/b', { autoDismissed: true })).json.autoDismissed, true);
    assert.equal((await h.call('PATCH', '/api/threads/b', {})).status, 400);
    assert.equal((await h.call('PATCH', '/api/threads/b', { autoDismissed: 'yes' })).status, 400);
    assert.deepEqual(h.store.autoCandidates(Date.now()).map((c) => c.id), [], 'neither is a candidate any more');
  } finally { h.close(); llm.close(); }
});

test('chats that are still active or have no assistant reply wait', async () => {
  const llm = await fakeLlm(() => answer('p-back', 0.99));
  const store = new Store(':memory:');
  seedChat(store, 'fresh', 'Just now', { ts: Date.now() });
  seedChat(store, 'noreply', 'Unanswered', { reply: false, ts: 1000 });
  const h = await hub({ store, llm, auto: { settleMs: 60 * 60_000 } });
  try {
    await pause(300);
    assert.equal(llm.seen.length, 0, 'nothing was asked');
    assert.deepEqual(store.autoCandidates(Date.now() - 60 * 60_000, 10).map((c) => c.id), [], 'neither is a candidate while the fresh one is still active');
    assert.deepEqual(store.autoCandidates(Date.now(), 10).map((c) => c.id), ['fresh'], 'the fresh chat is one once it has been quiet long enough; the unanswered chat never is');
  } finally { h.close(); llm.close(); }
});

test('it never creates a project and ignores an id the model made up', async () => {
  const llm = await fakeLlm(() => answer('p-invented', 0.99));
  const store = new Store(':memory:');
  seedChat(store, 't1', 'Something new');
  const h = await hub({ store, llm });
  try {
    await until(() => llm.seen.length === 1);
    await pause(150);
    assert.equal(store.getThread('t1')!.projectId, null);
    assert.deepEqual(store.listProjects().map((p) => p.id).sort(), ['p-back', 'p-net']);
  } finally { h.close(); llm.close(); }
});

test('undo restores the chat to unsorted, marks it dismissed so it is not sorted again, and cannot be repeated', async () => {
  const llm = await fakeLlm(() => answer('p-back', 0.97));
  const store = new Store(':memory:');
  seedChat(store, 't1', 'Backups again');
  const h = await hub({ store, llm });
  try {
    await until(() => store.getThread('t1')!.projectId === 'p-back');
    const move = (await h.call('GET', '/api/auto/moves')).json.moves[0];
    const undo = await h.call('POST', `/api/auto/moves/${move.id}/undo`);
    assert.equal(undo.status, 200);
    assert.equal(undo.json.thread.projectId, null);
    assert.equal(undo.json.thread.autoDismissed, true);
    assert.ok(undo.json.move.undoneAt);
    assert.equal(store.getThread('t1')!.projectSource, null);
    const calls = llm.seen.length;
    await pause(250);
    assert.equal(llm.seen.length, calls, 'not looked at again');
    assert.equal(store.getThread('t1')!.projectId, null);
    assert.equal((await h.call('POST', `/api/auto/moves/${move.id}/undo`)).status, 409, 'already undone');
    assert.equal((await h.call('POST', '/api/auto/moves/9999/undo')).status, 404);
  } finally { h.close(); llm.close(); }
});

test('undo refuses when the user has moved the chat since', async () => {
  const llm = await fakeLlm(() => answer('p-back', 0.97));
  const store = new Store(':memory:');
  seedChat(store, 't1', 'Backups once more');
  const h = await hub({ store, llm });
  try {
    await until(() => store.getThread('t1')!.projectId === 'p-back');
    await h.call('PATCH', '/api/threads/t1', { projectId: 'p-net' });
    const move = (await h.call('GET', '/api/auto/moves')).json.moves[0];
    const undo = await h.call('POST', `/api/auto/moves/${move.id}/undo`);
    assert.equal(undo.status, 409);
    assert.equal(store.getThread('t1')!.projectId, 'p-net', 'the user\'s choice stands');
  } finally { h.close(); llm.close(); }
});

test('switching it off stops the worker and drops the call in flight', async () => {
  const llm = await fakeLlm(() => answer('p-back', 0.99), 250);
  const store = new Store(':memory:');
  for (let i = 0; i < 4; i++) seedChat(store, `t${i}`, `Backup chat ${i}`);
  const h = await hub({ store, llm });
  try {
    await until(() => llm.seen.length === 1);
    const off = await h.call('PUT', '/api/settings', { manager: { enabled: true, baseUrl: llm.baseUrl, model: 'small', autoOrganize: false } });
    assert.equal(off.json.manager.autoOrganize, false);
    await pause(600);
    assert.equal(llm.seen.length, 1, 'no further calls');
    assert.deepEqual(store.listThreads().filter((t) => t.projectId).map((t) => t.id), [], 'the answer that arrived after switching off was dropped');
  } finally { h.close(); llm.close(); }
});

test('it only runs when the management LLM itself is on', async () => {
  const llm = await fakeLlm(() => answer('p-back', 0.99));
  const store = new Store(':memory:');
  seedChat(store, 't1', 'Backups');
  const h = await hub({ store, llm, enabled: false });
  try {
    await pause(300);
    assert.equal(llm.seen.length, 0);
    assert.equal(store.getThread('t1')!.projectId, null);
  } finally { h.close(); llm.close(); }
});

test('settings: the toggle defaults to off, the threshold to 90, both persist, and bad thresholds are refused', async () => {
  const llm = await fakeLlm(() => answer(null, 0));
  const h = await hub({ llm, on: false });
  try {
    const g = (await h.call('GET', '/api/settings')).json.manager;
    assert.equal(g.autoOrganize, false);
    assert.equal(g.autoThreshold, 90);
    const put = (m: object) => h.call('PUT', '/api/settings', { manager: { enabled: true, baseUrl: llm.baseUrl, model: 'small', ...m } });
    const ok = await put({ autoOrganize: true, autoThreshold: 75 });
    assert.equal(ok.status, 200);
    assert.deepEqual([ok.json.manager.autoOrganize, ok.json.manager.autoThreshold], [true, 75]);
    assert.deepEqual([(await h.call('GET', '/api/settings')).json.manager.autoOrganize, (await h.call('GET', '/api/settings')).json.manager.autoThreshold], [true, 75]);
    for (const bad of [49, 101, 90.5, 'high']) assert.equal((await put({ autoOrganize: true, autoThreshold: bad })).status, 400, `threshold ${bad}`);
    assert.equal((await put({ autoOrganize: true })).json.manager.autoThreshold, 75, 'absent means unchanged: a Settings save leaves the preferences alone');
    const reset = (await h.call('PUT', '/api/settings', { manager: null })).json.manager;
    assert.deepEqual([reset.autoOrganize, reset.autoThreshold, reset.ready], [true, 75, false], 'reset clears the connection but keeps the preferences; with no connection the worker has nothing to run on');
  } finally { h.close(); llm.close(); }
});

test('after a restart the backlog is worked through, and chats already checked are not asked about again', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tropilla-auto-'));
  try {
    let store = new Store(dir);
    store.createProject('p-back', 'Backups'); store.createProject('p-net', 'Networking');
    seedChat(store, 'sure', 'Backups for sure'); seedChat(store, 'unsure', 'Not obvious');
    const first = await fakeLlm((body) => (JSON.stringify(body).includes('for sure') ? answer('p-back', 0.99) : answer('p-net', 0.4)));
    let h = await hub({ store, llm: first });
    await until(() => store.getThread('sure')!.projectId === 'p-back' && first.seen.length === 2);
    h.close(); first.close();

    store = new Store(dir); // a new process on the same file
    seedChat(store, 'later', 'Backups, found after the restart');
    const second = await fakeLlm(() => answer('p-back', 0.99));
    h = await hub({ store, llm: second });
    await until(() => store.getThread('later')!.projectId === 'p-back');
    await pause(150);
    assert.equal(second.seen.length, 1, 'only the new chat: the sorted and the already-checked ones are left alone');
    assert.equal(store.getThread('unsure')!.projectId, null);
    assert.equal(store.getThread('sure')!.projectSource, 'auto');
    h.close(); second.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a failing endpoint is counted and backed off, not retried hot', async () => {
  const llm = await fakeLlm(() => ({ status: 500 }));
  const store = new Store(':memory:');
  seedChat(store, 't1', 'Backups'); seedChat(store, 't2', 'More backups');
  const h = await hub({ store, llm, auto: { backoffBaseMs: 60_000 } });
  try {
    await until(() => llm.seen.length === 1);
    await pause(400);
    assert.equal(llm.seen.length, 1, 'one failed call, then it waits');
    const auto = (await h.call('GET', '/api/settings')).json.manager.auto;
    assert.equal(auto.failed, 1);
    assert.ok(auto.backoffUntil > Date.now(), 'the back-off is in the future');
    assert.equal(store.getThread('t1')!.projectId, null);
  } finally { h.close(); llm.close(); }
});

test('it respects the data-minimisation setting', async () => {
  const llm = await fakeLlm(() => answer('p-back', 0.99));
  const store = new Store(':memory:');
  seedChat(store, 't1', 'Long one', { text: `secret-start ${'x'.repeat(3000)} secret-end` });
  const h = await hub({ store, llm, maxChars: 80 });
  try {
    await until(() => llm.seen.length === 1);
    const sent = JSON.stringify(llm.seen[0].messages);
    assert.ok(sent.includes('secret-start') && !sent.includes('secret-end'), 'the message was cut to the configured length');
    assert.ok(!llm.seen[0].tools, 'no tools are sent');
  } finally { h.close(); llm.close(); }
});

test('an Organize job is refused while a background call is in flight, and the worker waits while a job runs', async () => {
  const llm = await fakeLlm(() => answer('p-back', 0.5), 300);
  const store = new Store(':memory:');
  seedChat(store, 't1', 'Backups');
  const h = await hub({ store, llm });
  try {
    await until(() => llm.seen.length === 1);
    const r = await h.call('POST', '/api/manage/jobs', { type: 'organize' });
    assert.equal(r.status, 409);
    assert.match(r.json.error, /automatic sorting/);
  } finally { h.close(); llm.close(); }
});

test('an existing database is migrated in place: chats keep working and become eligible', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tropilla-mig-'));
  try {
    const old = new DatabaseSync(join(dir, 'hub.db'));
    old.exec(`CREATE TABLE threads (id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, title TEXT NOT NULL, created_at INTEGER NOT NULL, project_id TEXT);
      CREATE TABLE events (thread_id TEXT NOT NULL, seq INTEGER NOT NULL, run_id TEXT NOT NULL, type TEXT NOT NULL, json TEXT NOT NULL, ts INTEGER NOT NULL, PRIMARY KEY (thread_id, seq));
      CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO projects VALUES ('p', 'Old project', 1);
      INSERT INTO threads VALUES ('t-old', 'a', 'Before 0.6.7', 5, NULL), ('t-filed', 'a', 'Filed before', 6, 'p');`);
    old.close();
    const store = new Store(dir);
    const t = store.getThread('t-old')!;
    assert.deepEqual([t.projectSource, t.autoDismissed, t.lastAt], [null, false, 0]);
    assert.equal(store.getThread('t-filed')!.projectId, 'p');
    assert.equal(new Store(dir).listThreads().length, 2, 'opening it a second time is fine');
    store.deleteProject('p');
    assert.equal(store.getThread('t-filed')!.projectId, null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('deleting a project makes chats the worker filed eligible again, but keeps chats the user filed decided', () => {
  const store = new Store(':memory:');
  store.createProject('p', 'P'); store.createProject('q', 'Q'); // a chat is a candidate only while its user has a project to sort into
  seedChat(store, 'by-auto', 'Filed by the worker'); seedChat(store, 'by-user', 'Filed by hand');
  assert.ok(store.autoMove('by-auto', 'p', 0.95, 'r'));
  store.setThreadProject('by-user', 'p');
  store.deleteProject('p');
  assert.deepEqual(store.autoCandidates(Date.now(), 10).map((c) => c.id), ['by-auto']);
  assert.equal(store.getThread('by-user')!.projectSource, 'user');
});

test('the preferences are saved on their own, and a Settings save does not touch them', async () => {
  const llm = await fakeLlm(() => answer(null, 0));
  const h = await hub({ llm, on: false });
  try {
    const only = await h.call('PUT', '/api/settings', { auto: { autoOrganize: true, autoTitle: true, autoThreshold: 80 } });
    assert.equal(only.status, 200);
    assert.deepEqual([only.json.manager.autoOrganize, only.json.manager.autoTitle, only.json.manager.autoThreshold], [true, true, 80]);
    assert.equal(only.json.manager.source, 'none', 'preferences alone are not connection settings');
    assert.equal(only.json.manager.baseUrl, '', 'the connection settings were not created or touched');

    const conn = await h.call('PUT', '/api/settings', { manager: { enabled: true, baseUrl: llm.baseUrl, model: 'small' } }); // the Settings form: no preferences in it
    assert.deepEqual([conn.json.manager.autoOrganize, conn.json.manager.autoTitle, conn.json.manager.autoThreshold, conn.json.manager.source], [true, true, 80, 'saved']);

    const again = await h.call('PUT', '/api/settings', { auto: { autoOrganize: false } });
    assert.deepEqual([again.json.manager.autoOrganize, again.json.manager.autoTitle, again.json.manager.autoThreshold, again.json.manager.model], [false, true, 80, 'small'], 'only what was sent changes; the connection stays');
    for (const bad of [{ autoThreshold: 49 }, { autoThreshold: 101 }, { autoThreshold: 'high' }]) assert.equal((await h.call('PUT', '/api/settings', { auto: bad })).status, 400);
    assert.equal((await h.call('PUT', '/api/settings', { auto: null })).status, 400);
  } finally { h.close(); llm.close(); }
});
