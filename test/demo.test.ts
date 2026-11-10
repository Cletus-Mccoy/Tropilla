// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { demo } from '../src/connectors/demo.ts';
import { loadConfig } from '../src/core/config.ts';
import type { Connector } from '../src/core/connector.ts';
import type { HubEventBody } from '../src/core/events.ts';
import { PRODUCT_NAME } from '../src/core/product.ts';
import { checkAgent } from '../src/server/describe.ts';
import { createHub } from '../src/server/index.ts';
import { Store } from '../src/server/store.ts';

const agent = () => demo({ id: 'demo', type: 'demo', options: { delayMs: 0 } });
async function collect(c: Connector, message: string, signal = new AbortController().signal, threadId = 't') {
  const events: HubEventBody[] = [];
  for await (const e of c.run({ threadId, runId: 'r', message, history: [], signal })) events.push(e);
  return events;
}
const textOf = (events: HubEventBody[]) => events.map((e) => (e.type === 'TEXT_MESSAGE_CONTENT' ? e.delta : '')).join('');

test('the demo agent introduces itself, echoes the message and names the product through the constant', async () => {
  const out = textOf(await collect(agent(), 'hello there'));
  assert.ok(out.includes(`built-in demo agent of ${PRODUCT_NAME}`));
  assert.ok(out.includes('“hello there”'));
  for (const word of ['table', 'code', 'tool', 'long']) assert.ok(out.includes(`**${word}**`), `it suggests "${word}"`);
});

test('table, code and tool answers show what the interface can render', async () => {
  const table = await collect(agent(), 'show me a table');
  assert.match(textOf(table), /\| Service \| State \| Latency \|\n\|---\|:--:\|--:\|/);
  assert.ok(table.some((e) => e.type === 'REASONING_CONTENT'), 'with a short reasoning first');

  assert.match(textOf(await collect(agent(), 'some code please')), /```ts\nexport async function retry/);

  const tool = await collect(agent(), 'use a tool');
  const kinds = tool.map((e) => e.type);
  assert.deepEqual(kinds.filter((k) => k.startsWith('TOOL_CALL')), ['TOOL_CALL_START', 'TOOL_CALL_ARGS', 'TOOL_CALL_END', 'TOOL_CALL_RESULT']);
  const start = tool.find((e) => e.type === 'TOOL_CALL_START') as { name: string };
  assert.equal(start.name, 'search_docs');
  assert.ok(kinds.indexOf('TOOL_CALL_RESULT') < kinds.indexOf('TEXT_MESSAGE_START'), 'the tool card comes before the answer');
});

test('a long answer can be stopped (the run is aborted) and nudged (it wraps up early)', async () => {
  const ac = new AbortController();
  const c = agent();
  const run = collect(c, 'give me a long answer', ac.signal);
  setTimeout(() => ac.abort(), 60);
  await assert.rejects(run, /cancelled/);

  const nudgedRun = collect(c, 'a long one', undefined, 'thread-n');
  setTimeout(() => void c.nudge!('thread-n'), 60);
  const out = textOf(await nudgedRun);
  assert.match(out, /Got your nudge, so I will wrap up here\./);
  assert.ok(!out.includes('Step 60 of 60'), 'it stopped before the end');
  await c.stop!('thread-n');
});

test('with no config at all there is one agent, the demo, and the token variable is picked up from the environment', () => {
  const none = loadConfig(undefined, {});
  assert.deepEqual(none.agents, [{ id: 'demo', name: 'Demo agent', type: 'demo', options: {} }]);
  assert.equal(none.tokenEnv, undefined);
  assert.equal(loadConfig(undefined, { TROPILLA_TOKEN: 'x' }).tokenEnv, 'TROPILLA_TOKEN');
  assert.equal(loadConfig(undefined, { REMUDA_TOKEN: 'x' }).tokenEnv, 'REMUDA_TOKEN', 'the previous name keeps working');
  assert.equal(loadConfig(undefined, { AGENT_HUB_TOKEN: 'x' }).tokenEnv, 'AGENT_HUB_TOKEN', 'the legacy name still works');
});

test('the demo agent reports itself as reachable, and a chat with it works end to end through the hub', async () => {
  assert.deepEqual(await checkAgent({ id: 'demo', type: 'demo', options: {} }), { ok: true, ms: 0 });
  const store = new Store(':memory:');
  const { server } = await createHub({ host: '127.0.0.1', port: 0, dataDir: ':memory:', allowedHosts: [], agents: [{ id: 'demo', type: 'demo', options: { delayMs: 0 } }] }, { store });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    const r = await fetch(`${base}/api/runs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ agentId: 'demo', message: 'what can you do' }) });
    const { threadId } = (await r.json()) as { threadId: string };
    const t0 = Date.now();
    while (!store.events(threadId).some((e) => e.type === 'RUN_FINISHED')) { if (Date.now() - t0 > 5000) throw new Error('run did not finish'); await new Promise((x) => setTimeout(x, 15)); }
    const reply = store.history(threadId).find((t) => t.role === 'assistant')!.text;
    assert.ok(reply.includes('demo agent') && reply.includes('what can you do'));
  } finally { server.closeAllConnections(); server.close(); }
});
