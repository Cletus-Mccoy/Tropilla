// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from './harness.ts';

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

test('the version shows in Settings and on the sign-in screen; a newer release adds one muted line and a dot, with an opt-out checkbox', () => {
  assert.match(html, /<span id="loginver" class="verfoot"><\/span>/);
  assert.match(html, /<div class="verline" id="verline"><span id="vertx"><\/span><span id="verupd" hidden><\/span>/);
  assert.match(html, /Check for updates<\/label>/);
  assert.match(html, /\$\('setdot'\)\.hidden = !u\.newer/);
  assert.match(html, /`Version \$\{u\.latest\} is available · `/);
  assert.match(html, /a\.rel = 'noopener noreferrer'/, 'the release-notes link does not leak the opener');
});

test('a connector card is one table: the explanation sits on the history row as a tooltip, Appearance is a labelled row, and no loose sentence repeats a row', () => {
  assert.doesNotMatch(html, /if \(c\.note\) card\.append\(el\('div', 'sub', c\.note\)\)/, 'no loose note under the card');
  assert.match(html, /if \(k === 'history' && c\.note\) \{ const i = el\('span', 'info', 'ⓘ'\)/);
  assert.match(html, /ap\.append\(el\('td', '', 'Appearance'\), apv\);/);
  assert.match(html, /kv\.append\(ap\);\n    \};/, 'Appearance is the last row of the table, kept when a save redraws the rows');
});
