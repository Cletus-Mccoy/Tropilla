// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { makeOpenaiCompat, STREAM_ENDED_EARLY, streamCut } from '../src/connectors/openai-compat.ts';
import { test } from './harness.ts';

test('a cut stream says why, instead of a bare "terminated"', () => {
  const cut = (code: string, message = '') => Object.assign(new TypeError('terminated'), { cause: Object.assign(new Error(message), { code }) });
  assert.match(streamCut(cut('UND_ERR_BODY_TIMEOUT')), /sent nothing for 5 minutes/);
  assert.match(streamCut(cut('UND_ERR_SOCKET', 'other side closed')), /connection to the agent was closed mid-reply \(other side closed\)/);
  assert.match(streamCut(cut('EWHATEVER', 'odd')), /^terminated \(EWHATEVER: odd\)$/);
  assert.equal(streamCut(new Error('upstream 500: boom')), 'upstream 500: boom', 'other errors keep their message');
});

test('a Hermes stream that the server closes mid-reply fails the run with the reason', async () => {
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'partial' } }] })}\n\n`);
    setTimeout(() => res.socket?.destroy(), 50); // the agent, or a proxy, drops the connection
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const c = makeOpenaiCompat({ id: 'h', type: 'hermes', options: { baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1` } });
  try {
    const seen: string[] = [];
    await assert.rejects((async () => { for await (const e of c.run({ threadId: 't', runId: 'r', message: 'hi', history: [], signal: new AbortController().signal })) seen.push(e.type); })(), /closed mid-reply/);
    assert.ok(seen.includes('TEXT_MESSAGE_CONTENT'), 'what arrived before the cut is kept');
  } finally { server.close(); }
});

test('a stream that closes cleanly mid-reply (the agent was restarted) fails the run instead of passing a cut reply as complete', async () => {
  const chunk = (o: object) => `data: ${JSON.stringify(o)}\n\n`;
  const run = async (body: string) => {
    const server = createServer((_req, res) => { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.end(body); }); // a clean close, no reset
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const c = makeOpenaiCompat({ id: 'h', type: 'hermes', options: { baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1` } });
    const seen: { type: string; delta?: string }[] = [];
    try {
      for await (const e of c.run({ threadId: 't', runId: 'r', message: 'hi', history: [], signal: new AbortController().signal })) seen.push(e as never);
      return { seen, error: undefined as string | undefined };
    } catch (e) { return { seen, error: (e as Error).message }; } finally { server.close(); }
  };
  const part = chunk({ choices: [{ delta: { content: 'half a rep' }, finish_reason: null }] });
  const cut = await run(part);
  assert.equal(cut.error, STREAM_ENDED_EARLY);
  assert.equal(cut.seen.filter((e) => e.type === 'TEXT_MESSAGE_CONTENT').map((e) => e.delta).join(''), 'half a rep', 'what arrived is kept');
  assert.equal(cut.seen.at(-1)!.type, 'TEXT_MESSAGE_END', 'the message is closed before the run fails');
  // The real Hermes ending (fixtures/hermes-tool-progress.jsonl): finish_reason stop, then [DONE]. Either marker alone also counts as finished.
  assert.equal((await run(part + chunk({ choices: [{ delta: {}, finish_reason: 'stop' }] }) + 'data: [DONE]\n\n')).error, undefined);
  assert.equal((await run(part + chunk({ choices: [{ delta: {}, finish_reason: 'stop' }] }))).error, undefined, 'finish_reason without [DONE]');
  assert.equal((await run(part + 'data: [DONE]\n\n')).error, undefined, '[DONE] without finish_reason');
  assert.equal((await run(part + chunk({ choices: [{ finish_reason: 'length' }] }))).error, undefined, 'a finish_reason in a chunk without a delta');
});

test('a RAW status line ({kind, text}, as Hermes sends lifecycle notes) shows its text, not escaped JSON', () => {
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  const src = html.slice(html.indexOf('function rawText(d) {'), html.indexOf('function render(e) {'));
  const rawText = new Function(`${src}; return rawText;`)() as (d: unknown) => string;
  assert.equal(rawText('{"kind": "lifecycle", "text": "\\u274c API failed after 1 retries \\u2014 Connection error."}'), '❌ API failed after 1 retries — Connection error.');
  assert.equal(rawText({ kind: 'status', text: 'compacting' }), 'status: compacting');
  assert.equal(rawText({ a: 1 }), '{"a":1}', 'anything else stays JSON');
  assert.equal(rawText('not json'), 'not json');
});

test('an unmapped A0 log item ({heading, content}) shows its content, not escaped JSON', () => {
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  const src = html.slice(html.indexOf('function rawText(d) {'), html.indexOf('function render(e) {'));
  const rawText = new Function(`${src}; return rawText;`)() as (d: unknown) => string;
  // What a nudge produces: an info log item with no heading, carried through as RAW.
  assert.equal(rawText({ heading: '', content: 'Process reset, agent nudged.' }), 'Process reset, agent nudged.');
  assert.equal(rawText('{"heading":"","content":"Process reset, agent nudged."}'), 'Process reset, agent nudged.');
  assert.equal(rawText({ heading: 'Done', content: 'All good.' }), 'Done: All good.');
  assert.equal(rawText({ heading: 'H', content: '   ' }), '{"heading":"H","content":"   "}', 'blank content is not a status line');
});
