// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { HERMES_INTERRUPTED, hermes } from '../src/connectors/hermes.ts';
import type { HubEventBody } from '../src/core/events.ts';
import { test } from './harness.ts';

// Seen on a live hub (0.13.5): Hermes restarted mid-reply closes the turn cleanly (finish_reason, [DONE]) with a usage report of all zeros.
const chunk = (o: object) => `data: ${JSON.stringify(o)}\n\n`;
const reasoning = chunk({ choices: [{ index: 0, delta: { reasoning_content: 'Let me look at the board.' }, finish_reason: null }] });
const text = chunk({ choices: [{ index: 0, delta: { content: 'Let me check the task board and look for the MCP server.\n\n' }, finish_reason: null }] });
const end = (usage: object) => chunk({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage }) + 'data: [DONE]\n\n';

async function run(body: string) {
  const server = createServer((_req, res) => { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.end(body); });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const c = hermes({ id: 'hermes', type: 'hermes', options: { baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`, model: 'hermes-agent' } });
  const seen: HubEventBody[] = [];
  try {
    for await (const e of c.run({ threadId: 't', runId: 'r', message: 'get the board', history: [], signal: new AbortController().signal })) seen.push(e);
    return { seen, error: undefined as string | undefined };
  } catch (e) { return { seen, error: (e as Error).message }; } finally { server.close(); }
}

test('a Hermes turn closed by a restart (clean end, zero usage after output) fails the run and keeps what arrived', async () => {
  const r = await run(reasoning + text + end({ prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }));
  assert.equal(r.error, HERMES_INTERRUPTED);
  assert.ok(r.seen.some((e) => e.type === 'TEXT_MESSAGE_CONTENT'), 'the partial reply is kept');
  assert.ok(r.seen.some((e) => e.type === 'CUSTOM'), 'the zero usage report itself is kept (connectors never drop data)');
});

test('the restart may land anywhere: during a tool call, or before the first token (an empty reply)', async () => {
  const zero = end({ prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 });
  const tool = 'event: hermes.tool.progress\ndata: {"tool":"terminal","label":"ls","toolCallId":"t1","status":"running"}\n\n';
  const r = await run(reasoning + tool + zero);
  assert.equal(r.error, HERMES_INTERRUPTED, 'mid tool call');
  assert.ok(r.seen.some((e) => e.type === 'TOOL_CALL_START'), 'the tool call that was running is kept');
  assert.equal((await run(zero)).error, HERMES_INTERRUPTED, 'before any output');
});

test('a finished Hermes turn reports real usage and passes; an early zero report followed by real usage passes too', async () => {
  assert.equal((await run(reasoning + text + end({ prompt_tokens: 89576, completion_tokens: 219, total_tokens: 89795 }))).error, undefined, 'the ending in fixtures/hermes-tool-progress.jsonl');
  assert.equal((await run(text + 'data: [DONE]\n\n')).error, undefined, 'no usage report at all: nothing to judge by');
  const early = chunk({ choices: [], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } });
  assert.equal((await run(early + text + end({ prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 }))).error, undefined, 'the last report decides');
});
