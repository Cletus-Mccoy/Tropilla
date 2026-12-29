// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createHub } from '../src/server/index.ts';
import { Store } from '../src/server/store.ts';
import type { AnyStoredEvent, HubEventBody } from '../src/core/events.ts';
import type { HubConfig } from '../src/core/config.ts';
import { test } from './harness.ts';

let n = 0;
/** Append events the way the hub does: increasing seq per thread. */
function feed(s: Store, threadId: string, bodies: (HubEventBody | { type: 'USER_MESSAGE'; text: string })[], runId = 'r1') {
  for (const b of bodies) s.append({ ...b, seq: s.nextSeq(threadId), threadId, runId, ts: 1000 + ++n } as AnyStoredEvent);
}
const turn = (user: string, answer: string, id = 'm1'): (HubEventBody | { type: 'USER_MESSAGE'; text: string })[] => [
  { type: 'USER_MESSAGE', text: user }, { type: 'RUN_STARTED' },
  { type: 'TEXT_MESSAGE_START', messageId: id, role: 'assistant' },
  ...answer.match(/.{1,7}/gs)!.map((d): HubEventBody => ({ type: 'TEXT_MESSAGE_CONTENT', messageId: id, delta: d })),
  { type: 'TEXT_MESSAGE_END', messageId: id }, { type: 'RUN_FINISHED' },
];

test('user text, assistant text and tool names/arguments are searchable, with a highlighted escaped snippet', () => {
  const s = new Store(':memory:');
  s.createThread('t1', 'a1', 'Backups');
  feed(s, 't1', [
    ...turn('How do I restore the <nightly> backup?', 'Run the restore script, then verify the checksum.'),
    { type: 'TOOL_CALL_START', toolCallId: 'c1', name: 'terminal' }, { type: 'TOOL_CALL_ARGS', toolCallId: 'c1', delta: 'zfs rollback tank/data@monday' },
    { type: 'TOOL_CALL_END', toolCallId: 'c1' },
  ]);
  const user = s.search('nightly');
  assert.equal(user.length, 1);
  assert.equal(user[0]!.kind, 'user');
  assert.equal(user[0]!.seq, 1);
  assert.ok(user[0]!.snippet.includes('&lt;<mark>nightly</mark>&gt;'), user[0]!.snippet);

  const ans = s.search('checksum');
  assert.equal(ans[0]!.kind, 'assistant');
  assert.equal(ans[0]!.seq, 3, 'points at the first event of the message, which is where the page puts its anchor');
  assert.equal(ans[0]!.title, 'Backups');

  assert.equal(s.search('rollback')[0]!.kind, 'tool');
  assert.equal(s.search('terminal')[0]!.kind, 'tool', 'tool names are indexed too');
});

test('as-you-type prefixes, several words, and FTS syntax in the query cannot break anything', () => {
  const s = new Store(':memory:');
  s.createThread('t1', 'a', 'x');
  feed(s, 't1', turn('configure the reverse proxy', 'Caddy handles the reverse proxy.'));
  assert.equal(s.search('rev pro').length, 2);
  assert.equal(s.search('"reverse" (proxy* \"').length, 2, 'quotes, stars and brackets are dropped, not parsed as FTS syntax');
  assert.equal(s.search('reverse NOT proxy').length, 0, 'NOT is just a word that has to match');
  assert.deepEqual(s.search('   '), []);
  assert.deepEqual(s.search('!!!'), []);
  assert.deepEqual(s.search('nomatchatall'), []);
  assert.equal(s.search('PROXY').length, 2, 'case-insensitive');
  assert.equal(s.search('café').length, 0);
});

test('an A0 snapshot revision replaces the earlier text, and a JSON heading/content answer is indexed as text', () => {
  const s = new Store(':memory:');
  s.createThread('t1', 'a', 'x');
  feed(s, 't1', [
    { type: 'USER_MESSAGE', text: 'go' }, { type: 'RUN_STARTED' }, { type: 'TEXT_MESSAGE_START', messageId: 'm', role: 'assistant' },
    { type: 'TEXT_MESSAGE_CONTENT', messageId: 'm', delta: 'draft about lasagna' },
    { type: 'TEXT_MESSAGE_SNAPSHOT', messageId: 'm', text: '{"heading":"Writing plan","content":"final about risotto\\nnext line"}' },
    { type: 'TEXT_MESSAGE_END', messageId: 'm' }, { type: 'RUN_FINISHED' },
  ]);
  assert.equal(s.search('lasagna').length, 0);
  const hit = s.search('risotto');
  assert.equal(hit.length, 1);
  assert.ok(!hit[0]!.snippet.includes('heading'), 'wrapper noise is not indexed');
});

