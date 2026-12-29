// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from './harness.ts';

// The UI is one page with no build step, so these tests read web/index.html as text.
const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');

test('search is a modal opened from a sidebar button, not a box in the sidebar', () => {
  assert.match(html, /<button id="srchbtn"[^>]*aria-label="Search chats"/);
  assert.match(html, /<div id="sm" hidden>/, 'the modal starts hidden');
  assert.match(html, /role="dialog" aria-modal="true"/);
  const aside = html.slice(html.indexOf('<aside id="side" aria-label="Menu">'), html.indexOf('</aside>'));
  assert.ok(!aside.includes('id="q"'), 'the input lives in the modal');
  assert.ok(!aside.includes('id="hits"'), 'no inline result list in the sidebar');
  assert.ok(html.indexOf('id="q"') > html.indexOf('</aside>'));
});

test('the modal opens with Ctrl+K and /, closes with Esc or a backdrop click, and moves with the arrow keys', () => {
  assert.match(html, /e\.key\.toLowerCase\(\) === 'k'/);
  assert.match(html, /e\.key === '\/' && !typing/, '"/" must not fire while typing in a field');
  assert.match(html, /e\.key === 'Escape' && searchOpen\(\)/);
  assert.match(html, /e\.target === \$\('sm'\)/, 'backdrop click closes');
  assert.match(html, /e\.key === 'ArrowDown'[\s\S]*e\.key === 'ArrowUp'[\s\S]*e\.key === 'Enter'/);
  assert.match(html, /function openSearch\(\) \{ \$\('sm'\)\.hidden = false; \$\('q'\)\.value = ''/, 'nothing is remembered between opens');
});

test('the sidebar list is no longer filtered by the query, titles match inside the modal', () => {
  const draw = html.slice(html.indexOf('function drawThreads()'), html.indexOf('// ---- search:'));
  assert.ok(!draw.includes("$('q')"), 'drawThreads must not read the search input');
  assert.match(html, /function titleHits\(q\)/);
});

test('the page script still parses', () => {
  const body = html.slice(html.indexOf('<script>') + 8, html.lastIndexOf('</script>'));
  assert.doesNotThrow(() => new Function(body));
});
