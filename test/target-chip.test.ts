// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
const foot = html.slice(html.indexOf('<footer id="foot">'), html.indexOf('</footer>'));

test('the project chip is part of the composer, shows just the project, and keeps the Wrangler hint out of the label', () => {
  assert.match(foot, /<div class="col"><button id="tobottom"[\s\S]*<div id="tgtwrap" class="tgtwrap" hidden><button id="target" class="tgt" type="button" aria-haspopup="listbox"[\s\S]*<textarea id="input"/, 'inside the composer, before the text');
  assert.doesNotMatch(html, /New chat in '\)|the Wrangler may file it'\)/, 'no sentence in the chip');
  assert.match(html, /\$\('tgttx'\)\.textContent = p \? p\.name : 'No project'/);
  assert.match(html, /The Wrangler may file chats that have no project\./, 'the hint is in the popover and the tooltip');
  assert.match(html, /const tgtHint = \(\) => \(mgr\.ready && mgr\.autoOrganize \?/, 'only when auto-sort is on');
});

test('the popover: No project first, New project last, a filter only for many projects, the current one checked, keyboard, a bottom sheet on a phone', () => {
  assert.match(html, /rows\.push\(opt\('', 'No project'\)\);/);
  assert.match(html, /add\.append\(el\('span', 'ck'\), el\('span', 'nm', 'New project…'\)\)/);
  assert.match(html, /pop\.querySelector\('\.tgtsearch'\)\.hidden = projects\.length <= 6/);
  assert.match(html, /setAttribute\('aria-selected', String\(id === cur && !cls\)\)/);
  for (const k of ['ArrowDown', 'ArrowUp', 'Escape', 'Enter']) assert.ok(html.includes(`e.key === '${k}'`), k);
  assert.match(html, /@media \(max-width:760px\) \{ \.tgt \{[^}]*\}[\s\S]*\.tgtpop \{ position:fixed; left:0; right:0; bottom:0;/, 'a bottom sheet on a phone');
  assert.match(html, /if \(r\.top < 8 && innerWidth > 760\) pop\.classList\.add\('down'\)/, 'opens downward when there is no room above');
});

test('the chip is quiet: neutral surface, 1px border, composer-control height and radius, teal only on hover, focus and open', () => {
  assert.match(html, /\.tgt \{ display:inline-flex; align-items:center; gap:6px; height:38px;[^}]*border:1px solid var\(--line\); border-radius:12px; background:var\(--bg\); color:var\(--mut\)/);
  assert.match(html, /\.tgt:hover, \.tgt:focus-visible, \.tgt\[aria-expanded=true\] \{ border-color:var\(--acc\); color:var\(--acc\); \}/);
});
