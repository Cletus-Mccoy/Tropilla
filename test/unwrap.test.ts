// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { A0LogMapper } from '../src/connectors/agent-zero.ts';
import type { HubEventBody } from '../src/core/events.ts';
import { sectionsToText, unwrapHeading } from '../src/core/unwrap.ts';
import { test } from './harness.ts';

// Exactly what Agent Zero produced in the chat that prompted this (cut off mid-stream at "os.makedirs").
const SAMPLE =
  '{"heading":"Writing /tmp/ncm_work/w10-3/gen.py","content":"/tmp/ncm_work/w10-3/gen.py written 22 lines\\n>>>\\n 1 S = 909368\\n 2 def rnd(n):\\n 3 global S\\n 4 S = (S * 1103515245 + 12345) % 2147483648\\n 5 return (S >> 8) % n\\n 6 import os\\n 7 D = \\"/tmp/ncm_work/w10-3/logs\\"\\n 8 os.makedirs';

// Shapes the real path can produce that the first version did not cover (0.9.5): a wrapper inside a wrapper, content that is a list or an object, a stray
// object in a list. Each used to show raw JSON somewhere.
const NESTED = JSON.stringify({ heading: 'outer', content: JSON.stringify({ heading: 'inner', content: 'deep\nlines' }) });
const LISTED = JSON.stringify({ heading: 'Files', content: ['a.txt', 'b.txt'] });
const OBJ = JSON.stringify({ heading: 'Result', content: { ok: true, n: 2 } });
const STRAY = JSON.stringify([{ heading: 'A', content: 'a' }, { status: 'done', code: 0 }]);
const EDGES = [NESTED, LISTED, OBJ, STRAY, '{"heading":"Files","content":["a.txt","b', '{"heading":"R","content":{"ok":tr', '[{"heading":"A","content":"a"},{"status":"do', JSON.stringify({ heading: 'H', content: JSON.stringify([{ a: 1 }]) })];

test('the streamed A0 sample is unwrapped into a heading and real text', () => {
  const secs = unwrapHeading(SAMPLE);
  assert.ok(secs && secs.length === 1);
  assert.equal(secs[0]!.heading, 'Writing /tmp/ncm_work/w10-3/gen.py');
  const c = secs[0]!.content;
  assert.ok(c.startsWith('/tmp/ncm_work/w10-3/gen.py written 22 lines\n>>>\n 1 S = 909368\n 2 def rnd(n):'));
  assert.ok(c.includes(' 7 D = "/tmp/ncm_work/w10-3/logs"\n'), 'escaped quotes and newlines are real characters');
  assert.ok(c.endsWith(' 8 os.makedirs'));
  assert.ok(!c.includes('\\n') && !c.includes('\\"'));
});

test('a finished object, a list, and a JSON string holding the JSON all unwrap', () => {
  const one = { heading: 'Reading a.txt', content: 'line1\nline "2"' };
  assert.deepEqual(unwrapHeading(JSON.stringify(one)), [one]);
  const two = [one, { heading: 'Done', content: 'ok', extra: 5 }];
  assert.deepEqual(unwrapHeading(JSON.stringify(two)), [one, { heading: 'Done', content: 'ok' }]);
  assert.deepEqual(unwrapHeading(JSON.stringify(JSON.stringify(one))), [one]);
  assert.deepEqual(unwrapHeading(`  \n${JSON.stringify(one)}\n`), [one], 'surrounding whitespace is fine');
});

test('streaming edges: unfinished escapes are held back, a heading without content yet still shows', () => {
  assert.equal(unwrapHeading('{"heading":"H","content":"caf\\u00')![0]!.content, 'caf');
  assert.equal(unwrapHeading('{"heading":"H","content":"caf\\u00e9 \\')![0]!.content, 'café ');
  assert.deepEqual(unwrapHeading('{"heading":"Writing x"'), [{ heading: 'Writing x', content: '' }]);
  assert.deepEqual(unwrapHeading('{"heading":"Writ'), [{ heading: 'Writ', content: '' }], 'a half-typed heading shows what is there');
  assert.equal(unwrapHeading('{"head'), null);
});

test('things that only look similar are left alone', () => {
  assert.equal(unwrapHeading('Here is some JSON: {"heading":"a","content":"b"}'), null);
  assert.equal(unwrapHeading('{"heading":"a","content":"b"} and then prose'), null);
  assert.equal(unwrapHeading('{"title":"a","content":"b"}'), null);
  assert.equal(unwrapHeading('{"heading":"a"}'), null, 'a finished object needs its content');
  assert.equal(unwrapHeading('{"heading":"a","content":5}'), null);
  assert.equal(unwrapHeading('plain output\nline 2'), null);
  assert.equal(unwrapHeading(''), null);
  assert.equal(unwrapHeading('["a","b"]'), null);
});

test('sectionsToText skips a heading that is already the tool name', () => {
  assert.equal(sectionsToText([{ heading: 'Writing x', content: 'ok' }], 'Writing x'), 'ok');
  assert.equal(sectionsToText([{ heading: 'Writing x', content: 'ok' }], 'terminal'), 'Writing x\nok');
  assert.equal(sectionsToText([{ heading: 'A', content: '1' }, { heading: 'B', content: '2' }]), 'A\n1\n\nB\n2');
});

