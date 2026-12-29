// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { ALIASED_ENV_NAMES, deprecatedEnvWarnings, loadConfig } from '../src/core/config.ts';
import { DEFAULT_KEY_ENV, DEPRECATED_KEY_ENV, makeManager, managerKey } from '../src/core/manager.ts';
import { DEPRECATED_ENV_PREFIX, ENV_PREFIX, LEGACY_ENV_PREFIX, PRODUCT_NAME, TAGLINE } from '../src/core/product.ts';
import { createHub } from '../src/server/index.ts';
import { Store } from '../src/server/store.ts';
import { test } from './harness.ts';

const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');

test('the product name, tagline and env prefixes come from one place', () => {
  assert.deepEqual([PRODUCT_NAME, TAGLINE, ENV_PREFIX, DEPRECATED_ENV_PREFIX, LEGACY_ENV_PREFIX], ['Tropilla', 'Lightweight agent management', 'TROPILLA', 'REMUDA', 'AGENT_HUB']);
  assert.match(html, /const PRODUCT_NAME = 'Tropilla';[^\n]*\nconst TAGLINE = 'Lightweight agent management';/);
  assert.match(html, /<small data-tagline>Lightweight agent management<\/small>/);
  assert.match(html, /<title>Tropilla<\/title>/);
});

test('TROPILLA_* is the current env prefix, REMUDA_* still works, and AGENT_HUB_* still wins', () => {
  assert.equal(loadConfig(undefined, { TROPILLA_PORT: '9001' }).port, 9001);
  assert.equal(loadConfig(undefined, { REMUDA_PORT: '9002' }).port, 9002, 'the previous name keeps working');
  assert.equal(loadConfig(undefined, { TROPILLA_PORT: '9001', REMUDA_PORT: '9002' }).port, 9001, 'the new name wins over the deprecated one');
  assert.equal(loadConfig(undefined, { AGENT_HUB_PORT: '9003', TROPILLA_PORT: '9001', REMUDA_PORT: '9002' }).port, 9003, 'the oldest name still wins, so running deployments do not change');
  assert.equal(loadConfig(undefined, { REMUDA_HOST: '0.0.0.0' }).host, '0.0.0.0');
});

