// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from './harness.ts';

// The page is one file with no build step, so these tests read web/index.html as text; test/browser.test.ts drives the real thing.
const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
const between = (from: string, to: string) => html.slice(html.indexOf(from), html.indexOf(to, html.indexOf(from)));

test('Projects is one modal with an Organize tab and a Manage tab', () => {
  const pm = between('<div id="pm"', '<div id="chat">');
  assert.ok(!html.includes('id="om"'), 'the separate Organize modal is gone');
  assert.match(pm, /aria-label="Projects"/);
  assert.match(pm, /<div class="tabs" role="tablist" aria-label="Projects sections">[\s\S]*id="tabOrg"[\s\S]*>Organize<i id="orgCount" class="count" hidden><\/i><\/button>[\s\S]*id="tabMan"[\s\S]*>Manage<\/button>/);
  assert.match(pm, /<div class="mbody opanel" id="pOrg" role="tabpanel" aria-labelledby="tabOrg" hidden>/);
  assert.match(pm, /<div class="mbody" id="pMan" role="tabpanel" aria-labelledby="tabMan">/);
  const org = pm.slice(pm.indexOf('id="pOrg"'), pm.indexOf('id="pMan"'));
  for (const id of ['agSec', 'agOn', 'agThr', 'atOn', 'ohead', 'obar', 'olist', 'odone', 'autoSec', 'orgNeeds']) assert.ok(org.includes(`id="${id}"`), `${id} is in the Organize tab`);
  const man = pm.slice(pm.indexOf('id="pMan"'), pm.indexOf('id="pfootOrg"'));
  for (const id of ['pform', 'pnew', 'plist', 'perr']) assert.ok(man.includes(`id="${id}"`), `${id} is in the Manage tab`);
  assert.equal((pm.match(/id="pclose"/g) ?? []).length, 1, 'one close button');
});

test('the default tab is Organize when there is something to review, Manage otherwise; an explicit tab wins', () => {
  assert.match(html, /const t = tab === 'org' \|\| tab === 'man' \? tab : \(mgr\.ready && \(reviewCount\(\) > 0 \|\| proposeMode\) \? 'org' : 'man'\);/);
  assert.match(html, /const proposeMode = mgr\.ready && !projects\.length && threadList\.filter\(\(x\) => !x\.projectId\)\.length >= 3;/, 'a fresh install opens on proposals');
  assert.match(html, /const openOrganize = \(\) => openProjects\('org'\);/);
  assert.match(html, /\$\('autohdr'\)\.onclick = openOrganize/, 'the auto marker in the chat header opens the Organize tab');
});

test('the Unsorted group in the chat list has an Organize action that opens the Organize tab', () => {
  assert.match(html, /if \(loose\.length\) \{ const o = el\('button', 'ghost mini', 'Organize'\); o\.title = 'Open Projects on the Organize tab'; o\.onclick = \(e\) => \{ e\.stopPropagation\(\); openOrganize\(\); \}/);
});

test('the tabs work from the keyboard and the modal closes on Esc and on the backdrop', () => {
  assert.match(html, /document\.querySelector\('#pm \[role=tablist\]'\)\.onkeydown[\s\S]*ArrowRight[\s\S]*ArrowLeft[\s\S]*Home[\s\S]*End/);
  assert.match(html, /\$\('pclose'\)\.onclick = closeProjects; \$\('pm'\)\.onmousedown = \(e\) => \{ if \(e\.target === \$\('pm'\)\) closeProjects\(\); \};/);
  assert.match(html, /const closeProjects = \(\) => \{ \$\('pm'\)\.hidden = true; pEdit = pConfirm = null; clearTimeout\(jobTimer\); \};/, 'a running job keeps going on the server');
  assert.match(html, /\.tabs \[role=tab\] \.count, \.reviewbadge \{/, 'the count pill and the sidebar badge share a style');
});

test('Organize points to Settings when there is no manager, and Settings never points back', () => {
  assert.match(html, /\$\('orgSettings'\)\.onclick = \(\) => \{ closeProjects\(\); openSettings\('mgr'\); \};/);
  assert.ok(!/project|organi[sz]e|sort/i.test(between('<div id="gm"', '<div id="pm"')), 'Settings is backend configuration only');
});

test('the logo in the sidebar is a real link home that closes modals and starts a new chat without a page load', () => {
  assert.match(html, /<a class="brand" id="home" href="\/" aria-label="Tropilla home">/);
  assert.match(html, /\.brand:focus-visible \{ outline:2px solid var\(--acc\)/);
  assert.match(html, /\$\('home'\)\.onclick = \(e\) => \{\n  if \(e\.button !== 0 \|\| e\.metaKey \|\| e\.ctrlKey \|\| e\.shiftKey \|\| e\.altKey\) return;\n  e\.preventDefault\(\); closeProjects\(\); closeSettings\(\); closeSearch\(\); fab\(false\); newChat\(\);/, 'modified clicks follow the href; a plain click goes home in place');
});

test('helper text that only states the obvious is gone from Settings, Projects and Organize', () => {
  for (const gone of ['Saved in this hub; overrides the config file.', 'Agents this hub talks to.', 'Nothing is created until you accept.', 'Recent automatic moves', 'Pick an agent and a project', 'A project groups chats in the sidebar']) {
    assert.ok(!html.includes(gone), `still there: ${gone}`);
  }
  assert.match(html, /'Not configured yet\.'/, 'state is kept');
});
