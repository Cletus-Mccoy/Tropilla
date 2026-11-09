import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

// The UI is one page with no build step, so these tests read web/index.html as text.
const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
const between = (from: string, to: string) => html.slice(html.indexOf(from), html.indexOf(to, html.indexOf(from)));

test('the new-chat controls are one labelled block, apart from the open chat', () => {
  const block = between('<div class="newchat"', '<div class="label row">');
  assert.match(block, /<div class="label">New chat<\/div>/);
  for (const id of ['agent', 'proj', 'new']) assert.ok(block.includes(`id="${id}"`), `#${id} is inside the New chat block`);
  assert.match(block, /for the next new chat only/, 'says what the selects do');
  assert.match(html, /body\.inchat \.newchat \.note \{ display:block; \}/, 'the explanation shows while a chat is open');
  assert.ok(!between('<aside>', '</aside>').includes('class="side-actions"'), 'the old unlabelled pair is gone');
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
  assert.match(html, /\$\('movew'\)\.hidden = c \|\| !threadId/, 'only shown with a chat open');
});

test('settings is a modal with the management LLM fields, and the key is only a variable name', () => {
  assert.match(html, /<button id="setbtn"[^>]*aria-label="Settings"/);
  const gm = between('<div id="gm"', '<div id="om"');
  for (const id of ['mgOn', 'mgUrl', 'mgModel', 'mgEnv', 'mgMax', 'mgTest', 'mgSave', 'mgOrg', 'mgKey']) assert.ok(gm.includes(`id="${id}"`), id);
  assert.match(gm, /the NAME of an environment variable on the hub \(never the key itself\)/);
  assert.ok(!/type="password"/.test(gm), 'no field takes a secret');
  assert.match(html, /\$\('mgTest'\)\.onclick[\s\S]*\/api\/manage\/test[\s\S]*manager: mgrForm\(\)/, 'tests the form as typed');
  assert.match(html, /method: 'PUT', body: JSON\.stringify\(\{ manager: mgrForm\(\) \}\)/);
  assert.match(html, /\$\('orgbtn'\)\.hidden = !mgr\.ready/, 'Organize only shows when the manager is on');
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

test('Esc closes the top modal and does not also leave the connectors page', () => {
  assert.match(html, /if \(!\$\('om'\)\.hidden\) \{ e\.preventDefault\(\); closeOrganize\(\); \} else if \(!\$\('gm'\)\.hidden\)/);
  assert.match(html, /e\.key === 'Escape' && inConn && !modalOpen\(\)/);
});

test('the page script still parses', () => {
  const body = html.slice(html.indexOf('<script>') + 8, html.lastIndexOf('</script>'));
  assert.doesNotThrow(() => new Function(body));
});