test('every REMUDA_* variable the hub reads is named in a warning with its new name, never with its value', () => {
  const src = readFileSync(new URL('../src/core/config.ts', import.meta.url), 'utf8');
  const read = new Set([...src.matchAll(/envVar\(env, '([A-Z_]+)'/g)].map((m) => m[1]!));
  assert.deepEqual([...ALIASED_ENV_NAMES].sort(), [...read, 'MANAGER_KEY'].sort(), 'the list matches what is read');
  assert.deepEqual(deprecatedEnvWarnings({ TROPILLA_PORT: '9001', AGENT_HUB_HOST: 'x', REMUDA_OF_ANOTHER_PROJECT: 'x', REMUDA_HOST: '' }), []);
  assert.deepEqual(deprecatedEnvWarnings({ REMUDA_PORT: '9002' }), ['REMUDA_PORT is deprecated and stops working in a later release: rename it to TROPILLA_PORT']);
  const key = deprecatedEnvWarnings({ REMUDA_MANAGER_KEY: 'the-value' });
  assert.match(key[0]!, /^REMUDA_MANAGER_KEY .* rename it to TROPILLA_MANAGER_KEY \(also in config\.json/);
  assert.ok(!key[0]!.includes('the-value'));
});

test('the hub prints the warning when it starts', async () => {
  const { REMUDA_TOKEN: _, ...env } = process.env;
  const p = spawn(process.execPath, [fileURLToPath(new URL('../src/server/index.ts', import.meta.url))], { env: { ...env, REMUDA_PORT: '0', TROPILLA_HOST: '127.0.0.1', TROPILLA_DATA_DIR: ':memory:', TROPILLA_UPDATE_CHECK: 'off' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let err = ''; p.stderr.on('data', (d) => { err += d; });
  try {
    await new Promise<void>((ok, no) => { p.stdout.on('data', (d) => { if (/listening on/.test(String(d))) ok(); }); p.on('exit', () => no(new Error(`the hub stopped: ${err}`))); });
    assert.match(err, /\[tropilla\] REMUDA_PORT is deprecated .* TROPILLA_PORT/);
  } finally { p.kill(); }
});

test('the management key: TROPILLA_MANAGER_KEY is the default, REMUDA_MANAGER_KEY keeps working', () => {
  assert.deepEqual([DEFAULT_KEY_ENV, DEPRECATED_KEY_ENV], ['TROPILLA_MANAGER_KEY', 'REMUDA_MANAGER_KEY']);
  assert.equal(managerKey('TROPILLA_MANAGER_KEY', { TROPILLA_MANAGER_KEY: 'new' }), 'new');
  assert.equal(managerKey('TROPILLA_MANAGER_KEY', { REMUDA_MANAGER_KEY: 'old' }), 'old', 'the default name falls back to the deprecated variable');
  assert.equal(managerKey('TROPILLA_MANAGER_KEY', { TROPILLA_MANAGER_KEY: 'new', REMUDA_MANAGER_KEY: 'old' }), 'new');
  assert.equal(managerKey('REMUDA_MANAGER_KEY', { REMUDA_MANAGER_KEY: 'old' }), 'old', 'a saved setting that names the old variable still works');
  assert.equal(managerKey(undefined, { REMUDA_MANAGER_KEY: 'old' }), 'old', 'nothing named: the defaults are tried');
  assert.equal(managerKey('MY_OWN_KEY', { REMUDA_MANAGER_KEY: 'old' }), undefined, 'a differently named variable never borrows another key');
  assert.equal(managerKey('TROPILLA_MANAGER_KEY', {}), undefined);
  assert.equal(managerKey('REMUDA_MANAGER_KEY', { TROPILLA_MANAGER_KEY: 'new' }), 'new', 'a saved old name reads the renamed variable');
  assert.equal(managerKey('REMUDA_MANAGER_KEY', { REMUDA_MANAGER_KEY: 'old', TROPILLA_MANAGER_KEY: 'new' }), 'old', 'while the old variable is set, a hub that names it does not change');
  assert.equal(managerKey('TROPILLA_MANAGER_KEY', { TROPILLA_MANAGER_KEY: '', REMUDA_MANAGER_KEY: 'old' }), 'old', 'an empty variable is not a key');
  assert.equal(managerKey('REMUDA_MANAGER_KEY', { REMUDA_MANAGER_KEY: '', TROPILLA_MANAGER_KEY: 'new' }), 'new');
});

test('a hub whose database names REMUDA_MANAGER_KEY keeps its Wrangler before and after the variable is renamed', async () => {
  const seen: (string | undefined)[] = [];
  const llm = createServer((req, res) => { seen.push(req.headers.authorization); req.resume(); res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ model: 'm', choices: [{ message: { content: 'ok' } }] })); });
  await new Promise<void>((r) => llm.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${(llm.address() as { port: number }).port}/v1`;
  const names = ['REMUDA_MANAGER_KEY', 'TROPILLA_MANAGER_KEY'] as const, saved = names.map((n) => process.env[n]);
  try {
    for (const set of names) {
      for (const n of names) delete process.env[n];
      process.env[set] = `value-of-${set}`;
      const store = new Store(':memory:');
      store.setSetting('manager', JSON.stringify({ enabled: true, baseUrl, model: 'm', apiKeyEnv: 'REMUDA_MANAGER_KEY' }));
      const { server } = await createHub({ host: '127.0.0.1', port: 0, dataDir: ':memory:', allowedHosts: [], updateCheck: false, agents: [] }, { store });
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      try {
        const { manager } = (await (await fetch(`${base}/api/settings`)).json()) as { manager: { keySet: boolean; apiKeyEnv: string } };
        assert.deepEqual([manager.keySet, manager.apiKeyEnv], [true, set], 'the page names the variable that is really read');
        const t = await fetch(`${base}/api/manage/test`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
        assert.equal(t.status, 200);
        assert.equal(seen.at(-1), `Bearer value-of-${set}`);
      } finally { server.closeAllConnections(); server.close(); }
    }
  } finally {
    names.forEach((n, i) => { if (saved[i] === undefined) delete process.env[n]; else process.env[n] = saved[i]; });
    llm.closeAllConnections(); llm.close();
  }
});

test('a request to the management LLM carries the key from the deprecated variable, and the settings view reports it as set', async () => {
  const seen: (string | undefined)[] = [];
  const llm = createServer((req, res) => { seen.push(req.headers.authorization); req.resume(); res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ model: 'm', choices: [{ message: { content: 'ok' } }] })); });
  await new Promise<void>((r) => llm.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${(llm.address() as { port: number }).port}/v1`;
  const saved = process.env.REMUDA_MANAGER_KEY;
  process.env.REMUDA_MANAGER_KEY = 'deprecated-key-value';
  try {
    await makeManager({ enabled: true, baseUrl, model: 'm', apiKeyEnv: 'TROPILLA_MANAGER_KEY' }, { REMUDA_MANAGER_KEY: 'deprecated-key-value' })!.ping();
    assert.equal(seen[0], 'Bearer deprecated-key-value');

    const store = new Store(':memory:');
    store.setSetting('manager', JSON.stringify({ enabled: true, baseUrl, model: 'm', apiKeyEnv: 'TROPILLA_MANAGER_KEY' }));
    const { server } = await createHub({ host: '127.0.0.1', port: 0, dataDir: ':memory:', allowedHosts: [], agents: [] }, { store });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    try {
      const j = (await (await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/api/settings`)).json()) as { manager: { keySet: boolean; ready: boolean } };
      assert.equal(j.manager.keySet, true);
      assert.ok(!JSON.stringify(j).includes('deprecated-key-value'), 'the key never leaves the hub');
    } finally { server.closeAllConnections(); server.close(); }
  } finally {
    if (saved === undefined) delete process.env.REMUDA_MANAGER_KEY; else process.env.REMUDA_MANAGER_KEY = saved;
    llm.closeAllConnections(); llm.close();
  }
});

test('the interface accent is teal, with readable text on it in light and dark', () => {
  const light = html.match(/:root \{[^}]*--bg:(#\w+);[^}]*--acc:(#\w+); --acc-fg:(#\w+);[^}]*--card:(#\w+);/)!;
  const dark = html.match(/prefers-color-scheme: dark\) \{ :root \{[^}]*--bg:(#\w+);[^}]*--acc:(#\w+); --acc-fg:(#\w+);[^}]*--card:(#\w+);/)!;
  assert.ok(light && dark, 'both token sets found');
  const full = (h: string) => (h.length === 4 ? `#${h[1]}${h[1]}${h[2]}${h[2]}${h[3]}${h[3]}` : h);
  const lum = (h0: string) => { const h = full(h0); const c = [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)); return 0.2126 * c[0]! + 0.7152 * c[1]! + 0.0722 * c[2]!; };
  const ratio = (a: string, b: string) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x! + 0.05) / (y! + 0.05); };
  for (const [name, [, bg, acc, accFg, card]] of [['light', light], ['dark', dark]] as const) {
    assert.ok(ratio(accFg!, acc!) >= 4.5, `${name}: text on a teal button`);
    assert.ok(ratio(acc!, bg!) >= 4.5, `${name}: teal links on the page`);
    assert.ok(ratio(acc!, card!) >= 4.5, `${name}: teal on a card`);
  }
  assert.equal(light[2], '#0f6b69');
  assert.equal(dark[2], '#5ecfc4');
  assert.match(html, /name="theme-color" content="#0f6b69"/);
  assert.ok(!/#2563eb|#6ea0ff/i.test(html), 'the old blue is gone');
});

test('the README, the name section and the artwork notes agree on the new name', () => {
  assert.match(readme, /^<p align="center">[\s\S]*alt="Tropilla: lightweight agent management"/);
  assert.match(readme, /^# Tropilla$/m);
  assert.match(readme, /<strong>One chat for all your AI agents, with live progress\.<\/strong>/);
  assert.match(readme, /## Name\n\n\*\*Tropilla\*\* is the troop of horses that travels together behind a lead mare wearing a bell, the \*madrina\*/);
  assert.match(readme, /may be regenerated later/);
  assert.match(readFileSync(new URL('../docs/ROADMAP.md', import.meta.url), 'utf8'), /## Name\n\n\*\*Tropilla\*\* \(decided 2026-11-10\)/);
  assert.ok(existsSync(new URL('../docs/assets/tropilla-logo-original.jpg', import.meta.url)));
  assert.ok(!existsSync(new URL('../docs/assets/remuda-logo-original.jpg', import.meta.url)), 'the old artwork is gone');
  assert.match(readFileSync(new URL('../docs/assets/README.md', import.meta.url), 'utf8'), /tools\/make-logo\.py docs\/assets\/tropilla-logo-original\.jpg/);
  assert.match(readFileSync(new URL('../Dockerfile', import.meta.url), 'utf8'), /org\.opencontainers\.image\.title="tropilla"/);
  assert.equal(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).name, 'tropilla');
});
