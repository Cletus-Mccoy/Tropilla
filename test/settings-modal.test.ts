// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from './harness.ts';

// The UI is one page with no build step, so these tests read web/index.html as text.
const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
const between = (from: string, to: string) => html.slice(html.indexOf(from), html.indexOf(to, html.indexOf(from)));

test('New chat is a floating button that unfolds a compact card, and the sidebar block is gone', () => {
  const side = between('<aside id="side" aria-label="Menu">', '</aside>');
  assert.ok(!side.includes('class="newchat"') && !side.includes('id="agent"') && !side.includes('id="proj"'), 'no pickers in the sidebar');
  const fab = between('<div id="fab">', '</footer>');
  assert.match(fab, /<button id="fabbtn" class="primary"[^>]*aria-expanded="false"[^>]*><svg[\s\S]*<\/svg><span>New chat<\/span><\/button>/, 'the button has a plus icon');
  const card = between('<div id="fabcard"', '<button id="fabbtn"');
  assert.match(card, /hidden>/, 'folded by default');
  assert.match(card, /<strong>Start a new chat<\/strong>/, 'a clear title');
  for (const id of ['agent', 'proj', 'new', 'agIcon']) assert.ok(card.includes(`id="${id}"`), `#${id} is in the card`);
  assert.equal((card.match(/class="sel"/g) ?? []).length, 2, 'both pickers are custom-styled selects with an icon');
  assert.match(card, /<button id="new" class="primary">Start chat <kbd>↵<\/kbd><\/button>/, 'the primary button shows its keyboard hint');
  const foot = between('<footer id="foot">', '</footer>');
  assert.ok(foot.includes('<div id="fab">') && foot.indexOf('</div>\n  <div id="fab">') > 0, 'the button is in the composer row, after the composer');
  assert.match(html, /footer \{ position:relative; display:block; --fabw:150px;/, 'the composer is a plain centred column; the button is out of its layout');
  assert.match(html, /#fab \{ position:absolute; right:18px; top:50%;/);
  assert.match(html, /#fabcard \{[^}]*position:absolute; right:0; bottom:calc\(100% \+ 14px\);/, 'the card unfolds above the button');
  assert.match(html, /#fabbtn \{ width:44px; padding:0; justify-content:center; \} #fabbtn > span \{ display:none; \}/, 'an icon on a phone, so the composer keeps its width');
  assert.match(html, /ResizeObserver[\s\S]*--foot-h/, 'the Go to bottom button follows the composer height');
  assert.match(html, /#fabcard \{ width:min\(304px, calc\(100vw - 40px\)\)/, 'compact, and never wider than a phone screen');
  assert.match(html, /@keyframes pop[\s\S]*@keyframes popout/, 'subtle open and close animation');
  assert.match(html, /@media \(prefers-reduced-motion: reduce\)/, 'and it respects reduced motion');
  assert.match(html, /matchMedia\('\(prefers-reduced-motion: reduce\)'\)\.matches\) \{ c\.hidden = true; return; \}/);
});

test('the new-chat card folds on a click away and on Esc, starts on Enter, and remembers the last agent and project', () => {
  assert.match(html, /addEventListener\('pointerdown', \(e\) => \{ if \(!\$\('fabcard'\)\.hidden && !\$\('fab'\)\.contains\(e\.target\)\) fab\(false\); \}\)/);
  assert.match(html, /if \(!\$\('fabcard'\)\.hidden && !modalOpen\(\)\) \{ e\.preventDefault\(\); fab\(false\); return; \}/);
  assert.match(html, /\$\('fabcard'\)\.onkeydown = \(e\) => \{ if \(e\.key === 'Enter'[\s\S]*\$\('new'\)\.click\(\)/);
  assert.match(html, /\$\('new'\)\.onclick = \(\) => \{ remember\(\); fab\(false\); newChat\(\$\('proj'\)\.value \|\| undefined\); \}/);
  assert.match(html, /store\.set\('lastAgent', \$\('agent'\)\.value\); store\.set\('lastProj', \$\('proj'\)\.value\)/);
  assert.match(html, /store\.get\('lastAgent'\)/);
  assert.match(html, /store\.get\('lastProj'\)/);
  assert.match(html, /\$\('agent'\)\.onchange = \(\) => \{ remember\(\); syncAgIcon\(\); markPicked\(\); \}/, 'the agent icon and the marked home card follow the choice');
  assert.match(html, /body\.nav #fab, body:not\(\.inchat\) #fab \{ display:none; \}/, 'hidden while the phone sidebar is open');
});

test('a project\'s + in the sidebar starts a chat in that project, keeping the last agent', () => {
  assert.match(html, /add\.onclick = \(e\) => \{ e\.stopPropagation\(\); newChat\(p\.id\); \}/);
  assert.match(html, /if \(typeof projectId === 'string' && projects\.some\(\(p\) => p\.id === projectId\)\) \$\('proj'\)\.value = projectId;/);
});

test('opening a chat no longer rewrites or disables the new-chat selects', () => {
  const open = between('function openThread(t)', 'function markActive');
  assert.ok(!open.includes("$('agent')") && !open.includes("$('proj')"), 'openThread leaves them alone');
  assert.match(html, /agentId: fresh \? \$\('agent'\)\.value : threadAgent/, 'a reply goes to the open chat\'s own agent, not the picker');
  assert.ok(!html.includes("$('agent').disabled"), 'nothing is disabled any more');
});

test('the chat header shows the agent as a read-only chip and a labelled project picker', () => {
  const bar = between('<header id="bar">', '</header>');
  assert.match(bar, /class="chip agentchip" id="sub"[^>]*cannot change/);
  assert.match(bar, /<label class="pj" id="movew" hidden>Project <select id="move"/);
  assert.match(html, /\$\('move'\)\.onchange = async \(\) => \{ if \(!threadId\) return; await patchThread\(threadId/, 'changing it moves the chat');
  assert.match(html, /\$\('movew'\)\.hidden = !threadId/, 'only shown with a chat open');
});

test('settings is a modal with the management LLM fields, and the key goes in a password field, never echoed', () => {
  assert.match(html, /<button id="setbtn"[^>]*aria-label="Settings"/);
  const gm = between('<div id="gm"', '<div id="pm"');
  assert.match(gm, /<div class="mbody" id="pMgr"/, 'the management LLM fields live in their own tab');
  for (const id of ['mgOn', 'mgUrl', 'mgModel', 'mgEnv', 'mgMax', 'mgTest', 'mgSaved', 'mgKey']) assert.ok(gm.includes(`id="${id}"`), id);
  assert.match(gm, /Or the name of an env var that holds it/);
  assert.match(gm, /<input id="mgApiKey" type="password"[^>]*autocomplete="new-password"/, 'the key field is a password field that browsers do not fill');
  assert.equal((gm.match(/type="password"/g) ?? []).length, 1, 'only the one key field takes a secret');
  assert.match(html, /mgApiKey'\)\.addEventListener\('change', mgSave\)/, 'a key is saved when the field is left, not on every keystroke');
  assert.match(html, /\$\('mgTest'\)\.onclick[\s\S]*\/api\/manage\/test[\s\S]*manager: mgrForm\(\)/, 'tests the form as typed');
  assert.match(html, /method: 'PUT', body: JSON\.stringify\(\{ manager: mgrForm\(\) \}\)/);
  assert.doesNotMatch(gm, /id="mgSave"/, 'no Save button: the form saves itself');
  assert.match(html, /function orgState\(\) \{ drawBadge\(\);/, 'the badge and the Organize tab follow the management LLM');
});

test('organize is a modal that shows progress, lists suggestions and only applies what you accept', () => {
  const om = between('<div id="pm"', '<div id="chat">');
  for (const id of ['obar', 'ofill', 'ostat', 'ostart', 'ocancel', 'oall', 'othr', 'olist']) assert.ok(om.includes(`id="${id}"`), id);
  assert.match(om, /does not stop a running job/);
  assert.match(html, /\/api\/manage\/jobs\/latest/, 'reopening reads the current job');
  assert.match(html, /\/api\/manage\/jobs\/\$\{job\.id\}\/cancel/);
  const close = between('const closeOrganize', 'function pollJob');
  assert.ok(!/cancel/.test(close), 'closing the window does not cancel');
  const apply = html.match(/patchThread\(r\.threadId, r\.project\.id, 'organize'\)/g) ?? [];
  assert.equal(apply.length, 2, 'only the Accept button and Accept all move chats');
  assert.match(html, /x\.confidence >= thr/, 'accept all respects the threshold');
});

test('Esc closes the top modal', () => {
  assert.match(html, /if \(!\$\('pm'\)\.hidden\) \{ e\.preventDefault\(\); closeProjects\(\); \} else if \(!\$\('gm'\)\.hidden\)/);
  assert.ok(!html.includes('inConn'), 'there is no separate connectors page to leave any more');
});

test('search and settings are labelled buttons at the top of the sidebar', () => {
  const side = between('<aside id="side" aria-label="Menu">', '<div class="label row">');
  assert.match(side, /<div class="sidenav">/);
  assert.match(side, /<button id="srchbtn" class="navbtn"[^>]*aria-label="Search chats">[\s\S]*<span>Search<\/span><kbd>Ctrl K<\/kbd>/);
  assert.match(side, /<button id="setbtn" class="navbtn"[^>]*aria-label="Settings">[\s\S]*<span>Settings<\/span>/);
  assert.ok(!/class="[^"]*\bsbtn2?\b/.test(html), 'the tiny icon-only buttons are gone');
});

test('one Projects entry in the sidebar replaces the Organize and Projects buttons, with a badge fed by the Organize list', () => {
  const side = between('<aside id="side" aria-label="Menu">', '</aside>');
  assert.ok(!side.includes('id="orgbtn"') && !side.includes('id="orghint"') && !side.includes('id="newproj"'), 'the old buttons are gone');
  assert.equal((side.match(/id="projbtn"/g) ?? []).length, 1);
  assert.match(html, /const reviewCount = \(\) => \(job \? job\.results\.filter\(pending\)\.length : 0\);/, 'the same count as the Organize list (its To review)');
  assert.match(html, /\$\('projBadge'\)\.hidden = !n; \$\('projBadge'\)\.textContent = `\$\{n\} to review`;/, 'hidden at 0');
  assert.match(html, /async function syncReview\(\)/, 'kept current without opening the modal');
});

test('connectors live in the Settings modal as a tab, with no standalone button or page', () => {
  const side = between('<aside id="side" aria-label="Menu">', '</aside>');
  assert.ok(!side.includes('id="connbtn"') && !html.includes('id="conn"'), 'button and page are gone');
  const gm = between('<div id="gm"', '<div id="pm"');
  assert.match(gm, /role="tablist"[\s\S]*id="tabConn"[\s\S]*id="tabMgr"/, 'Connectors and Management LLM tabs');
  assert.ok(!gm.includes('tabProj') && !gm.includes('mgOrg') && !gm.includes('mgProj'), 'no links to Projects or Organize: both are in the sidebar');
  assert.match(gm, /<div class="mbody" id="pConn"[^>]*>[\s\S]*id="connlist"/, 'the connector cards render inside the first panel');
  assert.match(html, /async function renderConnectors\(\)[\s\S]*\/api\/connectors/);
  assert.match(html, /if \(tab === 'conn'\) renderConnectors\(\)/);
  assert.match(html, /if \(h === '#connectors'\) \{[^}]*openSettings\('conn'\)/, 'the old #connectors link opens the tab');
});

test('the settings tabs work from the keyboard', () => {
  assert.match(html, /querySelector\('#gm \[role=tablist\]'\)\.onkeydown[\s\S]*ArrowRight[\s\S]*ArrowLeft[\s\S]*Home[\s\S]*End/);
  assert.match(html, /aria-selected/);
  assert.doesNotMatch(html, /gfoot/, 'no Save footer on any tab');
  assert.match(html, /const TABS = \{ gen: 'pGen', conn: 'pConn', mgr: 'pMgr', use: 'pUse', users: 'pUsers', sec: 'pSec' \};/, 'General, Connectors, Wrangler, Usage, Users, Security');
});

test('the page script still parses', () => {
  const body = html.slice(html.indexOf('<script>') + 8, html.lastIndexOf('</script>'));
  assert.doesNotThrow(() => new Function(body));
});

test('the chat-header project picker stays hidden until a chat is open, also on phone widths', () => {
  assert.match(html, /\.pj\[hidden\] \{ display:none; \}/);
});

test('design pass: one scale for radius and focus, custom selects, soft modals, scrollbars and reduced motion', () => {
  assert.match(html, /--r-sm:8px; --r-md:10px; --r-lg:14px; --r-xl:18px;/);
  assert.match(html, /--ring:0 0 0 3px color-mix/, 'one focus ring');
  assert.match(html, /select:focus-visible, textarea:focus-visible, input:focus-visible, button:focus-visible \{ border-color:var\(--acc\); box-shadow:var\(--ring\); \}/);
  assert.match(html, /select \{ appearance:none;[^}]*background-image:url\("data:image\/svg\+xml/, 'a chevron instead of the native arrow');
  assert.match(html, /scrollbar-width:thin/);
  assert.match(html, /#sm, \.ov \{[^}]*backdrop-filter:blur\(6px\)/, 'every modal shares the blurred backdrop');
  assert.match(html, /button:active:not\(:disabled\) \{ transform:translateY\(1px\); \}/, 'pressed state on every button');
  assert.match(html, /\.hit\.sel \{ background:color-mix\(in srgb, var\(--acc\) 13%, transparent\); box-shadow:inset 3px 0 0 var\(--acc\); \}/, 'a clear active row');
  assert.match(html, /\.brand \.bn small/, 'the header pairs the mark with the name and tagline');
});

test('search: a leading icon, a hairline, Recent chats when empty, agent chip and relative time, hints only when useful', () => {
  const sm = between('<div id="sm"', '<div id="gm"');
  assert.match(sm, /<div class="sinput"><svg[\s\S]*<\/svg><input id="q" type="search"[\s\S]*<kbd>Esc<\/kbd><\/div>/);
  assert.match(sm, /<div class="sfoot" id="sfoot" hidden>/);
  assert.match(html, /\.sinput \{[^}]*border-bottom:1px solid var\(--line\)/, 'a hairline, not a thick ring');
  assert.match(html, /\.sbox \.sinput input \{[^}]*box-shadow:none/, 'no focus ring under the input');
  assert.match(html, /function recentChats\(\)[\s\S]*'Recent'[\s\S]*Type to search chats and messages/);
  assert.match(html, /\$\('sres'\)\.replaceChildren\(\.\.\.recentChats\(\)\)/, 'opening shows the recent chats');
  assert.match(html, /function metaRow\([\s\S]*'ag'[\s\S]*ago\(/, 'agent chip and relative time on every row');
  assert.match(html, /const ago = \(ts\) =>/);
  assert.match(html, /\$\('sfoot'\)\.hidden = !l\.length/, 'the key hints only show when there is something to move through');
});

test('small polish: hidden rows stay hidden, tidy checkboxes, a short composer placeholder everywhere (the keys are in the tooltip)', () => {
  assert.match(html, /\.mrow\[hidden\] \{ display:none; \}/, 'Accept-all stays hidden until there are suggestions');
  assert.match(html, /\.mbox input\[type=checkbox\] \{ width:16px; height:16px;[^}]*accent-color:var\(--acc\)/);
  assert.match(html, /<textarea id="input" rows="1" placeholder="Message the agent" title="Enter sends, Shift\+Enter starts a new line">/);
});
