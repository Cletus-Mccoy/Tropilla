// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');

test('the phone drawer has a full-screen backdrop that closes it, on click so the page underneath never gets the tap', () => {
  assert.match(html, /<div id="scrim" aria-hidden="true"><\/div>\n<aside id="side"/);
  assert.match(html, /#scrim \{ display:none; \}/, 'not on a wide screen');
  assert.match(html, /body\.nav #scrim \{ opacity:1; pointer-events:auto; \} body\.nav \{ overflow:hidden;/, 'the page behind does not scroll');
  assert.match(html, /\$\('scrim'\)\.onclick = \(e\) => \{ e\.preventDefault\(\); e\.stopPropagation\(\); setNav\(false, true\); \}/);
});

test('closed it is inert and hidden from assistive tech, open it is a modal dialog; Escape, a swipe left and choosing something close it', () => {
  assert.match(html, /side\.inert = phone && !isOpen;/);
  assert.match(html, /side\.setAttribute\('aria-modal', 'true'\)/);
  assert.match(html, /if \(document\.body\.classList\.contains\('nav'\) && !modalOpen\(\)\) \{ e\.preventDefault\(\); setNav\(false, true\); return; \}/);
  assert.match(html, /t\.clientX - swipe\.x < -60/);
  assert.match(html, /setNav\(false\); document\.body\.classList\.toggle\('inchat', !!threadId\);/, 'choosing a chat or New chat');
  assert.match(html, /async function openSettings\(tab\) \{\n  setNav\(false\);/);
});
