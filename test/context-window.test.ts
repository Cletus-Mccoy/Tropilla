// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { readFileSync } from 'node:fs';
import { agentZero, tokenStatusUsage } from '../src/connectors/agent-zero.ts';
import type { ConnectorFactory } from '../src/core/connector.ts';
import { detectedWindow, lookupAnthropicWindow, lookupContextWindow, windowOf } from '../src/core/context-window.ts';
import type { AnyStoredEvent } from '../src/core/events.ts';
import type { HubConfig } from '../src/core/config.ts';
import { createHub } from '../src/server/index.ts';
import { Store } from '../src/server/store.ts';
import { fakeA0 } from './fake-a0.ts';
import { test, until } from './harness.ts';

// Card 41: the context meter's window read from the agent's own model server or gateway (vLLM model list, LiteLLM model info, the Anthropic
// Models API), in the background, cached per connector (agent and model), and only when neither the agent setting nor the connector says it.

const tick = () => new Promise((r) => setTimeout(r, 20));

type Route = (req: IncomingMessage) => { status?: number; body: unknown } | undefined;
/** A fake server: GET routes answer JSON; POST /v1/chat/completions streams one reply with a usage chunk. Records what it was asked. */
async function fakeServer(route: Route) {
  const seen: { method: string; url: string; auth?: string; xkey?: string; version?: string }[] = [];
  const server: Server = createServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    seen.push({ method: req.method!, url: req.url!, auth: req.headers.authorization, xkey: req.headers['x-api-key'] as string | undefined, version: req.headers['anthropic-version'] as string | undefined });
    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1200, completion_tokens: 3, total_tokens: 1203 } })}\n\n`);
      res.write('data: [DONE]\n\n'); res.end(); return;
    }
    const r = route(req);
    if (!r) { res.writeHead(404, { 'content-type': 'application/json' }); res.end('{"error":"not found"}'); return; }
    res.writeHead(r.status ?? 200, { 'content-type': 'application/json' });
    res.end(typeof r.body === 'string' ? r.body : JSON.stringify(r.body));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return { url, seen, gets: () => seen.filter((s) => s.method === 'GET'), close: () => { server.closeAllConnections(); server.close(); } };
}

const vllm: Route = (req) => (req.url === '/v1/models' ? { body: { object: 'list', data: [{ id: 'other', max_model_len: 4096 }, { id: 'qwen', object: 'model', owned_by: 'vllm', root: '/models/qwen', max_model_len: 32768 }] } } : undefined);
const litellm: Route = (req) => {
  if (req.url === '/v1/models') return { body: { object: 'list', data: [{ id: 'gw-model', object: 'model', created: 1, owned_by: 'openai' }] } };
  if (req.url === '/v1/model/info') return { body: { data: [
    { model_name: 'gw-model', litellm_params: { model: 'hosted_vllm/a' }, model_info: { id: 'd1', max_input_tokens: 131072, max_tokens: 8192 } },
    { model_name: 'gw-model', litellm_params: { model: 'hosted_vllm/b' }, model_info: { id: 'd2', max_input_tokens: 65536 } },
    { model_name: 'unmapped', litellm_params: { model: 'hosted_vllm/c' }, model_info: { id: 'd3', max_input_tokens: null } },
    { model_name: 'bigger', model_info: { max_input_tokens: 1000000 } },
  ] } };
  return undefined;
};

test('windowOf reads the fields the known servers use, and nothing that is not a whole positive number', () => {
  assert.equal(windowOf({ max_model_len: 32768 }), 32768, 'vLLM');
  assert.equal(windowOf({ max_input_tokens: 200000, max_tokens: 64000 }), 200000, 'Anthropic: the input limit, not the output cap');
  assert.equal(windowOf({ context_length: 8192 }), 8192);
  assert.equal(windowOf({ context_window: 16384 }), 16384);
  for (const bad of [{}, { max_model_len: 0 }, { max_model_len: '4096' }, { max_model_len: 1.5 }, null, 'x']) assert.equal(windowOf(bad), undefined, JSON.stringify(bad));
});

test('vLLM: the model\'s max_model_len from GET <baseUrl>/models, asked with the agent\'s key', async () => {
  const s = await fakeServer(vllm);
  try {
    assert.equal(await lookupContextWindow(`${s.url}/v1/`, 'qwen', { authorization: 'Bearer k-1' }), 32768);
    assert.deepEqual(s.gets().map((g) => [g.url, g.auth]), [['/v1/models', 'Bearer k-1']], 'one request: the model info route is not asked once the list answered');
    assert.equal(await lookupContextWindow(`${s.url}/v1`, 'missing'), undefined, 'a model the server does not list');
  } finally { s.close(); }
});

test('LiteLLM: the plain model list has no window, so the gateway\'s model info answers; the smallest deployment window of the name wins', async () => {
  const s = await fakeServer(litellm);
  try {
    assert.equal(await lookupContextWindow(`${s.url}/v1`, 'gw-model', { authorization: 'Bearer sk-virtual' }), 65536);
    assert.deepEqual(s.gets().map((g) => [g.url, g.auth]), [['/v1/models', 'Bearer sk-virtual'], ['/v1/model/info', 'Bearer sk-virtual']]);
    assert.equal(await lookupContextWindow(`${s.url}/v1`, 'unmapped'), undefined, 'a model LiteLLM has no limit for');
  } finally { s.close(); }
});

test('failures are quiet: refused, broken JSON, an unreachable server, an empty address or model, an aborted lookup', async () => {
  const refused = await fakeServer(() => ({ status: 401, body: { error: 'no' } }));
  const broken = await fakeServer(() => ({ body: '{not json' }));
  try {
    assert.equal(await lookupContextWindow(`${refused.url}/v1`, 'qwen'), undefined);
    assert.equal(refused.gets().length, 2, 'both sources were tried');
    assert.equal(await lookupContextWindow(`${broken.url}/v1`, 'qwen'), undefined);
    assert.equal(await lookupContextWindow('http://127.0.0.1:1/v1', 'qwen'), undefined);
    assert.equal(await lookupContextWindow('', 'qwen'), undefined);
    assert.equal(await lookupContextWindow(`${broken.url}/v1`, ''), undefined);
    assert.equal(await lookupContextWindow(`${refused.url}/v1`, 'qwen', {}, { signal: AbortSignal.abort() }), undefined);
  } finally { refused.close(); broken.close(); }
});

test('Anthropic: GET /v1/models/{id} reports max_input_tokens, asked with x-api-key and anthropic-version; a gateway falls back to its model info', async () => {
  const api = await fakeServer((req) => (req.url === '/v1/models/claude-x' ? { body: { type: 'model', id: 'claude-x', max_input_tokens: 1000000, max_tokens: 128000 } } : undefined));
  const gw = await fakeServer(litellm);
  try {
    assert.equal(await lookupAnthropicWindow(api.url, 'claude-x', 'sk-ant-test', '2023-06-01'), 1000000);
    assert.deepEqual(api.gets().map((g) => [g.url, g.xkey, g.version, g.auth]), [['/v1/models/claude-x', 'sk-ant-test', '2023-06-01', undefined]]);
    assert.equal(await lookupAnthropicWindow(`${gw.url}/v1`, 'bigger', 'sk-virtual'), 1000000, 'a LiteLLM gateway that speaks the Messages API');
    assert.deepEqual(gw.gets().map((g) => g.url), ['/v1/models/bigger', '/v1/models', '/v1/model/info']);
  } finally { api.close(); gw.close(); }
});

test('detectedWindow never waits, asks once at a time, keeps an answer for its lifetime and a failure for the retry time', async () => {
  let t = 0, calls = 0, answer: number | undefined = 32768, fail = false;
  const w = detectedWindow(async () => { calls++; await tick(); if (fail) throw new Error('down'); return answer; }, { ttlMs: 1000, retryMs: 100, now: () => t });
  assert.equal(w.get(), undefined, 'nothing known yet: the lookup starts in the background');
  assert.equal(w.get(), undefined); assert.equal(calls, 1, 'one lookup in flight at a time');
  await tick(); await tick();
  assert.equal(w.get(), 32768); assert.equal(calls, 1, 'cached');
  t = 999; w.get(); assert.equal(calls, 1);
  t = 1000; fail = true; assert.equal(w.get(), 32768, 'expired: asked again, the known window stays in use meanwhile'); assert.equal(calls, 2);
  await tick(); await tick();
  t = 1099; assert.equal(w.get(), 32768); assert.equal(calls, 2, 'a failure waits for the retry time');
  t = 1100; fail = false; answer = undefined; w.get(); assert.equal(calls, 3);
  await tick(); await tick();
  assert.equal(w.get(), 32768, 'a lookup that finds nothing does not erase the earlier answer');
  t = 1199; w.get(); assert.equal(calls, 3, 'and is retried after the retry time, not the lifetime');
});

async function hubRuns(agents: HubConfig['agents'], loaders?: Record<string, () => Promise<ConnectorFactory>>) {
  const store = new Store(':memory:');
  const { server } = await createHub({ host: '127.0.0.1', port: 0, dataDir: ':memory:', allowedHosts: [], agents }, { store, ...(loaders ? { loaders } : {}) });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const run = async (agentId: string) => {
    const r = await fetch(`${base}/api/runs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ agentId, message: 'hi' }) });
    const { threadId } = await r.json() as { threadId: string };
    let end: AnyStoredEvent | undefined;
    await until(() => !!(end = store.events(threadId).find((e) => e.type === 'RUN_FINISHED' || e.type === 'RUN_ERROR')));
    assert.equal(end!.type, 'RUN_FINISHED');
    return (end as AnyStoredEvent & { context?: { used: number; max?: number } }).context;
  };
  return { run, close: () => { server.closeAllConnections(); server.close(); } };
}

