// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { HubConfig } from '../src/core/config.ts';
import type { AnyStoredEvent } from '../src/core/events.ts';
import { createHub } from '../src/server/index.ts';
import { Stats } from '../src/server/stats.ts';
import { Store } from '../src/server/store.ts';
import { test, until } from './harness.ts';

const DAY = 86_400_000;

/** An OpenAI-compatible streaming agent: two text chunks, optionally a tool call, optionally a usage chunk (only when asked for). */
async function agentServer(o: { usage?: boolean; tool?: boolean; fail?: boolean; delay?: number } = {}) {
  const bodies: any[] = [];
  const server: Server = createServer(async (req, res) => {
    let s = ''; for await (const c of req) s += c;
    if (req.method !== 'POST') { res.writeHead(404); return res.end(); } // the hub's context-window lookup (GET, card 41) is not a run
    bodies.push(JSON.parse(s));
    if (o.fail) { res.writeHead(500); return res.end('boom'); }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (x: object) => res.write(`data: ${JSON.stringify(x)}\n\n`);
    if (o.tool) send({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'search', arguments: '{}' } }] } }] });
    await new Promise((r) => setTimeout(r, o.delay ?? 30));
    send({ choices: [{ delta: { content: 'Hello wor' } }] });
    send({ choices: [{ delta: { content: 'ld, twenty chars!' }, finish_reason: 'stop' }], ...(o.usage ? { usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 } } : {}) });
    res.write('data: [DONE]\n\n'); res.end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { bodies, baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`, close: () => { server.closeAllConnections(); server.close(); } };
}

async function hub(agents: HubConfig['agents'], store = new Store(':memory:'), token?: string) {
  const cfg: HubConfig = { host: '127.0.0.1', port: 0, dataDir: ':memory:', allowedHosts: [], agents };
  const { server } = await createHub(cfg, { store, ...(token ? { token } : {}) });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const call = async (method: string, path: string, body?: unknown, auth = true) => {
    const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(token && auth ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, json: await r.json().catch(() => ({})) as any };
  };
  return { store, call, close: () => { server.closeAllConnections(); server.close(); } };
}
const run = async (h: Awaited<ReturnType<typeof hub>>, agentId: string) => {
  const r = await h.call('POST', '/api/runs', { agentId, message: 'hi' });
  await until(async () => (await h.call('GET', `/api/threads/${r.json.threadId}/stats`)).json.runs.length > 0);
  return r.json.threadId as string;
};

test('a run stores its measured numbers; tokens are exact when the agent reports usage', async () => {
  const a = await agentServer({ usage: true, tool: true });
  const h = await hub([{ id: 'ag', type: 'openai-compat', options: { baseUrl: a.baseUrl, model: 'big-model', streamUsage: true } }]);
  try {
    const id = await run(h, 'ag');
    const s = (await h.call('GET', `/api/threads/${id}/stats`)).json;
    const r = s.runs[0];
    assert.equal(r.status, 'ok'); assert.equal(r.model, 'big-model'); assert.equal(r.agentId, 'ag');
    assert.equal(r.promptTokens, 11); assert.equal(r.completionTokens, 7); assert.equal(r.estimated, false);
    assert.equal(r.outChars, 'Hello world, twenty chars!'.length); assert.equal(r.toolCalls, 1);
    assert.ok(r.durationMs >= 25 && r.ttftMs >= 20 && r.ttftMs <= r.durationMs, `timing ${r.ttftMs}/${r.durationMs}`);
    assert.deepEqual(s.totals, { replies: 1, durationMs: r.durationMs, promptTokens: 11, completionTokens: 7, toolCalls: 1, estimated: false, outChars: r.outChars });
    assert.equal(a.bodies[0].stream_options?.include_usage, true, 'usage is asked for only because the option is on');
    assert.ok(JSON.stringify(s).indexOf('Hello') < 0, 'no message text in the stats');
  } finally { h.close(); a.close(); }
});

test('without usage the tokens are an estimate and say so; stream_options is not sent by default', async () => {
  const a = await agentServer();
  const h = await hub([{ id: 'ag', type: 'openai-compat', options: { baseUrl: a.baseUrl, model: 'm' } }]);
  try {
    const id = await run(h, 'ag');
    const r = (await h.call('GET', `/api/threads/${id}/stats`)).json.runs[0];
    assert.equal(r.estimated, true); assert.equal(r.completionTokens, Math.ceil(26 / 4)); assert.equal(r.promptTokens, null);
    assert.equal('stream_options' in a.bodies[0], false);
  } finally { h.close(); a.close(); }
});

test('a failed run is recorded as an error and stays out of the speed average', async () => {
  const a = await agentServer({ fail: true });
  const h = await hub([{ id: 'ag', type: 'openai-compat', options: { baseUrl: a.baseUrl, model: 'm' } }]);
  try {
    const id = await run(h, 'ag');
    assert.equal((await h.call('GET', `/api/threads/${id}/stats`)).json.runs[0].status, 'error');
    assert.equal((await h.call('GET', '/api/stats?range=7d')).json.agents.length, 0);
  } finally { h.close(); a.close(); }
});

test('the stats endpoints need the token and validate the range', async () => {
  const h = await hub([], new Store(':memory:'), 'tok');
  try {
    assert.equal((await h.call('GET', '/api/stats?range=7d', undefined, false)).status, 401);
    assert.equal((await h.call('GET', '/api/stats?range=banana')).status, 400);
    assert.equal((await h.call('GET', '/api/stats?range=7d')).status, 200);
    assert.equal((await h.call('GET', '/api/threads/nope/stats')).status, 404);
    assert.equal((await h.call('DELETE', '/api/stats', undefined, false)).status, 401);
  } finally { h.close(); }
});

test('an agent that reports its input for every model call and one that reports nothing are compared on output (card 45)', async () => {
  const { readFileSync } = await import('node:fs');
  // The numbers of the recorded Hermes turn (fixtures/hermes-tool-progress.jsonl): the prompts of its tool loop added up, and 219 tokens written.
  const last = readFileSync(new URL('../fixtures/hermes-tool-progress.jsonl', import.meta.url), 'utf8').split('\n').find((l) => l.includes('prompt_tokens'))!;
  const usage = JSON.parse(JSON.parse(last).data).usage as { prompt_tokens: number; completion_tokens: number };
  assert.ok(usage.prompt_tokens > 100 * usage.completion_tokens, 'nearly all of it is resent context');
  const store = new Store(':memory:'), st = store.stats, base = { threadId: 't', model: null, durationMs: 10_000, ttftMs: 0, outChars: 876, toolCalls: 2, status: 'ok' as const };
  st.recordRun({ ...base, runId: 'a', agentId: 'reports', ts: Date.now(), promptTokens: usage.prompt_tokens, completionTokens: usage.completion_tokens, estimated: false });
  st.recordRun({ ...base, runId: 'b', agentId: 'silent', ts: Date.now(), promptTokens: null, completionTokens: 219, estimated: true });
  for (const rows of [st.summary(7).agents, st.overview()] as { agentId: string; outputTokens: number }[][]) assert.deepEqual(rows.map((r) => r.outputTokens), [219, 219], 'the same reply counts the same');
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  assert.match(html, /'Output tokens', 'Tok\/s'/); assert.match(html, /fmtNum\(a\.outputTokens\)/); assert.match(html, /fmtNum\(m\.outputTokensRange\)/); assert.match(html, /fmtNum\(o\.outputTokens\)/);
  assert.match(html, /what the agent wrote, not what it read/);
});

test('aggregation: ranges, error rate, speed per agent (generation phase only), organize outcomes', () => {
  const store = new Store(':memory:'); const st = store.stats; const now = Date.now();
  const run = (runId: string, agentId: string, ageDays: number, o: Partial<Parameters<Stats['recordRun']>[0]> = {}) => st.recordRun({ runId, threadId: 't', agentId, ts: now - ageDays * DAY, model: 'm', durationMs: 11_000, ttftMs: 1000, outChars: 400, promptTokens: 50, completionTokens: 100, estimated: false, toolCalls: 0, status: 'ok', ...o });
  run('a', 'x', 0); run('b', 'x', 1, { completionTokens: 300 }); run('c', 'x', 20); run('d', 'y', 0, { estimated: true, completionTokens: 40, durationMs: 5000, ttftMs: 1000 }); run('e', 'y', 0, { status: 'error' });
  const s = st.summary(7, now);
  const x = s.agents.find((a) => a.agentId === 'x')!, y = s.agents.find((a) => a.agentId === 'y')!;
  assert.equal(x.runs, 2, 'the run from 20 days ago is outside 7d'); assert.equal(x.tokPerSec, 20, '(100+300) tokens over 2 x 10 s of generation');
  assert.equal(x.tokens, 500, '(50+100) + (50+300) tokens'); assert.equal(x.outputTokens, 400, 'output only: what the table shows'); assert.equal(y.runs, 1, 'errors are not counted'); assert.equal(y.tokPerSec, 10); assert.equal(y.estimated, true);
  assert.equal(st.summary(30, now).agents.find((a) => a.agentId === 'x')!.runs, 3);
  const call = (ts: number, ok: boolean, total: number) => st.recordManagerCall({ purpose: 'suggest-title', model: 'm', promptTokens: total - 5, completionTokens: 5, totalTokens: total, latencyMs: 10, ok, estimated: false }, ts);
  call(now, true, 100); call(now - DAY * 2, true, 200); call(now - DAY * 3, false, 0); call(now - DAY * 40, true, 999);
  const m = st.summary(7, now).manager;
  assert.deepEqual([m.tokensToday, m.tokensRange, m.calls, m.errors, m.errorRate], [100, 300, 3, 1, 33.3]); assert.equal(m.outputTokensRange, 15);
  st.recordOutcome('approved', now); st.recordOutcome('approved', now); st.recordOutcome('rejected', now); st.recordOutcome('approved', now - 30 * DAY);
  store.createThread('t1', 'a', 'x'); store.createProject('p', 'P'); store.autoMove('t1', 'p', 0.9, 'r'); store.undoAutoMove(1);
  assert.deepEqual(st.summary(7, now).organize, { sorted: 1, approved: 2, rejected: 1, undone: 1 });
  assert.equal(st.managerTokensToday(now), 100);
});

test('retention prunes old rows, the setting is validated, Clear removes everything', async () => {
  const store = new Store(':memory:'); const now = Date.now();
  store.stats.recordManagerCall({ purpose: 'p', model: 'm', promptTokens: 1, completionTokens: 1, totalTokens: 2, latencyMs: 1, ok: true, estimated: false }, now - 100 * DAY);
  store.stats.recordManagerCall({ purpose: 'p', model: 'm', promptTokens: 1, completionTokens: 1, totalTokens: 2, latencyMs: 1, ok: true, estimated: false }, now - 10 * DAY);
  assert.equal(store.stats.prune(90, now), 1);
  assert.equal(store.stats.summary(365, now).manager.calls, 1);
  const h = await hub([], store);
  try {
    assert.equal((await h.call('GET', '/api/stats')).json.retentionDays, 90, 'the default');
    assert.equal((await h.call('PUT', '/api/stats/settings', { retentionDays: 0 })).status, 400);
    assert.equal((await h.call('PUT', '/api/stats/settings', { retentionDays: 5 })).json.retentionDays, 5);
    assert.equal(store.stats.summary(365).manager.calls, 0, 'saving a shorter retention prunes at once');
    store.stats.recordManagerCall({ purpose: 'p', model: 'm', promptTokens: 1, completionTokens: 1, totalTokens: 2, latencyMs: 1, ok: true, estimated: false });
    assert.ok((await h.call('DELETE', '/api/stats')).json.removed >= 1);
    assert.equal((await h.call('GET', '/api/stats')).json.manager.calls, 0);
  } finally { h.close(); }
});

/** A management LLM endpoint that reports usage (or not) and counts its calls. */
async function llmServer(usage: boolean) {
  let n = 0;
  const server: Server = createServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    n++; res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ model: 'small', choices: [{ message: { content: '{"title":"Nice title"}' } }], ...(usage ? { usage: { prompt_tokens: 40, completion_tokens: 5, total_tokens: 45 } } : {}) }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { calls: () => n, baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`, close: () => { server.closeAllConnections(); server.close(); } };
}
function seed(store: Store, id: string, title: string) {
  store.createThread(id, 'a', title);
  store.append({ type: 'USER_MESSAGE', text: `about ${title}`, seq: store.nextSeq(id), threadId: id, runId: 'r', ts: 1000 } as AnyStoredEvent);
  store.append({ type: 'TEXT_MESSAGE_START', messageId: 'm', role: 'assistant', seq: store.nextSeq(id), threadId: id, runId: 'r', ts: 1000 } as AnyStoredEvent);
}

