// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from './harness.ts';

const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');

test('a chat link pasted into an open tab switches to that chat (card 17)', () => {
  assert.match(html, /window\.addEventListener\('hashchange', async \(\) => \{/);
  assert.match(html, /if \(!threadList\.some\(\(x\) => x\.id === id\)\) await refreshThreads\(\);/, 'a chat made in another tab is fetched first');
  assert.match(html, /const t = threadList\.find\(\(x\) => x\.id === id\); if \(t\) openThread\(t\);/);
});