test('hub: an openai-compat agent on vLLM gets the detected window on RUN_FINISHED; the lookup is made once, and not at all when contextWindow is set', async () => {
  const s = await fakeServer(vllm);
  const hub = await hubRuns([
    { id: 'auto', type: 'openai-compat', options: { baseUrl: `${s.url}/v1`, model: 'qwen', streamUsage: true } },
    { id: 'set', type: 'openai-compat', contextWindow: 8192, options: { baseUrl: `${s.url}/v1`, model: 'other', streamUsage: true } },
  ]);
  try {
    const first = await hub.run('auto');
    assert.ok(first && first.used === 1200 && (first.max === undefined || first.max === 32768), 'the first run may finish before the lookup');
    await until(async () => (await hub.run('auto'))?.max, 'the detected window to arrive');
    assert.deepEqual(await hub.run('auto'), { used: 1200, max: 32768 });
    assert.deepEqual(await hub.run('auto'), { used: 1200, max: 32768 });
    assert.equal(s.gets().length, 1, 'cached: one lookup for three runs');
    assert.deepEqual(await hub.run('set'), { used: 1200, max: 8192 }, 'the agent setting wins');
    assert.equal(s.gets().length, 1, 'and no lookup is made for it');
  } finally { hub.close(); s.close(); }
});

