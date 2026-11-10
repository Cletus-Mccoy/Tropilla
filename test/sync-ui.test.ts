// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');

test('the chat can refresh from the agent, shows a thin continued-in-agent line with Undo, and offers Start fresh when the session is gone', () => {
  assert.match(html, /<button id="syncbtn" class="ghost mini iconbtn" hidden aria-label="Refresh from agent"/);
  assert.match(html, /<div id="syncbar" role="status" hidden>/);
  assert.match(html, /Continued in the agent: \$\{j\.imported\} message/);
  assert.match(html, /The agent session no longer exists or was reset\. This transcript is kept here\./);
  assert.match(html, /\/api\/threads\/\$\{id\}\/sync\/undo/);
  assert.match(html, /setInterval\(\(\) => \{ if \(!document\.hidden && !syncGone && !runOpen\) syncChat\(false\); \}, 20000\)/, 'a light poll, only while visible, idle and not gone');
  assert.match(html, /syncBtn|\$\('syncbtn'\)\.hidden = !\(threadId && canSync\(threadAgent\)\)/, 'only for agents that can');
});

test('messages read back from the agent are tagged', () => {
  assert.match(html, /if \(e\.fromAgent\) body\.append\(el\('div', 'fromtag', 'from agent'\)\)/);
  assert.match(html, /if \(e\.fromAgent && !els\.turn\) agentBody\(\)\.append\(el\('div', 'fromtag', 'from agent'\)\)/);
});
