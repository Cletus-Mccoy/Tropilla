// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from './harness.ts';

const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');

test('the message box moves up with the on-screen keyboard (card 23)', () => {
  assert.match(html, /<meta name="viewport" content="[^"]*interactive-widget=resizes-content/, 'Chrome and Firefox on Android shrink the page for the keyboard');
  assert.match(html, /body \{ height:var\(--app-h, 100%\); \}/, 'the page height follows --app-h when it is set');
  assert.match(html, /const vv = window\.visualViewport; if \(!vv\) return;/, 'Safari: fitted to the visual viewport');
  assert.match(html, /vv\.addEventListener\('resize', fit\); vv\.addEventListener\('scroll', fit\);/);
  assert.match(html, /else root\.style\.removeProperty\('--app-h'\);/, 'closing the keyboard gives the full height back');
});