test('hub: a window the connector reports wins over the detected one; the detected one fills in when it reports none', async () => {
  const fake = (reported?: number): ConnectorFactory => () => ({
    contextWindow: () => 50000,
    async *run(input) {
      yield { type: 'TEXT_MESSAGE_START', messageId: `${input.runId}-m`, role: 'assistant' };
      yield { type: 'TEXT_MESSAGE_CONTENT', messageId: `${input.runId}-m`, delta: 'ok' };
      yield { type: 'TEXT_MESSAGE_END', messageId: `${input.runId}-m` };
      yield { type: 'CUSTOM', name: 'usage', value: { context_tokens: 700, ...(reported ? { context_window: reported } : {}) } };
    },
  });
  const hub = await hubRuns([{ id: 'r', type: 'reports', options: {} }, { id: 'n', type: 'silent', options: {} }], { reports: async () => fake(200000), silent: async () => fake() });
  try {
    assert.deepEqual(await hub.run('r'), { used: 700, max: 200000 });
    assert.deepEqual(await hub.run('n'), { used: 700, max: 50000 });
  } finally { hub.close(); }
});

test('hub: with another model picked for the chat, the window of the agent\'s own model is not shown', async () => {
  const fake = (reported?: number): ConnectorFactory => () => ({
    contextWindow: () => 50000,
    async *run() {
      yield { type: 'CUSTOM', name: 'model', value: 'picked' };
      yield { type: 'CUSTOM', name: 'usage', value: { context_tokens: 700, ...(reported ? { context_window: reported } : {}) } };
    },
  });
  const hub = await hubRuns([
    { id: 'r', type: 'reports', contextWindow: 8192, options: { model: 'own' } }, { id: 'n', type: 'silent', contextWindow: 8192, options: { model: 'own' } },
    { id: 'same', type: 'silent', contextWindow: 8192, options: { model: 'picked' } },
  ], { reports: async () => fake(200000), silent: async () => fake() });
  try {
    assert.deepEqual(await hub.run('r'), { used: 700, max: 200000 }, 'what the run itself reports');
    assert.deepEqual(await hub.run('n'), { used: 700 }, 'used tokens only');
    assert.deepEqual(await hub.run('same'), { used: 700, max: 8192 }, 'the agent\'s own model picked by name');
  } finally { hub.close(); }
});