test('management LLM calls are recorded as numbers: exact when reported, estimated otherwise, with the chat id and no text', async () => {
  for (const usage of [true, false]) {
    const llm = await llmServer(usage);
    const store = new Store(':memory:'); seed(store, 't1', 'Nightly backup');
    store.setSetting('manager', JSON.stringify({ enabled: true, baseUrl: llm.baseUrl, model: 'small', autoOrganize: false, retries: 0 }));
    const h = await hub([], store);
    try {
      assert.equal((await h.call('POST', '/api/manage/suggest-title', { threadId: 't1' })).status, 200);
      const row = (store as any).db.prepare('SELECT * FROM manager_usage').get();
      assert.equal(row.purpose, 'suggest-title'); assert.equal(row.thread_id, 't1'); assert.equal(row.ok, 1); assert.equal(row.estimated, usage ? 0 : 1);
      if (usage) assert.deepEqual([row.prompt_tokens, row.completion_tokens, row.total_tokens], [40, 5, 45]); else assert.ok(row.total_tokens > 0);
      assert.deepEqual(Object.keys(row).sort(), ['completion_tokens', 'estimated', 'id', 'latency_ms', 'model', 'ok', 'prompt_tokens', 'purpose', 'thread_id', 'total_tokens', 'ts'], 'numbers and ids only');
      const s = (await h.call('GET', '/api/stats?range=7d')).json.manager;
      assert.equal(s.calls, 1); assert.equal(s.estimated, !usage);
    } finally { h.close(); llm.close(); }
  }
});

