// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createParser } from '../src/connectors/cli-parsers.ts';
import { openclaw, sessionContext } from '../src/connectors/openclaw-ws.ts';
import type { AgentConfig } from '../src/core/connector.ts';
import type { HubEventBody } from '../src/core/events.ts';
import { fakeGateway } from './fake-gateway.ts';
import { loadConfig, type HubConfig } from '../src/core/config.ts';
import type { AnyStoredEvent } from '../src/core/events.ts';
import { createHub } from '../src/server/index.ts';
import { Store } from '../src/server/store.ts';

// Card 40: how full the agent's context window is, per chat. The connector reports the prompt size of the run's latest model call
// (`context_tokens` on its usage event) and, when it knows it, the window (`context_window`); the hub puts both on RUN_FINISHED.

const until = async (f: () => boolean, ms = 5000) => { const t0 = Date.now(); while (!f()) { if (Date.now() - t0 > ms) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 15)); } };

/** An OpenAI-compatible agent that answers one line, with a usage chunk when asked. */
async function agentServer(usage: boolean) {
  const server: Server = createServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }], ...(usage ? { usage: { prompt_tokens: 1200, completion_tokens: 3, total_tokens: 1203 } } : {}) })}\n\n`);
    res.write('data: [DONE]\n\n'); res.end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`, close: () => { server.closeAllConnections(); server.close(); } };
}

async function finished(agent: HubConfig['agents'][number]) {
  const store = new Store(':memory:');
  const { server } = await createHub({ host: '127.0.0.1', port: 0, dataDir: ':memory:', allowedHosts: [], agents: [agent] }, { store });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  try {
    const r = await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/api/runs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ agentId: agent.id, message: 'hi' }) });
    const { threadId } = await r.json() as { threadId: string };
    let end: AnyStoredEvent | undefined;
    await until(() => !!(end = store.events(threadId).find((e) => e.type === 'RUN_FINISHED' || e.type === 'RUN_ERROR')));
    assert.equal(end!.type, 'RUN_FINISHED');
    return end as AnyStoredEvent & { context?: { used: number; max?: number } };
  } finally { server.closeAllConnections(); server.close(); }
}

test('openai-compat with usage: RUN_FINISHED carries the prompt tokens as the context; the agent setting contextWindow adds the window', async () => {
  const a = await agentServer(true);
  try {
    assert.deepEqual((await finished({ id: 'ag', type: 'openai-compat', options: { baseUrl: a.baseUrl, streamUsage: true } })).context, { used: 1200 }, 'no window known: used only');
    assert.deepEqual((await finished({ id: 'ag', type: 'openai-compat', contextWindow: 32768, options: { baseUrl: a.baseUrl, streamUsage: true } })).context, { used: 1200, max: 32768 });
  } finally { a.close(); }
});

test('no usage report, or an agent whose prompt count adds up its own tool loop (Hermes): no context on RUN_FINISHED', async () => {
  const plain = await agentServer(false), counted = await agentServer(true);
  try {
    assert.equal((await finished({ id: 'ag', type: 'openai-compat', contextWindow: 32768, options: { baseUrl: plain.baseUrl } })).context, undefined);
    assert.equal((await finished({ id: 'hm', type: 'hermes', contextWindow: 32768, options: { baseUrl: counted.baseUrl } })).context, undefined);
  } finally { plain.close(); counted.close(); }
});

test('the config refuses a contextWindow that is not a whole positive number', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tropilla-cfg-')), file = join(dir, 'config.json');
  for (const bad of [0, -5, 1.5, '8192']) {
    writeFileSync(file, JSON.stringify({ agents: [{ id: 'a', type: 'demo', options: {}, contextWindow: bad }] }));
    assert.throws(() => loadConfig(file, {}), /agent a: contextWindow must be a whole number of tokens/, String(bad));
  }
  writeFileSync(file, JSON.stringify({ agents: [{ id: 'a', type: 'demo', options: {}, contextWindow: 131072 }] }));
  assert.equal(loadConfig(file, {}).agents[0]!.contextWindow, 131072);
});

