// SPDX-License-Identifier: Apache-2.0
// Browser test driver. test/browser.test.ts serves it into the real page (through a small proxy) and runs the page in headless Chrome;
// the driver clicks and types like a user, one named step after another, and posts the outcome to /__e2e_result (the proxy hands it to the test).
(() => {
  const results = [];
  const $ = (id) => document.getElementById(id);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const shown = () => $('tobottom').classList.contains('show');
  const visible = (n) => !!n && !n.hidden && getComputedStyle(n).display !== 'none';
  const factor = window.__timeFactor || 1; // longer limits on CI (test/harness.ts)
  async function waitFor(what, fn, ms = 20000) {
    const t0 = Date.now(); ms *= factor;
    for (;;) {
      let v; try { v = fn(); } catch { v = false; }
      if (v) return v;
      if (Date.now() - t0 > ms) throw new Error('timed out waiting for ' + what);
      await sleep(25);
    }
  }
  /** Click the element `find` gives, once it is there: a list may still be on its way from the hub. */
  const press = async (what, find) => (await waitFor(what, find)).click();
  const tick = () => sleep(25);
  const type = (el, text) => { el.focus(); el.value = text; el.dispatchEvent(new Event('input', { bubbles: true })); };
  const key = (el, k, o = {}) => el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, ...o }));
  const text = (n) => (n ? n.textContent : '');
  /** Hold the answers to a GET of this path (the first `max`) until `release()`, as a busy hub would; `held()` says how many were held. */
  function holdAnswers(path, max = Infinity) {
    const real = window.fetch; let free, n = 0; const freed = new Promise((r) => { free = r; });
    window.fetch = async (url, init) => { const r = await real.call(window, url, init); if (String(url).split('?')[0] === path && (init?.method ?? 'GET') === 'GET' && n < max) { n++; await freed; } return r; };
    return { held: () => n, release: () => { window.fetch = real; free(); } };
  }
  const step = async (name, fn) => {
    try { await fn(); results.push({ name, ok: true }); } catch (e) { results.push({ name, ok: false, error: String(e && e.message || e) }); throw e; }
  };

  async function setAutoScroll(on) { // the explicit switch lives in Settings → Usage, not on the chat surface
    if (document.getElementById('autoscroll')) throw new Error('an Auto-scroll button is still on the chat surface');
    $('setbtn').click(); await waitFor('Settings', () => visible($('gm'))); $('tabGen').click(); await waitFor('General', () => visible($('pGen')));
    if ($('useScroll').checked !== on) $('useScroll').click();
    key(document, 'Escape'); await waitFor('Settings to close', () => !visible($('gm')));
  }
  async function newChat(message) { // from a chat: the floating button, the card, Start chat; on the new-chat screen there is no button (you are in one), so just the first message
    if (visible($('fab'))) {
      $('fabbtn').click();
      await waitFor('the New chat card', () => visible($('fabcard')));
      $('new').click();
      await waitFor('the card to fold', () => !visible($('fabcard')));
    }
    type($('input'), message); $('send').click();
  }
  const finished = () => !$('live').classList.contains('on') && !visible($('stop'));
  const threads = () => [...document.querySelectorAll('#threads .th')];

  const distBottom = () => $('log').scrollHeight - $('log').scrollTop - $('log').clientHeight;
  const rect = (n) => n.getBoundingClientRect();
  const cy = (r) => (r.top + r.bottom) / 2;
  const cx = (r) => (r.left + r.right) / 2;
  // The New chat button sits in the composer row: its vertical centre is the composer's, and it never overlaps Send or Go to bottom.
  const frames = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 30)))); // the footer height variable follows a ResizeObserver
  const checkLayout = async (label) => { // the page may still be moving things into place: the layout counts once it holds, and has a few seconds to get there
    for (const end = Date.now() + 3000 * factor; ; await frames()) { try { return layout(label); } catch (e) { if (Date.now() > end) throw e; } }
  };
  const layout = (label) => {
    const showFab = visible($('fab')), fab = showFab ? rect($('fabbtn')) : { left: 0, right: 0, top: 0, bottom: 0 }, col = rect(document.querySelector('#foot .col')), send = rect($('send'));
    const phone = innerWidth <= 760; // wide: out of the flow, in a side gutter, level with the composer row; phone: floating just above it on the right
    if (showFab && !phone && Math.abs(cy(fab) - cy(col)) > 4) throw new Error(`${label}: the New chat button is not centred on the composer (button ${cy(fab).toFixed(1)}, composer ${cy(col).toFixed(1)})`);
    if (showFab && phone && (fab.bottom > col.top + 1 || col.top - fab.bottom > 64)) throw new Error(`${label}: the New chat button is not just above the composer (${(col.top - fab.bottom).toFixed(0)} px)`);
    const overlap = (a, b) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
    if (showFab && overlap(fab, send)) throw new Error(`${label}: the New chat button overlaps Send`);
    if (showFab && (fab.right > innerWidth + 1 || fab.left < 0)) throw new Error(`${label}: the New chat button is off screen`);
    const axis = rect(document.querySelector('#log .col')), hero = document.querySelector('#msgs .hero');
    const ref = hero ? rect(hero) : axis; // the hero when it is showing, the message column otherwise: both must sit on the composer's centre line
    if (Math.abs(cx(ref) - cx(col)) > 2) throw new Error(`${label}: the ${hero ? 'hero' : 'message column'} (${cx(ref).toFixed(1)}) and the composer (${cx(col).toFixed(1)}) do not share a centre line`);
    if (Math.abs(cx(axis) - cx(col)) > 2) throw new Error(`${label}: the message column (${cx(axis).toFixed(1)}) and the composer (${cx(col).toFixed(1)}) do not share a centre line`);
    const tb = $('tobottom');
    if (shown()) { // the one round "latest" button: centred over the composer column, just above it, clear of New chat and Send
      const r = rect(tb);
      if (Math.abs(cx(r) - cx(col)) > 6) throw new Error(`${label}: Go to bottom is not centred over the composer (${cx(r).toFixed(0)} vs ${cx(col).toFixed(0)})`);
      if (r.bottom > col.top - 6 || r.bottom < col.top - 44) throw new Error(`${label}: Go to bottom is not just above the composer (${(col.top - r.bottom).toFixed(0)} px)`);
      if (overlap(fab, r) || overlap(send, r)) throw new Error(`${label}: Go to bottom overlaps the New chat button or Send`);
      if (r.right > innerWidth + 1 || r.left < 0) throw new Error(`${label}: Go to bottom is off screen`);
    }
  };
  const scenario = new URLSearchParams(location.hash.slice(1)).get('scenario');

  async function main() {
    await step('shows the sign-in screen and signs in with the token', async () => {
      await waitFor('the sign-in screen', () => $('login').style.display === 'flex');
      await waitFor('the version on the sign-in screen', () => /^Tropilla \d+\.\d+\.\d+/.test($('loginver').textContent));
      type($('tokenin'), 'e2e-token'); $('loginform').requestSubmit();
      await waitFor('the agent list', () => [...$('agent').options].some((o) => o.textContent === 'Demo agent'));
      await waitFor('the sign-in screen to close', () => $('login').style.display === 'none');
    });
    if (scenario === 'stuck') { // a chat whose log ends in an open run (the hub restarted mid-run) against an idle Agent Zero
      await step('opening the chat closes the dead run, and Send is available', async () => {
        await waitFor('a saved chat', () => threads().length > 0); threads()[0].click();
        await waitFor('the chat to open', () => /^#t=/.test(location.hash) && text($('msgs')).includes('interrupted'));
        await waitFor('Send to be shown and enabled', () => visible($('send')) && !$('send').disabled && $('stop').hidden);
      });
      await step('a message can be sent and is answered', async () => {
        type($('input'), 'hello again'); $('send').click();
        await waitFor('the answer', () => text($('msgs')).includes('answer to hello again'));
        await waitFor('the run to finish', finished);
        if (!visible($('send'))) throw new Error('Send is not back after the run');
      });
      await step('a credential is write-only: Replace asks for it, the value is never put on the page, Remove asks twice', async () => {
        const SECRET = 'typed-secret-value-4455';
        $('setbtn').click(); await waitFor('the Settings modal', () => visible($('gm')));
        $('tabConn').click(); await waitFor('the connector card', () => text($('connlist')).includes('Demo agent'));
        const card = [...document.querySelectorAll('#connlist .cn')].find((c) => c.textContent.includes('Demo agent'));
        card.querySelector('.connline').click();
        [...card.querySelectorAll('.hd button')].find((b) => b.textContent === 'Settings').click();
        await waitFor('the settings form', () => card.querySelector('form.sform .srow'));
        const row = () => [...card.querySelectorAll('form.sform .srow')].find((r) => r.textContent.startsWith('Password'));
        await waitFor('the password row to say where it comes from', () => row() && /environment variable E2E_A0/.test(row().textContent));
        if (card.querySelector('form.sform input[type=password]:not([hidden])') && !card.querySelector('form.sform .sline[hidden]')) throw new Error('a password field is open before Replace');
        [...row().querySelectorAll('button')].find((b) => b.textContent === 'Replace').click();
        const inp = row().querySelector('input[type=password]');
        if (!inp || inp.autocomplete !== 'new-password') throw new Error('Replace did not offer a password field with autocomplete=new-password');
        inp.value = SECRET;
        [...row().querySelectorAll('button')].find((b) => b.textContent === 'Save').click();
        await waitFor('the credential to be stored', () => row() && /stored encrypted/.test(row().textContent) && /Password saved/.test(card.querySelector('form.sform [role=status]').textContent));
        if (document.documentElement.innerHTML.includes(SECRET) || [...document.querySelectorAll('input')].some((i) => i.value.includes(SECRET))) throw new Error('the typed credential is still on the page');
        const rm = [...row().querySelectorAll('button')].find((b) => b.textContent === 'Remove');
        rm.click(); await waitFor('the second prompt', () => rm.textContent === 'Really remove?');
        rm.click(); await waitFor('the credential to be removed', () => row() && /environment variable E2E_A0/.test(row().textContent));
        key(document, 'Escape'); await waitFor('the modal to close', () => !visible($('gm')));
      });
      return;
    }
    if (scenario === 'subagents') { // card 35: an agent with the subagents capability; its run has one subordinate call
      await step('a sub-agent tool call shows View transcript, which opens the child transcript in a modal', async () => {
        type($('input'), 'go'); $('send').click();
        await waitFor('the run to finish', () => finished() && text($('msgs')).includes('Done.'));
        const btn = await waitFor('the View transcript button', () => document.querySelector('#msgs details.tool .subview'));
        if (btn.textContent !== 'View transcript') throw new Error('the button says ' + btn.textContent);
        const card = btn.closest('details.tool'); btn.click();
        await waitFor('the modal', () => visible($('subm')));
        if (card.open) throw new Error('the button also toggled the tool card');
        await waitFor('the child transcript', () => text($('sublog')).includes('find it') && $('sublog').querySelector('details.tool .nm')?.textContent === 'search' && $('sublog').querySelector('.md strong')?.textContent === 'it');
        await waitFor('the running note', () => /Still working/.test(text($('substat'))));
        if ($('subttl').textContent !== 'Sub-agent: researcher') throw new Error('the title says ' + $('subttl').textContent);
      });
      await step('Refresh reads the transcript again', async () => {
        $('sublog').replaceChildren(); $('subrefresh').click();
        await waitFor('the transcript again', () => text($('sublog')).includes('find it'));
      });
      await step('Escape closes the modal and leaves the chat as it was', async () => {
        key(document, 'Escape'); await waitFor('the modal to close', () => !visible($('subm')));
        if (text($('msgs')).includes('find it')) throw new Error('the child transcript leaked into the chat');
      });
      return;
    }
    if (scenario === 'layout') { // a narrow viewport: only the composer-row layout
      await step('the New chat button is level with the composer, also when the textarea grows', async () => {
        await checkLayout('empty chat');
        const list = holdAnswers('/api/threads');
        await newChat('hello');
        await waitFor('the page to ask for the chat list', () => document.body.classList.contains('inchat') && list.held() > 0);
        $('menu').click(); await waitFor('the drawer', () => document.body.classList.contains('nav'));
        list.release(); await waitFor('the title from the chat list', () => threads().length > 0); await frames();
        if (!document.body.classList.contains('nav')) throw new Error('the chat list that came in late closed the drawer');
        $('scrim').click(); await waitFor('the drawer to close', () => !document.body.classList.contains('nav'));
        await waitFor('the answer', () => text($('msgs')).includes('built-in demo agent'));
        await waitFor('the run to finish', finished);
        await checkLayout('after a chat');
        type($('input'), 'one\ntwo\nthree\nfour\nfive\nsix'); $('input').dispatchEvent(new Event('input', { bubbles: true }));
        await waitFor('the textarea to grow', () => $('input').offsetHeight > 90);
        await frames(); await checkLayout('a tall composer');
        $('fabbtn').click(); await waitFor('the card', () => visible($('fabcard')));
        const card = rect($('fabcard')), fab = rect($('fabbtn'));
        if (card.bottom > fab.top + 1 || card.right > innerWidth + 1 || card.left < -1) throw new Error('the New chat card is not above its button or goes off screen');
      });
      await step('the phone drawer: a tap on the dimmed page closes it (and nothing underneath gets the tap), a tap inside does not, Escape closes, focus returns to the menu button', async () => {
        const side = $('side');
        if (!side.inert || side.getAttribute('aria-hidden') !== 'true') throw new Error('the closed drawer is not hidden from keyboard and screen readers');
        $('menu').click(); await waitFor('the drawer', () => document.body.classList.contains('nav'));
        if (side.inert || side.getAttribute('aria-modal') !== 'true' || side.getAttribute('role') !== 'dialog') throw new Error('the open drawer is not a modal dialog');
        if (getComputedStyle(document.body).overflow !== 'hidden') throw new Error('the page behind the drawer can still scroll');
        if ($('menu').getAttribute('aria-expanded') !== 'true') throw new Error('the menu button does not say it is expanded');
        const edge = Math.round(innerWidth * 0.93), mid = Math.round(innerHeight / 2);
        if (document.elementFromPoint(edge, mid)?.id !== 'scrim') throw new Error('next to the drawer the tap would land on ' + document.elementFromPoint(edge, mid)?.tagName + ', not on the backdrop');
        let leaked = 0; document.addEventListener('click', (e) => { if (e.target.closest('#msgs, #foot, #bar')) leaked++; }, true);
        side.click(); await frames(); if (!document.body.classList.contains('nav')) throw new Error('a tap inside the drawer closed it');
        $('scrim').click(); await waitFor('the drawer to close', () => !document.body.classList.contains('nav'));
        if (document.activeElement !== $('menu')) throw new Error('focus did not return to the menu button');
        if (leaked) throw new Error('the tap reached the page underneath');
        if (!side.inert) throw new Error('the closed drawer is reachable again');
        $('menu').click(); await waitFor('the drawer again', () => document.body.classList.contains('nav'));
        key(document, 'Escape'); await waitFor('Escape to close it', () => !document.body.classList.contains('nav'));
        if (document.activeElement !== $('menu')) throw new Error('after Escape focus is not on the menu button');
        $('menu').click(); await waitFor('the drawer a third time', () => document.body.classList.contains('nav'));
        side.dispatchEvent(new TouchEvent('touchstart', { touches: [new Touch({ identifier: 1, target: side, clientX: 200, clientY: 300 })], bubbles: true }));
        side.dispatchEvent(new TouchEvent('touchend', { changedTouches: [new Touch({ identifier: 1, target: side, clientX: 60, clientY: 305 })], bubbles: true }));
        await waitFor('a swipe left to close it', () => !document.body.classList.contains('nav'));
        $('menu').click(); await waitFor('the drawer a fourth time', () => document.body.classList.contains('nav'));
        threads()[0]?.click(); await waitFor('choosing a chat to close it', () => !document.body.classList.contains('nav'));
      });
      return;
    }
    await step('the sidebar shows the logo and the landing page offers the demo agent', async () => {
      await waitFor('the brand mark', () => document.querySelector('.brandmark')?.complete);
      await waitFor('the demo agent card', () => text($('msgs')).includes('Demo agent'));
    });
    await step('a picked agent card stays marked after the pointer leaves it and the cards repaint (card 24)', async () => {
      const card = await waitFor('the demo agent card', () => document.querySelector('#homecards .hc[data-agent]'));
      card.querySelector('.hcpick').click();
      document.body.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 1, clientY: 1 }));
      await tick();
      const now = () => document.querySelector(`#homecards .hc[data-agent="${card.dataset.agent}"]`);
      if (!now().classList.contains('sel') || now().querySelector('.hcpick').getAttribute('aria-pressed') !== 'true') throw new Error('the picked card is not marked');
      paintHome(); // the overview repaints every few seconds: the mark must survive it
      if (!now().classList.contains('sel')) throw new Error('the mark was lost on a repaint');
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
      await press('the chat "hello there" in the sidebar', () => threads().find((t) => text(t).includes('hello there')));
      await waitFor('the first chat', () => text($('msgs')).includes('built-in demo agent') && !$('msgs').querySelector('table.md'));
      await press('the chat "show me a table" in the sidebar', () => threads().find((t) => text(t).includes('show me a table')));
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
      await press('the Rename button', () => [...$('plist').querySelectorAll('.pbtn')].find((b) => text(b) === 'Rename'));
      const input = await waitFor('the rename field', () => $('plist').querySelector('input'));
      input.value = 'E2E renamed'; key(input, 'Enter');
      await waitFor('the renamed project', () => [...$('plist').querySelectorAll('.pnm')].some((n) => text(n) === 'E2E renamed'));
      await press('the Delete button', () => [...$('plist').querySelectorAll('.pbtn.danger')].find((b) => text(b) === 'Delete'));
      await waitFor('the delete confirmation', () => $('plist').querySelector('.pwarn'));
      await press('the Delete project button', () => [...$('plist').querySelectorAll('.pbtn.danger')].find((b) => text(b) === 'Delete project'));
      await waitFor('the project to be gone', () => !$('plist').querySelector('.pnm') && !$('plist').querySelector('.pitem'));
      key(document, 'Escape');
      await waitFor('the modal to close', () => !visible($('pm')));
    });
    await step('Projects is one modal with Organize and Manage tabs, and Organize points to Settings when there is no manager', async () => {
      if (visible($('projBadge'))) throw new Error('the review badge shows with nothing to review');
      $('projbtn').click();
      await waitFor('the Projects modal', () => visible($('pm')));
      if ($('tabMan').getAttribute('aria-selected') !== 'true' || !visible($('pMan'))) throw new Error('Manage should be the default tab when there is nothing to review');
      $('tabOrg').click();
      await waitFor('the Organize tab', () => visible($('pOrg')) && !visible($('pMan')));
      await waitFor('the pointer to Settings', () => visible($('orgNeeds')) && text($('orgNeeds')).includes('Settings'));
      if (!$('agOn').disabled) throw new Error('the preferences should be disabled without a management LLM');
      key($('pm').querySelector('[role=tablist]'), 'ArrowLeft');
      await waitFor('Manage again with the arrow key', () => visible($('pMan')) && !visible($('pOrg')));
      $('tabOrg').click(); await waitFor('Organize', () => visible($('pOrg')));
      $('orgSettings').click();
      await waitFor('Settings, with the Projects modal closed', () => visible($('gm')) && !visible($('pm')));
      if (/project|organi[sz]e|sort/i.test($('gm').textContent)) throw new Error('Settings mentions projects or organizing');
      key(document, 'Escape'); await waitFor('Settings to close', () => !visible($('gm')));
    });
    await step('Organize: a fixed header zone over ONE scrolling list, and no row shows above or under the progress zone', async () => {
      const was = { ready: mgr.ready, projects, threadList: [...threadList], job };
      mgr.ready = true; if (!projects.length) projects = [{ id: 'p-e2e', name: 'Backups', createdAt: 1 }];
      const extra = Array.from({ length: 40 }, (_, i) => ({ id: 'e2e' + i, agentId: 'demo', title: 'A chat with a fairly long title number ' + i, projectId: null, createdAt: Date.now() - i, lastSeq: 1 }));
      threadList.push(...extra);
      job = { id: 'e2e', type: 'organize', status: 'running', total: 60, done: 40, failed: 6, lastError: 'the Wrangler could not be reached (ECONNREFUSED)', startedAt: Date.now(), results: extra.map((x) => ({ threadId: x.id, title: x.title, project: projects[0], confidence: 0.8, reason: 'looks like a backup chat' })) };
      $('pm').hidden = false; showProjTab('org'); clearTimeout(jobTimer);
      await waitFor('the list', () => document.querySelectorAll('#olist .orow').length >= 20);
      const zone = rect($('ozone')), sc = rect($('oscroll')), foot = rect($('pfootOrg')), panel = $('pOrg');
      if (panel.scrollHeight > panel.clientHeight + 1) throw new Error(`the Organize panel itself scrolls (${panel.scrollHeight} > ${panel.clientHeight}; zone ${Math.round(zone.bottom - zone.top)}, list ${Math.round(sc.bottom - sc.top)}/${$('oscroll').scrollHeight})`);
      if ($('oscroll').scrollHeight <= $('oscroll').clientHeight + 20) throw new Error('the list does not scroll on its own');
      if (zone.bottom > sc.top + 1) throw new Error('the header zone overlaps the list region');
      if (sc.bottom > foot.top + 1) throw new Error('the list overlaps the footer line');
      const bg = getComputedStyle($('ozone')).backgroundColor; if (/rgba\(.*, 0\)$/.test(bg) || bg === 'transparent') throw new Error('the header zone is not opaque');
      if (getComputedStyle($('ohead')).position === 'sticky') throw new Error('the progress block is a sticky overlay');
      for (const y of [120, 400, 1000]) {
        $('oscroll').scrollTop = y;
        const x = (zone.left + zone.right) / 2;
        for (let yy = zone.top + 3; yy < zone.bottom - 2; yy += 6) if (document.elementsFromPoint(x, yy).some((n) => n.closest('.orow'))) throw new Error(`a list row shows through the progress zone at ${Math.round(yy)} px (scrolled ${y})`);
        for (let yy = sc.bottom + 2; yy < foot.top - 1; yy += 4) if (document.elementsFromPoint(x, yy).some((n) => n.closest('.orow'))) throw new Error('a list row shows in the gap under the list');
      }
      if ($('ocancel').hidden || getComputedStyle($('ocancel')).height === '' ) throw new Error('no Cancel while running');
      if (rect($('ocancel')).height > 34) throw new Error('Cancel is not a small button');
      if (!/Failed 6/.test($('ostat').textContent) || !/could not be reached/.test($('ostat').textContent)) throw new Error('a failure shows no short reason while running');
      job.status = 'done'; job.done = 46; drawJob();
      if ($('oretry').hidden) throw new Error('no Retry failed button once the job has failures');
      closeProjects(); mgr.ready = was.ready; projects = was.projects; threadList.length = 0; threadList.push(...was.threadList); job = was.job;
    });
    await step('the New chat button is level with the composer on the desktop too', async () => {
      await checkLayout('desktop');
      type($('input'), 'a\nb\nc\nd\ne'); await waitFor('the textarea to grow', () => $('input').offsetHeight > 90);
      await frames(); await checkLayout('desktop, tall composer');
      type($('input'), '');
    });
    await step('the Suggest title icon sits right after the chat title, even with a long title and the auto-title chip', async () => {
      const title = $('title'), sug = $('sugbtn'), chip = $('autottl'), was = title.textContent;
      sug.hidden = false; chip.hidden = false; title.textContent = 'A very long chat title that goes on and on and would push everything else off the header if it were allowed to ' + 'x'.repeat(80);
      const t = rect(title), s = rect(sug), c = rect(chip), bar = rect($('bar')); // measured at once: a list that comes in may draw the header again
      if (Math.abs(s.left - t.right) > 12) throw new Error(`the icon is not next to the title (${Math.round(s.left - t.right)} px apart)`);
      if (s.right > innerWidth || s.left < 0 || s.width < 20) throw new Error('the icon is off screen or squeezed');
      if (c.left < s.right - 1 && c.width) throw new Error('the auto-title chip overlaps the icon');
      if (title.scrollWidth <= title.clientWidth) throw new Error('a long title is not truncated');
      if (getComputedStyle(title).textOverflow !== 'ellipsis' || bar.height > 70) throw new Error('the title does not truncate with an ellipsis, or the header grew');
      title.textContent = was; sug.hidden = true; chip.hidden = true;
    });
    await step('a finished reply has ONE muted stats line, details on click, totals in the header, and one switch in Settings → Usage', async () => {
      await newChat('say something short');
      await waitFor('the stats line under the reply', () => document.querySelector('.turn.agent .gstat > summary'), 15000);
      const line = document.querySelector('.turn.agent .gstat > summary');
      if (!/\d/.test(line.textContent) || /undefined|NaN|null/.test(line.textContent)) throw new Error('the stats line is malformed: ' + line.textContent);
      if (document.querySelectorAll('.turn.agent .gstat').length !== 1) throw new Error('more than one stats footer for one reply');
      const d = document.querySelector('.turn.agent .gstat'); if (d.open) throw new Error('the details are open by default');
      line.click(); if (!d.open || !/First output|Output tokens|Output size/.test(d.textContent)) throw new Error('the details do not open with the extra numbers');
      line.click();
      if (innerWidth > 760) { await waitFor('the header totals', () => visible($('tot'))); $('tot').click(); if ($('totpop').hidden || $('totpop').children.length > 5 || !$('totpop').children.length) throw new Error('the totals popover has no rows or more than 5'); $('tot').click(); }
      $('setbtn').click(); await waitFor('Settings', () => visible($('gm'))); $('tabUse').click();
      await waitFor('the Usage view', () => visible($('pUse')) && $('useTbl').querySelector('tbody td') && /^\d+$/.test($('useTbl').querySelector('tbody tr td:nth-child(2)').textContent));
      if (!/Output tokens/.test($('useTbl').textContent) || !visible($('useNote')) || !/^~?[\d.,]+k?$/.test($('useTbl').querySelector('tbody tr td:nth-child(3)').textContent)) throw new Error('the Usage table does not show output tokens, or not what they are');
      if (/project|organi[sz]e|sort/i.test($('pUse').textContent)) throw new Error('the Usage view mentions projects or organizing');
      if ($('pUse').querySelector('input, button')) throw new Error('the Usage view holds controls: it should only show numbers and a period select');
      $('tabGen').click(); await waitFor('General', () => visible($('pGen')));
      if (!['useShow', 'useScroll', 'updOn', 'useDays', 'useClear'].every((id) => $('pGen').contains($(id)))) throw new Error('General is missing a general setting');
      $('useShow').click(); await waitFor('the stats line to hide', () => !visible(document.querySelector('.turn.agent .gstat')) && !visible($('tot')));
      $('useShow').click(); await waitFor('the stats line to return', () => visible(document.querySelector('.turn.agent .gstat')));
      key(document, 'Escape'); await waitFor('Settings to close', () => !visible($('gm')));
    });
    await step('the header totals belong to the open chat: a new chat starts without the previous chat\'s (card 50)', async () => {
      await waitFor('the totals of the finished chat', () => !$('tot').hidden && /repl/.test(text($('tot'))));
      const realFetch = window.fetch; // hold the stats of the new chat back, so only totals left over from the previous one could show
      window.fetch = (u, o) => (/\/api\/threads\/[^/]+\/stats/.test(String(u)) ? new Promise(() => {}) : realFetch(u, o));
      try {
        await newChat('hello');
        await waitFor('the reply in the new chat', () => document.querySelector('.turn.agent .body') && !visible($('stop')));
        if (!$('tot').hidden) throw new Error('the new chat shows the totals of the previous one: ' + text($('tot')));
      } finally { window.fetch = realFetch; }
    });
    await step('read-through sync is only offered for agents that keep their own session (not the demo agent)', async () => {
      if (!visible($('bar'))) throw new Error('no chat open');
      if (!$('syncbtn').hidden) throw new Error('the Refresh from agent icon shows for an agent that has nothing to read back');
      if (!$('syncbar').hidden) throw new Error('the continued-in-agent line shows without a sync');
    });
    await step('the project chip sits inside the composer, opens a proper popover, and changing it changes where the chat is created', async () => {
      const mk = await api('/api/projects', { method: 'POST', body: JSON.stringify({ name: 'Chip project' }) }); const proj = await mk.json();
      await refreshThreads(); $('proj').value = ''; newChat();
      await waitFor('the chip', () => visible($('tgtwrap')) && $('tgttx').textContent === 'No project' || innerWidth <= 760 && visible($('tgtwrap')));
      const colEl = document.querySelector('#foot .col'), col = rect(colEl), chip = rect($('target')), input = rect($('input'));
      if (!colEl.contains($('tgtwrap'))) throw new Error('the chip is not part of the composer');
      if (chip.right > input.left + 1) throw new Error('the chip is not to the left of the text');
      if (chip.left < col.left || chip.left - col.left > 14) throw new Error(`the chip is not at the composer's left edge (${(chip.left - col.left).toFixed(0)} px in)`);
      if (Math.abs(chip.height - rect($('send')).height) > 2) throw new Error('the chip is not as tall as the other composer controls');
      if (/New chat in|Wrangler/.test($('target').textContent)) throw new Error('the chip carries a sentence instead of just the project: ' + $('target').textContent);
      if (!/New chat in No project/.test($('target').title)) throw new Error('the tooltip does not say where the chat starts');
      const phone = innerWidth <= 760;
      $('target').click(); await waitFor('the popover', () => visible($('tgtpop')));
      const opts = [...$('tgtlist').querySelectorAll('.tgtopt')].map((o) => o.textContent.replace('✓', '').trim());
      if (opts[0] !== 'No project' || opts.at(-1) !== 'New project…' || !opts.includes('Chip project')) throw new Error('the options are not No project first, New project… last: ' + opts.join(' | '));
      if (!$('tgtlist').querySelector('.tgtopt[aria-selected=true]')?.textContent.includes('No project')) throw new Error('the current project is not marked');
      const pop = rect($('tgtpop')); if (pop.left < -1 || pop.right > innerWidth + 1 || pop.top < -1 || pop.bottom > innerHeight + 1) throw new Error('the popover goes off screen');
      if (phone && getComputedStyle($('tgtpop')).position !== 'fixed') throw new Error('on a phone the popover should be a bottom sheet');
      // keyboard: arrows move, Escape closes without choosing, Enter chooses
      key($('tgtpop'), 'ArrowDown'); key($('tgtpop'), 'ArrowDown'); key($('tgtpop'), 'ArrowUp');
      key($('tgtpop'), 'Escape'); await waitFor('the popover to close', () => !visible($('tgtpop')));
      if ($('proj').value !== '') throw new Error('Escape chose something');
      $('target').click(); await waitFor('the popover again', () => visible($('tgtpop')));
      key($('tgtpop'), 'ArrowDown'); key($('tgtpop'), 'Enter');
      await waitFor('the choice', () => $('proj').value === proj.id && !visible($('tgtpop')));
      if (!phone && $('tgttx').textContent !== 'Chip project') throw new Error('the chip does not show the chosen project: ' + $('tgttx').textContent);
      $('target').click(); await waitFor('the popover', () => visible($('tgtpop')));
      if (!$('tgtlist').querySelector('.tgtopt[aria-selected=true]')?.textContent.includes('Chip project')) throw new Error('the chosen project is not the checked one');
      key($('tgtpop'), 'Escape');
      type($('input'), 'where am I going'); $('send').click();
      await waitFor('the chat to exist in the project', () => threadList.some((x) => x.title.startsWith('where am I') && x.projectId === proj.id));
      if (visible($('tgtwrap'))) throw new Error('the chip stays once the chat has started');
      if ($('move').selectedOptions[0]?.textContent !== 'Chip project') throw new Error('the chat header does not show the project');
      await waitFor('the reply to finish', finished, 30000); // the next step sends a message, which is ignored while a run is open
      await api(`/api/projects/${proj.id}`, { method: 'DELETE' }); await refreshThreads();
    });
    await step('the home page shows one card per agent with its state, and the Board switch groups the same cards without leaving the screen', async () => {
      $('home').click(); await waitFor('the new-chat screen', () => !!document.querySelector('#msgs .hero') && !location.hash);
      await waitFor('the agent cards', () => document.querySelectorAll('#homecards .hc').length === document.querySelectorAll('#agent option').length && document.querySelectorAll('#homecards .hc').length > 0);
      const first = document.querySelector('#homecards .hc');
      if (!first.querySelector('.hcs')?.textContent) throw new Error('a card shows no state');
      if ([...first.querySelectorAll('button')].some((b) => b.textContent.trim() === 'New chat')) throw new Error('a card still has a New chat button');
      const pick = first.querySelector('button.hcpick'); if (!pick) throw new Error('a card is not one button that starts a new chat');
      const fr = first.getBoundingClientRect(), pr = pick.getBoundingClientRect(); if (Math.abs(fr.width - pr.width) > 2 || Math.abs(fr.height - pr.height) > 2) throw new Error('the card button does not cover the whole card');
      if (!/^Start a new chat with /.test(pick.title)) throw new Error('the card button has no tooltip');
      // A card with a chat has its last-activity line as a separate link to that chat, above the card button.
      const lk = document.querySelector('#homecards .hc button.hcl.link'); if (lk) { if (!/^Open this chat: /.test(lk.title)) throw new Error('the last-activity link has no tooltip'); if (getComputedStyle(lk).zIndex === 'auto') throw new Error('the last-activity link sits under the card button'); }
      const ag0 = first.dataset.agent; $('agent').value = ''; pick.click(); if ($('agent').value !== ag0) throw new Error('clicking a card does not pick that agent for a new chat'); if (location.hash) throw new Error('clicking a card left the new-chat screen');
      if (document.querySelector('.boardsw')) throw new Error('the old Board checkbox is still there');
      if (document.querySelectorAll('.homeseg button').length !== 3) throw new Error('Agents, Board and Timeline are not one segmented control');
      document.querySelector('.homeseg [data-view=board]').click(); await waitFor('the board', () => !!document.querySelector('#homecards.board .bcol'));
      if (document.querySelectorAll('#homecards .bcol').length !== 3) throw new Error('the board does not have three columns');
      if (document.querySelectorAll('#homecards .bcol .hc').length !== document.querySelectorAll('#agent option').length) throw new Error('the board lost or duplicated a card');
      const b = document.querySelector('#homecards').getBoundingClientRect(); if (b.right > innerWidth + 1 || b.left < -1) throw new Error('the board goes off screen');
      for (const h of document.querySelectorAll('#homecards .bcol h3')) if (getComputedStyle(h).textAlign !== 'center') throw new Error('a board column header is not centred');
      const ws = [...document.querySelectorAll('#homecards .bcol')].map((c) => Math.round(c.getBoundingClientRect().width)); if (Math.max(...ws) - Math.min(...ws) > 2) throw new Error('the board columns are uneven: ' + ws);
      document.querySelector('.homeseg [data-view=cards]').click(); await waitFor('the cards again', () => !document.querySelector('#homecards.board'));
      const cards = holdAnswers('/api/overview', 1); document.querySelector('.homeseg [data-view=cards]').click(); await waitFor('the cards to ask for their state', () => cards.held() > 0);
      document.querySelector('.homeseg [data-view=timeline]').click(); await waitFor('the timeline', () => !!document.querySelector('#homecards.timeline select'));
      cards.release(); await frames(); if (!document.querySelector('#homecards.timeline select')) throw new Error('an answer for the cards that came in late replaced the timeline');
      const tl = document.querySelector('#homecards').getBoundingClientRect(); if (tl.right > innerWidth + 1 || tl.left < -1) throw new Error('the timeline goes off screen');
      const tlate = holdAnswers('/api/activity', 1); document.querySelector('.homeseg [data-view=timeline]').click(); await waitFor('the timeline to ask for its rows', () => tlate.held() > 0);
      document.querySelector('.homeseg [data-view=cards]').click(); await waitFor('the cards after the timeline', () => document.querySelectorAll('#homecards .hc').length > 0);
      tlate.release(); await frames(); if (!document.querySelector('#homecards .hc')) throw new Error('a timeline answer that came in late replaced the cards');
    });
    await step('the floating New chat button exists only inside a chat: absent on the new-chat screen, there as soon as the first message is sent, and the composer never moves', async () => {
      $('home').click(); await waitFor('the new-chat screen', () => !!document.querySelector('#msgs .hero') && !location.hash);
      if (visible($('fab'))) throw new Error('the New chat button shows on the new-chat screen, where you are already in a new chat');
      if (!visible($('tgtwrap'))) throw new Error('the project chip is missing on the new-chat screen');
      const col = () => rect(document.querySelector('#foot .col')); const before = col();
      type($('input'), 'a quick one'); $('send').click();
      await waitFor('the button once the chat has started', () => visible($('fab')) && !visible($('tgtwrap')));
      await waitFor('the reply', finished, 30000); await frames();
      const after = col();
      if (Math.abs(cx(after) - cx(before)) > 1 || Math.abs(after.width - before.width) > 1) throw new Error(`the composer moved when the button appeared (${cx(before).toFixed(1)}/${before.width.toFixed(0)} to ${cx(after).toFixed(1)}/${after.width.toFixed(0)})`);
      // a chat opened from the sidebar has the button too, and going home hides it again
      $('home').click(); await waitFor('home again', () => !visible($('fab')));
      threads()[0].click(); await waitFor('a saved chat', () => visible($('fab')) && /^#t=/.test(location.hash));
      $('fabbtn').click(); await waitFor('the card', () => visible($('fabcard'))); $('new').click(); await waitFor('a new chat from the button', () => !visible($('fab')) && !location.hash);
    });
    await step('on a wide screen the sidebar stays and there is no backdrop', async () => {
      if (getComputedStyle($('scrim')).display !== 'none') throw new Error('the drawer backdrop shows on a wide screen');
      if ($('side').inert) throw new Error('the persistent sidebar is inert');
    });
    await step('an agent\'s colour and name can be changed in Settings and show up everywhere; a hard-to-read colour is refused; Reset undoes it', async () => {
      $('setbtn').click(); await waitFor('Settings', () => visible($('gm'))); $('tabConn').click();
      await waitFor('the Appearance row', () => document.querySelector('#connlist .appear .swatch'));
      if (!cardOpen.size) document.querySelector('#connlist .connline').click();
      const row = document.querySelector('#connlist .appear');
      const purple = row.querySelector('.swatch[aria-label=purple]'); purple.click();
      await waitFor('the colour to be saved', () => agents[0].color === '#7e22ce');
      await waitFor('the avatars to repaint', () => [...document.querySelectorAll('#threads .av, #connlist .av-preview')].every((e) => getComputedStyle(e).backgroundColor === 'rgb(126, 34, 206)') && document.querySelector('#threads .av'));
      const hex = document.querySelector('#connlist .appear .hexin'); hex.value = '#777'; hex.dispatchEvent(new Event('change', { bubbles: true }));
      await waitFor('the refusal', () => /hard to read/.test(document.querySelector('#connlist .appear .sub').textContent));
      if (agents[0].color !== '#7e22ce') throw new Error('a refused colour was saved');
      const name = document.querySelector('#connlist .appear input:not(.hexin)'); name.value = 'Demo buddy'; name.dispatchEvent(new Event('change', { bubbles: true }));
      await waitFor('the new name in the list', () => [...document.querySelectorAll('#threads .th small')].some((s) => /Demo buddy/.test(s.textContent)));
      [...document.querySelectorAll('#connlist .appear button')].find((b) => b.textContent === 'Reset').click();
      await waitFor('the default again', () => !agents[0].custom.color && agents[0].name === 'Demo agent');
      key(document, 'Escape'); await waitFor('Settings to close', () => !visible($('gm')));
    });
    await step('Agent Zero heading/content JSON never shows raw: replayed through the real renderer (messages, tool results, nested, list content, truncated, very long)', async () => {
      newChat(); await waitFor('a clean page', () => !!document.querySelector('#msgs .hero'));
      $('msgs').replaceChildren();
      let seq = 1; const ev = (e) => render({ ...e, seq: seq++, runId: 'w', ts: Date.now() });
      const wrap = (heading, content) => JSON.stringify({ heading, content });
      const nested = wrap('Running the report', wrap('report.py', 'rows: 42\nwarnings: none'));
      const long = wrap('Big output', 'line of output\n'.repeat(20000));
      ev({ type: 'USER_MESSAGE', text: 'go' }); ev({ type: 'RUN_STARTED' });
      const msg = (id, text) => { ev({ type: 'TEXT_MESSAGE_START', messageId: id, role: 'assistant' }); ev({ type: 'TEXT_MESSAGE_SNAPSHOT', messageId: id, text }); ev({ type: 'TEXT_MESSAGE_END', messageId: id }); };
      msg('a', wrap('Summary', 'All done.\nSecond line.'));
      msg('b', nested);
      msg('c', wrap('Files', ['alpha.txt', 'bravo.txt']));
      ev({ type: 'TEXT_MESSAGE_START', messageId: 'd', role: 'assistant' }); ev({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'd', delta: '{"heading":"Still wri","content":"half a sen' }); // cut off, as a stop leaves it
      const tool = (id, name, result) => { ev({ type: 'TOOL_CALL_START', toolCallId: id, name }); ev({ type: 'TOOL_CALL_RESULT', toolCallId: id, content: result }); ev({ type: 'TOOL_CALL_END', toolCallId: id }); };
      tool('t1', 'terminal', wrap('terminal', 'total 8\ndrwxr-xr-x 2 root root'));            // a result stored before the connector unwrapped it
      tool('t2', 'code', nested); tool('t3', 'list', JSON.stringify([{ heading: 'A', content: 'one' }, { heading: 'B', content: 'two' }]));
      const t0 = Date.now(); msg('e', long); const ms = Date.now() - t0;
      ev({ type: 'RUN_FINISHED' });
      for (const d of document.querySelectorAll('#msgs details.tool')) d.open = true; // the tool-call details panel
      const shown = $('msgs').innerText;
      if (/"heading"\s*:|"content"\s*:|\\n|\\"/.test(shown)) throw new Error('raw wrapper JSON or escapes are visible: ' + shown.match(/.{0,40}("heading"|"content"|\\n|\\").{0,40}/)?.[0]);
      for (const want of ['All done.', 'Second line.', 'alpha.txt', 'bravo.txt', 'warnings: none', 'report.py', 'Still wri', 'half a sen', 'drwxr-xr-x', 'one', 'two', 'line of output']) if (!shown.includes(want)) throw new Error('the readable text is missing: ' + want);
      if (ms > 3000 * factor) throw new Error('a very long output took ' + ms + ' ms to show');
      newChat();
    });
    await step('the context meter (card 40): hidden without data, used of max with a bar, used alone without a window, gone in a new chat', async () => {
      window.newChat(); // the page's own New chat (clears the log), not the driver's helper of the same name
      if (visible($('ctx'))) throw new Error('the meter shows on a new chat');
      let seq = 1; const ev = (e) => render({ ...e, seq: seq++, runId: 'c', ts: Date.now() });
      ev({ type: 'USER_MESSAGE', text: 'go' }); ev({ type: 'RUN_STARTED' }); ev({ type: 'RUN_FINISHED' });
      if (visible($('ctx'))) throw new Error('the meter shows without context data');
      ev({ type: 'RUN_STARTED' }); ev({ type: 'RUN_FINISHED', context: { used: 98000, max: 131072 } });
      if (!visible($('ctx'))) throw new Error('the meter does not show');
      if ($('ctx').textContent !== '98.0k / 131k · 75%') throw new Error('meter text: ' + $('ctx').textContent);
      if (!$('ctx').classList.contains('warn') || !visible($('ctx').querySelector('.ctxbar'))) throw new Error('75% has no amber bar');
      ev({ type: 'RUN_STARTED' }); ev({ type: 'RUN_FINISHED', context: { used: 980 } });
      if ($('ctx').textContent !== '980 tok context' || visible($('ctx').querySelector('.ctxbar'))) throw new Error('without a window: ' + $('ctx').textContent);
      window.newChat(); if (visible($('ctx'))) throw new Error('the meter stays after New chat');
    });
    await step('Security: create an API token (shown once, with a copy button), see it with a masked hint, revoke it after a confirm and it is rejected at once', async () => {
      $('setbtn').click(); await waitFor('Settings', () => visible($('gm'))); $('tabSec').click(); await waitFor('the Security tab', () => visible($('pSec')) && visible($('secOn')));
      { // the cards share one vertical gap, the same as the tab's own
        const cards = [...document.querySelectorAll('#pSec .usec')].filter(visible).map(rect), gaps = cards.slice(1).map((c, i) => c.top - cards[i].bottom);
        if (cards.length < 2 || gaps.some((g) => g < 8 || Math.abs(g - gaps[0]) > 1.5)) throw new Error('the Security cards do not share one gap: ' + gaps.map((g) => g.toFixed(1)).join(', '));
      }
      $('tkMake').click(); await waitFor('the name error', () => visible($('tkErr')) && /name/i.test($('tkErr').textContent));
      $('tkName').value = 'e2e reader'; $('tkExp').value = '30'; $('tkRo').checked = true; $('tkMake').click();
      await waitFor('the token box', () => visible($('tkShown')) && /^tpk_/.test($('tkVal').textContent));
      const tok = $('tkVal').textContent;
      if (!/will not see it again/i.test($('tkShown').textContent)) throw new Error('the box does not say it is shown once');
      if (!visible($('tkCopy'))) throw new Error('no copy button');
      await waitFor('the list row', () => [...document.querySelectorAll('#tkList .tkitem')].some((r) => r.textContent.includes('e2e reader')));
      const row = [...document.querySelectorAll('#tkList .tkitem')].find((r) => r.textContent.includes('e2e reader'));
      if (!row.textContent.includes('…' + tok.slice(-4)) || row.textContent.includes(tok)) throw new Error('the row does not show only a masked hint: ' + row.textContent);
      if (!/read-only/.test(row.textContent) || !/last used never/.test(row.textContent) || !/expires/.test(row.textContent)) throw new Error('the row lacks the read-only badge, last used or expiry: ' + row.textContent);
      const call = (m) => fetch('/api/agents', { method: m, headers: { authorization: 'Bearer ' + tok } }).then((r) => r.status);
      if (await call('GET') !== 200) throw new Error('the new token does not work');
      if ((await fetch('/api/projects', { method: 'POST', headers: { authorization: 'Bearer ' + tok, 'content-type': 'application/json' }, body: '{"name":"x"}' })).status !== 403) throw new Error('a read-only token wrote');
      $('tkDone').click(); if (visible($('tkShown')) || $('tkVal').textContent) throw new Error('the token stays after Done');
      $('tabGen').click(); $('tabSec').click(); await waitFor('the tab again', () => visible($('pSec')));
      if ($('pSec').innerText.includes(tok)) throw new Error('the token is visible again after leaving the tab');
      await waitFor('the tab to redraw its list', () => !row.isConnected && [...document.querySelectorAll('#tkList .tkitem')].some((r) => r.textContent.includes('e2e reader')));
      const list = holdAnswers('/api/tokens', 1); // a list asked for before the revoke and answered after it must not bring the row back
      $('tabGen').click(); $('tabSec').click(); await waitFor('the tab to ask for its list', () => list.held() > 0);
      const r2 = [...document.querySelectorAll('#tkList .tkitem')].find((r) => r.textContent.includes('e2e reader'));
      [...r2.querySelectorAll('button')].find((b) => b.textContent === 'Revoke').click();
      await waitFor('the confirm step', () => [...r2.querySelectorAll('button')].some((b) => /Yes, revoke/.test(b.textContent)));
      [...r2.querySelectorAll('button')].find((b) => b.textContent === 'Cancel').click(); await waitFor('the confirm to fold', () => [...r2.querySelectorAll('button')].some((b) => b.textContent === 'Revoke'));
      if (await call('GET') !== 200) throw new Error('Cancel revoked the token');
      [...r2.querySelectorAll('button')].find((b) => b.textContent === 'Revoke').click();
      [...r2.querySelectorAll('button')].find((b) => /Yes, revoke/.test(b.textContent)).click();
      await waitFor('the list after the revoke', () => /No API tokens yet/.test($('tkList').textContent)); list.release(); await frames();
      if ([...document.querySelectorAll('#tkList .tkitem')].some((r) => r.textContent.includes('e2e reader'))) throw new Error('a list asked for before the revoke brought the row back');
      if (await call('GET') !== 401) throw new Error('a revoked token is still accepted');
      { // the audit log lists the create and the revoke, filters by group, and holds no token value
        $('tabGen').click(); $('tabSec').click(); await waitFor('the audit rows', () => visible($('auditList')) && /API token revoked/.test($('auditList').textContent));
        if (!/API token created/.test($('auditList').textContent) || !/e2e reader/.test($('auditList').textContent)) throw new Error('the audit log lacks the token create: ' + $('auditList').textContent);
        if ($('auditList').textContent.includes(tok)) throw new Error('the audit log shows a token value');
        $('auditGroup').value = 'secrets'; $('auditGroup').dispatchEvent(new Event('change'));
        await waitFor('the filter', () => !/API token/.test($('auditList').textContent));
        $('auditGroup').value = ''; $('auditGroup').dispatchEvent(new Event('change'));
        const gaps = [...document.querySelectorAll('#pSec .usec')].filter(visible).map(rect).slice(1).map((c, i, a2) => c.top - [...document.querySelectorAll('#pSec .usec')].filter(visible).map(rect)[i].bottom);
        if (gaps.some((g) => g < 8)) throw new Error('the audit card touches the card above it: ' + gaps.join(', '));
      }
      key(document, 'Escape'); await waitFor('Settings to close', () => !visible($('gm')));
    });
    await step('the logo is a home link: a click opens the start state, closes modals and leaves the chat alone', async () => {
      const home = $('home');
      if (home.tagName !== 'A' || home.getAttribute('href') !== '/' || home.getAttribute('aria-label') !== 'Tropilla home') throw new Error('the logo is not an anchor to / labelled Tropilla home');
      if (!/^#t=/.test(location.hash)) { threads()[0].click(); await waitFor('a chat to open', () => /^#t=/.test(location.hash)); }
      const before = location.hash; if (!/^#t=/.test(before)) throw new Error('no chat is open to leave');
      $('projbtn').click(); await waitFor('the Projects modal', () => visible($('pm')));
      home.focus(); if (document.activeElement !== home) throw new Error('the logo cannot take keyboard focus');
      const o = getComputedStyle(home); if (o.outlineStyle === 'none') throw new Error('no visible focus ring');
      home.click();
      await waitFor('the start state', () => !visible($('pm')) && !location.hash && !!document.querySelector('#msgs .hero'));
      const id = before.slice(3);
      const r = await fetch('/api/threads', { headers: { authorization: 'Bearer e2e-token' } }); const list = await r.json();
      if (!list.some((x) => x.id === id)) throw new Error('the chat that was open is gone from the list');
    });
    await step('Go to bottom, the new-messages dot and the Auto-scroll toggle', async () => {
      const log = $('log');
      await newChat('give me a long answer');
      await waitFor('some streamed lines', () => text($('msgs')).includes('Step 30 of 60'));
      try { await waitFor('the view to settle on the latest line', () => distBottom() <= 5, 5000); } catch { throw new Error('auto-scroll on: the view is not pinned to the latest line (' + distBottom() + ' px away)'); } // the pin runs a frame after the text arrives
      if (shown()) throw new Error('Go to bottom is showing while the view is at the bottom');
      log.scrollTop = 0; log.dispatchEvent(new Event('scroll')); // the user scrolls up
      await waitFor('Go to bottom to appear', () => shown());
      const before = text($('msgs')).length;
      await waitFor('more lines to arrive', () => text($('msgs')).length > before + 120);
      if (log.scrollTop > 80) throw new Error('the view was dragged away from where the user scrolled to (auto-pause failed)');
      if (!visible($('tobottom').querySelector('.newdot'))) throw new Error('no new-messages dot although lines arrived');
      if (!/new messages/.test($('tobottom').getAttribute('aria-label'))) throw new Error('the aria-label does not mention new messages');
      await checkLayout('with Go to bottom showing');
      $('tobottom').click();
      await waitFor('the view to reach the bottom', () => distBottom() <= 5);
      if (shown()) throw new Error('Go to bottom stays after jumping');
      const n = text($('msgs')).length;
      await waitFor('further lines', () => text($('msgs')).length > n + 120);
      try { await waitFor('auto-scroll to follow the new lines', () => distBottom() <= 5); } catch { throw new Error('auto-scroll did not resume after Go to bottom'); } // a smooth glide may still be catching up on a loaded machine
      // the toggle: off keeps the view where it is, and it is remembered
      await setAutoScroll(false);
      if (localStorage.getItem('autoScroll') !== '0') throw new Error('the preference did not turn off and persist');
      const m = text($('msgs')).length;
      await waitFor('more lines with auto-scroll off', () => text($('msgs')).length > m + 160);
      if (distBottom() < 80) throw new Error('auto-scroll off: the view still followed the stream');
      await waitFor('Go to bottom to show', () => shown());
      await setAutoScroll(true);
      if (localStorage.getItem('autoScroll') !== '1') throw new Error('the preference did not turn back on and persist');
      $('tobottom').click(); await waitFor('the bottom', () => distBottom() <= 5);
      $('stop').click(); await waitFor('the run to end', () => !visible($('stop')));
    });
    await step('deletes a chat: refused while a reply runs, a confirm step that keeps the agent session, then gone from the list', async () => {
      await newChat('give me a long answer, then delete me');
      await waitFor('the Stop button while it runs', () => visible($('stop')));
      const id = threadId;
      await waitFor('the chat in the sidebar', () => threads().some((b) => b.dataset.id === id));
      $('delbtn').click();
      await waitFor('the stop-first notice', () => visible($('delbar')) && /Stop it first/.test($('deltx').textContent) && !visible($('delok')));
      $('delno').click(); await waitFor('the bar to close', () => !visible($('delbar')));
      $('stop').click(); await waitFor('the run to end', () => !visible($('stop')));
      await refreshThreads();
      await press('the delete button of the row', () => threads().find((b) => b.dataset.id === id)?.parentElement.querySelector('.thdel'));
      await waitFor('the confirm step', () => visible($('delbar')) && /is not deleted/.test($('deltx').textContent) && visible($('delok')));
      $('delok').click();
      await waitFor('the chat to close', () => threadId === null && !visible($('delbar')));
      await waitFor('the chat gone from the sidebar', () => !threads().some((b) => b.dataset.id === id));
      const r = await fetch(`/api/threads/${id}/events`, { headers: { authorization: 'Bearer e2e-token' } });
      if (r.status !== 404) throw new Error(`the deleted chat still answers ${r.status}`);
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
    await step('renders known XSS payloads as inert markup', async () => { // the same corpus as test/web-markdown.test.ts, through the page's own renderer into the live DOM
      const corpus = await (await fetch('/__xss.json')).json();
      const box = document.createElement('div'); document.body.append(box);
      const BAD = new Set(['script', 'iframe', 'object', 'embed', 'svg', 'math', 'img', 'style', 'link', 'meta', 'base', 'form', 'input', 'video', 'audio', 'source', 'details', 'noscript', 'frame', 'frameset', 'applet', 'template']);
      for (const p of corpus) {
        box.innerHTML = markdown(p);
        await sleep(15); // an onerror or onload would have run by now
        if (window.__xss) throw new Error('script ran for payload ' + JSON.stringify(p));
        for (const el of box.querySelectorAll('*')) {
          if (BAD.has(el.localName)) throw new Error('<' + el.localName + '> in the output for ' + JSON.stringify(p));
          for (const a of el.attributes) if (/^on/i.test(a.name)) throw new Error('attribute ' + a.name + ' for ' + JSON.stringify(p));
          if (el.localName === 'a' && !/^https?:\/\//.test(el.getAttribute('href') || '')) throw new Error('link scheme for ' + JSON.stringify(p));
        }
      }
      box.remove();
    });
    await step('opens Settings and lists the connector', async () => {
      $('setbtn').click();
      await waitFor('the Settings modal', () => visible($('gm')));
      $('tabConn').click(); // Settings remembers the tab it was on
      await waitFor('the demo connector card', () => text($('connlist')).includes('Demo agent') && text($('connlist')).includes('reachable'));
      key(document, 'Escape');
      await waitFor('the modal to close', () => !visible($('gm')));
    });
    await step('connector cards start as one line, open on a click and stay open across a redraw', async () => {
      cardOpen.clear(); connOpen.clear();
      $('setbtn').click(); await waitFor('the Settings modal', () => visible($('gm'))); $('tabConn').click();
      const line = () => document.querySelector('#connlist .connline'), body = () => document.querySelector('#connlist .connbody');
      await waitFor('the reachability on the line', () => line() && /reachable/.test(line().textContent));
      if (visible(body()) || line().getAttribute('aria-expanded') !== 'false') throw new Error('the card is not collapsed');
      if (!/Demo agent/.test(line().textContent) || !/demo/.test(line().textContent) || !line().querySelector('.av')) throw new Error('the line lacks the name, type or avatar: ' + line().textContent);
      if (line().getBoundingClientRect().height > 50) throw new Error('the collapsed card is ' + line().getBoundingClientRect().height + ' px high');
      line().click(); if (!visible(body()) || line().getAttribute('aria-expanded') !== 'true') throw new Error('a click did not open the card');
      const old = line(), cards = document.querySelectorAll('#connlist .conn').length; renderConnectors(); await renderConnectors(); await waitFor('the redraw', () => line() && line() !== old);
      if (document.querySelectorAll('#connlist .conn').length !== cards) throw new Error('two redraws at once list the agents twice');
      if (!visible(body())) throw new Error('the open card closed on a redraw');
      const how = [...body().querySelectorAll('button')].find((b) => b.textContent === 'How to set this up');
      how.click(); await waitFor('the setup help', () => visible($('setupm')) && /nothing to set up/.test($('setupbody').textContent) && $('setupbody').querySelector('code'));
      key(document, 'Escape'); if (visible($('setupm')) || !visible($('gm'))) throw new Error('Escape must close the help and leave Settings open');
      if (document.activeElement !== how) throw new Error('the focus did not go back to the button');
      line().click(); if (visible(body())) throw new Error('a second click did not close the card');
      key(document, 'Escape'); await waitFor('the modal to close', () => !visible($('gm')));
    });
    await step('edits a connector from its settings form: save, refusal, reset', async () => {
      $('setbtn').click();
      await waitFor('the Settings modal', () => visible($('gm')));
      $('tabConn').click();
      await waitFor('the demo connector card', () => text($('connlist')).includes('Demo agent'));
      const card = [...document.querySelectorAll('#connlist .cn')].find((c) => c.textContent.includes('Demo agent'));
      if (card.querySelector('.connline').getAttribute('aria-expanded') !== 'true') card.querySelector('.connline').click();
      const toggle = [...card.querySelectorAll('.hd button')].find((b) => b.textContent === 'Settings');
      toggle.click();
      await waitFor('the settings form', () => card.querySelector('form.sform .srow input[type=number]'));
      if (toggle.getAttribute('aria-expanded') !== 'true') throw new Error('the Settings button does not say it is expanded');
      const input = card.querySelector('form.sform input[type=number]');
      const label = card.querySelector(`label[for="${input.id}"]`);
      if (!label) throw new Error('the field has no label');
      if (card.querySelector('form.sform input[type=password]')) throw new Error('a password field is on the page before anyone asks to set a credential');
      input.value = '-4'; input.dispatchEvent(new Event('input', { bubbles: true }));
      [...card.querySelectorAll('form.sform button')].find((b) => b.textContent === 'Save settings').click();
      await waitFor('the refusal under the field', () => /between 0/.test(card.querySelector('form.sform .serr').textContent) || [...card.querySelectorAll('.serr')].some((e) => /between 0/.test(e.textContent)));
      input.value = '7';
      [...card.querySelectorAll('form.sform button')].find((b) => b.textContent === 'Save settings').click();
      await waitFor('Saved', () => /Saved/.test(card.querySelector('form.sform [role=status]').textContent));
      await waitFor('the table to show the new value', () => [...card.querySelectorAll('table.kv tr')].some((tr) => tr.children[0].textContent === 'delayMs' && tr.children[1].textContent === '7'));
      const reset = [...card.querySelectorAll('form.sform button')].find((b) => b.textContent === 'Reset');
      if (!reset) throw new Error('no Reset after a saved edit');
      reset.click();
      await waitFor('the reset', () => /reset/i.test(card.querySelector('form.sform [role=status]').textContent) && ![...card.querySelectorAll('form.sform button')].some((b) => b.textContent === 'Reset'));
      toggle.click();
      await waitFor('the form to close', () => !card.querySelector('form.sform'));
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
