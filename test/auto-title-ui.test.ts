// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from './harness.ts';

// The UI is one page with no build step, so these tests read web/index.html as text.
const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
const between = (from: string, to: string) => html.slice(html.indexOf(from), html.indexOf(to, html.indexOf(from)));

test('"Rename chats automatically" is a preference in the Organize view, saved with the others and off by default', () => {
  const sec = between('<div class="asec prefs" id="agSec">', '<div class="ohead"');
  assert.match(sec, /<input type="checkbox" id="atOn"> Rename chats automatically/);
  assert.match(sec, /Never overwrites a title you set\./, 'a one-line explanation');
  assert.ok(!/id="atOn"[^>]*checked/.test(sec), 'not checked in the markup');
  assert.match(html, /\$\('atOn'\)\.checked = !!mgr\.autoTitle/);
  assert.doesNotMatch(html, /renamed \$\{a\.renamed\}/, 'results are not shown under the settings');
});

test('the chat header has a Suggest title button, a suggestion bar and an auto-title marker with undo', () => {
  assert.match(html, /<strong id="title"><\/strong><button id="sugbtn" class="ghost mini iconbtn" hidden aria-label="Suggest a title" title="Suggest a title \(asks the Wrangler\)"><svg/, 'an icon right after the chat title, with a tooltip');
  assert.doesNotMatch(html, />Suggest title<\/button>/);
  assert.match(html, /<div id="sugbar" hidden><span id="sugtx"><\/span><button id="sugok" class="primary mini" hidden>Rename<\/button><button id="sugno" class="ghost mini">Dismiss<\/button><\/div>/);
  assert.match(html, /<button id="autottl" class="autotag" hidden title="The Wrangler named this chat\. Click to restore the previous title\.">auto title · undo<\/button>/);
  assert.match(html, /\$\('autottl'\)\.hidden = !\(t && t\.titleSource === 'auto'\); \$\('sugbtn'\)\.hidden = !\(t && mgr\.ready\)/, 'only for an open chat; the button needs a working manager');
  assert.match(html, /async function suggestTitle\(\)[\s\S]*\/api\/manage\/suggest-title/);
  assert.match(html, /\$\('sugok'\)\.onclick = async \(\) =>[\s\S]*method: 'PATCH', body: JSON\.stringify\(\{ title: sugTitle \}\)/, 'applying a suggestion is a rename by the user');
  assert.match(html, /if \(t && \$\('title'\)\.textContent !== t\.title/, 'an automatic rename shows in the header at once');
});

test('automatic renames raise a toast with Undo and can be undone from the header', () => {
  assert.match(html, /\/api\/auto\/titles\?limit=10/);
  assert.match(html, /toast\(`Renamed “\$\{c\.oldTitle\.slice\(0, 40\)\}” to “\$\{c\.newTitle\}”`, 'Undo', \(\) => undoTitle\(c\.id\)\)/);
  assert.match(html, /if \(titleSeen === null\) \{ titleSeen = titles\[0\]\?\.id \?\? 0; return; \}/, 'the first look only sets the baseline');
  assert.match(html, /\/api\/auto\/titles\/\$\{changeId\}\/undo/);
  assert.match(html, /\$\('autottl'\)\.onclick = async \(\) =>[\s\S]*!x\.undoneAt/);
});

test('the product name is spelled out in one place per side, so a rename is a small change', () => {
  assert.match(html, /const PRODUCT_NAME = 'Tropilla';/);
  assert.match(html, /querySelectorAll\('\[data-product\]'\)/);
  assert.match(html, /\+ PRODUCT_NAME;/, 'the tab title uses the constant');
  const server = readFileSync(new URL('../src/core/product.ts', import.meta.url), 'utf8');
  assert.match(server, /export const PRODUCT_NAME = 'Tropilla';/);
  assert.match(readFileSync(new URL('../src/server/index.ts', import.meta.url), 'utf8'), /PRODUCT_NAME\.toLowerCase\(\)\} listening on/);
});
