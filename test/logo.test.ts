// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import { createHub } from '../src/server/index.ts';
import { Store } from '../src/server/store.ts';
import type { HubConfig } from '../src/core/config.ts';
import { startMockAgent } from './mock-agent.ts';
import { test } from './harness.ts';

const ROOT = new URL('../', import.meta.url);
const html = readFileSync(new URL('web/index.html', ROOT), 'utf8');
const readme = readFileSync(new URL('README.md', ROOT), 'utf8');
const between = (from: string, to: string) => html.slice(html.indexOf(from), html.indexOf(to, html.indexOf(from)));
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const dims = (name: string) => { const b = readFileSync(new URL(`web/assets/${name}`, ROOT)); return { sig: b.subarray(0, 8), w: b.readUInt32BE(16), h: b.readUInt32BE(20) }; };

async function setup() {
  const mock = await startMockAgent();
  const cfg: HubConfig = { host: '127.0.0.1', port: 0, dataDir: ':memory:', allowedHosts: [], agents: [{ id: 'mock', type: 'openai-compat', options: { baseUrl: mock.baseUrl } }] };
  const { server } = await createHub(cfg, { store: new Store(':memory:') });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return { base, close: () => { server.closeAllConnections(); server.close(); mock.server.closeAllConnections(); mock.server.close(); } };
}

test('every logo asset is a small PNG of the expected size', () => {
  const sizes: Record<string, [number, number] | undefined> = { 'favicon-16.png': [16, 16], 'favicon-32.png': [32, 32], 'favicon-48.png': [48, 48], 'favicon-192.png': [192, 192], 'favicon-light-16.png': [16, 16], 'favicon-light-32.png': [32, 32], 'favicon-light-48.png': [48, 48], 'apple-touch-icon.png': [180, 180] };
  for (const name of ['logo-on-light.png', 'logo-on-dark.png', 'mark-on-light.png', 'mark-on-dark.png', ...Object.keys(sizes)]) {
    const d = dims(name);
    assert.ok(d.sig.equals(PNG), `${name} is a PNG`);
    assert.ok(statSync(new URL(`web/assets/${name}`, ROOT)).size < 60 * 1024, `${name} is under 60 KB`);
    const want = sizes[name];
    if (want) assert.deepEqual([d.w, d.h], want, `${name} dimensions`);
  }
  const ico = readFileSync(new URL('web/assets/favicon.ico', ROOT));
  assert.deepEqual([...ico.subarray(0, 4)], [0, 0, 1, 0], 'favicon.ico is an ICO file');
  assert.equal(ico.readUInt16LE(4), 3, 'holding 16, 32 and 48 px images');
  const logo = dims('logo-on-light.png'), mark = dims('mark-on-light.png');
  assert.ok(mark.w > mark.h && logo.h > mark.h, 'the mark is the horses only, so it is shorter than the full logo with its wordmark');
  assert.deepEqual([dims('logo-on-dark.png').w, dims('logo-on-dark.png').h], [logo.w, logo.h], 'both theme variants share one size');
});

