// SPDX-License-Identifier: Apache-2.0
// Card 28: the page switches agents on and off. The UI is one page with no build step, so this reads web/index.html as text.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from './harness.ts';

const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
const fn = (name: string) => { const i = html.indexOf(`async function ${name}(`); assert.ok(i > 0, `${name} exists`); return html.slice(i, html.indexOf('\nasync function ', i + 10)); };

test('the agent picker offers only agents that are on; old chats of the others keep their names', () => {
  assert.match(html, /const usable = \(\) => agents\.filter\(\(a\) => \(a\.state \?\? 'on'\) === 'on'\)/);
  assert.match(fn('refreshAgents'), /usable\(\)\.map\(\(a\) => new Option/);
  assert.match(fn('boot'), /usable\(\)\.map\(\(a\) => new Option/);
  assert.match(html, /const agentName = \(id\) => agents\.find/, 'names still come from the full list');
});

test('each Settings card has a labelled on/off switch, shows why an agent is not available, offers Reset to config, and does not check an agent that is off', () => {
  const f = fn('renderConnectors');
  assert.match(f, /sw\.type = 'checkbox'/); assert.match(f, /swl\.htmlFor = sw\.id/, 'the switch has a label');
  assert.match(f, /\/api\/agents\/\$\{c\.id\}\/enabled/);
  assert.match(f, /setEnabled\('PUT', \{ enabled: sw\.checked \}\)/);
  assert.match(f, /c\.enabledSource === 'ui'[\s\S]*'Reset to config'[\s\S]*setEnabled\('DELETE'\)/);
  assert.match(f, /c\.state === 'error'[\s\S]*setAttribute\('role', 'alert'\)/, 'the reason is announced');
  assert.match(f, /if \(c\.state === 'on'\) check\(\); else/, 'no reachability check for an agent that is off or broken');
});

test('managed mode: an Add an agent form (id, name, connector, each labelled) and a two-step Remove that says the chats are kept; declared mode says the config owns the list', () => {
  const f = fn('renderConnectors');
  assert.match(f, /api\('\/api\/agent-mode'\)/);
  assert.match(f, /mode === 'managed'\) list\.append\(addAgentBox/);
  assert.match(f, /The agents come from the config file/);
  assert.match(f, /'Really remove\? Chats are kept'/);
  assert.match(f, /\/api\/agents\/\$\{c\.id\}`, \{ method: 'DELETE' \}/);
  const i = html.indexOf('function addAgentBox('); assert.ok(i > 0);
  const box = html.slice(i, html.indexOf('\nasync function ', i));
  assert.match(box, /l\.htmlFor = id/, 'every input has a label');
  assert.match(box, /api\('\/api\/agents', \{ method: 'POST'/);
  assert.match(box, /err\.setAttribute\('role', 'alert'\)/);
  assert.match(box, /cardOpen\.add\(j\.id\); connOpen\.add\(j\.id\)/, 'the new agent opens its settings form, where its settings are filled in');
});
