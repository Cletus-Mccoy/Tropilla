// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkValue, describeFields, missingRequired, otherOptions, secretNames } from '../src/core/agent-settings.ts';
import { validateManifest, type ConfigSchema } from '../src/core/connector-api.ts';
import type { HubConfig } from '../src/core/config.ts';
import { builtinConnectors } from '../src/connectors/index.ts';
import { BUILTIN_SCHEMAS } from '../src/connectors/schemas.ts';
import { createHub } from '../src/server/index.ts';
import { Store } from '../src/server/store.ts';
import { test, until } from './harness.ts';

const schema: ConfigSchema = {
  type: 'object', required: ['baseUrl', 'apiKey'],
  properties: {
    baseUrl: { type: 'string', 'x-label': 'Base URL', 'x-help': 'where' },
    mode: { type: 'string', enum: ['fast', 'deep'], default: 'fast' },
    retries: { type: 'number', default: 2 },
    verbose: { type: 'boolean' },
    tags: { type: 'array' },
    apiKey: { type: 'string', 'x-secret': true, 'x-label': 'API key', 'x-scope': 'user' },
  },
};
const none = { set: false, source: 'none' as const, hint: null };

test('every built-in schema is a valid connector schema, its secrets have no default, and each option the connectors read is listed', () => {
  assert.deepEqual(Object.keys(BUILTIN_SCHEMAS).sort(), Object.keys(builtinConnectors).sort(), 'a schema per built-in');
  for (const [id, config] of Object.entries(BUILTIN_SCHEMAS)) {
    const v = validateManifest({ id: `t-${id}`.replace(/[^a-z0-9-]/g, '-'), name: id, version: '1.0.0', apiVersion: 1, entry: './x.mjs', capabilities: ['stream'], config });
    assert.ok(v.ok, `${id}: ${(v as { error?: string }).error}`);
  }
  assert.deepEqual(secretNames(BUILTIN_SCHEMAS['agent-zero']).sort(), ['password', 'username']);
  assert.deepEqual(secretNames(BUILTIN_SCHEMAS.openclaw).sort(), ['apiKey', 'password', 'token']);
  assert.deepEqual(secretNames(BUILTIN_SCHEMAS.demo), []);
  const listed = (id: string) => Object.keys(BUILTIN_SCHEMAS[id]!.properties);
  assert.ok(['baseUrl', 'model', 'apiKey', 'streamUsage'].every((k) => listed('openai-compat').includes(k)));
  assert.ok(['url', 'token', 'agentId', 'sessionPrefix', 'finalGraceMs', 'device', 'clientId', 'clientMode'].every((k) => listed('openclaw').includes(k)));
  assert.ok(['session', 'pageSize'].every((k) => listed('hermes').includes(k)));
});

test('the form shows where each value comes from, never a credential, and an address without its credentials', () => {
  const f = describeFields(schema, { baseUrl: 'http://user:pw@host:1/v1?token=zzz', retries: 5, apiKeyEnv: 'K' }, { mode: 'deep' }, () => ({ set: true, source: 'env', hint: null, envName: 'K' }));
  const by = Object.fromEntries(f.map((x) => [x.name, x]));
  assert.deepEqual([by.mode!.secret, (by.mode as any).value, (by.mode as any).source], [false, 'deep', 'saved']);
  assert.deepEqual([(by.retries as any).value, (by.retries as any).source], [5, 'config']);
  assert.deepEqual([(by.verbose as any).value, (by.verbose as any).source], [null, 'none']);
  assert.equal((by.baseUrl as any).value, 'http://host:1/v1');
  assert.equal((by.baseUrl as any).maskedUrl, true);
  assert.ok(!JSON.stringify(f).includes('user:pw') && !JSON.stringify(f).includes('zzz'));
  assert.deepEqual([by.apiKey!.secret, (by.apiKey as any).set, (by.apiKey as any).envName, by.apiKey!.scope, by.apiKey!.required], [true, true, 'K', 'user', true]);
  assert.ok(!('value' in by.apiKey!), 'a credential has no value field at all');
  const d = describeFields(schema, {}, {}, () => none); assert.deepEqual([(d.find((x) => x.name === 'mode') as any).value, (d.find((x) => x.name === 'mode') as any).source], ['fast', 'default']);
  assert.deepEqual(otherOptions(schema, { baseUrl: 'x', apiKeyEnv: 'K', headers: {}, zed: 1 }), ['headers', 'zed']);
});