test('cli parsers: the context is the latest model call\'s prompt, not the run total; Codex reports per turn only, so none', () => {
  const ctx = (preset: string, name: string) => {
    const p = createParser(preset, 'r1');
    for (const l of readFileSync(new URL(`../fixtures/${name}.jsonl`, import.meta.url), 'utf8').split('\n').filter(Boolean)) p.feed(l);
    return { context: p.context, total: p.usage?.prompt_tokens };
  };
  assert.deepEqual(ctx('claude-code', 'cli-claude-tool'), { context: 2 + 89 + 5928, total: 11949 }, 'second call: input plus cache read plus cache write');
  assert.deepEqual(ctx('qwen-code', 'cli-qwen-tool'), { context: 111, total: 222 });
  assert.deepEqual(ctx('opencode', 'cli-opencode-tool'), { context: 111, total: 222 });
  assert.equal(ctx('codex', 'cli-codex-tool').context, undefined);
});

test('openclaw: the session snapshot on agent events gives the window and, once counted, the used tokens', () => {
  const frames = readFileSync(new URL('../fixtures/openclaw-tool.jsonl', import.meta.url), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const seen = frames.filter((f) => f.event === 'agent').map((f) => sessionContext(f.payload)).filter(Boolean);
  assert.ok(seen.length > 0, 'the capture carries snapshots');
  assert.deepEqual(seen[0], { context_window: 131072 }, 'a fresh session counts 0 tokens: no used figure');
  assert.deepEqual(sessionContext({ stream: 'tool', session: { contextTokens: 200000, totalTokens: 51234, totalTokensFresh: true } }), { context_tokens: 51234, context_window: 200000 });
  assert.deepEqual(sessionContext({ contextTokens: 200000, totalTokens: 51234, totalTokensFresh: false }), { context_window: 200000 }, 'a stale count is not shown');
  assert.equal(sessionContext({ stream: 'tool', data: { phase: 'start' } }), undefined);
});

test('openclaw: the first reply of a new session gets its context fill from sessions.describe at the end of the run (cards 40, 41)', async () => {
  const collect = async (it: AsyncIterable<HubEventBody>) => { const out: HubEventBody[] = []; for await (const e of it) out.push(e); return out; };
  const run = (c: ReturnType<typeof openclaw>) => collect(c.run({ threadId: 't1', runId: 'r1', message: 'hi', history: [], signal: new AbortController().signal }));
  const asked: string[] = [];
  const gw = await fakeGateway({ tools: false, canonicalPrefix: 'agent:main:', describe: (key) => { asked.push(key); return { session: { key, contextTokens: 131072, totalTokens: 18250, totalTokensFresh: true } }; } });
  const c = openclaw({ id: 'oc', type: 'openclaw', options: { url: gw.url, device: false } } as AgentConfig);
  try {
    const ev = await run(c);
    const usage = ev.filter((e) => e.type === 'CUSTOM' && e.name === 'usage').map((e) => (e as { value: unknown }).value);
    assert.deepEqual(usage, [{ context_tokens: 18250, context_window: 131072 }]);
    assert.equal(ev.at(-1)!.type, 'CUSTOM', 'asked once the reply is complete');
    assert.deepEqual(asked, ['agent:main:hub-t1'], 'the canonical key the gateway returned');
  } finally { c.close?.(); gw.close(); }
  const old = await fakeGateway({ tools: false }); // a gateway without sessions.describe: the run ends as before, with no meter
  const c2 = openclaw({ id: 'oc2', type: 'openclaw', options: { url: old.url, device: false } } as AgentConfig);
  try { const ev = await run(c2); assert.equal(ev.some((e) => e.type === 'CUSTOM'), false); assert.equal(ev.at(-1)!.type, 'TEXT_MESSAGE_END'); } finally { c2.close?.(); old.close(); }
});

test('the page shows the meter from RUN_FINISHED.context: used of max with a bar, used alone without a window, hidden for a new chat', () => {
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  assert.match(html, /<span id="ctx" class="ctxm" hidden>/);
  assert.match(html, /case 'RUN_FINISHED': \{ const w = els\.waiting; endRun\(\); if \(e\.context\) drawCtx\(e\.context\);/);
  assert.match(html, /function clearLog\(agent\) \{ \$\('ctx'\)\.hidden = true;/);
  const fn = html.slice(html.indexOf('function drawCtx'), html.indexOf('const scheduleStats'));
  assert.match(fn, /querySelector\('\.ctxbar'\)\.hidden = !max/, 'no bar without a window');
  assert.match(fn, /tok context/, 'used tokens alone when the window is unknown');
});
