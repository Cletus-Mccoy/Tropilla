// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { test } from 'node:test';
import { API_VERSION, buildRequest, claude, explainError, resultText, toMessages } from '../src/connectors/claude.ts';
import type { AgentConfig } from '../src/core/connector.ts';
import type { HubEventBody } from '../src/core/events.ts';
import { BUILTIN_CAPABILITIES } from '../src/server/describe.ts';

// The fixtures are the documented Messages API stream (https://docs.anthropic.com/en/api/messages-streaming), written out as raw server-sent events.
// The claude-live-* ones ARE live captures (2026-11-11, claude-sonnet-5-5, recorded with `npm run capture:claude`, ids and blobs replaced); the others
// are NOT: they were written before a key was available. Every id, signature and encrypted blob in them is made up.
const fixture = (name: string) => readFileSync(new URL(`../fixtures/${name}.sse`, import.meta.url), 'utf8');

type Reply = { status?: number; body?: string; headers?: Record<string, string>; sse?: string; hang?: boolean };
async function fakeAnthropic(replies: Reply[]) {
  const seen: { headers: IncomingMessage['headers']; body: any; url?: string }[] = [];
  const server: Server = createServer((req, res) => {
    let raw = ''; req.on('data', (c) => (raw += c));
    req.on('end', () => {
      if (req.method !== 'POST') { res.writeHead(404); res.end(); return; } // the hub's context-window lookup (GET, card 41) is not a run
      let body: any; try { body = JSON.parse(raw); } catch { body = raw; }
      seen.push({ headers: req.headers, body, url: req.url });
      const r = replies[Math.min(seen.length - 1, replies.length - 1)]!;
      if (r.hang) { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write('event: ping\ndata: {"type": "ping"}\n\n'); return; }
      if (r.sse !== undefined) { res.writeHead(200, { 'content-type': 'text/event-stream' }); return void res.end(r.sse); }
      res.writeHead(r.status ?? 200, { 'content-type': 'application/json', ...(r.headers ?? {}) }); res.end(r.body ?? '{}');
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { seen, baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}`, close: () => { server.closeAllConnections(); server.close(); } };
}
const KEY = 'sk-ant-api03-test-key-0123456789';
const make = (o: Record<string, unknown>) => claude({ id: 'cl', type: 'claude', options: { apiKey: KEY, ...o } } as AgentConfig);
const collect = async (it: AsyncIterable<HubEventBody>) => { const out: HubEventBody[] = []; for await (const e of it) out.push(e); return out; };
const input = (message: string, history: { role: 'user' | 'assistant'; text: string }[] = []) => ({ threadId: 't', runId: 'r1', message, history, signal: new AbortController().signal });
const types = (ev: HubEventBody[]) => ev.map((e) => e.type);
const text = (ev: HubEventBody[]) => ev.filter((e) => e.type === 'TEXT_MESSAGE_CONTENT').map((e: any) => e.delta).join('');
const usage = (ev: HubEventBody[]) => (ev.find((e) => e.type === 'CUSTOM' && (e as any).name === 'usage') as any)?.value;

test('a plain answer: the request the API documents (key, version, model, stream), text in order, exact usage including the cache', async () => {
  const api = await fakeAnthropic([{ sse: fixture('claude-plain') }]);
  try {
    const ev = await collect(make({ baseUrl: api.baseUrl, model: 'claude-test-model', system: 'Be brief.' }).run(input('hi there', [{ role: 'user', text: 'earlier' }, { role: 'assistant', text: 'earlier answer' }])));
    assert.deepEqual(types(ev), ['TEXT_MESSAGE_START', 'TEXT_MESSAGE_CONTENT', 'TEXT_MESSAGE_CONTENT', 'TEXT_MESSAGE_CONTENT', 'TEXT_MESSAGE_END', 'CUSTOM']);
    assert.equal(text(ev), 'Hello, world!');
    assert.deepEqual(usage(ev), { prompt_tokens: 125, completion_tokens: 6, input_tokens: 25, cache_read_input_tokens: 100, cache_creation_input_tokens: 0, context_tokens: 125 }, 'prompt = input + cache read + cache creation');
    const r = api.seen[0]!;
    assert.equal(r.url, '/v1/messages'); assert.equal(r.headers['x-api-key'], KEY); assert.equal(r.headers['anthropic-version'], API_VERSION);
    assert.deepEqual(r.body, { model: 'claude-test-model', max_tokens: 8192, messages: [{ role: 'user', content: 'earlier' }, { role: 'assistant', content: 'earlier answer' }, { role: 'user', content: 'hi there' }], stream: true, system: 'Be brief.' });
    assert.ok(!('tools' in r.body) && !('thinking' in r.body), 'nothing extra unless asked for');
  } finally { api.close(); }
});

test('thinking, a web search the API runs and a cited answer: reasoning, a tool card with its arguments and result, text, citations as RAW', async () => {
  const api = await fakeAnthropic([{ sse: fixture('claude-search') }]);
  try {
    const ev = await collect(make({ baseUrl: api.baseUrl, thinkingBudget: 2000, webSearch: true, webSearchMaxUses: 3 }).run(input('what is new?')));
    assert.deepEqual(types(ev), ['REASONING_CONTENT', 'TOOL_CALL_START', 'TOOL_CALL_ARGS', 'TOOL_CALL_ARGS', 'TOOL_CALL_END', 'TOOL_CALL_RESULT', 'TEXT_MESSAGE_START', 'TEXT_MESSAGE_CONTENT', 'RAW', 'TEXT_MESSAGE_CONTENT', 'TEXT_MESSAGE_END', 'CUSTOM']);
    assert.equal((ev[0] as any).delta, 'I should look this up.');
    assert.deepEqual([(ev[1] as any).name, (ev[1] as any).toolCallId], ['web_search', 'srvtoolu_test01']);
    assert.equal(ev.filter((e) => e.type === 'TOOL_CALL_ARGS').map((e: any) => e.delta).join(''), '{"query": "tropilla release"}');
    assert.equal((ev[5] as any).content, 'Release notes - https://example.com/release\nA blog post - https://example.org/blog');
    assert.equal(text(ev), 'The release is out (see the notes).');
    assert.equal((ev[8] as any).source, 'claude:citation');
    assert.deepEqual(usage(ev), { prompt_tokens: 480, completion_tokens: 211, input_tokens: 480, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, context_tokens: 480 }, 'message_delta restates the cumulative figures: they replace, never add');
    assert.deepEqual(api.seen[0]!.body.thinking, { type: 'enabled', budget_tokens: 2000 });
    assert.deepEqual(api.seen[0]!.body.tools, [{ type: 'web_search_20250305', name: 'web_search', max_uses: 3 }]);
  } finally { api.close(); }
});

test('a turn the API pauses is continued: the paused content goes back as the assistant turn, and usage adds up across the requests', async () => {
  const api = await fakeAnthropic([{ sse: fixture('claude-pause-1') }, { sse: fixture('claude-pause-2') }]);
  try {
    const ev = await collect(make({ baseUrl: api.baseUrl, webSearch: true }).run(input('slow question')));
    assert.equal(api.seen.length, 2);
    assert.equal(text(ev), 'Done after the pause.');
    assert.deepEqual(api.seen[1]!.body.messages.at(-1), { role: 'assistant', content: [{ type: 'server_tool_use', id: 'srvtoolu_test02', name: 'web_search', input: { query: 'slow topic' } }] });
    assert.deepEqual(api.seen[1]!.body.messages.slice(0, -1), [{ role: 'user', content: 'slow question' }]);
    assert.deepEqual(usage(ev), { prompt_tokens: 640, completion_tokens: 49, input_tokens: 640, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, context_tokens: 340 }, 'the context is the last request\'s prompt, not the sum');
    assert.ok(!ev.some((e) => e.type === 'ACTIVITY'));
    // a run that keeps pausing stops after maxContinuations, and says so
    const loop = await fakeAnthropic([{ sse: fixture('claude-pause-1') }]);
    try {
      const ev2 = await collect(make({ baseUrl: loop.baseUrl, webSearch: true, maxContinuations: 1 }).run(input('x')));
      assert.equal(loop.seen.length, 2);
      assert.match((ev2.find((e) => e.type === 'ACTIVITY') as any).activity, /paused a long tool run/);
    } finally { loop.close(); }
  } finally { api.close(); }
});

test('a cut-off answer says so; an error inside the stream fails the run (with the text so far closed); a dropped stream fails too', async () => {
  const api = await fakeAnthropic([{ sse: fixture('claude-max-tokens') }, { sse: fixture('claude-stream-error') }, { sse: fixture('claude-plain').split('event: message_delta')[0]! }]);
  try {
    const c = make({ baseUrl: api.baseUrl });
    const ev = await collect(c.run(input('long')));
    assert.match((ev.find((e) => e.type === 'ACTIVITY') as any).activity, /cut off at the token limit/);
    const got: HubEventBody[] = [];
    await assert.rejects(async () => { for await (const e of c.run(input('again'))) got.push(e); }, /overloaded/);
    assert.equal(text(got), 'Partial'); assert.equal(got.at(-1)!.type, 'TEXT_MESSAGE_END', 'the open message was closed before the failure');
    await assert.rejects(collect(c.run(input('third'))), /ended before the answer was complete/);
  } finally { api.close(); }
});

test('errors in words a person can act on, and the key never appears: refused key, unknown model, rate limit with Retry-After, retried when nothing was shown', async () => {
  const echoed = JSON.stringify({ error: { type: 'authentication_error', message: `invalid x-api-key ${KEY}` } });
  const api = await fakeAnthropic([{ status: 401, body: echoed }]);
  try {
    const err = await collect(make({ baseUrl: api.baseUrl }).run(input('x'))).catch((e) => e as Error);
    assert.match((err as Error).message, /refused the API key \(401\)/); assert.ok(!(err as Error).message.includes(KEY));
  } finally { api.close(); }
  const nf = await fakeAnthropic([{ status: 404, body: JSON.stringify({ error: { type: 'not_found_error', message: 'model: claude-nope' } }) }]);
  try { await assert.rejects(collect(make({ baseUrl: nf.baseUrl, model: 'claude-nope' }).run(input('x'))), /does not know that model.*check Model/); } finally { nf.close(); }
  // 429 then success: the run waits as the API asks (here 0 s) and goes on; the user sees one answer
  const rl = await fakeAnthropic([{ status: 429, headers: { 'retry-after': '0' }, body: '{"error":{"type":"rate_limit_error","message":"slow down"}}' }, { sse: fixture('claude-plain') }]);
  try { const ev = await collect(make({ baseUrl: rl.baseUrl }).run(input('x'))); assert.equal(rl.seen.length, 2); assert.equal(text(ev), 'Hello, world!'); } finally { rl.close(); }
  const rl2 = await fakeAnthropic([{ status: 429, headers: { 'retry-after': '0' }, body: '{"error":{"type":"rate_limit_error","message":"slow down"}}' }]);
  try { await assert.rejects(collect(make({ baseUrl: rl2.baseUrl, maxRetries: 1 }).run(input('x'))), /rate limit reached \(429\), retry after 0s/); assert.equal(rl2.seen.length, 2); } finally { rl2.close(); }
  assert.match(explainError(529, '', (s) => s), /overloaded/); assert.match(explainError(500, 'boom', (s) => s), /error \(500\): boom/); assert.match(explainError(400, '{"error":{"type":"invalid_request_error","message":"max_tokens too big"}}', (s) => s), /invalid_request_error\): max_tokens too big/);
  await assert.rejects(collect(make({ baseUrl: 'http://127.0.0.1:1' }).run(input('x'))), /could not reach Anthropic at http:\/\/127\.0\.0\.1:1/);
});

test('cancel ends the run; a missing key does not stop the hub from creating the agent but the run says how to fix it', async () => {
  const api = await fakeAnthropic([{ hang: true }]);
  try {
    const ac = new AbortController();
    const done = collect(make({ baseUrl: api.baseUrl }).run({ ...input('x'), signal: ac.signal })).then(() => 'finished', (e: Error) => e.message);
    setTimeout(() => ac.abort(), 100);
    assert.equal(await Promise.race([done, new Promise((r) => setTimeout(() => r('hung'), 3000))]), 'cancelled');
  } finally { api.close(); }
  const c = claude({ id: 'nk', type: 'claude', options: { apiKeyEnv: 'TROPILLA_TEST_CLAUDE_UNSET' } } as AgentConfig);
  await assert.rejects(collect(c.run(input('x'))), /no API key for this agent: set it in its settings/);
});

test('the request builder: the conversation opens with the user, joins neighbours, drops empties; thinking budget is clamped; a gateway URL works', async () => {
  assert.deepEqual(toMessages([{ role: 'assistant', text: 'orphan' }, { role: 'user', text: 'a' }, { role: 'user', text: 'b' }, { role: 'assistant', text: ' ' }, { role: 'assistant', text: 'c' }], 'd'), [{ role: 'user', content: 'a\n\nb' }, { role: 'assistant', content: 'c' }, { role: 'user', content: 'd' }]);
  assert.deepEqual(toMessages([], 'only'), [{ role: 'user', content: 'only' }]);
  assert.deepEqual((buildRequest({ thinkingBudget: 10, maxTokens: 4000 }, []) as any).thinking, { type: 'enabled', budget_tokens: 1024 });
  assert.deepEqual((buildRequest({ thinkingBudget: 99999, maxTokens: 4000 }, []) as any).thinking, { type: 'enabled', budget_tokens: 3999 });
  assert.equal((buildRequest({}, []) as any).model, 'claude-sonnet-5-5');
  assert.equal(resultText({ type: 'web_search_tool_result', content: { type: 'web_search_tool_result_error', error_code: 'max_uses_exceeded' } }), 'error: max_uses_exceeded');
  const api = await fakeAnthropic([{ sse: fixture('claude-plain') }]);
  try { await collect(make({ baseUrl: `${api.baseUrl}/v1` }).run(input('x'))); assert.equal(api.seen[0]!.url, '/v1/messages', 'a base URL that already ends in /v1 is not doubled'); } finally { api.close(); }
});

test('the declaration: the capabilities match the methods the connector has', () => {
  const caps = BUILTIN_CAPABILITIES.claude!;
  const c = make({}) as unknown as Record<string, unknown>;
  assert.deepEqual([...caps].sort(), ['history-hub', 'reasoning', 'stream', 'tools', 'usage']);
  assert.equal(typeof c.stop === 'function', caps.includes('stop')); assert.equal(typeof c.nudge === 'function', caps.includes('nudge')); assert.equal(typeof c.transcript === 'function', caps.includes('readback'));
});

import { createHub } from '../src/server/index.ts';
import { Store } from '../src/server/store.ts';

test('through the hub: the run shows in the chat, and the stats hold the exact tokens and the model (the default, then an edit from the form)', async () => {
  const api = await fakeAnthropic([{ sse: fixture('claude-plain') }]);
  process.env.TROPILLA_TEST_CLAUDE_KEY = KEY;
  const store = new Store(':memory:');
  const { server } = await createHub({ host: '127.0.0.1', port: 0, dataDir: ':memory:', allowedHosts: [], agents: [{ id: 'cl', type: 'claude', options: { apiKeyEnv: 'TROPILLA_TEST_CLAUDE_KEY', baseUrl: api.baseUrl } }] }, { store });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const call = async (method: string, path: string, body?: unknown) => { const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }); return { status: r.status, json: (await r.json().catch(() => ({}))) as any }; };
  const run = async () => { const r = await call('POST', '/api/runs', { agentId: 'cl', message: 'hello' }); for (let i = 0; i < 100 && !store.events(r.json.threadId).some((e: { type: string }) => e.type === 'RUN_FINISHED' || e.type === 'RUN_ERROR'); i++) await new Promise((x) => setTimeout(x, 20)); await new Promise((x) => setTimeout(x, 30)); return r.json.threadId as string; };
  try {
    const t1 = await run();
    assert.equal(text(store.events(t1) as never), 'Hello, world!');
    const s1 = store.stats.runsForThread(t1)[0]!;
    assert.deepEqual([s1.promptTokens, s1.completionTokens, s1.estimated, s1.model, s1.status], [125, 6, false, 'claude-sonnet-5-5', 'ok']);
    // the form: the key shows as set from the environment (never the value), the model is editable, and the next run uses and records it
    const form = await call('GET', '/api/agents/cl/settings');
    const key = form.json.fields.find((f: any) => f.name === 'apiKey'); assert.deepEqual([key.set, key.source, key.envName], [true, 'env', 'TROPILLA_TEST_CLAUDE_KEY']);
    assert.equal(form.json.fields.find((f: any) => f.name === 'model').source, 'default');
    assert.equal((await call('PUT', '/api/agents/cl/settings', { options: { model: 'claude-opus-5-5', maxTokens: 1000 } })).status, 200);
    const t2 = await run();
    assert.equal(api.seen.at(-1)!.body.model, 'claude-opus-5-5'); assert.equal(api.seen.at(-1)!.body.max_tokens, 1000);
    assert.equal(store.stats.runsForThread(t2)[0]!.model, 'claude-opus-5-5');
    assert.equal((await call('GET', '/api/connectors')).json[0].label, 'Claude (Anthropic API)');
    assert.ok(!JSON.stringify(await call('GET', '/api/connectors')).includes(KEY));
  } finally { server.closeAllConnections(); server.close(); api.close(); delete process.env.TROPILLA_TEST_CLAUDE_KEY; }
});

test('live capture, a one-word answer: text and the exact token counts the API reported', async () => {
  const api = await fakeAnthropic([{ sse: fixture('claude-live-ok') }]);
  try {
    const ev = await collect(make({ baseUrl: api.baseUrl }).run(input('Reply with the single word: ok')));
    assert.deepEqual(types(ev), ['TEXT_MESSAGE_START', 'TEXT_MESSAGE_CONTENT', 'TEXT_MESSAGE_END', 'CUSTOM']);
    assert.equal(text(ev), 'ok');
    assert.deepEqual(usage(ev), { prompt_tokens: 18, completion_tokens: 4, input_tokens: 18, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, context_tokens: 18 });
  } finally { api.close(); }
});

test('live capture, a web search the API ran: one tool card with its result, the cited answer in order, exact usage', async () => {
  const api = await fakeAnthropic([{ sse: fixture('claude-live-search') }]);
  try {
    const ev = await collect(make({ baseUrl: api.baseUrl, webSearch: true }).run(input('Use web search once: what is the current stable version of Node.js?')));
    const start = ev.filter((e) => e.type === 'TOOL_CALL_START') as any[];
    assert.equal(start.length, 1); assert.equal(start[0].name, 'web_search');
    const result = ev.find((e) => e.type === 'TOOL_CALL_RESULT') as any;
    assert.equal(result.toolCallId, start[0].toolCallId); assert.match(result.content, /https:\/\/en\.wikipedia\.org\/wiki\/Node\.js/);
    assert.ok(types(ev).indexOf('TOOL_CALL_RESULT') < types(ev).indexOf('TEXT_MESSAGE_START'), 'the search comes before the answer');
    assert.match(text(ev), /Node\.js release is 26\.13\.0/);
    assert.deepEqual(usage(ev), { prompt_tokens: 14963, completion_tokens: 142, input_tokens: 14963, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, context_tokens: 14963 });
  } finally { api.close(); }
});

test('a model that refuses a thinking budget (live 400, 2026-11-11): the run retries once with adaptive thinking and an effort, and keeps it', async () => {
  const refusal = JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: '"thinking.type.enabled" is not supported for this model. Use "thinking.type.adaptive" and "output_config.effort" to control thinking behavior.' } });
  const api = await fakeAnthropic([{ status: 400, body: refusal }, { sse: fixture('claude-live-ok') }]);
  try {
    const ev = await collect(make({ baseUrl: api.baseUrl, thinkingBudget: 2000, maxRetries: 0 }).run(input('hi')));
    assert.equal(text(ev), 'ok');
    assert.equal(api.seen.length, 2);
    assert.equal(api.seen[0]!.body.thinking.type, 'enabled');
    assert.deepEqual(api.seen[1]!.body.thinking, { type: 'adaptive' });
    assert.deepEqual(api.seen[1]!.body.output_config, { effort: 'low' });
  } finally { api.close(); }
});
