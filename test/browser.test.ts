// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { createHub } from '../src/server/index.ts';
import { Store } from '../src/server/store.ts';
import { fakeA0 } from './fake-a0.ts';
import { factor, limit, test } from './harness.ts';

/**
 * The main flows in a real browser: sign in, start chats against the demo agent, switch chats, search, projects, Stop, Settings.
 * It needs Chrome or Chromium: set CHROME_BIN, or have one on the PATH. Without one the test is skipped, unless
 * REQUIRE_BROWSER_TEST=1 (CI), which turns a missing browser into a failure.
 *
 * How it works: the hub is fronted by a small proxy that adds test/e2e/driver.js to the page. Chrome loads the page headless, the driver
 * clicks and types like a user, and posts its result to the proxy, which hands it to this test; Chrome is then shut down.
 */
function findChrome(): string | undefined {
  if (process.env.CHROME_BIN) return process.env.CHROME_BIN;
  for (const n of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'chrome']) {
    try { const p = execFileSync('which', [n], { encoding: 'utf8' }).trim(); if (p) return p; } catch { /* not installed */ }
  }
  return undefined;
}
const chrome = findChrome();
const required = process.env.REQUIRE_BROWSER_TEST === '1';

async function runBrowser(o: { width: number; height: number; hash?: string; minSteps: number; delayMs?: number; stuck?: boolean; subagents?: boolean; limitMs: number }) {
  assert.ok(chrome, 'REQUIRE_BROWSER_TEST=1 but no Chrome or Chromium was found (set CHROME_BIN)');
  const driver = readFileSync(fileURLToPath(new URL('./e2e/driver.js', import.meta.url)), 'utf8');
  process.env.E2E_A0 = 'x';
  const a0 = o.stuck ? await fakeA0('normal') : undefined;
  const store = new Store(':memory:');
  if (a0) { // a chat whose log ends in a run that never closed
    store.createThread('stuck1', 'a0', 'Interrupted chat');
    store.append({ type: 'USER_MESSAGE', text: 'hi', seq: 1, threadId: 'stuck1', runId: 'r1', ts: 1 } as never); store.append({ type: 'RUN_STARTED', seq: 2, threadId: 'stuck1', runId: 'r1', ts: 2 } as never);
  }
  const { server: hub } = await createHub(
    { host: '127.0.0.1', port: 0, dataDir: ':memory:', allowedHosts: [], updateCheck: false, rateLimits: { api: 0, write: 0 }, /* the robot clicks far faster than a person: the limits have their own tests in limits.test.ts */ ...(o.subagents ? { plugins: [new URL('./subagents-plugin.ts', import.meta.url).href] } : {}), agents: o.subagents ? [{ id: 'sub', name: 'Demo agent', type: 'listed', options: {} }] : a0 ? [{ id: 'a0', name: 'Demo agent', type: 'agent-zero', history: 'none', options: { baseUrl: a0.baseUrl, usernameEnv: 'E2E_A0', passwordEnv: 'E2E_A0', pollMs: 20 } }] : [{ id: 'demo', name: 'Demo agent', type: 'demo', options: { delayMs: o.delayMs ?? 3 } }] },
    { token: 'e2e-token', store },
  );
  await new Promise<void>((r) => hub.listen(0, '127.0.0.1', r));
  const hubPort = (hub.address() as { port: number }).port;

  let deliver!: (s: string) => void;
  const result = new Promise<string>((r) => { deliver = r; });
  const proxy = createServer(async (req, res) => {
    if (req.url === '/__xss.json') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(readFileSync(fileURLToPath(new URL('./xss-corpus.json', import.meta.url)), 'utf8')); }
    if (req.url === '/__e2e.js') { res.writeHead(200, { 'content-type': 'text/javascript' }); return res.end(`window.__timeFactor = ${factor};\n${driver}`); }
    const chunks: Buffer[] = [];
    if (req.method !== 'GET' && req.method !== 'HEAD') await new Promise<void>((ok) => { req.on('data', (d) => chunks.push(d)); req.on('end', () => ok()); });
    const body = Buffer.concat(chunks);
    if (req.url === '/__e2e_result') { deliver(body.toString()); res.writeHead(204); return res.end(); }
    const ac = new AbortController();
    res.on('close', () => ac.abort());
    try {
      const up = await fetch(`http://127.0.0.1:${hubPort}${req.url}`, { method: req.method, headers: { ...req.headers, 'x-forwarded-host': String(req.headers.host ?? '') } as unknown as Record<string, string>, body: body.length ? (body as unknown as BodyInit) : undefined, signal: ac.signal });
      const headers = Object.fromEntries(up.headers);
      if (headers['content-security-policy']) headers['content-security-policy'] = headers['content-security-policy'].replace('script-src ', "script-src 'self' "); // the test's own driver script; the page's inline script is still held to its hash
      if ((headers['content-type'] ?? '').startsWith('text/html')) {
        const html = (await up.text()).replace('</body>', '<script src="/__e2e.js"></script></body>');
        delete headers['content-length'];
        res.writeHead(up.status, headers); return res.end(html);
      }
      res.writeHead(up.status, headers);
      if (up.body) { const rs = Readable.fromWeb(up.body as never); rs.on('error', () => res.destroy()); res.on('error', () => undefined); rs.pipe(res); } else res.end();
    } catch { res.destroy(); }
  });
  await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', r));
  const proxyPort = (proxy.address() as { port: number }).port;

  const win = chrome!.endsWith('.exe'); // Windows Chrome called from WSL wants a profile directory on the Windows side, as a Windows path
  const base = win ? execFileSync('wslpath', ['-u', execFileSync('cmd.exe', ['/c', 'echo %TEMP%'], { encoding: 'utf8', cwd: '/mnt/c' }).trim()], { encoding: 'utf8' }).trim() : tmpdir();
  const profile = mkdtempSync(join(base, 'tropilla-e2e-'));
  const dataDir = win ? execFileSync('wslpath', ['-w', profile], { encoding: 'utf8' }).trim() : profile;
  const child = spawn(chrome!, ['--headless=new', '--disable-gpu', '--no-sandbox', '--disable-dev-shm-usage', `--window-size=${o.width},${o.height}`, `--user-data-dir=${dataDir}`, `http://127.0.0.1:${proxyPort}/${o.hash ? '#' + o.hash : ''}`], { stdio: 'ignore' });
  let guard: ReturnType<typeof setTimeout> | undefined;
  try {
    const raw = await Promise.race([result, new Promise<string>((_, rej) => { guard = setTimeout(() => rej(new Error(`the page produced no result within ${o.limitMs / 1000} s`)), o.limitMs); }), new Promise<string>((_, rej) => child.on('error', rej))]);
    const out = JSON.parse(raw) as { ok: boolean; error?: string; steps: { name: string; ok: boolean; error?: string }[] };
    const failed = out.steps.filter((s) => !s.ok);
    assert.deepEqual(failed, [], `failed steps (the run said: ${out.error ?? 'ok'})`);
    assert.equal(out.ok, true);
    assert.ok(out.steps.length >= o.minSteps, `all ${out.steps.length} steps ran`);
  } finally {
    clearTimeout(guard);
    child.kill();
    if (win) { // chrome.exe outlives the WSL process that started it: stop the one using this profile
      try { execFileSync('powershell.exe', ['-NoProfile', '-Command', "Get-CimInstance Win32_Process -Filter \"Name='chrome.exe'\" | Where-Object { $_.CommandLine -like '*tropilla-e2e-*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }"], { stdio: 'ignore' }); } catch { /* already gone */ }
    }
    await new Promise((r) => setTimeout(r, 400));
    try { rmSync(profile, { recursive: true, force: true }); } catch { /* chrome may still hold a file; the OS temp cleaner gets it */ }
    hub.closeAllConnections(); hub.close(); proxy.closeAllConnections(); proxy.close(); a0?.close();
  }
}