const a0Answers = JSON.parse(readFileSync(new URL('../fixtures/agent-zero-token-status.json', import.meta.url), 'utf8'));

test('agent-zero: the connector plugin\'s token_status answer becomes context_tokens and context_window', () => {
  assert.deepEqual(tokenStatusUsage(a0Answers.counted), { context_tokens: 18342, context_window: 131072 });
  assert.deepEqual(tokenStatusUsage(a0Answers.noWindow), { context_tokens: 912 });
  assert.equal(tokenStatusUsage(a0Answers.empty), undefined);
  assert.equal(tokenStatusUsage(null), undefined);
});

async function a0Run(c: ReturnType<typeof agentZero>, threadId: string) {
  const out = [];
  for await (const ev of c.run({ threadId, runId: `r-${threadId}`, message: 'hi', history: [], signal: new AbortController().signal })) out.push(ev);
  return out.filter((e) => e.type === 'CUSTOM' && e.name === 'usage').map((e) => (e as { value: unknown }).value);
}

test('agent-zero: asked once after the run for its context; an Agent Zero without the plugin (404) is not asked again, and the run is unaffected', async () => {
  const a0 = await fakeA0();
  try {
    const c = agentZero({ id: 'a0', type: 'agent-zero', history: 'none', options: { baseUrl: a0.baseUrl, username: 'u', password: 'p', pollMs: 10 } });
    a0.s.tokenStatus = a0Answers.counted;
    assert.deepEqual(await a0Run(c, 'thread-1'), [{ context_tokens: 18342, context_window: 131072 }]);
    assert.deepEqual(a0.s.tokenStatusAsks, [{ context: 'thread-1' }], 'once per run, after it ended, for the thread\'s context');
    a0.s.tokenStatus = { error: 'Context not found' }; // a 200 without numbers: nothing to report
    assert.deepEqual(await a0Run(c, 'thread-2'), []);

    const old = await fakeA0();
    try {
      const c2 = agentZero({ id: 'a0', type: 'agent-zero', history: 'none', options: { baseUrl: old.baseUrl, username: 'u', password: 'p', pollMs: 10 } });
      assert.deepEqual(await a0Run(c2, 't1'), [], 'no plugin: no usage event, and the run still finishes');
      assert.deepEqual(await a0Run(c2, 't2'), []);
      assert.equal(old.s.tokenStatusAsks.length, 1, 'a missing route is asked once per connector');
    } finally { old.close(); }
  } finally { a0.close(); }
});

