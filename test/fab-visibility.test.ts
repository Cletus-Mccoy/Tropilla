// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from './harness.ts';

const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');

test('the New chat button is hidden on the new-chat screen and appears with the first message', () => {
  assert.match(html, /body\.nav #fab, body:not\(\.inchat\) #fab \{ display:none; \}/);
  assert.match(html, /if \(!threadId\) fab\(false\); \/\/ the card belongs to the button/);
  assert.match(html, /threadId = out\.threadId; setView\('chat'\); follow\(threadId, threadAgent\)/, 'it shows as soon as the chat exists');
});
