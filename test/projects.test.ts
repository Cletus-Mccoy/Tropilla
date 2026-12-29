// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createHub } from '../src/server/index.ts';
import { Store } from '../src/server/store.ts';
import type { HubConfig } from '../src/core/config.ts';
import { startMockAgent } from './mock-agent.ts';
import { test, until } from './harness.ts';

test('projects: create, move a chat, delete the project keeps the chat', () => {
  const s = new Store(':memory:');
  const p = s.createProject('p1', '  Backups  ');
  assert.equal(p.name, 'Backups');
  s.createThread('t1', 'a', 'first');
  assert.equal(s.getThread('t1')?.projectId, null);
  s.setThreadProject('t1', 'p1');
  assert.equal(s.getThread('t1')?.projectId, 'p1');
  s.renameProject('p1', 'Offsite backups');
  assert.deepEqual(s.listProjects().map((x) => x.name), ['Offsite backups']);
  s.deleteProject('p1');
  assert.equal(s.listProjects().length, 0);
  assert.equal(s.getThread('t1')?.projectId, null, 'chat survives, back to no project');
  s.createThread('t2', 'a', 'second', 'gone-project'); // stores whatever the caller validated
  assert.equal(s.listThreads().length, 2);
});

test('a database created before projects existed is migrated in place', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-old-'));
  const old = new DatabaseSync(join(dir, 'hub.db'));
  old.exec(`CREATE TABLE threads (id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, title TEXT NOT NULL, created_at INTEGER NOT NULL);
            INSERT INTO threads VALUES ('old1','a','kept',1);`);
  old.close();
  const s = new Store(dir);
  assert.equal(s.getThread('old1')?.title, 'kept');
  assert.equal(s.getThread('old1')?.projectId, null);
  s.createProject('p', 'New');
  s.setThreadProject('old1', 'p');
  assert.equal(s.getThread('old1')?.projectId, 'p');
  new Store(dir); // opening twice must not fail on the existing column
});

async function api() {
  const mock = await startMockAgent();
  const cfg: HubConfig = {
    host: '127.0.0.1', port: 0, dataDir: ':memory:', allowedHosts: [],
    agents: [{ id: 'mock', type: 'openai-compat', options: { baseUrl: mock.baseUrl } }],
  };
  const { server } = await createHub(cfg, { store: new Store(':memory:') });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const call = async (method: string, path: string, body?: unknown) => {
    const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, json: await r.json() };
  };
  const close = () => { server.closeAllConnections(); server.close(); mock.server.closeAllConnections(); mock.server.close(); };
  return { call, close };
}

test('API: start a chat inside a project, move it, rename and delete the project', async () => {
  const { call, close } = await api();
  const proj = await call('POST', '/api/projects', { name: 'Home' });
  assert.equal(proj.status, 201);
  assert.equal((await call('POST', '/api/projects', { name: '  ' })).status, 400);

  const run = await call('POST', '/api/runs', { agentId: 'mock', message: 'hello', projectId: proj.json.id });
  assert.equal(run.status, 202);
  let threads = (await call('GET', '/api/threads')).json;
  assert.equal(threads[0].projectId, proj.json.id);

  assert.equal((await call('POST', '/api/runs', { agentId: 'mock', message: 'x', projectId: 'nope' })).status, 400);

  const other = (await call('POST', '/api/projects', { name: 'Other' })).json;
  const moved = await call('PATCH', `/api/threads/${run.json.threadId}`, { projectId: other.id });
  assert.equal(moved.status, 200);
  assert.equal(moved.json.projectId, other.id);
  assert.equal((await call('PATCH', `/api/threads/${run.json.threadId}`, { projectId: 'nope' })).status, 400);
  assert.equal((await call('PATCH', '/api/threads/missing', { projectId: null })).status, 404);

  assert.equal((await call('PATCH', `/api/projects/${other.id}`, { name: 'Renamed' })).json.name, 'Renamed');
  assert.equal((await call('DELETE', `/api/projects/${other.id}`)).status, 200);
  threads = (await call('GET', '/api/threads')).json;
  assert.equal(threads[0].projectId, null, 'deleting the project keeps the chat');
  assert.equal((await call('GET', '/api/projects')).json.length, 1);
  assert.equal((await call('DELETE', '/api/projects/unknown')).status, 404);
  close();
});