// A browser run gets its own limit: the page has to say how far it came before the test is cut off. The long one takes half a minute on a
// quiet machine, the others two seconds; single steps give up sooner (waitFor in the driver).
const long = limit(150_000), short = limit(60_000);
const skip = !chrome && !required ? 'no Chrome or Chromium (set CHROME_BIN)' : false;
test('browser: sign in, chat with the demo agent, switch, search, projects, scroll controls, stop, settings', { skip, timeout: long + limit(15_000) }, () => runBrowser({ limitMs: long, width: 1280, height: 900, minSteps: 12, delayMs: limit(8) /* slower on a slow machine: steps look at an answer that is still coming in */ }));
test('browser: on a phone-sized window the New chat button is level with the composer and nothing overlaps', { skip, timeout: short + limit(15_000) }, () => runBrowser({ limitMs: short, width: 500, height: 800, hash: 'scenario=layout', minSteps: 2 }));
test('browser: a chat whose run was left open by a restart is closed on opening and Send is enabled while the agent is idle', { skip, timeout: short + limit(15_000) }, () => runBrowser({ limitMs: short, width: 1100, height: 800, hash: 'scenario=stuck', minSteps: 4, stuck: true }));
test('browser: a sub-agent tool call opens its transcript in a modal, which refreshes and closes (card 35)', { skip, timeout: short + limit(15_000) }, () => runBrowser({ limitMs: short, width: 1200, height: 850, hash: 'scenario=subagents', minSteps: 3, subagents: true }));