test('a saved value is checked by its field: type, enum, size, the outbound-address guard; a credential is refused; null resets', async () => {
  const f = schema.properties;
  assert.deepEqual(await checkValue('mode', f.mode!, 'deep'), { ok: true, value: 'deep' });
  assert.equal((await checkValue('mode', f.mode!, 'slow') as any).ok, false);
  assert.match((await checkValue('mode', f.mode!, 'slow') as any).error, /one of fast, deep/);
  assert.equal((await checkValue('retries', f.retries!, '3') as any).ok, false);
  assert.equal((await checkValue('retries', f.retries!, -1) as any).ok, false);
  assert.equal((await checkValue('retries', f.retries!, Number.NaN) as any).ok, false);
  assert.deepEqual(await checkValue('retries', f.retries!, 4), { ok: true, value: 4 });
  assert.equal((await checkValue('verbose', f.verbose!, 'yes') as any).ok, false);
  assert.deepEqual(await checkValue('tags', f.tags!, [' a ', '', 'b']), { ok: true, value: ['a', 'b'] });
  assert.equal((await checkValue('tags', f.tags!, [1]) as any).ok, false);
  assert.equal((await checkValue('baseUrl', f.baseUrl!, 'x'.repeat(2001)) as any).ok, false);
  assert.match((await checkValue('baseUrl', f.baseUrl!, 'http://169.254.169.254/latest') as any).error, /Base URL:/, 'the cloud metadata address is always refused');
  assert.equal((await checkValue('baseUrl', f.baseUrl!, 'ftp://example.com/') as any).ok, false);
  assert.match((await checkValue('apiKey', f.apiKey!, 'sk-secret-value') as any).error, /credential/);
  for (const k of Object.keys(f)) assert.deepEqual(await checkValue(k, f[k]!, null), { ok: true, value: null }, 'null is a reset');
});

test('required: a field with no value, no default and (for a credential) nothing set is reported by its label', () => {
  assert.deepEqual(missingRequired(schema, {}, () => false), ['Base URL', 'API key']);
  assert.deepEqual(missingRequired(schema, { baseUrl: 'http://x' }, () => true), []);
  assert.deepEqual(missingRequired(schema, { baseUrl: '' }, () => true), ['Base URL']);
  assert.deepEqual(missingRequired({ ...schema, required: ['mode'] }, {}, () => false), [], 'a default satisfies it');
});

// ---- the hub ----

async function backend(label: string) {
  const seen: { auth?: string; path?: string }[] = [];
  const server: Server = createServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    if (req.method !== 'POST') { res.writeHead(404); return res.end(); } // the hub's context-window lookup (GET, card 41) is not a run
    seen.push({ auth: req.headers.authorization, path: req.url });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: label } }] })}\n\ndata: [DONE]\n\n`);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { seen, baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`, close: () => { server.closeAllConnections(); server.close(); } };
}
async function startHub(store: Store, cfg: Partial<HubConfig>) {
  const { server } = await createHub({ host: '127.0.0.1', port: 0, dataDir: ':memory:', allowedHosts: [], agents: [], ...cfg }, { store });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const call = async (method: string, path: string, body?: unknown) => {
    const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, text: await r.clone().text(), json: (await r.json().catch(() => ({}))) as any };
  };
  /** Start a run and wait for it to end; the text the agent said, or the error. */
  const answer = async (agentId: string) => {
    const r = await call('POST', '/api/runs', { agentId, message: 'hi' });
    await until(() => store.events(r.json.threadId).some((e: { type: string }) => e.type === 'RUN_FINISHED' || e.type === 'RUN_ERROR'), 'the run to end');
    return store.events(r.json.threadId).map((e: any) => (e.type === 'TEXT_MESSAGE_CONTENT' ? e.delta : e.type === 'RUN_ERROR' ? `ERROR ${e.message}` : '')).join('');
  };
  return { call, answer, close: () => { server.closeAllConnections(); server.close(); } };
}

