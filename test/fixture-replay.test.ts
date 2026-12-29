// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { hermes } from '../src/connectors/hermes.ts';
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
