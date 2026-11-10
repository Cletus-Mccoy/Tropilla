// SPDX-License-Identifier: Apache-2.0
// Browser test driver. test/browser.test.ts serves it into the real page (through a small proxy) and runs the page in headless Chrome;
// the driver clicks and types like a user, one named step after another, and posts the outcome to /__e2e_result (the proxy hands it to the test).
(() => {
  const results = [];
  const $ = (id) => document.getElementById(id);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const visible = (n) => !!n && !n.hidden && getComputedStyle(n).display !== 'none';
  async function waitFor(what, fn, ms = 20000) {
    const t0 = Date.now();
    for (;;) {
      let v; try { v = fn(); } catch { v = false; }
      if (v) return v;
      if (Date.now() - t0 > ms) throw new Error('timed out waiting for ' + what);
      await sleep(25);
    }
  }
  const tick = () => sleep(25);
  const type = (el, text) => { el.focus(); el.value = text; el.dispatchEvent(new Event('input', { bubbles: true })); };
  const key = (el, k, o = {}) => el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, ...o }));
  const text = (n) => (n ? n.textContent : '');
  const step = async (name, fn) => {
    try { await fn(); results.push({ name, ok: true }); } catch (e) { results.push({ name, ok: false, error: String(e && e.message || e) }); throw e; }
  };

  async function newChat(message) { // the floating button, the card, Start chat, then the first message
    $('fabbtn').click();
    await waitFor('the New chat card', () => visible($('fabcard')));
    $('new').click();
    await waitFor('the card to fold', () => !visible($('fabcard')));
    type($('input'), message); $('send').click();
  }
  const finished = () => !$('live').classList.contains('on') && !visible($('stop'));
  const threads = () => [...document.querySelectorAll('#threads .th')];

  async function main() {
    await step('shows the sign-in screen and signs in with the token', async () => {
      await waitFor('the sign-in screen', () => $('login').style.display === 'flex');
      type($('tokenin'), 'e2e-token'); $('loginform').requestSubmit();
      await waitFor('the agent list', () => [...$('agent').options].some((o) => o.textContent === 'Demo agent'));
      await waitFor('the sign-in screen to close', () => $('login').style.display === 'none');
    });
    await step('the sidebar shows the logo and the landing page offers the demo agent', async () => {
      await waitFor('the brand mark', () => document.querySelector('.brandmark')?.complete);
      await waitFor('the demo agent card', () => text($('msgs')).includes('Demo agent'));
    });
    await step('starts a chat and streams the introduction', async () => {
      await newChat('hello there');
      await waitFor('the answer', () => text($('msgs')).includes('built-in demo agent'));
      await waitFor('the run to finish', finished);
      await waitFor('the chat in the sidebar', () => threads().some((t) => text(t).includes('hello there')));
    });
    await step('streams a table and a code block', async () => {
      await newChat('show me a table');
      await waitFor('a rendered table', () => $('msgs').querySelector('table.md'));
      await waitFor('the run to finish', finished);
      await newChat('some code');
      await waitFor('a code block with a copy button', () => $('msgs').querySelector('.codebox pre') && $('msgs').querySelector('.codebox button'));
      await waitFor('the run to finish', finished);
    });
    await step('shows a tool card with its result', async () => {
      await newChat('use a tool');
      await waitFor('the tool card', () => text($('msgs').querySelector('.tool .nm')) === 'search_docs');
      await waitFor('the run to finish', finished);
      await waitFor('the result inside the card', () => text($('msgs').querySelector('.tool')).includes('README'));
    });
    await step('switches between chats and replays each one', async () => {
      threads().find((t) => text(t).includes('hello there')).click();
      await waitFor('the first chat', () => text($('msgs')).includes('built-in demo agent') && !$('msgs').querySelector('table.md'));
      threads().find((t) => text(t).includes('show me a table')).click();
      await waitFor('the table chat', () => $('msgs').querySelector('table.md'));
    });
    await step('searches with Ctrl+K and opens a hit', async () => {
      key(document, 'k', { ctrlKey: true });
      await waitFor('the search modal', () => visible($('sm')));
      await waitFor('recent chats when the box is empty', () => $('sres').querySelector('.hit'));
      type($('q'), 'table');
      await waitFor('the search results (not the recent chats any more)', () => !text($('sres')).includes('Recent') && text($('sres')).includes('In messages') && [...$('sres').querySelectorAll('.hit')].some((h) => text(h).toLowerCase().includes('table')));
      key($('q'), 'Enter');
      await waitFor('the modal to close', () => !visible($('sm')));
      await waitFor('the chat that matched', () => $('msgs').querySelector('table.md'));
    });
    await step('creates, renames and deletes a project in the modal', async () => {
      $('projbtn').click();
      await waitFor('the Projects modal', () => visible($('pm')));
      type($('pnew'), 'E2E project'); $('pform').requestSubmit();
      await waitFor('the new project', () => [...$('plist').querySelectorAll('.pnm')].some((n) => text(n) === 'E2E project'));
      [...$('plist').querySelectorAll('.pbtn')].find((b) => text(b) === 'Rename').click();
      const input = await waitFor('the rename field', () => $('plist').querySelector('input'));
      input.value = 'E2E renamed'; key(input, 'Enter');
      await waitFor('the renamed project', () => [...$('plist').querySelectorAll('.pnm')].some((n) => text(n) === 'E2E renamed'));
      [...$('plist').querySelectorAll('.pbtn.danger')].find((b) => text(b) === 'Delete').click();
      await waitFor('the delete confirmation', () => $('plist').querySelector('.pwarn'));
      [...$('plist').querySelectorAll('.pbtn.danger')].find((b) => text(b) === 'Delete project').click();
      await waitFor('the project to be gone', () => !$('plist').querySelector('.pnm') && !$('plist').querySelector('.pitem'));
      key(document, 'Escape');
      await waitFor('the modal to close', () => !visible($('pm')));
    });
    await step('stops a long answer', async () => {
      await newChat('give me a long answer');
      await waitFor('the Stop button while it runs', () => visible($('stop')));
      await waitFor('some progress', () => text($('msgs')).includes('Step 1 of 60'));
      $('stop').click();
      await waitFor('the run to end', () => !visible($('stop')));
      for (let i = 0; i < 40; i++) await tick();
      if (text($('msgs')).includes('Step 60 of 60')) throw new Error('it ran to the end instead of stopping');
    });
    await step('opens Settings and lists the connector', async () => {
      $('setbtn').click();
      await waitFor('the Settings modal', () => visible($('gm')));
      await waitFor('the demo connector card', () => text($('connlist')).includes('Demo agent') && text($('connlist')).includes('reachable'));
      key(document, 'Escape');
      await waitFor('the modal to close', () => !visible($('gm')));
    });
  }

  const done = (ok, error) => {
    const result = JSON.stringify({ ok, error, steps: results });
    const pre = document.createElement('pre'); pre.id = 'e2e-result'; pre.textContent = result; document.body.append(pre);
    fetch('/__e2e_result', { method: 'POST', headers: { 'content-type': 'application/json' }, body: result }); // the test is waiting for this
  };
  window.addEventListener('load', () => setTimeout(() => main().then(() => done(true), (e) => done(false, String(e && e.message || e))), 300));
})();
