// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { sleep, test } from './harness.ts';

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
  const group = between('function projectGroup(', 'function refreshThreads');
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

test('a refresh overtaken by a newer one waits for it, so a rename is not drawn with the old name (card 55)', async () => {
  // Seen on a busy CI runner: the page's own periodic refresh started while the one after a rename was still loading. The older one then
  // returned at once, the modal was redrawn from the old list and kept the old name.
  const src = between('let refreshN = 0', 'async function syncReview');
  const page = new Function(`
    let threadList = [], projects = [], threadId = null; const seen = {}, PRODUCT_NAME = '', document = {}, answers = [];
    const store = { get: () => '1', set() {} }, ledState = () => '', drawThreads = () => {}, pollAutoMoves = () => {}, syncReview = () => {}, homeViewNow = () => 'timeline', newChat = () => {}, toast = () => {};
    const api = (path) => new Promise((ok) => answers.push({ path, ok: (json) => ok({ ok: true, json: async () => json }) }));
    ${src}
    return { refreshThreads, answers, names: () => projects.map((p) => p.name) };
  `)() as { refreshThreads: () => Promise<void>; answers: { path: string; ok: (json: unknown) => void }[]; names: () => string[] };
  let drawn: string[] | undefined;
  const afterRename = page.refreshThreads().then(() => { drawn = page.names(); });
  const periodic = page.refreshThreads();
  const reply = (from: number) => { for (const a of page.answers.slice(from, from + 2)) a.ok(a.path === '/api/projects' ? [{ id: 'p', name: 'New name' }] : []); };
  reply(0); await sleep(20); assert.equal(drawn, undefined, 'not drawn from a list that was not loaded');
  reply(2); await Promise.all([afterRename, periodic]);
  assert.deepEqual(drawn, ['New name']);
});