test('the settings of an agent: the form data, an edit that applies at once and survives a restart, a reset, and every refusal', async () => {
  const a = await backend('from-a'), b = await backend('from-b');
  const store = new Store(':memory:');
  const cfg: Partial<HubConfig> = { agents: [{ id: 'oa', type: 'openai-compat', options: { baseUrl: a.baseUrl, model: 'm', headers: { 'x-extra': 'v' } } }] };
  const before = JSON.stringify(cfg);
  let h = await startHub(store, cfg);
  try {
    const g = await h.call('GET', '/api/agents/oa/settings');
    assert.equal(g.status, 200); assert.equal(g.json.schema, true);
    const names = g.json.fields.map((f: any) => f.name); assert.deepEqual(names, ['baseUrl', 'model', 'chatModels', 'apiKey', 'streamUsage']);
    assert.deepEqual(g.json.other, ['headers'], 'an option the schema does not list is named, not shown');
    assert.ok(!g.text.includes('x-extra') && !g.text.includes('"v"'));
    assert.equal(g.json.fields.find((f: any) => f.name === 'baseUrl').source, 'config');
    assert.equal((await h.call('GET', '/api/agents/zzz/settings')).status, 404);

    // an edit: the connector is rebuilt now and talks to the new address
    const put = await h.call('PUT', '/api/agents/oa/settings', { options: { baseUrl: b.baseUrl, streamUsage: true } });
    assert.equal(put.status, 200, put.text);
    assert.equal(put.json.fields.find((f: any) => f.name === 'baseUrl').source, 'saved');
    assert.equal(put.json.fields.find((f: any) => f.name === 'streamUsage').value, true);
    const run = await h.call('POST', '/api/runs', { agentId: 'oa', message: 'hi' }); assert.equal(run.status, 202, run.text);
    await until(() => a.seen.length + b.seen.length > 0, 'the run to reach an address');
    assert.equal(b.seen.length, 1, 'the run went to the new address'); assert.equal(a.seen.length, 0);
    assert.equal(JSON.stringify(cfg), before, 'the config the hub was given is not touched');

    // the audit log names the fields, never a value
    const audit = (await h.call('GET', '/api/audit')).json.entries.find((e: any) => e.kind === 'agent_settings_changed');
    assert.equal(audit.detail, 'oa: baseUrl, streamUsage');
    assert.ok(!JSON.stringify(audit).includes(b.baseUrl));

    // a restart on the same database keeps the edit
    h.close(); h = await startHub(store, cfg);
    assert.equal((await h.call('GET', '/api/agents/oa/settings')).json.fields.find((f: any) => f.name === 'baseUrl').source, 'saved');

    // reset: the config file's value applies again
    const reset = await h.call('PUT', '/api/agents/oa/settings', { options: { baseUrl: null } });
    assert.equal(reset.json.fields.find((f: any) => f.name === 'baseUrl').source, 'config');
    assert.equal(store.getSetting('agentOptions') && JSON.parse(store.getSetting('agentOptions')!).oa.baseUrl, undefined);

    // refusals: nothing is saved by any of them
    const refuse = async (options: object, status: number, re: RegExp) => { const r = await h.call('PUT', '/api/agents/oa/settings', { options }); assert.equal(r.status, status, r.text); assert.match(r.json.error, re); };
    await refuse({ nope: 1 }, 400, /not a setting/);
    await refuse({ constructor: 'x' }, 400, /not a setting/);
    await refuse({ __proto__: 'x' } as object, 400, /at least one field|not a setting/);
    await refuse({ apiKey: 'sk-should-not-travel-here' }, 400, /credential/);
    await refuse({ model: 5 }, 400, /must be text/);
    await refuse({ streamUsage: 'yes' }, 400, /on or off/);
    await refuse({ baseUrl: 'http://169.254.169.254/' }, 400, /Base URL/);
    await refuse({ baseUrl: '' }, 400, /Base URL is required/);
    await refuse({}, 400, /at least one field/);
    assert.equal((await h.call('PUT', '/api/agents/oa/settings', { options: 'x' })).status, 400);
    assert.equal((await h.call('GET', '/api/agents/oa/settings')).json.fields.find((f: any) => f.name === 'baseUrl').source, 'config');
  } finally { h.close(); a.close(); b.close(); }
});

