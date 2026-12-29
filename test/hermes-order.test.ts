// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { hermes } from '../src/connectors/hermes.ts';
import { makeOpenaiCompat } from '../src/connectors/openai-compat.ts';
import { checkEvents } from '../src/core/conformance.ts';
import type { RunInput } from '../src/core/connector.ts';
import type { HubEventBody } from '../src/core/events.ts';
import { test } from './harness.ts';

// Card 37: in a Hermes chat the answer showed above the tool calls of its run. Hermes runs tools server-side and reports them as named
// events inside one completion, so a line of text before a tool and the answer after it come on one stream. The UI keys a message
// bubble by messageId: under one id the answer was appended to the bubble above the tools.
const chunk = (o: object) => `data: ${JSON.stringify(o)}\n\n`;
const content = (s: string) => chunk({ choices: [{ index: 0, delta: { content: s }, finish_reason: null }] });
const reasoning = (s: string) => chunk({ choices: [{ index: 0, delta: { reasoning_content: s }, finish_reason: null }] });
const progress = (status: string) => `event: hermes.tool.progress\ndata: ${JSON.stringify({ tool: 'terminal', label: 'date', toolCallId: 't1', status })}\n\n`;
const end = chunk({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }) + 'data: [DONE]\n\n';

async function events(body: string, make: (baseUrl: string) => { run: (i: RunInput) => AsyncIterable<HubEventBody> }): Promise<HubEventBody[]> {
  const server = createServer((_req, res) => { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.end(body); });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  try {
    const c = make(`http://127.0.0.1:${(server.address() as { port: number }).port}/v1`);
    const seen: HubEventBody[] = [];
    for await (const e of c.run({ threadId: 't', runId: 'r', message: 'what time is it', history: [], signal: new AbortController().signal })) seen.push(e);
    return seen;
  } finally { server.close(); }
}
const viaHermes = (baseUrl: string) => hermes({ id: 'h', type: 'hermes', options: { baseUrl, model: 'hermes-agent' } });

/** The text of each message id, in order of first appearance, with the index of its first event. */
function messages(evs: HubEventBody[]): { id: string; text: string; at: number }[] {
  const out = new Map<string, { id: string; text: string; at: number }>();
  evs.forEach((e, i) => {
    if (e.type === 'TEXT_MESSAGE_START' || e.type === 'TEXT_MESSAGE_CONTENT') {
      const m = out.get(e.messageId) ?? out.set(e.messageId, { id: e.messageId, text: '', at: i }).get(e.messageId)!;
      if (e.type === 'TEXT_MESSAGE_CONTENT') m.text += e.delta;
    }
  });
  return [...out.values()];
}

test('Hermes: text before a tool call and the answer after it are separate messages, the answer after the tool', async () => {
  const evs = await events(reasoning('check the clock') + content('Let me check.') + progress('running') + progress('completed') + reasoning('got it') + content('It is 10:51.') + end, viaHermes);
  assert.deepEqual(checkEvents(evs, true), [], 'a well-formed sequence: every message opened is closed once');
  const ms = messages(evs);
  assert.deepEqual(ms.map((m) => m.text), ['Let me check.', 'It is 10:51.']);
  const iTool = evs.findIndex((e) => e.type === 'TOOL_CALL_START');
  const iEnd = evs.findIndex((e) => e.type === 'TEXT_MESSAGE_END' && e.messageId === ms[0]!.id);
  assert.ok(iEnd >= 0 && iEnd < iTool, 'the text before the tool is closed before the tool starts');
  assert.ok(ms[1]!.at > iTool, 'the answer starts after the tool call');
  const r = [...new Set(evs.filter((e) => e.type === 'REASONING_CONTENT').map((e) => (e as { messageId: string }).messageId))];
  assert.equal(r.length, 2, 'thinking after the tool is a block of its own, below it');
});

test('Hermes: a tool call before any text keeps one message (the recorded capture), and a second tool in a row adds none', async () => {
  const evs = await events(progress('running') + progress('completed') + progress('running') + progress('completed') + content('Done.') + end, viaHermes);
  assert.deepEqual(checkEvents(evs, true), []);
  assert.deepEqual(messages(evs).map((m) => [m.id, m.text]), [['r-m', 'Done.']]);
});

test('OpenAI-compatible tool_calls deltas split the text the same way', async () => {
  const tc = chunk({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'f', arguments: '{}' } }] }, finish_reason: null }] });
  const evs = await events(content('First.') + tc + content('Then.') + end, (baseUrl) => makeOpenaiCompat({ id: 'o', type: 'openai', options: { baseUrl, model: 'm' } }));
  assert.deepEqual(checkEvents(evs, true), []);
  const ms = messages(evs);
  assert.deepEqual(ms.map((m) => m.text), ['First.', 'Then.']);
  assert.ok(ms[1]!.at > evs.findIndex((e) => e.type === 'TOOL_CALL_START'));
});
