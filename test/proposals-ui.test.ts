// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from './harness.ts';

const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
const org = html.slice(html.indexOf('id="pOrg"'), html.indexOf('id="pMan"'));

test('Organize has a Proposed projects section with Propose, and each card offers Create, Edit name and Dismiss', () => {
  assert.match(org, /id="propSec"[\s\S]*Proposed projects/);
  assert.match(org, /id="propGo"/);
  assert.match(html, /el\('button', 'primary mini', 'Create'\), ed = el\('button', 'ghost mini', 'Edit name'\), no = el\('button', 'ghost mini', 'Dismiss'\)/);
  assert.match(html, /\/api\/manage\/proposals\/\$\{p\.id\}\/accept/);
  assert.match(html, /\/api\/manage\/proposals\/\$\{lastCreated\.id\}\/undo/, 'a created project can be undone');
});

test('the chat sort button is no longer called Suggest projects, and the section is hidden without a manager', () => {
  assert.doesNotMatch(html, /Suggest projects/);
  assert.match(html, /\$\('propSec'\)\.hidden = !mgr\.ready/);
});

test('Organize says what went wrong: a failed job and struggling automatic sorting are explained in words', () => {
  assert.match(html, /<div class="err" id="oerr" role="alert" hidden><\/div>/);
  assert.match(html, /No chat could be checked: \$\{job\.lastError/);
  assert.match(html, /chats could not be checked: \$\{job\.lastError/);
  assert.match(html, /resumed after a restart/);
  assert.match(html, /<div class="err" id="agErr" role="status" hidden><\/div>/);
  assert.match(html, /Automatic sorting is struggling: \$\{a\.lastError\}/);
});

test('Preferences holds settings only: no activity or result line under it, and the warnings sit at the top of the header zone', () => {
  const prefs = html.slice(html.indexOf('<div class="asec prefs" id="agSec">'), html.indexOf('<div class="ohead" id="ohead">'));
  assert.doesNotMatch(prefs, /id="agErr"/);
  assert.doesNotMatch(html, /Wrangler ' \+ \[mgr\.autoOrganize/, 'no "Wrangler sorted N chats" summary');
  const zone = html.slice(html.indexOf('<div class="ozone"'), html.indexOf('<div class="asec prefs"'));
  assert.match(zone, /id="oerr"[\s\S]*id="agErr"/, 'warnings above the settings');
});
