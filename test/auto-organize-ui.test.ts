// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from './harness.ts';

// The UI is one page with no build step, so these tests read web/index.html as text.
const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
const between = (from: string, to: string) => html.slice(html.indexOf(from), html.indexOf(to, html.indexOf(from)));

test('the preferences (auto-sort toggle and 50 to 100 percent threshold) live at the top of the Organize view, not in Settings', () => {
  const om = between('<div id="pm"', '<div id="chat">');
  const sec = between('<div class="asec prefs" id="agSec">', '<div class="ohead"');
  assert.ok(om.includes('<div class="asec prefs" id="agSec">'), 'inside the Organize modal');
  assert.ok(om.indexOf('id="agSec"') < om.indexOf('id="ohead"'), 'above the queue');
  assert.match(sec, /<input type="checkbox" id="agOn"> Sort chats automatically/);
  assert.match(sec, /<input id="agThr" type="range" min="50" max="100" step="5" value="90"/, 'range 50 to 100, default 90');
  assert.match(sec, /never creates one/, 'a one-line explanation that says it only uses existing projects');
  const gm = between('<div id="gm"', '<div id="pm"');
  assert.ok(!/agOn|agThr|atOn|agSec/.test(gm), 'nothing of it is left in Settings');
});

test('the preferences save on their own (PUT /api/settings {auto}), never through the Settings form', () => {
  assert.match(html, /body: JSON\.stringify\(\{ auto: \{ autoOrganize: \$\('agOn'\)\.checked, autoTitle: \$\('atOn'\)\.checked, autoThreshold: Number\(\$\('agThr'\)\.value\) \} \}\)/);
  assert.match(html, /for \(const id of \['agOn', 'atOn'\]\) \$\(id\)\.onchange = savePrefs/, 'a toggle saves at once');
  assert.match(html, /\$\('agThr'\)\.onchange = \(\) =>/, 'the slider saves when released');
  assert.match(html, /\$\('agThr'\)\.oninput = agLabel/, 'the percent label follows the slider');
  assert.match(html, /drawPrefs\(\); drawOrgNeeds\(\); drawJob\(\); pollJob\(\); drawAuto\(\);/, 'filled in when the Organize tab opens');
  assert.ok(!/const mgrForm = \(\) => \(\{[^}]*auto(Organize|Title|Threshold)/.test(html), 'the Settings form does not carry them');
  assert.match(html, /for \(const id of \['agOn', 'atOn', 'agThr'\]\) \$\(id\)\.disabled = !mgr\.ready;/, 'disabled until the management LLM works');
  assert.match(html, /These need the Wrangler\./);
  assert.match(html, /Organizing needs the Wrangler, which is set up in Settings\./, 'Organize may point to Settings when there is no manager');
});

test('Settings is backend configuration only: it does not link to or mention projects or organizing', () => {
  const gm = between('<div id="gm"', '<div id="pm"');
  assert.ok(!/project|organi[sz]e|sort/i.test(gm), 'no mention of projects, organize or sorting in the Settings modal');
  assert.match(html, /id="setbtn" class="navbtn" title="Settings: connectors and the Wrangler"/);
  assert.match(gm, /Management LLM: a small model the hub uses for housekeeping\./);
});

test('auto-sorted chats carry a small "auto" marker in the sidebar and in the chat header', () => {
  assert.match(html, /if \(t\.projectSource === 'auto'\) \{ const a = el\('span', 'autotag', 'auto'\);/);
  assert.match(html, /<button id="autohdr" class="autotag" hidden title="The Wrangler sorted this chat into this project/);
  assert.match(html, /\$\('autohdr'\)\.hidden = !\(t && t\.projectSource === 'auto'\)/);
  assert.match(html, /\.th \.t small span\.autotag \{ display:inline-block;/, 'the marker is inline, not a stretched row');
});

test('the Organize modal lists recent automatic moves with reason, confidence and an Undo button', () => {
  const om = between('<div id="pm"', '<div id="chat">');
  assert.match(om, /<div class="asec" id="autoSec">[\s\S]*<strong>Auto-sorted<\/strong>[\s\S]*<div id="alist">/);
  assert.match(html, /async function drawAuto\(\)[\s\S]*\/api\/auto\/moves\?limit=20[\s\S]*m\.reason[\s\S]*'conf'[\s\S]*'Undo'/);
  assert.match(html, /\/api\/auto\/moves\/\$\{id\}\/undo/);
  assert.match(html, /Nothing sorted automatically yet\./);
  assert.match(html, /Automatic sorting is off\. Turn it on under Preferences above\./);
  assert.match(html, /\$\('autohdr'\)\.onclick = openOrganize/, 'the header marker leads to the list');
});

test('a short toast with Undo appears when the background sorter files a chat', () => {
  assert.match(html, /<div id="toasts" aria-live="polite">/);
  assert.match(html, /async function pollAutoMoves\(\)[\s\S]*if \(autoSeen === null\) \{ autoSeen = moves\[0\]\?\.id \?\? 0; return; \}[\s\S]*toast\(`Wrangler sorted “\$\{m\.title\}” into \$\{m\.projectName\}`, 'Undo'/);
  assert.match(html, /drawThreads\(\); pollAutoMoves\(\);/, 'checked on every refresh, and the first look only sets the baseline');
  assert.match(html, /#toasts \{ position:fixed; left:336px; bottom:calc\(var\(--foot-h, 78px\) \+ 26px\)/, 'above the composer, clear of the New chat button');
});

test('dismissing a suggestion in Organize is remembered by the hub, so automatic sorting leaves that chat alone', () => {
  assert.match(html, /dismissed\.add\(r\.threadId\); api\(`\/api\/threads\/\$\{r\.threadId\}`, \{ method: 'PATCH', body: JSON\.stringify\(\{ autoDismissed: true, via: 'organize' \}\) \}\)/);
  assert.match(html, /!threadNow\(r\.threadId\)\.autoDismissed/, 'also after a reload');
});

test('Organize: newest processed first, undecided above decided, a fixed header zone over one scrolling list, a stable scroll position and a Done group', () => {
  const om = between('<div id="pm"', '<div id="chat">');
  assert.match(om, /<div class="ohead" id="ohead">[\s\S]*id="ostat"[\s\S]*id="obar"[\s\S]*id="ostart"[\s\S]*id="ojump"/, 'progress, summary and actions in the fixed header zone');
  assert.match(om, /<details id="odone" hidden><summary id="odoneS">Done \(0\)<\/summary><div id="odl"><\/div><\/details>/, 'a collapsed Done group');
  assert.match(html, /\.ozone \{ flex:none;[^}]*background:var\(--bg\); border-bottom:1px solid var\(--line\)/, 'opaque header zone with one divider');
  assert.match(html, /\.oscroll \{ flex:1 1 auto; min-height:0; overflow:auto;/, 'ONE scrolling region');
  assert.doesNotMatch(html, /\.ohead \{[^}]*position:sticky/, 'no sticky overlay on scrolling rows');
  assert.match(html, /const rows = job \? \[\.\.\.job\.results\]\.reverse\(\) : \[\]; \/\/ newest processed first/);
  assert.match(html, /const todo = rows\.filter\(pending\), done = rows\.filter\(\(r\) => !pending\(r\)\);/);
  assert.match(html, /`To review \$\{todo\.length\} · Done \$\{done\.length\}\$\{job\.failed \? ` · Failed \$\{job\.failed\}/);
  assert.match(html, /\$\('olist'\)\.replaceChildren\(\.\.\.todo\.map[\s\S]*\$\('odl'\)\.replaceChildren\(\.\.\.done\.map/, 'decided rows leave the pending list');
  assert.match(html, /if \(before > 8\) \{ sc\.scrollTop = before \+ \(sc\.scrollHeight - h0\); newSince \+= arrived; \}/, 'rows added above do not make the list jump');
  assert.match(html, /j\.hidden = !\(newSince > 0 && sc\.scrollTop > 120\)/, 'the jump hint only shows after scrolling down');
  assert.match(html, /\.orow\.fresh \{ animation:fresh 3\.2s ease-out; \}/, 'new arrivals are highlighted and fade');
  assert.match(html, /baseline = new Set\(\(job\?\.results \?\? \[\]\)\.map/, 'what is already there when the modal opens does not flash');
  assert.match(html, /\$\('odone'\)\.ontoggle = \(\) => \{ doneOpen = \$\('odone'\)\.open; \}/, 'the Done group stays open or closed across updates');
});