test('API: the project list carries chat counts, and deleting a project ungroups its chats without deleting them', async () => {
  const { call, close } = await api();
  const proj = (await call('POST', '/api/projects', { name: 'Counted' })).json;
  const empty = (await call('POST', '/api/projects', { name: 'Empty' })).json;
  await call('POST', '/api/runs', { agentId: 'mock', message: 'one', projectId: proj.id });
  await call('POST', '/api/runs', { agentId: 'mock', message: 'two', projectId: proj.id });
  const list = (await call('GET', '/api/projects')).json as { id: string; chats: number }[];
  assert.equal(list.find((x) => x.id === proj.id)?.chats, 2);
  assert.equal(list.find((x) => x.id === empty.id)?.chats, 0);
  assert.equal((await call('PATCH', `/api/projects/${proj.id}`, { name: '   ' })).status, 400, 'a blank rename is refused');
  assert.equal((await call('PATCH', '/api/projects/unknown', { name: 'x' })).status, 404);
  assert.equal((await call('DELETE', `/api/projects/${proj.id}`)).status, 200);
  const threads = (await call('GET', '/api/threads')).json as { projectId: string | null }[];
  assert.equal(threads.length, 2, 'both chats survive');
  assert.ok(threads.every((x) => x.projectId === null), 'and are ungrouped');
  assert.deepEqual((await call('GET', '/api/projects')).json.map((x: { id: string }) => x.id), [empty.id]);
  close();
});

test('threads report lastSeq and whether a run is active (for the status LED)', async () => {
  const { createServer } = await import('node:http');
  let answer!: () => void; const asked = new Promise<void>((r) => { answer = r; }); // the agent answers when the test says so
  const slow = createServer(async (req, res) => {
    for await (const _ of req) void _;
    await asked;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'done' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
    res.end();
  });
  await new Promise<void>((r) => slow.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${(slow.address() as { port: number }).port}/v1`;
  const cfg: HubConfig = { host: '127.0.0.1', port: 0, dataDir: ':memory:', allowedHosts: [], agents: [{ id: 's', type: 'openai-compat', options: { baseUrl } }] };
  const { server } = await createHub(cfg, { store: new Store(':memory:') });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const list = async () => (await (await fetch(base + '/api/threads')).json())[0];
  await fetch(base + '/api/runs', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ agentId: 's', message: 'go' }) });
  const during = await list();
  assert.equal(during.running, true);
  assert.ok(during.lastSeq >= 1);
  answer(); await until(async () => !(await list()).running, 'the run to end');
  const after = await list();
  assert.equal(after.running, false);
  assert.ok(after.lastSeq > during.lastSeq, 'finishing the run added events');
  server.closeAllConnections(); server.close(); slow.closeAllConnections(); slow.close();
});

test('chats are listed by latest activity, not by creation date (card 7)', () => {
  const s = new Store(':memory:');
  s.createThread('old', 'a', 'created first');
  s.createThread('new', 'a', 'created later');
  s.createThread('quiet', 'a', 'never used');
  const db = (s as unknown as { db: DatabaseSync }).db;
  db.prepare("UPDATE threads SET created_at=? WHERE id='old'").run(1000);
  db.prepare("UPDATE threads SET created_at=? WHERE id='new'").run(2000);
  db.prepare("UPDATE threads SET created_at=? WHERE id='quiet'").run(3000);
  const say = (id: string, ts: number) =>
    s.append({ type: 'USER_MESSAGE', text: 'hi', seq: s.nextSeq(id), threadId: id, runId: 'r', ts } as Parameters<Store['append']>[0]);
  say('new', 2500);
  say('old', 5000); // the oldest chat got a message last
  assert.deepEqual(s.listThreads().map((t) => t.id), ['old', 'quiet', 'new']);
  assert.equal(s.listThreads()[0]?.lastAt, 5000);
});