test('Agent Zero tool results arrive as readable text, also while the JSON is still growing', () => {
  const mapper = new A0LogMapper('run');
  const item = (content: string) => ({ no: 1, type: 'tool', heading: 'icon://edit Writing /tmp/x.py', content, kvps: {} });
  const ev1 = mapper.push([item('{"heading":"Writing /tmp/x.py","content":"/tmp/x.py written 2 lines\\n>>>\\n 1 a')]);
  const ev2 = mapper.push([item('{"heading":"Writing /tmp/x.py","content":"/tmp/x.py written 2 lines\\n>>>\\n 1 a\\n 2 b"}')]);
  const res = (e: HubEventBody[]) => e.filter((x) => x.type === 'TOOL_CALL_RESULT').map((x) => (x as { content: string }).content);
  assert.deepEqual(res(ev1), ['/tmp/x.py written 2 lines\n>>>\n 1 a']);
  assert.deepEqual(res(ev2), ['/tmp/x.py written 2 lines\n>>>\n 1 a\n 2 b']);
  // plain output is untouched
  assert.deepEqual(res(new A0LogMapper('r2').push([{ no: 1, type: 'code_exe', heading: 'x', content: 'total 4\nfile', kvps: {} }])), ['total 4\nfile']);
});

// ---- the page carries a copy of the same logic: both must agree on every input ----
const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
const from = html.indexOf('// ---- unwrap begin');
const to = html.indexOf('// ---- unwrap end');
assert.ok(from > 0 && to > from, 'unwrap block not found in web/index.html');
const web = new Function(`${html.slice(from, to)}; return { unwrapHeading, sectionsToText, unwrapMd };`)() as {
  unwrapHeading: (s: string) => unknown;
  sectionsToText: (s: unknown, k?: string) => string;
  unwrapMd: (s: string) => string;
};

test('the web copy gives the same answers as the server module', () => {
  const corpus = [
    SAMPLE, JSON.stringify({ heading: 'H', content: 'a\nb' }), JSON.stringify([{ heading: 'A', content: '1' }, { heading: 'B', content: '2' }]),
    JSON.stringify(JSON.stringify({ heading: 'H', content: 'x' })), '{"heading":"H","content":"caf\\u00', '{"heading":"Writing x"', '{"heading":"Writ',
    'prose {"heading":"a","content":"b"}', '{"heading":"a","content":"b"} tail', '{"title":"a"}', '', 'plain', '["a"]', '[{"heading":"a","content":"b"},',
  ];
  corpus.push(...EDGES);
  for (const c of corpus) {
    assert.deepEqual(JSON.parse(JSON.stringify(web.unwrapHeading(c))), unwrapHeading(c), `mismatch for ${c.slice(0, 40)}`);
  }
  const secs = unwrapHeading(SAMPLE)!;
  assert.equal(web.sectionsToText(secs, 'terminal'), sectionsToText(secs, 'terminal'));
});

test('web: raw heading/content text becomes a bold heading plus a code block, other text is untouched', () => {
  const md = web.unwrapMd(SAMPLE);
  assert.ok(md.startsWith('**Writing /tmp/ncm_work/w10-3/gen.py**\n\n```\n/tmp/ncm_work/w10-3/gen.py written 22 lines\n>>>\n 1 S = 909368'));
  assert.ok(md.endsWith('\n```'));
  assert.equal(web.unwrapMd('Just *text*'), 'Just *text*');
  assert.equal(web.unwrapMd('{"heading":"Done","content":"All good."}'), '**Done**\n\nAll good.');
});

test('no layer shows as raw JSON: nested wrappers, list or object content, and a stray list item read as text; unfinished ones wait', () => {
  assert.equal(sectionsToText(unwrapHeading(NESTED)!), 'outer\ninner\ndeep\nlines', 'the inner wrapper is unwrapped too, both headings kept');
  assert.deepEqual(unwrapHeading(LISTED), [{ heading: 'Files', content: 'a.txt\nb.txt' }], 'a list of strings becomes lines');
  assert.deepEqual(unwrapHeading(OBJ), [{ heading: 'Result', content: '{\n  "ok": true,\n  "n": 2\n}' }], 'an object becomes indented JSON, not an escaped line');
  assert.deepEqual(unwrapHeading(STRAY), [{ heading: 'A', content: 'a' }, { heading: '', content: '{\n  "status": "done",\n  "code": 0\n}' }]);
  assert.deepEqual(unwrapHeading('{"heading":"Files","content":["a.txt","b'), [{ heading: 'Files', content: '' }], 'an unfinished list shows only the heading until it completes');
  assert.deepEqual(unwrapHeading('[{"heading":"A","content":"a"},{"status":"do'), null, 'an unfinished stray item: wait (the text shows as it is until it can be read)');
  assert.equal(unwrapHeading('{"heading":"a","content":5}'), null, 'a bare number is still not our shape');
  assert.equal(sectionsToText(unwrapHeading(JSON.stringify({ heading: 'H', content: JSON.stringify([{ a: 1 }]) }))!), 'H\n[{"a":1}]', 'content that is JSON text of something else stays as text');
});

test('a very long output unwraps quickly and completely (500 KB)', () => {
  // Processor time, not the clock: on a busy machine the clock also counts the other programs.
  const big = 'x\n'.repeat(250_000), t0 = process.cpuUsage();
  const s = unwrapHeading(JSON.stringify({ heading: 'H', content: big }))!;
  assert.equal(s[0]!.content.length, big.length); const used = process.cpuUsage(t0); assert.ok(used.user + used.system < 1_000_000, `under a second of work, not ${(used.user + used.system) / 1000} ms`);
  assert.equal(web.unwrapMd(JSON.stringify({ heading: 'H', content: big })).length > big.length, true);
});