// Card 40: Agent Zero restarted in the first turn of a chat; the run closed without an answer and the meter showed 141 tokens, the plugin's
// estimate of the bare history (no system prompt, no tools).
test('agent-zero: a run that closes without the finish marker reports no context fill', async () => {
  const a0 = await fakeA0('taken');
  a0.s.tokenStatus = { ok: true, context_id: 't', token_count: 141, context_window: 131072 };
  try {
    const c = agentZero({ id: 'a0', type: 'agent-zero', history: 'none', options: { baseUrl: a0.baseUrl, username: 'u', password: 'p', pollMs: 10, idleSeconds: 0.05 } });
    assert.deepEqual(await a0Run(c, 't'), []);
    a0.s.mode = 'normal'; a0.s.tokenStatus = a0Answers.counted;
    assert.deepEqual(await a0Run(c, 't'), [{ context_tokens: 18342, context_window: 131072 }], 'the next finished run reports it again');
  } finally { a0.close(); }
});

test('hub: an agent-zero run with the plugin shows used of max on RUN_FINISHED', async () => {
  const a0 = await fakeA0();
  a0.s.tokenStatus = a0Answers.counted;
  const hub = await hubRuns([{ id: 'a0', type: 'agent-zero', history: 'none', options: { baseUrl: a0.baseUrl, username: 'u', password: 'p', pollMs: 10 } }]);
  try {
    assert.deepEqual(await hub.run('a0'), { used: 18342, max: 131072 });
  } finally { hub.close(); a0.close(); }
});

/** fixtures/hermes-tool-progress.jsonl as the answer to every chat request; `extra` is added to the usage block of its final chunk. */
async function hermesServer(extra?: object) {
  const lines = readFileSync(new URL('../fixtures/hermes-tool-progress.jsonl', import.meta.url), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const sse = lines.filter((l) => typeof l.data === 'string').map((l) => {
    let data: string = l.data;
    if (extra && data.includes('"usage"')) { const j = JSON.parse(data); j.usage = { ...j.usage, ...extra }; data = JSON.stringify(j); }
    return `${l.event ? `event: ${l.event}\n` : ''}data: ${data}\n\n`;
  }).join('');
  const server: Server = createServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    if (req.method !== 'POST') { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-type': 'text/event-stream' }); res.end(sse);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`, close: () => { server.closeAllConnections(); server.close(); } };
}

test('hermes: the proposed context_used and context_max (or last_prompt_tokens) in its usage block feed the meter; without them nothing, never the summed prompt_tokens', async () => {
  const withFields = await hermesServer({ context_used: 21480, context_max: 131072, context_percent: 16.4, context_source: 'provider', context_estimated: false });
  const lastPrompt = await hermesServer({ last_prompt_tokens: 20999 });
  const plain = await hermesServer();
  const hub = await hubRuns([
    { id: 'h1', type: 'hermes', options: { baseUrl: withFields.baseUrl, model: 'hermes-agent' } },
    { id: 'h2', type: 'hermes', options: { baseUrl: lastPrompt.baseUrl, model: 'hermes-agent' } },
    { id: 'h3', type: 'hermes', options: { baseUrl: plain.baseUrl, model: 'hermes-agent' } },
  ]);
  try {
    assert.deepEqual(await hub.run('h1'), { used: 21480, max: 131072 });
    assert.deepEqual(await hub.run('h2'), { used: 20999 });
    assert.equal(await hub.run('h3'), undefined, 'the capture as recorded (prompt_tokens 89576 summed over the tool loop): no meter');
  } finally { hub.close(); withFields.close(); lastPrompt.close(); plain.close(); }
});
