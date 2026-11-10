// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { test } from 'node:test';
import type { HubConfig } from '../src/core/config.ts';
import { createHub } from '../src/server/index.ts';
import { Store } from '../src/server/store.ts';
import { compareSemver, parseSemver, UpdateChecker } from '../src/server/updates.ts';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
const cmp = (a: string, b: string) => compareSemver(parseSemver(a)!, parseSemver(b)!);

test('semver: numbers compare as numbers, a release is newer than its own pre-release, junk is not a version', () => {
  assert.ok(cmp('0.10.0', '0.9.9') > 0 && cmp('1.0.0', '0.99.99') > 0 && cmp('0.9.2', '0.9.2') === 0 && cmp('0.9.1', '0.9.2') < 0);
  assert.ok(cmp('1.0.0', '1.0.0-rc.1') > 0 && cmp('1.0.0-rc.2', '1.0.0-rc.1') > 0);
  assert.deepEqual(parseSemver('v1.2.3-beta.1+build5'), { major: 1, minor: 2, patch: 3, pre: 'beta.1' });
  assert.equal(parseSemver('latest'), undefined); assert.equal(parseSemver('1.2'), undefined);
});

function checker(current: string, answer: () => Response | Promise<Response>, o: { envOff?: boolean; configOn?: boolean } = {}) {
  const kv = new Map<string, string>(); let now = 1_000_000_000_000; let calls = 0; const seen: { url: string; init?: RequestInit }[] = [];
  const c = new UpdateChecker({ current, ...o, get: (k) => kv.get(k), set: (k, v) => (v === null ? kv.delete(k) : kv.set(k, v)), now: () => now, fetchFn: (async (url: string, init?: RequestInit) => { calls++; seen.push({ url, init }); return answer(); }) as never });
  return { c, kv, calls: () => calls, seen, advance: (ms: number) => { now += ms; } };
}
const github = (tag: string, extra: object = {}) => () => new Response(JSON.stringify({ tag_name: tag, html_url: `https://example.org/releases/${tag}`, prerelease: false, ...extra }), { status: 200 });

test('a newer release is reported with its notes link; the same or an older one, and pre-releases for a stable install, are not', async () => {
  const a = checker('0.9.2', github('v0.10.0')); await a.c.check();
  assert.deepEqual(a.c.view(), { enabled: true, locked: false, current: '0.9.2', latest: '0.10.0', url: 'https://example.org/releases/v0.10.0', newer: true, checkedAt: 1_000_000_000_000 });
  const same = checker('0.9.2', github('v0.9.2')); await same.c.check(); assert.equal(same.c.view().newer, false);
  const older = checker('0.9.2', github('0.9.1')); await older.c.check(); assert.equal(older.c.view().newer, false);
  const pre = checker('0.9.2', github('v1.0.0-rc.1', { prerelease: true })); await pre.c.check(); assert.equal(pre.c.view().newer, false, 'a stable install is not nagged about a release candidate');
  const onPre = checker('1.0.0-rc.1', github('v1.0.0-rc.2', { prerelease: true })); await onPre.c.check(); assert.equal(onPre.c.view().newer, true, 'an install on a pre-release is');
  const plain = checker('0.9.2', () => new Response(JSON.stringify({ version: '0.9.5', url: 'https://example.org/n' }))); await plain.c.check();
  assert.deepEqual([plain.c.view().latest, plain.c.view().url], ['0.9.5', 'https://example.org/n'], 'the plain JSON form works too');
});

test('at most one request a day, a failure is silent and also waits a day, and nothing is sent but a plain GET', async () => {
  const t = checker('0.9.2', github('v0.9.3'));
  await t.c.check(); await t.c.check(); await t.c.check(); assert.equal(t.calls(), 1, 'cached');
  t.advance(23 * 3600_000); await t.c.check(); assert.equal(t.calls(), 1);
  t.advance(2 * 3600_000); await t.c.check(); assert.equal(t.calls(), 2, 'a day later it asks again');
  const init = t.seen[0]!.init!; assert.equal(init.method, undefined, 'a GET'); assert.equal(init.body, undefined);
  assert.deepEqual(Object.keys(init.headers as object), ['accept'], 'no cookies, tokens or ids');
  assert.doesNotMatch(t.seen[0]!.url, /\?/, 'no query string');
  for (const bad of [() => new Response('nope', { status: 500 }), () => new Response('<html>', { status: 200 }), () => { throw new Error('offline'); }, () => new Response(JSON.stringify({ tag_name: 'banana' }))]) {
    const f = checker('0.9.2', bad as never); await assert.doesNotReject(f.c.check()); assert.equal(f.c.view().newer, false); await f.c.check(); assert.equal(f.calls(), 1, 'a failed check is not retried within the day');
  }
});

