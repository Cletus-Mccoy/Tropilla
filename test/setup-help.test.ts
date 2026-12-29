// SPDX-License-Identifier: Apache-2.0
// Card 13: "How to set this up" per connector. The texts name settings and show config.json examples; both are checked against the schemas.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { builtinConnectors } from '../src/connectors/index.ts';
import { BUILTIN_SCHEMAS } from '../src/connectors/schemas.ts';
import { builtinSetup } from '../src/connectors/setup.ts';
import type { HubConfig } from '../src/core/config.ts';
import { checkOptions } from '../src/core/connector-api.ts';
import { createHub } from '../src/server/index.ts';
import { Store } from '../src/server/store.ts';
import { test } from './harness.ts';

async function hub(cfg: Partial<HubConfig>) {
  const { server } = await createHub({ host: '127.0.0.1', port: 0, dataDir: ':memory:', allowedHosts: [], updateCheck: false, agents: [], ...cfg }, { store: new Store(':memory:') });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const call = async (method: string, path: string, body?: unknown) => { const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }); return { status: r.status, j: (await r.json().catch(() => ({}))) as any }; };
  return { call, close: () => { server.closeAllConnections(); server.close(); } };
}

test('every built-in connector has a setup text, and docs/AGENT-SETUP.md links to each', () => {
  const doc = readFileSync(new URL('../docs/AGENT-SETUP.md', import.meta.url), 'utf8');
  for (const type of Object.keys(builtinConnectors)) {
    assert.ok(builtinSetup(type), type);
    if (type !== 'demo') assert.ok(doc.includes(`(../src/connectors/setup/${type}.md)`), `${type} is linked`);
  }
  assert.deepEqual(readdirSync(new URL('../src/connectors/setup/', import.meta.url)).sort(), [...Object.keys(builtinConnectors), 'hub'].map((t) => `${t}.md`).sort(), 'no text without a connector');
  for (const bad of ['hub', '../schemas', 'nope', 'constructor']) assert.equal(builtinSetup(bad), undefined, bad);
});

test('the settings a text names exist under that label, its example is a valid agent, and required settings are mentioned', () => {
  for (const [type, schema] of Object.entries(BUILTIN_SCHEMAS)) {
    const text = builtinSetup(type)!, named = new Set<string>();
    for (const [, label, key] of text.matchAll(/(?:\*\*|"|Turn on ")([^*"]+)(?:\*\*|"\*\*) \(`([A-Za-z]+)`\)/g)) {
      if (!schema.properties[key!]) { assert.fail(`${type}: \`${key}\` is not a setting`); }
      assert.equal(label, schema.properties[key!]!['x-label'], `${type}: the label of ${key}`); named.add(key!);
    }
    for (const r of schema.required ?? []) assert.ok(named.has(r), `${type}: the required setting ${r} is explained`);
    const code = /```json\n([\s\S]*?)```/.exec(text)?.[1];
    if (type === 'demo') continue;
    const agent = JSON.parse(code!) as { type: string; options: Record<string, unknown> };
    assert.equal(agent.type, type);
    assert.deepEqual(checkOptions({ config: schema }, agent.options), []);
    for (const k of Object.keys(agent.options)) assert.ok(schema.properties[k] ?? schema.properties[k.replace(/Env$/, '')], `${type}: ${k}`);
  }
});

test('the texts stay within what the page can draw: https links only, no list item or paragraph over more than one line', () => {
  for (const f of readdirSync(new URL('../src/connectors/setup/', import.meta.url))) {
    const text = readFileSync(new URL(`../src/connectors/setup/${f}`, import.meta.url), 'utf8').replace(/```[\s\S]*?```/g, '\n');
    for (const [, url] of text.matchAll(/\]\(([^)]+)\)/g)) assert.match(url!, /^https:\/\//, f);
    const lines = text.split('\n');
    lines.forEach((l, i) => { if (l.trim() && !/^(#{1,3} |- |\d+\. )/.test(l)) assert.ok(!(lines[i - 1] ?? '').trim(), `${f}: line ${i + 1} continues the one before`); });
  }
});

test('the API serves a built-in text with the hub notes and a plugin its own SETUP.md; a type without one says so', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tropilla-setup-'));
  const plugin = (id: string, setup?: string) => { mkdirSync(join(dir, id)); writeFileSync(join(dir, id, 'connector.json'), JSON.stringify({ id, name: `The ${id}`, version: '1.0.0', apiVersion: 1, entry: './index.mjs', capabilities: ['stream'] })); writeFileSync(join(dir, id, 'index.mjs'), 'export default { create() { return { async *run() {} }; } }'); if (setup) writeFileSync(join(dir, id, 'SETUP.md'), setup); };
  plugin('with-help', '1. Turn it on.'); plugin('without-help');
  const h = await hub({ connectorsDir: dir });
  try {
    const types = (await h.call('GET', '/api/connector-types')).j.types, has = (id: string) => types.find((t: any) => t.id === id).setup;
    assert.deepEqual([has('hermes'), has('demo'), has('with-help'), has('without-help')], [true, true, true, undefined]);
    const hermes = (await h.call('GET', '/api/connector-types/hermes/setup')).j;
    assert.match(hermes.markdown, /API_SERVER_ENABLED[\s\S]*### If saving or Check fails/);
    assert.doesNotMatch((await h.call('GET', '/api/connector-types/demo/setup')).j.markdown, /Check fails/, 'the demo agent has no address');
    assert.deepEqual((await h.call('GET', '/api/connector-types/with-help/setup')).j, { id: 'with-help', name: 'The with-help', markdown: '1. Turn it on.' });
    for (const id of ['without-help', 'nope', 'hub', 'constructor']) assert.equal((await h.call('GET', `/api/connector-types/${id}/setup`)).status, 404, id);
  } finally { h.close(); }
});

test('Check tests the address saved on the page, also for an agent that was added there', async () => {
  const agent = createServer((_q, res) => { res.writeHead(401); res.end(); });
  await new Promise<void>((r) => agent.listen(0, '127.0.0.1', r));
  const at = `127.0.0.1:${(agent.address() as { port: number }).port}`;
  const h = await hub({ agentsDeclared: false });
  try {
    for (const [type, options] of [['openai-compat', { baseUrl: `http://${at}/v1` }], ['openclaw', { url: `ws://${at}` }]] as const) {
      assert.equal((await h.call('POST', '/api/agents', { id: `new-${type}`, type })).status, 201);
      assert.equal((await h.call('GET', `/api/connectors/new-${type}/check`)).j.ok, false, 'no address yet');
      const put = await h.call('PUT', `/api/agents/new-${type}/settings`, { options }); assert.equal(put.status, 200, JSON.stringify(put.j));
      const c = (await h.call('GET', `/api/connectors/new-${type}/check`)).j;
      assert.deepEqual([c.ok, c.status], [true, 401], `${type}: ${c.error}`);
    }
  } finally { h.close(); agent.close(); }
});
