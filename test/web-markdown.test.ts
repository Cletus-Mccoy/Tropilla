// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from './harness.ts';

// The UI is a single page with no build step, so the markdown renderer is lifted out of web/index.html.
const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
const from = html.indexOf('const esc = ');
const to = html.indexOf("document.addEventListener('click', (e) => {\n  const b = e.target.closest('.cp')");
assert.ok(from > 0 && to > from, 'markdown block not found in web/index.html');
const md = new Function(`${html.slice(from, to)}; return markdown;`)() as (s: string) => string;

test('GFM tables render with header, alignment and inline formatting', () => {
  const out = md('Intro\n\n| Service | Status | Count |\n|---|:--:|--:|\n| **api** | ok | 12 |\n| a\\|b | `x` | 3 |\n\nAfter');
  assert.equal((out.match(/<table class="md">/g) ?? []).length, 1);
  assert.equal((out.match(/<th[ >]/g) ?? []).length, 3);
  assert.equal((out.match(/<tr>/g) ?? []).length, 3); // header + 2 body rows
  assert.ok(out.includes('<th style="text-align:center">Status</th>'));
  assert.ok(out.includes('<td style="text-align:right">12</td>'));
  assert.ok(out.includes('<strong>api</strong>'));
  assert.ok(out.includes('a|b'), 'escaped pipe stays inside the cell');
  assert.ok(out.includes('<code>x</code>'));
  assert.ok(out.includes('<p>After</p>'));
});

test('pipes without a separator row stay plain text, and cells cannot inject HTML', () => {
  assert.ok(md('| a | b |').startsWith('<p>'));
  assert.ok(md('x\n| not | a table |\n- item').includes('<p>x<br>| not | a table |</p>'));
  assert.ok(!md('| <b>x</b> | y |\n|--|--|\n| 1 | 2 |').includes('<b>'));
});

test('a table that is still streaming (header and separator only) renders without looping', () => {
  assert.ok(md('| a | b |\n|---|---|').includes('<table'));
});

// XSS payload corpus: every payload goes through the renderer and the output is checked against a strict allow-list grammar, not a
// blacklist. After removing every tag the renderer may emit (fixed class names, a text-align style, links with an http(s) address and no
// quote, angle bracket or space in it), no angle bracket may remain: so no other tag, attribute, comment or script can be in the output.
// The same corpus runs through the real page in the browser test (test/e2e/driver.js).
import { corpus } from './xss-corpus.ts';
const ALLOWED = /<\/?(?:p|br|h[1-3]|ul|ol|li|blockquote|strong|em|code|pre|div|table|thead|tbody|tr|th|td|button)(?: class="(?:tbl|md|codebox|ghost cp)")?(?: style="text-align:(?:left|center|right)")?>|<a href="https?:\/\/[^<>"\s]*" target="_blank" rel="noopener noreferrer">|<\/a>/g;

test(`XSS corpus (${corpus.length} payloads): the output contains only allowed tags and attributes`, () => {
  for (const p of corpus) {
    const out = md(p);
    const rest = out.replace(ALLOWED, '');
    assert.ok(!/[<>]/.test(rest), `payload ${JSON.stringify(p)} left markup behind: ${JSON.stringify(rest.match(/.{0,30}[<>].{0,30}/)?.[0])}`);
    for (const m of out.matchAll(/<a href="([^"]*)"/g)) assert.match(m[1]!, /^https?:\/\//, `link scheme in ${JSON.stringify(p)}`);
    assert.doesNotMatch(out, /<[^>]*\son\w+\s*=/i, `an event handler attribute in ${JSON.stringify(p)}`);
  }
});

test('a link address with emphasis characters stays one clean href', () => {
  const out = md('[x](https://a.example/*b*c) and [y](https://a.example/**b**c)');
  assert.ok(out.includes('<a href="https://a.example/*b*c" target="_blank" rel="noopener noreferrer">x</a>'), out);
  assert.ok(out.includes('href="https://a.example/**b**c"'), out);
  assert.ok(!/href="[^"]*<(em|strong|code)>/.test(out));
});

test('only http and https links become links; other schemes stay as plain escaped text', () => {
  for (const u of ['javascript:alert(1)', 'JaVaScRiPt:alert(1)', 'data:text/html,x', 'vbscript:x', '//evil.example/', 'file:///etc/passwd', 'ftp://a.example/']) {
    const out = md(`[click](${u})`);
    assert.ok(!out.includes('<a '), `${u} must not become a link: ${out}`);
  }
  assert.ok(md('[ok](https://a.example/x?y=1&z=2)').includes('href="https://a.example/x?y=1&amp;z=2"'));
});

test('a NUL byte in the source cannot forge a link placeholder', () => {
  const out = md('[a](https://a.example/) \u00000\u0000 and \u00001\u0000');
  assert.equal((out.match(/<a /g) ?? []).length, 1);
  assert.ok(!out.includes('undefined'));
});
