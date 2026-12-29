// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { A0LogMapper } from '../src/connectors/agent-zero.ts';
import type { AnyStoredEvent } from '../src/core/events.ts';
import { makeManager } from '../src/core/manager.ts';
import { Store } from '../src/server/store.ts';
import { test } from './harness.ts';

const nested = JSON.stringify({ heading: 'Running the report', content: JSON.stringify({ heading: 'report.py', content: 'rows: 42\nwarnings: none' }) });
const wrapped = (heading: string, content: unknown) => JSON.stringify({ heading, content });

test('connector: tool results from Agent Zero arrive unwrapped, nested wrappers and list content too, also while they grow', () => {
  const m = new A0LogMapper('r');
  const item = (content: string, finished = false) => [{ no: 3, type: 'tool', heading: 'icon://build code_execution_tool', content, kvps: {} }, ...(finished ? [] : [])];
  const out = (content: string) => m.push(item(content)).filter((e) => e.type === 'TOOL_CALL_RESULT').map((e) => (e as { content: string }).content);
  assert.deepEqual(out(nested), ['Running the report\nreport.py\nrows: 42\nwarnings: none'.replace(/^/, '')].map((s) => s), 'a wrapper inside a wrapper');
  assert.equal(out(wrapped('Files', ['a.txt', 'b.txt'])).at(-1), 'Files\na.txt\nb.txt');
  assert.ok(!/"heading"|\\n/.test(out(wrapped('Result', { ok: true })).at(-1)!));
});

test('search: a reply stored as a wrapper (also nested) is indexed as the words people read, and no snippet shows JSON', () => {
  const s = new Store(':memory:'); s.createThread('t', 'a', 'x');
  const ev = (e: object, seq: number) => s.append({ ...e, seq, threadId: 't', runId: 'r', ts: 1 } as AnyStoredEvent);
  ev({ type: 'USER_MESSAGE', text: 'run it' }, 1);
  ev({ type: 'TEXT_MESSAGE_START', messageId: 'm1', role: 'assistant' }, 2);
  ev({ type: 'TEXT_MESSAGE_SNAPSHOT', messageId: 'm1', text: nested }, 3);
  ev({ type: 'TEXT_MESSAGE_START', messageId: 'm2', role: 'assistant' }, 4);
  ev({ type: 'TEXT_MESSAGE_SNAPSHOT', messageId: 'm2', text: wrapped('Files', ['alpha.txt', 'bravo.txt']) }, 5);
  ev({ type: 'RUN_FINISHED' }, 6);
  for (const q of ['warnings', 'bravo', 'report']) {
    const hits = s.search(q); assert.ok(hits.length, q);
    for (const h of hits) assert.ok(!/heading|\{"|\\n/.test(h.snippet), `snippet for ${q}: ${h.snippet}`);
  }
  assert.equal(s.search('heading').length, 0, 'the word "heading" from the wrapper itself is not in the index');
});

test('the Wrangler reads what people read: a wrapper in a chat is unwrapped before it goes to the model', async () => {
  const seen: any[] = [];
  const server: Server = createServer(async (req, res) => { let b = ''; for await (const c of req) b += c; seen.push(JSON.parse(b)); res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: '{"title":"Report run"}' } }] })); });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  try {
    const mgr = makeManager({ baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`, model: 'm', retries: 0 })!;
    await mgr.suggestTitle({ title: 'x', turns: [{ role: 'assistant', text: nested }, { role: 'user', text: 'thanks' }] });
    const sent = JSON.stringify(seen[0].messages);
    assert.ok(sent.includes('rows: 42') && !/\\"heading\\"/.test(sent), 'the model gets the words, not the JSON: ' + sent.slice(0, 200));
  } finally { server.closeAllConnections(); server.close(); }
});
