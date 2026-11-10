// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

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
