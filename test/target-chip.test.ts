// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');

test('a new chat shows ONE chip above the composer with its project (or No project), a native picker, and a subtle Wrangler note', () => {
  assert.match(html, /<footer id="foot"><div class="tgtrow" id="tgtrow" hidden><label id="target" class="tgt"/, 'above the composer, inside its footer');
  assert.match(html, /<select id="tgtsel" aria-label="Project for the new chat">/);
  assert.match(html, /tx\.replaceChildren\('New chat in '\)/);
  assert.match(html, /if \(!p && mgr\.ready && mgr\.autoOrganize\) tx\.append\(', the Wrangler may file it'\)/, 'only when it can happen');
  assert.match(html, /\$\('tgtsel'\)\.onchange = \(\) => \{ \$\('proj'\)\.value = \$\('tgtsel'\)\.value;/, 'one source of truth with the floating card');
  assert.match(html, /\$\('tgtrow'\)\.hidden = !!threadId/, 'only for a chat that has not started');
  assert.match(html, /else if \(open && projects\.some\(\(p\) => p\.id === open\)\) \$\('proj'\)\.value = open;/, 'starting from a chat in a project defaults to that project');
});