test('a message is searchable when its run ends even without TEXT_MESSAGE_END (cancelled run)', () => {
  const s = new Store(':memory:');
  s.createThread('t1', 'a', 'x');
  feed(s, 't1', [
    { type: 'USER_MESSAGE', text: 'go' }, { type: 'RUN_STARTED' }, { type: 'TEXT_MESSAGE_START', messageId: 'm', role: 'assistant' },
    { type: 'TEXT_MESSAGE_CONTENT', messageId: 'm', delta: 'partial pancakes' }, { type: 'RUN_ERROR', message: 'cancelled' },
  ]);
  assert.equal(s.search('pancakes').length, 1);
});

test('filters: agent, project, after, limit', () => {
  const s = new Store(':memory:');
  s.createProject('p1', 'Infra');
  s.createThread('t1', 'a1', 'one', 'p1');
  s.createThread('t2', 'a2', 'two');
  feed(s, 't1', [{ type: 'USER_MESSAGE', text: 'zebra first' }]);
  feed(s, 't2', [{ type: 'USER_MESSAGE', text: 'zebra second' }]);
  assert.equal(s.search('zebra').length, 2);
  assert.deepEqual(s.search('zebra', { agent: 'a2' }).map((h) => h.threadId), ['t2']);
  assert.deepEqual(s.search('zebra', { project: 'p1' }).map((h) => h.threadId), ['t1']);
  const mid = s.search('zebra').map((h) => h.ts).sort()[0]!;
  assert.equal(s.search('zebra', { after: mid }).length, 1);
  assert.equal(s.search('zebra', { limit: 1 }).length, 1);
});

test('chats stored before the index existed are indexed on start, and an interrupted run is picked up again', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-search-'));
  const old = new DatabaseSync(join(dir, 'hub.db'));
  old.exec(`CREATE TABLE threads (id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, title TEXT NOT NULL, created_at INTEGER NOT NULL, project_id TEXT);
    CREATE TABLE events (thread_id TEXT NOT NULL, seq INTEGER NOT NULL, run_id TEXT NOT NULL, type TEXT NOT NULL, json TEXT NOT NULL, ts INTEGER NOT NULL, PRIMARY KEY (thread_id, seq));
    INSERT INTO threads VALUES ('old','a','Legacy',1,NULL);`);
  const ins = old.prepare('INSERT INTO events VALUES (?,?,?,?,?,?)');
  const rows: AnyStoredEvent[] = [
    { type: 'USER_MESSAGE', text: 'what about quokkas', seq: 1, threadId: 'old', runId: 'r', ts: 5 },
    { type: 'TEXT_MESSAGE_CONTENT', messageId: 'm', delta: 'quokkas are marsupials', seq: 2, threadId: 'old', runId: 'r', ts: 6 },
    { type: 'RUN_FINISHED', seq: 3, threadId: 'old', runId: 'r', ts: 7 },
  ];
  for (const e of rows) ins.run(e.threadId, e.seq, e.runId, e.type, JSON.stringify(e), e.ts);
  old.close();

  const s1 = new Store(dir);
  assert.equal(s1.search('quokkas').length, 2);
  // a run that crashed after the server stored events but before the message was flushed:
  s1.createThread('t2', 'a', 'Live');
  feed(s1, 't2', [{ type: 'USER_MESSAGE', text: 'go' }, { type: 'RUN_STARTED' }, { type: 'TEXT_MESSAGE_START', messageId: 'm', role: 'assistant' }, { type: 'TEXT_MESSAGE_CONTENT', messageId: 'm', delta: 'half written okapi' }]);
  assert.equal(s1.search('okapi').length, 0, 'still open, not indexed yet');
  const s2 = new Store(dir); // restart
  assert.equal(s2.search('okapi').length, 1);
  assert.equal(s2.search('quokkas').length, 2, 'no duplicates after re-indexing');
  assert.equal(new Store(dir).search('quokkas').length, 2);
});

test('GET /api/search: validation, results, filters, auth', async () => {
  const cfg: HubConfig = { host: '127.0.0.1', port: 0, dataDir: ':memory:', allowedHosts: [], agents: [{ id: 'a', type: 'openai-compat', options: { baseUrl: 'http://127.0.0.1:1' } }] };
  const store = new Store(':memory:');
  const { server } = await createHub(cfg, { store, token: 'sekret' });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    store.createThread('t1', 'a', 'Pangolins');
    feed(store, 't1', turn('tell me about pangolins', 'Pangolins are scaly.'));
    assert.equal((await fetch(`${base}/api/search?q=pango`)).status, 401);
    const h = { authorization: 'Bearer sekret' };
    assert.equal((await fetch(`${base}/api/search`, { headers: h })).status, 400);
    const r = await fetch(`${base}/api/search?q=pango&limit=5`, { headers: h });
    assert.equal(r.status, 200);
    const body = (await r.json()) as { hits: { threadId: string; snippet: string; kind: string }[] };
    assert.equal(body.hits.length, 2);
    assert.ok(body.hits.every((x) => x.threadId === 't1' && x.snippet.includes('<mark>')));
    assert.equal(((await (await fetch(`${base}/api/search?q=pango&agent=other`, { headers: h })).json()) as { hits: unknown[] }).hits.length, 0);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
