// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from './harness.ts';

// The UI is one page with no build step, so these tests read web/index.html as text; the form itself runs in the browser test (test/e2e/driver.js).
const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
const fn = (name: string) => { const i = html.indexOf(`async function ${name}(`); assert.ok(i > 0, `${name} exists`); return html.slice(i, html.indexOf('\nasync function ', i + 10)); };

test('the settings form is drawn from the schema the server sends, one control per field type, each with a label', () => {
  const f = fn('settingsForm');
  assert.match(f, /api\(`\/api\/agents\/\$\{c\.id\}\/settings`\)/, 'reads the form data');
  assert.match(f, /f\.type === 'boolean'[\s\S]*inp\.type = 'checkbox'/);
  assert.match(f, /f\.enum[\s\S]*el\('select'\)/);
  assert.match(f, /f\.type === 'number' \? 'number' : 'text'/);
  assert.match(f, /label\.htmlFor = id/, 'a label for every control');
  assert.match(f, /setAttribute\('aria-describedby', helpId\)/, 'help text is tied to the control');
  assert.match(f, /err\.setAttribute\('role', 'alert'\)/, 'an error is announced');
  assert.match(f, /status\.setAttribute\('role', 'status'\)/, 'a save is announced');
  assert.match(f, /form\.noValidate = true/, 'the server judges the value, in words a person can act on');
});

test('a credential is write-only: no input until Replace, a password field that browsers do not fill, cleared at once, and Remove asks twice without a browser dialog', () => {
  const f = fn('settingsForm');
  assert.match(f, /inp\.type = 'password'; inp\.autocomplete = 'new-password'; inp\.spellcheck = false/);
  assert.match(f, /entry\.hidden = true/, 'the entry is hidden until Replace');
  assert.match(f, /const val = inp\.value; if \(!val\)[\s\S]*inp\.value = '';/, 'the field is emptied before the request leaves');
  assert.match(f, /\/api\/agents\/\$\{c\.id\}\/secrets\/\$\{f\.name\}`, 'PUT', \{ value: val \}/);
  assert.match(f, /'Really remove\?'/, 'Remove asks twice, inline');
  assert.ok(!/confirm\(|prompt\(/.test(html), 'no browser dialogs');
  // the value of a credential never comes from the server: the field view has no `value` for it, and the form never reads one
  const secretBranch = f.slice(f.indexOf('if (f.secret) {'), f.indexOf('} else {', f.indexOf('if (f.secret) {')));
  assert.ok(!/f\.value/.test(secretBranch), 'the credential branch never reads a value');
});

test('only the fields that changed are sent, a refusal shows under its field, Reset removes an edit, and the table redraws after a save', () => {
  const f = fn('settingsForm');
  assert.match(f, /if \(cur !== it\.initial\) options\[name\] = value\(it\)/, 'only changed fields');
  assert.match(f, /method.*'PUT', \{ options \}|'PUT', \{ options \}/);
  assert.match(f, /errs\.get\(n\)/, 'the error lands under its field');
  assert.match(f, /\{ options: \{ \[f\.name\]: null \} \}/, 'Reset sends null');
  assert.match(f, /reset\.hidden = f\.source !== 'saved'/, 'Reset only for a saved edit');
  assert.match(html, /await settingsForm\(c, async \(\) => \{[\s\S]*fillKv\(cur\)[\s\S]*check\(\)/, 'after a save the card table and the reachability badge refresh');
  assert.match(html, /ed\.setAttribute\('aria-expanded', 'false'\)/, 'the toggle says whether it is open');
  assert.match(html, /agent_settings_changed: 'Agent settings changed'/, 'the audit viewer has a label for it');
});