test('the daily token cap pauses the automatic features and says so; raising it resumes them', async () => {
  const llm = await llmServer(true);
  const store = new Store(':memory:'); seed(store, 't1', 'hello'); store.createProject('p', 'P');
  store.setSetting('manager', JSON.stringify({ enabled: true, baseUrl: llm.baseUrl, model: 'small', autoOrganize: false, autoTitle: true, retries: 0, dailyTokenCap: 100 }));
  store.stats.recordManagerCall({ purpose: 'x', model: 'm', promptTokens: 90, completionTokens: 20, totalTokens: 110, latencyMs: 1, ok: true, estimated: false });
  const cfg: HubConfig = { host: '127.0.0.1', port: 0, dataDir: ':memory:', allowedHosts: [], agents: [] };
  const { server } = await createHub(cfg, { store, auto: { tickMs: 20, settleMs: 0, gapMs: 0 } });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const get = async () => (await (await fetch(base + '/api/settings')).json() as any).manager;
  try {
    const view = await get();
    assert.equal(view.capReached, true); assert.equal(view.dailyTokenCap, 100); assert.equal(view.tokensToday, 110);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(llm.calls(), 0, 'paused: no automatic call was made');
    const put = await fetch(base + '/api/settings', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ manager: { enabled: true, baseUrl: llm.baseUrl, model: 'small', dailyTokenCap: 100000 } }) });
    assert.equal(put.status, 200);
    await until(() => llm.calls() > 0);
    assert.equal((await get()).capReached, false);
    assert.equal((await fetch(base + '/api/settings', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ manager: { enabled: true, baseUrl: llm.baseUrl, model: 'small', dailyTokenCap: -5 } }) })).status, 400);
  } finally { server.closeAllConnections(); server.close(); llm.close(); }
});

test('Organize decisions are counted when the page says they came from Organize', async () => {
  const store = new Store(':memory:'); store.createProject('p', 'P'); store.createThread('t1', 'a', 'x'); store.createThread('t2', 'a', 'y'); store.createThread('t3', 'a', 'z');
  const h = await hub([], store);
  try {
    await h.call('PATCH', '/api/threads/t1', { projectId: 'p', via: 'organize' });
    await h.call('PATCH', '/api/threads/t2', { autoDismissed: true, via: 'organize' });
    await h.call('PATCH', '/api/threads/t3', { projectId: 'p' }); // by hand: not an Organize decision
    const o = (await h.call('GET', '/api/stats?range=7d')).json.organize;
    assert.deepEqual([o.approved, o.rejected], [1, 1]);
  } finally { h.close(); }
});
