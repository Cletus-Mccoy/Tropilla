// SPDX-License-Identifier: Apache-2.0
// OpenID Connect sign-in in a real browser (card 52): the invite page's form, the redirect to the provider under the page's
// Content-Security-Policy (browsers apply form-action to the redirect after a form post, which fetch-based tests cannot see), the
// provider's redirect back, and the sign-in button on the login screen. Chrome is driven over the DevTools protocol; the provider is the
// local fake. Needs Chrome or Chromium (CHROME_BIN or on the PATH); skipped without one unless REQUIRE_BROWSER_TEST=1.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createHub } from '../src/server/index.ts';
import { Store } from '../src/server/store.ts';
import { fakeOidc } from './fake-oidc.ts';

function findChrome(): string | undefined {
  if (process.env.CHROME_BIN) return process.env.CHROME_BIN;
  for (const n of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'chrome']) {
    try { const p = execFileSync('which', [n], { encoding: 'utf8' }).trim(); if (p) return p; } catch { /* not installed */ }
  }
  return undefined;
}
const chrome = findChrome();
const required = process.env.REQUIRE_BROWSER_TEST === '1';
const skip = chrome?.endsWith('.exe') ? 'Windows Chrome from WSL is not supported by this test (DevTools port)' : !chrome && !required ? 'no Chrome or Chromium (set CHROME_BIN)' : false;

const freePort = () => new Promise<number>((ok) => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const p = (s.address() as { port: number }).port; s.close(() => ok(p)); }); });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A minimal DevTools-protocol client for one page. */
async function devtools(port: number) {
  let target: { webSocketDebuggerUrl: string } | undefined;
  for (let i = 0; i < 100 && !target; i++) {
    try { target = ((await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as { type: string; webSocketDebuggerUrl: string }[]).find((t) => t.type === 'page'); } catch { /* not up yet */ }
    if (!target) await sleep(100);
  }
  assert.ok(target, 'Chrome exposed no page over DevTools');
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((ok, fail) => { ws.onopen = ok; ws.onerror = fail; });
  let next = 0; const waiting = new Map<number, (m: any) => void>();
  ws.onmessage = (e) => { const m = JSON.parse(String(e.data)); if (m.id && waiting.has(m.id)) { waiting.get(m.id)!(m); waiting.delete(m.id); } };
  const send = (method: string, params: object = {}) => new Promise<any>((ok) => { const id = ++next; waiting.set(id, ok); ws.send(JSON.stringify({ id, method, params })); });
  const evaluate = async (expression: string) => (await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })).result?.result?.value;
  const until = async (what: string, expression: string, ms = 20_000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) { try { if (await evaluate(expression)) return; } catch { /* navigating */ } await sleep(150); }
    throw new Error(`${what}: not reached; the page is at ${await evaluate('location.href').catch(() => '?')} showing ${JSON.stringify(String(await evaluate('document.body && document.body.innerText').catch(() => '')).slice(0, 200))}`);
  };
  return { send, evaluate, until, close: () => ws.close() };
}

test('browser: an invite goes through its confirmation page, the provider and back, signed in; the sign-in button works too', { skip, timeout: 120_000 }, async () => {
  assert.ok(chrome, 'REQUIRE_BROWSER_TEST=1 but no Chrome or Chromium was found (set CHROME_BIN)');
  const idp = await fakeOidc();
  const dir = mkdtempSync(join(tmpdir(), 'tropilla-oidc-e2e-'));
  const secretFile = join(dir, 'secret'); writeFileSync(secretFile, idp.clientSecret);
  const store = new Store(':memory:');
  const hubPort = await freePort(), base = `http://127.0.0.1:${hubPort}`; // the browser follows the provider back to the public address, so it is the real one
  const { server: hub } = await createHub(
    { host: '127.0.0.1', port: 0, dataDir: ':memory:', allowedHosts: [], updateCheck: false, agents: [{ id: 'demo', name: 'Demo agent', type: 'demo', options: {} }],
      oidc: { issuer: idp.issuer, clientId: idp.clientId, clientSecretFile: secretFile, publicUrl: base, label: 'Test IdP', allowHttp: true } },
    { token: 'oidc-e2e-token-0123456789', store, auto: { tickMs: 60_000 } },
  );
  await new Promise<void>((r) => hub.listen(hubPort, '127.0.0.1', r));
  const dtPort = await freePort();
  const child = spawn(chrome!, ['--headless=new', '--disable-gpu', '--no-sandbox', '--disable-dev-shm-usage', `--remote-debugging-port=${dtPort}`, `--user-data-dir=${join(dir, 'profile')}`, 'about:blank'], { stdio: 'ignore' });
  let dt: Awaited<ReturnType<typeof devtools>> | undefined;
  try {
    dt = await devtools(dtPort);
    await dt.send('Page.enable'); await dt.send('Runtime.enable');
    const signedIn = "fetch('/api/session').then((r) => r.json()).then((s) => s.authenticated === true && location.pathname === '/')";

    // 1. The owner's invite: the page names the account, Continue posts the form, the hub redirects to the provider, which sends the browser back.
    const inv = await fetch(`${base}/api/users/${store.ownerId}/invite`, { method: 'POST', headers: { authorization: 'Bearer oidc-e2e-token-0123456789', 'content-type': 'application/json' }, body: '{}' });
    const { url } = (await inv.json()) as { url: string };
    await dt.send('Page.navigate', { url });
    await dt.until('the invite page', "document.body && document.body.innerText.includes('Continue as Owner')");
    await dt.evaluate("document.querySelector('form button').click(), true");
    await dt.until('signed in after the invite', signedIn);
    assert.equal(store.identityUser(idp.issuer, 'user-a'), store.ownerId, 'the provider login is linked to the owner');
    assert.equal(idp.authorizeSeen.length, 1, 'the browser reached the provider');

    // 2. Signed out, the login screen's button signs in through the provider again (GET /api/auth/oidc/start).
    await dt.send('Network.clearBrowserCookies');
    await dt.send('Page.navigate', { url: base + '/' });
    await dt.until('the sign-in button', "(() => { const b = document.getElementById('oidcbtn'); return !!b && !b.hidden && b.textContent === 'Sign in with Test IdP'; })()");
    await dt.evaluate("document.getElementById('oidcbtn').click(), true");
    await dt.until('signed in with the button', signedIn);
    assert.equal(idp.authorizeSeen.length, 2);
  } finally {
    dt?.close(); child.kill();
    await sleep(300);
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* chrome may still hold a file */ }
    hub.closeAllConnections(); hub.close(); idp.close();
  }
});
