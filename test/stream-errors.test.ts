// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { makeOpenaiCompat, streamCut } from '../src/connectors/openai-compat.ts';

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

test('a RAW status line ({kind, text}, as Hermes sends lifecycle notes) shows its text, not escaped JSON', () => {
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  const src = html.slice(html.indexOf('function rawText(d) {'), html.indexOf('function render(e) {'));
  const rawText = new Function(`${src}; return rawText;`)() as (d: unknown) => string;
  assert.equal(rawText('{"kind": "lifecycle", "text": "\\u274c API failed after 1 retries \\u2014 Connection error."}'), '❌ API failed after 1 retries — Connection error.');
  assert.equal(rawText({ kind: 'status', text: 'compacting' }), 'status: compacting');
  assert.equal(rawText({ a: 1 }), '{"a":1}', 'anything else stays JSON');
  assert.equal(rawText('not json'), 'not json');
});