test('web/assets is served without a token, only for flat allow-listed names', async () => {
  const { base, close } = await setup();
  const r = await fetch(`${base}/assets/mark-on-light.png`);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('content-type'), 'image/png');
  assert.equal(r.headers.get('cache-control'), 'no-cache', 'revalidated, so a release shows its new icon at once');
  assert.match(r.headers.get('etag') ?? '', /^"[0-9a-f]{20}"$/);
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  const body = Buffer.from(await r.arrayBuffer());
  assert.ok(body.subarray(0, 8).equals(PNG));
  assert.equal(Number(r.headers.get('content-length')), body.length);
  const ico = await fetch(`${base}/assets/favicon.ico`);
  assert.equal(ico.status, 200);
  assert.equal(ico.headers.get('content-type'), 'image/x-icon');

  const again = await fetch(`${base}/assets/mark-on-light.png`, { headers: { 'if-none-match': r.headers.get('etag')! } });
  assert.equal(again.status, 304, 'an unchanged file costs one small request');
  assert.equal((await again.arrayBuffer()).byteLength, 0);
  assert.equal((await fetch(`${base}/assets/mark-on-light.png`, { headers: { 'if-none-match': '"stale"' } })).status, 200, 'a changed file is sent in full');
  for (const f of ['/favicon.ico', '/favicon.svg']) {
    const x = await fetch(base + f);
    assert.equal(x.status, 200); assert.equal(x.headers.get('cache-control'), 'no-cache'); assert.ok(x.headers.get('etag'), `${f} has an ETag`);
  }
  const head = await fetch(`${base}/assets/mark-on-light.png`, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal((await head.arrayBuffer()).byteLength, 0);

  for (const bad of ['/assets/nope.png', '/assets/logo.txt', '/assets/Logo-on-light.png', '/assets/../package.json', '/assets/%2e%2e%2fpackage.json', '/assets/..%2fpackage.json', '/assets/sub/mark-on-light.png', '/assets/.hidden.png', '/assets/', '/assets']) {
    const x = await fetch(base + bad);
    assert.notEqual(x.status, 200, `${bad} is not served`);
    assert.ok(!(await x.text()).includes('"name": "tropilla"'), `${bad} leaks nothing`);
  }
  assert.notEqual((await fetch(`${base}/assets/mark-on-light.png`, { method: 'POST' })).status, 200, 'GET and HEAD only');
  close();
});

test('the page has the favicon links, the mark in the sidebar header and the wordmark on the landing and sign-in screens', () => {
  assert.match(html, /<link rel="icon" href="\/favicon\.ico" sizes="16x16 32x32 48x48">/);
  for (const n of [16, 32]) {
    assert.match(html, new RegExp(`<link rel="icon" type="image/png" sizes="${n}x${n}" href="/assets/favicon-${n}\\.png">`));
    assert.match(html, new RegExp(`<link rel="icon" type="image/png" sizes="${n}x${n}" media="\\(prefers-color-scheme: dark\\)" href="/assets/favicon-light-${n}\\.png">`), 'a light square for dark tabs');
  }
  assert.match(html, /<link rel="icon" type="image\/png" sizes="192x192" href="\/assets\/favicon-192\.png">/);
  assert.match(html, /<link rel="apple-touch-icon" href="\/assets\/apple-touch-icon\.png">/);
  const brand = between('<a class="brand"', '</a>');
  assert.match(brand, /<source media="\(prefers-color-scheme: dark\)" srcset="\/assets\/mark-on-dark\.png">/);
  assert.match(brand, /<img class="brandmark" src="\/assets\/mark-on-light\.png"/);
  assert.match(brand, /<span class="bn"><span data-product>Tropilla<\/span><small data-tagline>Lightweight agent management<\/small><\/span>/, 'the name and tagline stay next to the mark');
  assert.match(html, /function logoPic\(\)[\s\S]*prefers-color-scheme: dark[\s\S]*logo-on-dark\.png[\s\S]*logo-on-light\.png[\s\S]*Tropilla: lightweight agent management/);
  assert.match(html, /hero\.append\(logoPic\(\), el\('h1'/, 'the landing state shows the wordmark');
  const login = between('<div id="login">', '</form>');
  assert.match(login, /srcset="\/assets\/logo-on-dark\.png"[\s\S]*src="\/assets\/logo-on-light\.png" alt="Tropilla: lightweight agent management"/);
  assert.ok(!html.includes('class="logo"'), 'the placeholder R badge is gone');
});

test('the README opens with the centred wordmark, switching with the colour scheme', () => {
  const top = readme.slice(0, readme.indexOf('# Tropilla'));
  assert.match(top, /<p align="center">/);
  assert.match(top, /<source media="\(prefers-color-scheme: dark\)" srcset="web\/assets\/logo-on-dark\.png">/);
  assert.match(top, /<img src="web\/assets\/logo-on-light\.png" alt="Tropilla: lightweight agent management"/);
});

test('favicon.svg embeds the same art as favicon-192.png', () => {
  const svg = readFileSync(new URL('web/favicon.svg', ROOT), 'utf8');
  const png = readFileSync(new URL('web/assets/favicon-192.png', ROOT)).toString('base64');
  assert.ok(svg.includes(png), 'the svg wraps the current 192 px icon');
});