test('the check is off by the environment or config, and by the saved setting; it never asks while off', async () => {
  for (const o of [{ envOff: true }, { configOn: false }]) {
    const t = checker('0.9.2', github('v0.9.3'), o); await t.c.check(true); assert.equal(t.calls(), 0); assert.deepEqual([t.c.view().enabled, t.c.view().locked], [false, true]);
  }
  const t = checker('0.9.2', github('v0.9.3')); t.c.setEnabled(false); await t.c.check(); assert.equal(t.calls(), 0);
  assert.deepEqual([t.c.view().enabled, t.c.view().locked], [false, false]); t.c.setEnabled(true); await t.c.check(); assert.equal(t.calls(), 1);
  const real = new UpdateChecker({ current: '0.9.2', get: () => undefined, set: () => {}, timeoutMs: 80, fetchFn: ((_u: string, init?: RequestInit) => new Promise((_r, rej) => init!.signal!.addEventListener('abort', () => rej(new Error('aborted'))))) as never });
  const keep = setTimeout(() => {}, 3000); // AbortSignal.timeout does not keep the process alive on its own
  const t0 = Date.now(); await real.check(); clearTimeout(keep); assert.ok(Date.now() - t0 < 1500, 'a hanging source is cut off by the timeout');
});

async function release(body: object) {
  const seen: { method?: string; url?: string; headers: Record<string, unknown> }[] = [];
  const server: Server = createServer((req, res) => { seen.push({ method: req.method, url: req.url, headers: req.headers }); res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { seen, url: `http://127.0.0.1:${(server.address() as { port: number }).port}/latest.json`, close: () => { server.closeAllConnections(); server.close(); } };
}
async function hub(cfg: Partial<HubConfig>) {
  const store = new Store(':memory:'); const full: HubConfig = { host: '127.0.0.1', port: 0, dataDir: ':memory:', allowedHosts: [], agents: [], ...cfg };
  const { server } = await createHub(full, { store, updateDelayMs: 20 });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return { base, store, close: () => { server.closeAllConnections(); server.close(); } };
}
const until = async (f: () => boolean | Promise<boolean>, ms = 4000) => { const t0 = Date.now(); while (!(await f())) { if (Date.now() - t0 > ms) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 20)); } };

test('the hub: /api/version is public and matches package.json; the check reads the configured source once, as a bare GET, and the page learns of the newer release', async () => {
  const src = await release({ version: '99.0.0', url: 'https://example.org/notes' }); const h = await hub({ updateCheckUrl: src.url });
  try {
    const v = await (await fetch(h.base + '/api/version')).json() as any;
    assert.equal(v.version, pkg.version); assert.equal(v.name, 'Tropilla'); assert.ok('commit' in v);
    await until(() => src.seen.length > 0);
    const r = src.seen[0]!; assert.equal(r.method, 'GET'); assert.equal(r.url, '/latest.json');
    for (const k of Object.keys(r.headers)) assert.ok(['host', 'accept', 'user-agent', 'connection', 'accept-language', 'accept-encoding', 'sec-fetch-mode'].includes(k), 'unexpected header sent: ' + k);
    await until(async () => ((await (await fetch(h.base + '/api/update')).json()) as any).newer === true);
    const u = await (await fetch(h.base + '/api/update')).json() as any; assert.deepEqual([u.latest, u.url, u.current], ['99.0.0', 'https://example.org/notes', pkg.version]);
    const off = await fetch(h.base + '/api/update', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled: false }) });
    assert.equal(((await off.json()) as any).newer, false, 'switched off: the nudge disappears at once');
    assert.equal(src.seen.length, 1);
  } finally { h.close(); src.close(); }
});

test('the environment can lock the check off: nothing is requested and the UI cannot turn it on', async () => {
  const src = await release({ version: '99.0.0' }); process.env.TROPILLA_UPDATE_CHECK = 'off';
  const h = await hub({ updateCheckUrl: src.url });
  try {
    await new Promise((r) => setTimeout(r, 300)); assert.equal(src.seen.length, 0);
    const u = await (await fetch(h.base + '/api/update')).json() as any; assert.deepEqual([u.enabled, u.locked], [false, true]);
    const put = await fetch(h.base + '/api/update', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled: true }) });
    assert.equal(put.status, 409);
  } finally { delete process.env.TROPILLA_UPDATE_CHECK; h.close(); src.close(); }
});
