// SPDX-License-Identifier: Apache-2.0
// Chrome over the DevTools protocol, for browser tests that need more than one page load (test/browser-oidc.test.ts, test/browser-users.test.ts).
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { limit, sleep } from '../harness.ts';

function findChrome(): string | undefined {
  if (process.env.CHROME_BIN) return process.env.CHROME_BIN;
  for (const n of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'chrome']) {
    try { const p = execFileSync('which', [n], { encoding: 'utf8' }).trim(); if (p) return p; } catch { /* not installed */ }
  }
  return undefined;
}
export const chrome = findChrome();
const required = process.env.REQUIRE_BROWSER_TEST === '1';
export const skip = chrome?.endsWith('.exe') ? 'Windows Chrome from WSL is not supported by this test (DevTools port)' : !chrome && !required ? 'no Chrome or Chromium (set CHROME_BIN)' : false;

export const freePort = () => new Promise<number>((ok) => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const p = (s.address() as { port: number }).port; s.close(() => ok(p)); }); });

/** A minimal DevTools-protocol client for one page. */
export async function devtools(port: number) {
  let target: { webSocketDebuggerUrl: string } | undefined;
  for (const end = Date.now() + limit(30_000); !target && Date.now() < end;) {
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
    const end = Date.now() + limit(ms);
    while (Date.now() < end) { try { if (await evaluate(expression)) return; } catch { /* navigating */ } await sleep(150); }
    throw new Error(`${what}: not reached; the page is at ${await evaluate('location.href').catch(() => '?')} showing ${JSON.stringify(String(await evaluate('document.body && document.body.innerText').catch(() => '')).slice(0, 200))}`);
  };
  return { send, evaluate, until, close: () => ws.close() };
}

/** Headless Chrome on an empty page, with its profile in `dir`. The caller kills the child. */
export async function startChrome(dir: string) {
  assert.ok(chrome, 'REQUIRE_BROWSER_TEST=1 but no Chrome or Chromium was found (set CHROME_BIN)');
  const port = await freePort();
  const child = spawn(chrome, ['--headless=new', '--disable-gpu', '--no-sandbox', '--disable-dev-shm-usage', '--window-size=1920,1080', `--remote-debugging-port=${port}`, `--user-data-dir=${join(dir, 'profile')}`, 'about:blank'], { stdio: 'ignore' });
  return { child, port };
}
