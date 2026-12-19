// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { hermes } from '../src/connectors/hermes.ts';
import { openaiCompat } from '../src/connectors/openai-compat.ts';
import type { HubEventBody } from '../src/core/events.ts';
import { test } from './harness.ts';

/** Replays a recorded capture (fixtures/*.jsonl) as an SSE endpoint. */
function replay(file: string) {
  const rows = readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  return createServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const r of rows.slice(1)) res.write(`${r.event ? `event: ${r.event}\n` : ''}data: ${r.data}\n\n`);
    res.end();
  });
}

test('hermes connector maps a real recorded stream: reasoning, tool progress, text', async () => {
  const server = replay(fileURLToPath(new URL('../fixtures/hermes-tool-progress.jsonl', import.meta.url)));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
  try {
    const c = hermes({ id: 'h', type: 'hermes', options: { baseUrl, model: 'hermes-agent' } });
    const events: HubEventBody[] = [];
    for await (const e of c.run({ threadId: 't', runId: 'r', message: 'x', history: [], signal: new AbortController().signal })) events.push(e);

    const start = events.find((e) => e.type === 'TOOL_CALL_START');
    assert.ok(start && start.type === 'TOOL_CALL_START' && start.name === 'terminal');
    const args = events.filter((e) => e.type === 'TOOL_CALL_ARGS').map((e) => (e as { delta: string }).delta).join('');
    assert.equal(args, 'date');
    assert.ok(events.some((e) => e.type === 'TOOL_CALL_END'));
    assert.ok(events.filter((e) => e.type === 'REASONING_CONTENT').length > 10);
    const text = events.filter((e) => e.type === 'TEXT_MESSAGE_CONTENT').map((e) => (e as { delta: string }).delta).join('');
    assert.match(text, /current date and time/);
    assert.equal(events.filter((e) => e.type === 'RAW').length, 0, 'nothing unmapped in this capture');
    // Order matters for the UI: the tool call happens before the answer text.
    const iStart = events.findIndex((e) => e.type === 'TOOL_CALL_START');
    const iText = events.findIndex((e) => e.type === 'TEXT_MESSAGE_START');
    assert.ok(iStart < iText);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

// Recorded with tools/capture.ts from llama.cpp's server (llama-server b13171) serving Qwen3-0.6B (Q4_K_M) under the alias
// qwen3-0.6b, with the throwaway prompt "What is 2 + 2? Answer in one short sentence." Reviewed before committing: the model name
// is that alias, and the stream holds no paths, hostnames or secrets. llama.cpp differs from the Hermes capture above in small ways
// this replay pins down: the first delta carries role plus a null content, reasoning arrives as delta.reasoning_content, and the
// final chunk carries timings instead of usage (no stream_options were sent), then [DONE].
test('openai-compat connector maps a recorded llama.cpp stream: reasoning, text, no usage', async () => {
  const server = replay(fileURLToPath(new URL('../fixtures/openai-compat-llamacpp.jsonl', import.meta.url)));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
  try {
    const c = openaiCompat({ id: 'l', type: 'openai-compat', options: { baseUrl, model: 'qwen3-0.6b' } });
    const events: HubEventBody[] = [];
    for await (const e of c.run({ threadId: 't', runId: 'r', message: 'What is 2 + 2? Answer in one short sentence.', history: [], signal: new AbortController().signal })) events.push(e);

    const reasoning = events.filter((e) => e.type === 'REASONING_CONTENT');
    assert.ok(reasoning.length > 10, 'reasoning streamed as many deltas');
    const thought = reasoning.map((e) => (e as { delta: string }).delta).join('');
    assert.match(thought, /What is 2 \+ 2/);
    const text = events.filter((e) => e.type === 'TEXT_MESSAGE_CONTENT').map((e) => (e as { delta: string }).delta).join('');
    assert.equal(text, '2 + 2 equals 4.');
    assert.ok(events.some((e) => e.type === 'TEXT_MESSAGE_END'));
    assert.equal(events.filter((e) => e.type === 'RAW').length, 0, 'nothing unmapped in this capture');
    assert.equal(events.filter((e) => e.type === 'CUSTOM').length, 0, 'llama.cpp sent no usage on this stream, so no usage event is invented');
    // Order matters for the UI: the thinking is shown before the answer text.
    const iReasoning = events.findIndex((e) => e.type === 'REASONING_CONTENT');
    const iText = events.findIndex((e) => e.type === 'TEXT_MESSAGE_START');
    assert.ok(iReasoning >= 0 && iReasoning < iText);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