test('credentials of an agent: the schema decides which fields exist, a stored one is applied and never echoed, and a removal falls back', async () => {
  const a = await backend('x'), store = new Store(':memory:');
  const h = await startHub(store, { agents: [
    { id: 'oa', type: 'openai-compat', options: { baseUrl: a.baseUrl, model: 'm' } },
    { id: 'az', type: 'agent-zero', options: { baseUrl: 'http://127.0.0.1:1', usernameEnv: 'TROPILLA_TEST_AZ_USER', passwordEnv: 'TROPILLA_TEST_AZ_PASS' } },
    { id: 'dm', type: 'demo', options: {} },
  ] });
  // agent-zero needs its login at construction: without it that agent is in the error state and the hub still starts (card 28)
  try {
    const az0 = (await h.call('GET', '/api/agents')).json.find((x: any) => x.id === 'az');
    assert.equal(az0.state, 'error'); assert.ok(az0.error, 'the reason is shown');
    assert.equal((await h.call('GET', '/api/agents')).json.find((x: any) => x.id === 'dm').state, 'on', 'the other agents work');
  } finally { h.close(); }
  process.env.TROPILLA_TEST_AZ_USER = 'u-test-1234'; process.env.TROPILLA_TEST_AZ_PASS = 'p-test-5678';
  const h2 = await startHub(store, { agents: [
    { id: 'oa', type: 'openai-compat', options: { baseUrl: a.baseUrl, model: 'm' } },
    { id: 'az', type: 'agent-zero', options: { baseUrl: 'http://127.0.0.1:1', usernameEnv: 'TROPILLA_TEST_AZ_USER', passwordEnv: 'TROPILLA_TEST_AZ_PASS' } },
    { id: 'dm', type: 'demo', options: {} },
  ] });
  try {
    const fields = async (id: string) => (await h2.call('GET', `/api/agents/${id}/secrets`)).json.fields.map((f: any) => f.field);
    assert.deepEqual(await fields('oa'), ['apiKey']); assert.deepEqual(await fields('az'), ['username', 'password']); assert.deepEqual(await fields('dm'), []);
    assert.equal((await h2.call('PUT', '/api/agents/oa/secrets/token', { value: 'x' })).status, 404, 'a field the schema does not list is refused');
    const az = (await h2.call('GET', '/api/agents/az/settings')).json.fields.find((f: any) => f.name === 'password');
    assert.deepEqual([az.set, az.source, az.envName], [true, 'env', 'TROPILLA_TEST_AZ_PASS']);
    assert.ok(!JSON.stringify(az).includes('p-test-5678'));

    const KEY = 'schema-key-9876543210';
    assert.equal((await h2.call('PUT', '/api/agents/oa/secrets/apiKey', { value: KEY })).status, 200);
    const form = await h2.call('GET', '/api/agents/oa/settings');
    assert.ok(!form.text.includes(KEY), 'the form never carries the value');
    const key = form.json.fields.find((f: any) => f.name === 'apiKey'); assert.deepEqual([key.set, key.source, key.hint], [true, 'stored', '…3210']);
    let asked = a.seen.length;
    await h2.call('POST', '/api/runs', { agentId: 'oa', message: 'hi' }); await until(() => a.seen.length > asked, 'the run to reach the agent');
    assert.equal(a.seen.at(-1)!.auth, `Bearer ${KEY}`, 'the stored key is the one the connector sends');
    assert.equal((await h2.call('PUT', '/api/agents/oa/settings', { options: { model: 'm2' } })).status, 200);
    asked = a.seen.length;
    await h2.call('POST', '/api/runs', { agentId: 'oa', message: 'again' }); await until(() => a.seen.length > asked, 'the second run to reach the agent');
    assert.equal(a.seen.at(-1)!.auth, `Bearer ${KEY}`, 'a settings save keeps the stored key');
    assert.equal((await h2.call('DELETE', '/api/agents/oa/secrets/apiKey')).json.set, false);
    const audit = (await h2.call('GET', '/api/audit')).text; assert.ok(!audit.includes(KEY));
  } finally { h2.close(); a.close(); delete process.env.TROPILLA_TEST_AZ_USER; delete process.env.TROPILLA_TEST_AZ_PASS; }
});

