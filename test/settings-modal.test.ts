import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

// The UI is one page with no build step, so these tests read web/index.html as text.
const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
const between = (from: string, to: string) => html.slice(html.indexOf(from), html.indexOf(to, html.indexOf(from)));

test('New chat is a floating button that unfolds a compact card, and the sidebar block is gone', () => {
  const side = between('<aside>', '</aside>');
  assert.ok(!side.includes('class="newchat"') && !side.includes('id="agent"') && !side.includes('id="proj"'), 'no pickers in the sidebar');
  const fab = between('<div id="fab">', '<div id="sm"');
  assert.match(fab, /<button id="fabbtn" class="primary"[^>]*aria-expanded="false"[^>]*>\+ New chat<\/button>/);
  const card = between('<div id="fabcard"', '<button id="fabbtn"');
  assert.match(card, /hidden>/, 'folded by default');
  for (const id of ['agent', 'proj', 'new']) assert.ok(card.includes(`id="${id}"`), `#${id} is in the card`);
  assert.match(card, /<button id="new" class="primary">Start chat<\/button>/);
  assert.match(html, /#fab \{ position:fixed; right:18px;/, 'anchored bottom right');
  assert.match(html, /#fabcard \{ width:min\(280px, calc\(100vw - 36px\)\)/, 'compact, and never wider than a phone screen');
});

test('the new-chat card folds on a click away and on Esc, and remembers the last agent and project', () => {
  assert.match(html, /addEventListener\('pointerdown', \(e\) => \{ if \(!\$\('fabcard'\)\.hidden && !\$\('fab'\)\.contains\(e\.target\)\) fab\(false\); \}\)/);
  assert.match(html, /if \(!\$\('fabcard'\)\.hidden && !modalOpen\(\)\) \{ e\.preventDefault\(\); fab\(false\); return; \}/);
  assert.match(html, /\$\('new'\)\.onclick = \(\) => \{ remember\(\); fab\(false\); newChat\(\$\('proj'\)\.value \|\| undefined\); \}/);
  assert.match(html, /store\.set\('lastAgent', \$\('agent'\)\.value\); store\.set\('lastProj', \$\('proj'\)\.value\)/);
  assert.match(html, /store\.get\('lastAgent'\)/);
  assert.match(html, /store\.get\('lastProj'\)/);
  assert.match(html, /body\.nav #fab \{ display:none; \}/, 'hidden while the phone sidebar is open');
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

test('settings is a modal with the management LLM fields, and the key is only a variable name', () => {
  assert.match(html, /<button id="setbtn"[^>]*aria-label="Settings"/);
  const gm = between('<div id="gm"', '<div id="om"');
  assert.match(gm, /<div class="mbody" id="pMgr"/, 'the management LLM fields live in their own tab');
  for (const id of ['mgOn', 'mgUrl', 'mgModel', 'mgEnv', 'mgMax', 'mgTest', 'mgSave', 'mgKey']) assert.ok(gm.includes(`id="${id}"`), id);
  assert.match(gm, /Key env var \(its name only, never the key\)/);
  assert.ok(!/type="password"/.test(gm), 'no field takes a secret');
  assert.match(html, /\$\('mgTest'\)\.onclick[\s\S]*\/api\/manage\/test[\s\S]*manager: mgrForm\(\)/, 'tests the form as typed');
  assert.match(html, /method: 'PUT', body: JSON\.stringify\(\{ manager: mgrForm\(\) \}\)/);
  assert.match(html, /function orgState\(\)[\s\S]*classList\.toggle\('off', !on\)[\s\S]*\$\('orghint'\)\.hidden = on/, 'Organize is greyed with a hint when the manager is off');
});

test('organize is a modal that shows progress, lists suggestions and only applies what you accept', () => {
  const om = between('<div id="om"', '<div id="chat">');
  for (const id of ['obar', 'ofill', 'ostat', 'ostart', 'ocancel', 'oall', 'othr', 'olist']) assert.ok(om.includes(`id="${id}"`), id);
  assert.match(om, /does not stop a running job/);
  assert.match(html, /\/api\/manage\/jobs\/latest/, 'reopening reads the current job');
  assert.match(html, /\/api\/manage\/jobs\/\$\{job\.id\}\/cancel/);
  const close = between('const closeOrganize', 'function pollJob');
  assert.ok(!/cancel/.test(close), 'closing the window does not cancel');
  const apply = html.match(/patchThread\(r\.threadId, r\.project\.id\)/g) ?? [];
  assert.equal(apply.length, 2, 'only the Accept button and Accept all move chats');
  assert.match(html, /x\.confidence >= thr/, 'accept all respects the threshold');
});

test('Esc closes the top modal', () => {
  assert.match(html, /if \(!\$\('om'\)\.hidden\) \{ e\.preventDefault\(\); closeOrganize\(\); \} else if \(!\$\('gm'\)\.hidden\)/);
  assert.ok(!html.includes('inConn'), 'there is no separate connectors page to leave any more');
});

test('search and settings are labelled buttons at the top of the sidebar', () => {
  const side = between('<aside>', '<div class="label row">');
  assert.match(side, /<div class="sidenav">/);
  assert.match(side, /<button id="srchbtn" class="navbtn"[^>]*aria-label="Search chats">[\s\S]*<span>Search<\/span><kbd>Ctrl K<\/kbd>/);
  assert.match(side, /<button id="setbtn" class="navbtn"[^>]*aria-label="Settings">[\s\S]*<span>Settings<\/span>/);
  assert.ok(!/class="[^"]*\bsbtn2?\b/.test(html), 'the tiny icon-only buttons are gone');
});

test('Organize chats is always in the sidebar and opens Settings when the manager is off', () => {
  const side = between('<aside>', '</aside>');
  assert.match(side, /<button id="orgbtn" class="navbtn org"[^>]*>Organize chats<\/button><span id="orghint" class="sub" hidden>Enable in Settings<\/span>/);
  assert.ok(!/id="orgbtn"[^>]*\bhidden\b/.test(side), 'never hidden');
  assert.match(html, /\$\('orgbtn'\)\.onclick = \(\) => \(mgr\.ready \? openOrganize\(\) : openSettings\('mgr'\)\)/);
});

test('connectors live in the Settings modal as a tab, with no standalone button or page', () => {
  const side = between('<aside>', '</aside>');
  assert.ok(!side.includes('id="connbtn"') && !html.includes('id="conn"'), 'button and page are gone');
  const gm = between('<div id="gm"', '<div id="om"');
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
  assert.match(html, /\$\('gfoot'\)\.hidden = tab !== 'mgr'/, 'Save only shows on the management tab');
});

test('the page script still parses', () => {
  const body = html.slice(html.indexOf('<script>') + 8, html.lastIndexOf('</script>'));
  assert.doesNotThrow(() => new Function(body));
});

test('the chat-header project picker stays hidden until a chat is open, also on phone widths', () => {
  assert.match(html, /\.pj\[hidden\] \{ display:none; \}/);
});
