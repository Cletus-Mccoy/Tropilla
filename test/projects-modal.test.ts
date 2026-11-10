// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

// The UI is one page with no build step, so these tests read web/index.html as text.
const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
const between = (from: string, to: string) => html.slice(html.indexOf(from), html.indexOf(to, html.indexOf(from)));

test('projects are managed in a modal, opened from the Projects button in the sidebar', () => {
  const pm = between('<div id="pm"', '<div id="chat">');
  assert.match(pm, /role="dialog" aria-modal="true" aria-label="Projects"/);
  for (const id of ['pform', 'pnew', 'plist', 'pclose', 'perr']) assert.ok(pm.includes(`id="${id}"`), id);
  assert.match(pm, /Deleting a project never deletes its chats/);
  assert.match(html, /<button id="projbtn" class="navbtn org" aria-label="Projects"[^>]*><span>Projects<\/span><i id="projBadge" class="reviewbadge" hidden><\/i><\/button>/, 'one sidebar entry, named Projects, with a review badge');
  assert.ok(!html.includes('id="newproj"') && !html.includes('id="manproj"'), 'the +Project and pencil duplicates are gone');
  assert.match(html, /\$\('projbtn'\)\.onclick = \(\) => openProjects\(\);/);
  assert.ok(!html.includes('mgProj'), 'Settings no longer links to Projects');
});

test('no more prompt() or confirm() dialogs for projects, and no inline rename or delete buttons', () => {
  assert.ok(!/prompt\(/.test(html) && !/confirm\(/.test(html), 'no browser dialogs left');
  const group = between('function projectGroup(', 'async function refreshThreads');
  assert.match(group, /New chat in this project/, 'the small + stays');
  assert.ok(!/Rename project|Delete project/.test(group), 'the other inline controls are gone');
});

test('rename is inline in the row, delete asks first and says what happens to the chats', () => {
  const draw = between('function drawProjects()', 'async function projectCall');
  assert.match(draw, /method|PATCH/, 'rename calls the API');
  assert.match(draw, /e\.key === 'Enter'[\s\S]*go\(\)/, 'Enter saves a rename');
  assert.match(draw, /e\.key === 'Escape'[\s\S]*stopPropagation/, 'Esc cancels the rename without closing the modal');
  assert.match(draw, /kept and moved to "No project"/);
  assert.match(draw, /'Delete project'[\s\S]*'Keep it'/, 'an explicit confirm and a way back');
  assert.match(draw, /p\.chats \?\? /, 'shows the chat count');
});

test('Esc and a click on the backdrop close it, and it counts as an open modal', () => {
  assert.match(html, /if \(!\$\('pm'\)\.hidden\) \{ e\.preventDefault\(\); closeProjects\(\); \}/);
  assert.match(html, /\$\('pm'\)\.onmousedown = \(e\) => \{ if \(e\.target === \$\('pm'\)\) closeProjects\(\); \}/);
  assert.match(html, /const modalOpen = \(\) => [^;]*!\$\('pm'\)\.hidden/);
});