test('an out-of-tree connector gets the same form from its manifest, with its own credential field; one that refuses new options leaves everything as it was', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tropilla-form-')); mkdirSync(join(dir, 'echo'));
  const manifest = { id: 'echo', name: 'Echo', version: '1.0.0', apiVersion: 1, entry: './index.mjs', capabilities: ['stream', 'history-hub'], config: { type: 'object', required: ['mode'], properties: { mode: { type: 'string', 'x-label': 'Mode', default: 'fast' }, accessKey: { type: 'string', 'x-secret': true, 'x-label': 'Access key' } } } };
  writeFileSync(join(dir, 'echo', 'connector.json'), JSON.stringify(manifest));
  writeFileSync(join(dir, 'echo', 'index.mjs'), `export default { create(ctx) {
    if (ctx.options.mode === 'bad') throw new Error('mode bad is not supported');
    return { async *run() { const k = await ctx.secret('accessKey'); yield { type: 'TEXT_MESSAGE_START', messageId: 'm', role: 'assistant' }; yield { type: 'TEXT_MESSAGE_CONTENT', messageId: 'm', delta: 'mode=' + ctx.options.mode + ' key=' + (k ? k.length : 'none') }; yield { type: 'TEXT_MESSAGE_END', messageId: 'm' }; } }; } };`);
  const store = new Store(':memory:');
  const h = await startHub(store, { connectorsDir: dir, agents: [{ id: 'e', type: 'echo', options: {} }] });
  try {
    const g = (await h.call('GET', '/api/agents/e/settings')).json;
    assert.deepEqual(g.fields.map((f: any) => [f.name, f.secret]), [['mode', false], ['accessKey', true]]);
    assert.equal((await h.call('PUT', '/api/agents/e/secrets/accessKey', { value: 'abcdef123456' })).status, 200);
    assert.equal((await h.call('PUT', '/api/agents/e/secrets/apiKey', { value: 'x' })).status, 404);
    assert.match(await h.answer('e'), /mode=fast key=12/);
    assert.equal((await h.call('PUT', '/api/agents/e/settings', { options: { mode: 'deep' } })).status, 200);
    assert.match(await h.answer('e'), /mode=deep key=12/);
    // the connector refuses the new options: a 400 with its reason, the overlay is rolled back, the old connector keeps running
    const bad = await h.call('PUT', '/api/agents/e/settings', { options: { mode: 'bad' } });
    assert.equal(bad.status, 400); assert.match(bad.json.error, /mode bad is not supported/);
    assert.equal(JSON.parse(store.getSetting('agentOptions')!).e.mode, 'deep');
    assert.match(await h.answer('e'), /mode=deep key=12/);
    const t = (await h.call('GET', '/api/connector-types')).json.types.find((x: any) => x.id === 'echo');
    assert.deepEqual(t.config.properties.accessKey, { type: 'string', 'x-secret': true, 'x-label': 'Access key' }, 'the types list carries the schema');
    assert.ok((await h.call('GET', '/api/connector-types')).json.types.find((x: any) => x.id === 'hermes').config.properties.apiKey['x-secret']);
  } finally { h.close(); }
});
