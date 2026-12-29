// SPDX-License-Identifier: Apache-2.0
// The users page in Settings (card 53) in a real browser: an admin adds a member, allows an agent, sends and revokes an invite, unlinks
// and disables; the member signs in with the invite and gets neither the page nor its endpoints. Needs Chrome, like browser.test.ts.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHub } from '../src/server/index.ts';
import { Store } from '../src/server/store.ts';
import { devtools, freePort, skip, startChrome } from './e2e/devtools.ts';
import { fakeOidc } from './fake-oidc.ts';
import { limit, sleep, test } from './harness.ts';

const TOKEN = 'users-e2e-token-0123456789';

test('browser: an admin manages users and invites in Settings; a member neither sees the page nor can use its endpoints', { skip, timeout: limit(150_000) }, async () => {
  const idp = await fakeOidc(), dir = mkdtempSync(join(tmpdir(), 'tropilla-users-e2e-'));
  const secretFile = join(dir, 'secret'); writeFileSync(secretFile, idp.clientSecret);
  const store = new Store(':memory:'), port = await freePort(), base = `http://127.0.0.1:${port}`;
  const { server: hub } = await createHub(
    { host: '127.0.0.1', port: 0, dataDir: ':memory:', allowedHosts: [], updateCheck: false, agents: [{ id: 'one', name: 'Agent One', type: 'demo', options: {} }, { id: 'two', name: 'Agent Two', type: 'demo', options: {} }],
      oidc: { issuer: idp.issuer, clientId: idp.clientId, clientSecretFile: secretFile, publicUrl: base, label: 'Test IdP', allowHttp: true } },
    { token: TOKEN, store, auto: { tickMs: 60_000 } },
  );
  await new Promise<void>((r) => hub.listen(port, '127.0.0.1', r));
  const { child, port: dtPort } = await startChrome(dir);
  let dt: Awaited<ReturnType<typeof devtools>> | undefined;
  try {
    dt = await devtools(dtPort); const { send, evaluate, until } = dt;
    await send('Page.enable'); await send('Runtime.enable');
    // Helpers on every page the browser loads: find a card by its user's name and a visible button by its text, the way a person does.
    await send('Page.addScriptToEvaluateOnNewDocument', { source: `
      window.confirm = window.prompt = window.alert = () => { window.dialogs = (window.dialogs || 0) + 1; return true; };
      window.card = (name) => [...document.querySelectorAll('#userlist .conn')].find((c) => c.querySelector('.cname').textContent === name);
      window.badge = (name) => card(name)?.querySelector('.badge').textContent;
      window.btn = (name, label) => [...card(name).querySelectorAll('.connbody button')].find((b) => b.textContent === label && b.getClientRects().length);
      window.box = (name, agent) => [...card(name).querySelectorAll('.chk')].find((l) => l.textContent.trim() === agent)?.querySelector('input');` });
    const press = async (name: string, label: string) => { await until(`${label} for ${name}`, `!!btn(${JSON.stringify(name)}, ${JSON.stringify(label)})`); await evaluate(`btn(${JSON.stringify(name)}, ${JSON.stringify(label)}).click(), true`); };
    const signInAsOwner = async () => {
      await send('Network.clearBrowserCookies'); await send('Page.navigate', { url: base + '/' });
      await until('the sign-in screen', "document.getElementById('login')?.style.display === 'flex'");
      await evaluate(`document.getElementById('tokenin').value = ${JSON.stringify(TOKEN)}, document.getElementById('tokenin').form ? document.getElementById('tokenin').form.requestSubmit() : document.getElementById('tokenbtn').click(), true`);
      await until('signed in', "document.getElementById('login').style.display !== 'flex'");
    };
    const openUsers = async () => {
      await evaluate("document.getElementById('setbtn').click(), true");
      await until('the Users tab', "!document.getElementById('gm').hidden && !document.getElementById('tabUsers').hidden");
      await evaluate("document.getElementById('tabUsers').click(), true");
      await until('the users', "!document.getElementById('pUsers').hidden && !!card('Owner')");
    };
    const member = () => store.listUsers().find((u) => u.name === 'Robin')!;

    // 1. Add a member, allow an agent.
    await signInAsOwner(); await openUsers();
    assert.notEqual(await evaluate("getComputedStyle(document.getElementById('userRole')).backgroundImage"), 'none', 'a dropdown in Settings shows its arrow');
    assert.equal(await evaluate("[...card('Owner').querySelectorAll('.connbody button')].some((b) => /Disable/.test(b.textContent))"), false, 'the owner cannot be disabled');
    await evaluate("document.getElementById('userName').value = 'Robin', document.getElementById('userName').form.requestSubmit(), true");
    await until('the new member, opened', "badge('Robin') === 'no sign-in yet' && !card('Robin').querySelector('.connbody').hidden");
    await evaluate("box('Robin', 'Agent One').click(), true");
    await until('the grant', "box('Robin', 'Agent One').checked && fetch('/api/users').then((r) => r.json()).then((j) => j.users.some((u) => u.name === 'Robin' && u.agents.join() === 'one'))");

    // 2. An invite: shown once, revoked after a second click; Cancel leaves it alone. Then a new one.
    await press('Robin', 'Create invite link');
    await until('the link', "badge('Robin') === 'invited' && !!card('Robin').querySelector('.tkshown code')");
    const first = String(await evaluate("card('Robin').querySelector('.tkshown code').textContent"));
    assert.match(first, /\/api\/auth\/oidc\/start\?invite=tpi_/);
    await press('Robin', 'Revoke invite'); await press('Robin', 'Cancel');
    assert.ok(store.userInvite(member().id), 'Cancel keeps the invite');
    await press('Robin', 'Revoke invite');
    assert.ok(store.userInvite(member().id), 'nothing happens before the second click');
    await press('Robin', 'Yes, revoke');
    await until('no invite', "badge('Robin') === 'no sign-in yet' && !card('Robin').querySelector('.tkshown')");
    assert.equal(store.userInvite(member().id), null);
    await press('Robin', 'Create invite link');
    await until('a new link', "!!card('Robin').querySelector('.tkshown code')");
    const url = String(await evaluate("card('Robin').querySelector('.tkshown code').textContent"));
    assert.notEqual(url, first);
    await evaluate("document.getElementById('gclose').click(), true"); await openUsers();
    assert.equal(await evaluate("!!document.querySelector('#userlist .tkshown')"), false, 'the link is gone once Settings was closed');

    // 3. The member signs in with that link: no Users tab, also not with the arrow keys, and every endpoint behind the page refuses.
    await send('Network.clearBrowserCookies'); await send('Page.navigate', { url });
    await until('the invite page', "document.body && document.body.innerText.includes('Continue as Robin')");
    await evaluate("document.querySelector('form button').click(), true");
    await until('the member signed in', "fetch('/api/me').then((r) => r.json()).then((m) => m.role === 'member' && m.owner === false && location.pathname === '/' && !!document.getElementById('setbtn'))");
    await until('the page to be ready', "document.readyState === 'complete' && document.getElementById('login').style.display !== 'flex'");
    await evaluate("document.getElementById('setbtn').click(), true");
    await until('Settings', "!document.getElementById('gm').hidden");
    assert.equal(await evaluate("document.getElementById('tabUsers').getClientRects().length"), 0, 'a member has no Users tab');
    const reached = await evaluate(`(() => { const seen = []; for (let i = 0; i < 6; i++) { document.querySelector('#gm [role=tablist]').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })); seen.push(document.querySelector('#gm [role=tab][aria-selected=true]').id); } return seen; })()`);
    assert.ok(reached.includes('tabSec') && !reached.includes('tabUsers'), `the arrow keys skip it: ${reached}`);
    const id = member().id, owner = store.ownerId;
    const statuses = await evaluate(`Promise.all(${JSON.stringify([
      ['GET', '/api/users'], ['POST', '/api/users', { name: 'x' }], ['PATCH', `/api/users/${id}`, { role: 'admin' }], ['PATCH', `/api/users/${id}`, { agents: ['one', 'two'] }], ['POST', `/api/users/${owner}/invite`, {}], ['DELETE', `/api/users/${owner}/invite`],
      ['GET', `/api/users/${owner}/identities`], ['DELETE', `/api/users/${owner}/identities`], ['GET', '/api/auth/signup'], ['PUT', '/api/auth/signup', { mode: 'approval' }],
    ])}.map(([method, path, body]) => fetch(path, { method, headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body) }).then((r) => r.status)))`);
    assert.deepEqual(statuses, Array(10).fill(403));
    assert.deepEqual([member().role, store.agentGrants(id)], ['member', ['one']], 'and nothing changed');

    // 4. Back as the owner: taking the agent away, unlinking and disabling each ask first.
    await signInAsOwner(); await openUsers();
    await until('the member can sign in', "badge('Robin') === 'can sign in'");
    await evaluate("card('Robin').querySelector('.connline').click(), true");
    await evaluate("box('Robin', 'Agent One').click(), true");
    await press('Robin', 'Cancel');
    assert.deepEqual([await evaluate("box('Robin', 'Agent One').checked"), store.agentGrants(id)], [true, ['one']], 'Cancel puts the tick back');
    await evaluate("box('Robin', 'Agent One').click(), true"); await press('Robin', 'Yes, take away');
    await until('the grant to go', "box('Robin', 'Agent One')?.checked === false"); assert.deepEqual(store.agentGrants(id), []);
    await press('Robin', 'Unlink'); assert.equal(store.userIdentities(id).length, 1, 'asked first');
    await press('Robin', 'Yes, unlink'); await until('unlinked', "badge('Robin') === 'no sign-in yet'"); assert.equal(store.userIdentities(id).length, 0);
    await press('Robin', 'Disable'); assert.equal(member().disabledAt, null, 'asked first');
    await press('Robin', 'Yes, disable'); await until('disabled', "badge('Robin') === 'disabled'"); assert.ok(member().disabledAt);

    // 5. Someone who signed up in approval mode stands on top; Approve lets them in.
    await evaluate("document.getElementById('userSignup').value = 'approval', document.getElementById('userSignup').dispatchEvent(new Event('change')), true");
    await until('the policy', "fetch('/api/auth/signup').then((r) => r.json()).then((j) => j.mode === 'approval')");
    const wait = store.createPendingMember('Sam', idp.issuer, 'user-sam', 'sam@example.test', 20) as { userId: string };
    await evaluate("document.getElementById('tabGen').click(), document.getElementById('tabUsers').click(), true");
    await until('the sign-up on top', "badge('Sam') === 'waiting for approval' && document.querySelector('#userlist .conn .cname').textContent === 'Sam'");
    await evaluate("card('Sam').querySelector('.connline').click(), true"); await press('Sam', 'Approve');
    await until('approved', "badge('Sam') === 'can sign in'"); assert.equal(store.getUser(wait.userId)!.disabledAt, null);
    assert.equal(await evaluate('window.dialogs || 0'), 0, 'no browser dialog was used');
  } finally {
    dt?.close(); child.kill(); await sleep(300);
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* chrome may still hold a file */ }
    hub.closeAllConnections(); hub.close(); idp.close();
  }
});
