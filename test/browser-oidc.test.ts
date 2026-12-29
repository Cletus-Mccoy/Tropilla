// SPDX-License-Identifier: Apache-2.0
// OpenID Connect sign-in in a real browser (card 52): the invite page's form, the redirect to the provider under the page's
// Content-Security-Policy (browsers apply form-action to the redirect after a form post, which fetch-based tests cannot see), the
// provider's redirect back, and the sign-in button on the login screen. Chrome is driven over the DevTools protocol; the provider is the
// local fake. Needs Chrome or Chromium (CHROME_BIN or on the PATH); skipped without one unless REQUIRE_BROWSER_TEST=1.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHub } from '../src/server/index.ts';
import { Store } from '../src/server/store.ts';
import { devtools, freePort, skip, startChrome } from './e2e/devtools.ts';
import { fakeOidc } from './fake-oidc.ts';
import { limit, sleep, test, until } from './harness.ts';

test('browser: an invite goes through its confirmation page, the provider and back, signed in; the sign-in button works too', { skip, timeout: limit(120_000) }, async () => {
  const idp = await fakeOidc();
  const dir = mkdtempSync(join(tmpdir(), 'tropilla-oidc-e2e-'));
  const secretFile = join(dir, 'secret'); writeFileSync(secretFile, idp.clientSecret);
  const store = new Store(':memory:');
  const hubPort = await freePort(), base = `http://127.0.0.1:${hubPort}`; // the browser follows the provider back to the public address, so it is the real one
  const { server: hub } = await createHub(
    { host: '127.0.0.1', port: 0, dataDir: ':memory:', allowedHosts: [], updateCheck: false, agents: [{ id: 'demo', name: 'Demo agent', type: 'demo', options: {} }],
      oidc: { issuer: idp.issuer, clientId: idp.clientId, clientSecretFile: secretFile, publicUrl: base, label: 'Test IdP', allowHttp: true, providerSignOut: true } },
    { token: 'oidc-e2e-token-0123456789', store, auto: { tickMs: 60_000 } },
  );
  await new Promise<void>((r) => hub.listen(hubPort, '127.0.0.1', r));
  const { child, port: dtPort } = await startChrome(dir);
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

    // 3. Sign out goes on to the provider's sign-out address and comes back to the hub's sign-in screen (card 54).
    // The session exists before the page has loaded: a click before its script ran would do nothing.
    await dt.until('the page itself is signed in', "document.getElementById('login')?.style.display === 'none' && typeof document.getElementById('logout')?.onclick === 'function'");
    await dt.evaluate("document.getElementById('logout').click(), true");
    await until(() => idp.endSessionSeen.length === 1, 'the provider to see the sign-out');
    await dt.until('back at the sign-in screen', "fetch('/api/session').then((r) => r.json()).then((s) => s.authenticated === false && location.pathname === '/' && !document.getElementById('oidcbtn').hidden)");
    assert.equal(idp.endSessionSeen[0]!.get('id_token_hint'), idp.lastIdToken);
  } finally {
    dt?.close(); child.kill();
    await sleep(300);
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* chrome may still hold a file */ }
    hub.closeAllConnections(); hub.close(); idp.close();
  }
});
