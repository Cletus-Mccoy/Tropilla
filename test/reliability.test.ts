// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { AnyStoredEvent } from '../src/core/events.ts';
import { makeManager, ManagerError, statusError, type Manager } from '../src/core/manager.ts';
import { Jobs } from '../src/server/jobs.ts';
import { Store } from '../src/server/store.ts';

type Step = { status: number; body?: string; headers?: Record<string, string>; delay?: number };
async function endpoint(steps: Step[]) {
  let n = 0;
  const server: Server = createServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    const s = steps[Math.min(n++, steps.length - 1)]!;
    if (s.delay) await new Promise((r) => setTimeout(r, s.delay));
    res.writeHead(s.status, { 'content-type': 'application/json', ...s.headers });
    res.end(s.body ?? JSON.stringify({ model: 'm', choices: [{ message: { content: '{"projectId":null,"confidence":0,"reason":"x"}' } }] }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { calls: () => n, baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`, close: () => { server.closeAllConnections(); server.close(); } };
}
const mk = (baseUrl: string, extra = {}) => makeManager({ baseUrl, model: 'm', retryBaseMs: 1, ...extra })!;
const ask = (m: Manager) => m.suggestProject({ title: 't', turns: [], projects: [{ id: 'p', name: 'P' }] });

test('a 5xx or 429 is retried with a back-off and then succeeds', async () => {
  const e = await endpoint([{ status: 503 }, { status: 429, headers: { 'retry-after': '0' } }, { status: 200 }]);
  try { const r = await ask(mk(e.baseUrl)); assert.equal(r.projectId, null); assert.equal(e.calls(), 3); } finally { e.close(); }
});

test('it gives up after the configured retries and says what happened', async () => {
  const e = await endpoint([{ status: 500 }]);
  try {
    await assert.rejects(ask(mk(e.baseUrl, { retries: 1 })), (err: ManagerError) => err instanceof ManagerError && err.kind === 'upstream' && /server error \(500\)/.test(err.message));
    assert.equal(e.calls(), 2, 'one try and one retry');
  } finally { e.close(); }
});

test('a wrong key or URL is not retried, and the message says what to check', async () => {
  for (const [status, kind, hint] of [[401, 'auth', /key/], [404, 'not-found', /base URL and model/]] as const) {
    const e = await endpoint([{ status }]);
    try {
      await assert.rejects(ask(mk(e.baseUrl)), (err: ManagerError) => err.kind === kind && hint.test(err.message));
      assert.equal(e.calls(), 1);
    } finally { e.close(); }
  }
});

test('a timeout is retried and reported as a timeout; an unreachable host as a network error', async () => {
  const slow = await endpoint([{ status: 200, delay: 300 }, { status: 200 }]);
  try { const r = await ask(mk(slow.baseUrl, { timeoutMs: 100 })); assert.equal(r.projectId, null); assert.equal(slow.calls(), 2); } finally { slow.close(); }
  const never = await endpoint([{ status: 200, delay: 300 }]);
  try { await assert.rejects(ask(mk(never.baseUrl, { timeoutMs: 50, retries: 0 })), (err: ManagerError) => err.kind === 'timeout' && /within \d+ s/.test(err.message)); } finally { never.close(); }
  await assert.rejects(ask(mk('http://127.0.0.1:1/v1', { retries: 0 })), (err: ManagerError) => err.kind === 'network' && /could not be reached/.test(err.message));
});

test('a reply that is not an OpenAI-style answer is an error, not a silent "no suggestion"', async () => {
  const e = await endpoint([{ status: 200, body: '<html>nope</html>' }]);
  try { await assert.rejects(ask(mk(e.baseUrl, { retries: 0 })), (err: ManagerError) => err.kind === 'bad-response'); } finally { e.close(); }
  const f = await endpoint([{ status: 200, body: '{"hello":1}' }]);
  try { await assert.rejects(ask(mk(f.baseUrl, { retries: 0 })), (err: ManagerError) => err.kind === 'bad-response'); } finally { f.close(); }
});

test('the connection test does not retry, and Retry-After is honoured up to 30 s', async () => {
  const e = await endpoint([{ status: 500 }]);
  try { await assert.rejects(mk(e.baseUrl).ping()); assert.equal(e.calls(), 1); } finally { e.close(); }
  assert.equal(statusError(429, '7').retryAfterMs, 7000);
  assert.equal(statusError(429, '999').retryAfterMs, 30_000);
  assert.equal(statusError(429, 'x').retryAfterMs, undefined);
});

function seed(store: Store, id: string) {
  store.createThread(id, 'a', `Chat ${id}`);
  store.append({ type: 'USER_MESSAGE', text: `about ${id}`, seq: store.nextSeq(id), threadId: id, runId: 'r', ts: 1 } as AnyStoredEvent);
}
const fake = (log: string[], fail = false): Manager => ({
  async suggestProject(i) { log.push(i.title); if (fail) throw new Error('down'); return { projectId: 'p', confidence: 0.9, reason: 'ok' }; },
  async suggestTitle() { return { title: null }; }, async proposeProjects() { return []; }, async ping() { return { model: 'm', emptyReply: false }; },
});
const until = async (f: () => boolean, ms = 4000) => { const t0 = Date.now(); while (!f()) { if (Date.now() - t0 > ms) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 10)); } };

test('an Organize job interrupted by a restart carries on from the next chat, not from the start', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-jobs-'));
  const s1 = new Store(dir);
  s1.createProject('p', 'P');
  for (const id of ['c1', 'c2', 'c3', 'c4']) seed(s1, id);
  const first: string[] = [];
  const j1 = new Jobs(s1);
  const started = j1.startOrganize(s1, fake(first), 60_000 * 1000); // no pause between chats
  await until(() => started.done >= 2);
  j1.cancel(started.id);
  // simulate a crash: put the job back as running with two answered, then "restart" on the same database file
  started.status = 'running'; started.results = started.results.slice(0, 2); started.done = 2; started.failed = 0; delete started.finishedAt;
  s1.saveJob(started, s1.listThreads().filter((t) => !t.projectId).map((t) => ({ id: t.id, title: t.title })).slice(0, 4));
  const stored = (s1 as unknown as { db: { prepare: (q: string) => { get: (id: string) => { chats: string } } } }).db.prepare('SELECT chats FROM jobs WHERE id=?').get(started.id).chats;
  assert.equal(JSON.parse(stored).length, 4);

  const s2 = new Store(dir);
  const second: string[] = [];
  const j2 = new Jobs(s2);
  assert.equal(j2.get('latest')?.status, 'running', 'it is still listed as running after the restart');
  assert.equal(j2.running(), undefined, 'but nothing is working on it until it is resumed');
  j2.resumeInterrupted(s2, fake(second), 60_000 * 1000);
  await until(() => j2.get('latest')!.status === 'done');
  const job = j2.get('latest')!;
  assert.equal(job.resumed, true);
  assert.equal(job.results.length, 4);
  assert.equal(second.length, 2, 'only the two chats that were not answered yet');
  assert.equal(new Set(job.results.map((r) => r.threadId)).size, 4, 'no chat twice');
});

test('without a management LLM after a restart the job is stopped with the reason, not left running', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-jobs-'));
  const s1 = new Store(dir);
  s1.createProject('p', 'P'); seed(s1, 'c1');
  const j1 = new Jobs(s1);
  const job = j1.startOrganize(s1, fake([], true), 1);
  await until(() => job.done >= 1);
  assert.equal(job.failed, 1); assert.match(job.lastError ?? '', /down/, 'a failure is recorded in words');
  job.status = 'running'; s1.saveJob(job, [{ id: 'c1', title: 'Chat c1' }]);
  const s2 = new Store(dir); const j2 = new Jobs(s2);
  j2.resumeInterrupted(s2, undefined);
  assert.equal(j2.get('latest')?.status, 'cancelled');
  assert.match(j2.get('latest')?.lastError ?? '', /not set up/);
});

test('Retry failed runs only the failed chats again, inside the same job, and keeps what was already collected', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-retry-'));
  const s = new Store(dir); s.createProject('p', 'P');
  for (const id of ['c1', 'c2', 'c3']) seed(s, id);
  let down = true; const asked: string[] = [];
  const mgr: Manager = { ...fake([]), async suggestProject(i) { asked.push(i.title); if (down && i.title === 'Chat c2') throw new Error('the Wrangler could not be reached'); return { projectId: 'p', confidence: 0.9, reason: 'ok' }; } };
  const jobs = new Jobs(s);
  const job = jobs.startOrganize(s, mgr, 60_000 * 1000);
  await until(() => job.status === 'done');
  assert.deepEqual([job.done, job.failed], [3, 1]);
  assert.equal(jobs.retryFailed('nope', s, mgr), undefined);
  down = false; asked.length = 0;
  const again = jobs.retryFailed(job.id, s, mgr, 60_000 * 1000)!;
  assert.equal(again.id, job.id, 'the same job');
  await until(() => again.status === 'done');
  assert.deepEqual(asked, ['Chat c2'], 'only the failed chat was asked again');
  assert.deepEqual([again.done, again.failed, again.results.length], [3, 0, 3]);
  assert.ok(again.results.every((r) => !r.error));
  assert.equal(jobs.retryFailed(job.id, s, mgr), undefined, 'nothing failed any more');
});

/** A fake endpoint for reasoning models: each step is one reply (content, reasoning, finish reason); the requests are kept. */
async function reasoningEndpoint(steps: { content?: string | null; reasoning?: string; finish: string }[]) {
  const seen: any[] = []; let n = 0;
  const server: Server = createServer(async (req, res) => {
    let s = ''; for await (const c of req) s += c; seen.push(JSON.parse(s));
    const st = steps[Math.min(n++, steps.length - 1)]!;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ model: 'think-1', usage: { prompt_tokens: 30, completion_tokens: 8, total_tokens: 38 }, choices: [{ finish_reason: st.finish, message: { role: 'assistant', content: st.content ?? null, ...(st.reasoning ? { reasoning_content: st.reasoning } : {}) } }] }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { seen, baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`, close: () => { server.closeAllConnections(); server.close(); } };
}

test('Test connection succeeds when the reply is only reasoning or cut off by the limit, and gives the model room (256 tokens)', async () => {
  for (const step of [{ content: null, reasoning: 'Let me think about this…', finish: 'length' }, { content: '', finish: 'length' }]) {
    const e = await reasoningEndpoint([step]);
    try {
      const r = await mk(e.baseUrl).ping();
      assert.deepEqual([r.model, r.emptyReply], ['think-1', true]);
      assert.equal(e.seen[0].max_tokens, 256);
    } finally { e.close(); }
  }
  const real = await reasoningEndpoint([{ content: 'ok', finish: 'stop' }]);
  try { assert.equal((await mk(real.baseUrl).ping()).emptyReply, false); } finally { real.close(); }
});

test('real calls retry once with a bigger budget when a reasoning model used it all thinking, and strip <think> blocks', async () => {
  const e = await reasoningEndpoint([{ content: null, reasoning: 'hmm', finish: 'length' }, { content: '<think>maybe {"title": "wrong"}</think>{"title": "Backup troubleshooting"}', finish: 'stop' }]);
  try {
    const r = await mk(e.baseUrl).suggestTitle({ title: 'x', turns: [] });
    assert.equal(r.title, 'Backup troubleshooting');
    assert.deepEqual(e.seen.map((b) => b.max_tokens), [1024, 4096]);
  } finally { e.close(); }
  const p = await reasoningEndpoint([{ content: '', reasoning: 'thinking', finish: 'length' }, { content: '{"projectId":"p","confidence":0.9,"reason":"fits"}', finish: 'stop' }]);
  try { assert.equal((await mk(p.baseUrl).suggestProject({ title: 't', turns: [], projects: [{ id: 'p', name: 'P' }] })).projectId, 'p'); } finally { p.close(); }
  const q = await reasoningEndpoint([{ content: '', reasoning: 'thinking', finish: 'length' }, { content: '{"proposals":[]}', finish: 'stop' }]);
  try { assert.deepEqual(await mk(q.baseUrl).proposeProjects({ chats: [], existing: [], dismissed: [] }), []); } finally { q.close(); }
});

test('still empty after the bigger budget: a clear reason about the model, not a vague failure; an honest empty answer is not retried', async () => {
  const e = await reasoningEndpoint([{ content: null, reasoning: 'thinking forever', finish: 'length' }]);
  try {
    await assert.rejects(mk(e.baseUrl).suggestTitle({ title: 'x', turns: [] }), (err: ManagerError) => err.kind === 'bad-response' && /whole token budget thinking/.test(err.message));
    assert.equal(e.seen.length, 2, 'one retry, no more');
  } finally { e.close(); }
  const honest = await reasoningEndpoint([{ content: '', finish: 'stop' }]);
  try { assert.equal((await mk(honest.baseUrl).suggestTitle({ title: 'x', turns: [] })).title, null); assert.equal(honest.seen.length, 1); } finally { honest.close(); }
});
