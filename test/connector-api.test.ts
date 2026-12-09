// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { CONNECTOR_API_VERSION, checkOptions, loadConnectorDir, moduleToFactory, publicOptions, redactor, validateManifest, type ConnectorManifest } from '../src/core/connector-api.ts';
import type { HubConfig } from '../src/core/config.ts';
import { createHub } from '../src/server/index.ts';
import { Store } from '../src/server/store.ts';

const good = (over: Record<string, unknown> = {}) => ({ id: 'echo', name: 'Echo', version: '1.0.0', apiVersion: 1, entry: './index.mjs', capabilities: ['stream', 'history-hub'], ...over });
const MODULE = `
export default { create(ctx) { return {
  async *run({ message, userId }) {
    const key = await ctx.secret('apiKey', userId);
    const n = Number((await ctx.state.get('n')) ?? 0) + 1; await ctx.state.set('n', String(n));
    ctx.log.info('using key ' + key);
    yield { type: 'TEXT_MESSAGE_START', messageId: 'm', role: 'assistant' };
    yield { type: 'TEXT_MESSAGE_CONTENT', messageId: 'm', delta: ctx.options.greeting + ' ' + message + ' key=' + (key ? key.length : 'none') + ' user=' + userId + ' n=' + n + ' optsKeys=' + Object.keys(ctx.options).sort().join(',') };
    yield { type: 'TEXT_MESSAGE_END', messageId: 'm' };
  } }; } };
`;
function connectorsDir(spec: Record<string, { manifest?: unknown; raw?: string; files?: Record<string, string> }>) {
  const dir = mkdtempSync(join(tmpdir(), 'tropilla-conn-'));
  for (const [name, c] of Object.entries(spec)) {
    mkdirSync(join(dir, name), { recursive: true });
    if (c.raw !== undefined) writeFileSync(join(dir, name, 'connector.json'), c.raw);
    else if (c.manifest !== undefined) writeFileSync(join(dir, name, 'connector.json'), JSON.stringify(c.manifest));
    for (const [f, body] of Object.entries(c.files ?? {})) writeFileSync(join(dir, name, f), body);
  }
  return dir;
}

test('manifest: a good one passes; each way to be wrong is refused with a reason', () => {
  assert.equal(validateManifest(good()).ok, true);
  const bad = (over: Record<string, unknown>, re: RegExp) => { const r = validateManifest(good(over)); assert.equal(r.ok, false); assert.match((r as { error: string }).error, re); };
  bad({ id: 'Bad Id' }, /id must be/);
  bad({ id: undefined }, /id must be/);
  bad({ name: '' }, /name must be/);
  bad({ version: 'one' }, /version must/);
  bad({ apiVersion: 2 }, /connector API 2, but this hub speaks connector API 1/);
  bad({ apiVersion: '1' }, /apiVersion must/);
  bad({ entry: '../x.js' }, /entry must be/);
  bad({ entry: '/etc/x.js' }, /entry must be/);
  bad({ entry: 'run.sh' }, /entry must be/);
  bad({ capabilities: ['stream', 'teleport'] }, /unknown capability "teleport"/);
  bad({ capabilities: ['stream', 'stream'] }, /listed twice/);
  bad({ capabilities: ['history-hub', 'history-agent'] }, /exclude each other/);
  bad({ capabilities: 'stream' }, /capabilities must be an array/);
  bad({ config: { type: 'object', properties: { a: { type: 'date' } } } }, /type must be one of/);
  bad({ config: { type: 'object', properties: { a: { type: 'string', 'x-secret': true, default: 'x' } } } }, /a secret has no default/);
  bad({ config: { type: 'object', properties: { a: { type: 'string' } }, required: ['b'] } }, /required must list/);
  assert.equal(validateManifest('x').ok, false);
  assert.equal(validateManifest([]).ok, false);
  assert.equal(CONNECTOR_API_VERSION, 1);
});

const schema = { type: 'object', properties: { greeting: { type: 'string', default: 'hi', 'x-label': 'Greeting' }, mode: { type: 'string', enum: ['a', 'b'] }, apiKey: { type: 'string', 'x-secret': true, 'x-scope': 'user' }, n: { type: 'number' } }, required: ['apiKey'] } as const;
const withSchema = () => (validateManifest(good({ config: schema })) as { manifest: ConnectorManifest }).manifest;

test('options are checked against the schema; a secret can be given as the field or as <field>Env', () => {
  const m = withSchema();
  assert.deepEqual(checkOptions(m, { apiKey: 'k' }), []);
  assert.deepEqual(checkOptions(m, { apiKeyEnv: 'SOME_VAR' }), []);
  assert.deepEqual(checkOptions(m, {}), ['option "apiKey" is required']);
  assert.deepEqual(checkOptions(m, { apiKey: 'k', mode: 'c', n: 'x' }), ['option "mode" must be one of a, b', 'option "n" must be a number']);
});

test('the connector sees defaults and non-secret options only: no secret field, no <field>Env', () => {
  assert.deepEqual(publicOptions(withSchema(), { apiKey: 'sk-1', apiKeyEnv: 'V', mode: 'a' }), { greeting: 'hi', mode: 'a' });
});

test('the redactor blanks every tracked secret, longest first, and ignores values too short to be safe', () => {
  const r = redactor(); r.track('sk-abcdef'); r.track('sk-abc'); r.track('ab');
  assert.equal(r.apply('x sk-abcdef y sk-abc z ab'), 'x *** y *** z ab');
});

test('the context: secret() resolves from the env or the option and is logged redacted; undeclared names are refused; state persists per agent', async () => {
  const m = withSchema(); const lines: string[] = [];
  let seen: any;
  const f = moduleToFactory(m, { create: (ctx) => { seen = ctx; return { async *run() {} }; } }, { dataDir: mkdtempSync(join(tmpdir(), 'tropilla-st-')), env: { MY_KEY: 'sk-from-env-123' } as NodeJS.ProcessEnv, sink: (_l, line) => lines.push(line) });
  f({ id: 'a1', type: 'echo', options: { apiKeyEnv: 'MY_KEY' } });
  assert.equal(await seen.secret('apiKey'), 'sk-from-env-123');
  await assert.rejects(() => seen.secret('greeting'), /not declared as a secret/);
  seen.log.info('token is sk-from-env-123 ok', { k: 'sk-from-env-123' });
  assert.ok(!lines.join('\n').includes('sk-from-env-123'), lines.join('\n'));
  assert.match(lines[0]!, /\[echo:a1\] token is \*\*\* ok \{"k":"\*\*\*"\}/);
  assert.equal(await seen.state.get('x'), undefined);
  await seen.state.set('x', '1'); assert.equal(await seen.state.get('x'), '1');
  assert.throws(() => f({ id: 'a2', type: 'echo', options: {} }), /agent a2 \(echo\): option "apiKey" is required/);
});

test('the loader loads good connectors and reports every broken one without failing the rest', async () => {
  const dir = connectorsDir({
    '01-good': { manifest: good(), files: { 'index.mjs': MODULE } },
    '02-badjson': { raw: '{ nope' },
    '03-wrongapi': { manifest: good({ id: 'old', apiVersion: 2 }), files: { 'index.mjs': MODULE } },
    '04-noentry': { manifest: good({ id: 'noentry', entry: './missing.mjs' }) },
    '05-throws': { manifest: good({ id: 'throws' }), files: { 'index.mjs': 'throw new Error("boom at import")' } },
    '06-nocreate': { manifest: good({ id: 'nocreate' }), files: { 'index.mjs': 'export const x = 1' } },
    '07-builtin': { manifest: good({ id: 'hermes' }), files: { 'index.mjs': MODULE } },
    '08-duplicate': { manifest: good(), files: { 'index.mjs': MODULE } },
    '09-helpers': { files: { 'shared.mjs': 'export {}' } }, // no connector.json: not a connector, not reported
  });
  const outside = mkdtempSync(join(tmpdir(), 'tropilla-out-')); writeFileSync(join(outside, 'evil.mjs'), MODULE);
  mkdirSync(join(dir, '10-escape')); writeFileSync(join(dir, '10-escape', 'connector.json'), JSON.stringify(good({ id: 'escape' }))); symlinkSync(join(outside, 'evil.mjs'), join(dir, '10-escape', 'index.mjs'));
  const r = await loadConnectorDir(dir, { dataDir: ':memory:', reserved: ['hermes', 'demo'] });
  assert.deepEqual(r.loaded.map((l) => l.manifest.id), ['echo']);
  assert.deepEqual(Object.keys(r.factories), ['echo']);
  const why = (name: string) => r.failures.find((f) => f.dir.endsWith(name))?.error ?? '';
  assert.match(why('02-badjson'), /not valid JSON/);
  assert.match(why('03-wrongapi'), /connector API 2/);
  assert.match(why('04-noentry'), /does not exist/);
  assert.match(why('05-throws'), /failed to load: boom at import/);
  assert.match(why('06-nocreate'), /must export `create/);
  assert.match(why('07-builtin'), /already taken/);
  assert.match(why('08-duplicate'), /already taken/);
  assert.match(why('10-escape'), /outside the connector directory/);
  assert.equal(r.failures.length, 8, JSON.stringify(r.failures.map((f) => f.dir)));
  assert.equal((await loadConnectorDir(join(dir, 'nope'), { dataDir: ':memory:', reserved: [] })).failures[0]!.error, 'the connectors directory does not exist');
});

test('a connector from a directory runs through the hub: options, secret, user, state, the types list and the failure notice', async () => {
  process.env.TROPILLA_CONN_TEST_KEY = 'sk-conn-test-1234';
  const dir = connectorsDir({
    echo: { manifest: good({ config: schema }), files: { 'index.mjs': MODULE } },
    broken: { raw: '{' },
  });
  const cfg = { host: '127.0.0.1', port: 0, dataDir: ':memory:', allowedHosts: [], connectorsDir: dir, agents: [{ id: 'e1', type: 'echo', options: { apiKeyEnv: 'TROPILLA_CONN_TEST_KEY', greeting: 'hello' } }] } as HubConfig;
  const { server, store } = await createHub(cfg, { store: new Store(':memory:') });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    const run = async () => { const r = await fetch(`${base}/api/runs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ agentId: 'e1', message: 'ping' }) }); const { threadId } = (await r.json()) as { threadId: string }; for (let i = 0; i < 50 && !store.events(threadId).some((e: { type: string }) => e.type === 'RUN_FINISHED'); i++) await new Promise((x) => setTimeout(x, 20)); return store.events(threadId); };
    const text = (evs: any[]) => evs.filter((e) => e.type === 'TEXT_MESSAGE_CONTENT').map((e) => e.delta).join('');
    assert.equal(text(await run()), 'hello ping key=17 user=owner n=1 optsKeys=greeting', 'defaults and options in, the secret only through ctx.secret, the hub user passed');
    assert.match(text(await run()), /n=2/, 'state persists between runs');
    const t = await (await fetch(`${base}/api/connector-types`)).json() as any;
    assert.equal(t.apiVersion, 1);
    assert.ok(t.types.some((x: any) => x.id === 'hermes' && x.builtin && x.capabilities.includes('readback')));
    assert.deepEqual(t.types.find((x: any) => x.id === 'echo'), { id: 'echo', name: 'Echo', version: '1.0.0', builtin: false, capabilities: ['stream', 'history-hub'], config: schema }, 'the manifest\'s schema comes with it, for the Settings form');
    assert.equal(t.failures.length, 1); assert.equal(t.failures[0].dir, 'broken'); assert.match(t.failures[0].error, /not valid JSON/);
    assert.ok(!JSON.stringify(t).includes(dir), 'the failure shows the folder name, not the path on disk');
    const a = (await (await fetch(`${base}/api/connectors`)).json() as any[])[0];
    assert.deepEqual([a.type, a.builtin, a.capabilities, a.label], ['echo', false, ['stream', 'history-hub'], 'Echo (1.0.0)']);
    assert.deepEqual(a.credentials, { apiKey: true });
    assert.ok(!JSON.stringify(a).includes('sk-conn-test'), 'no secret in the description');
  } finally { server.closeAllConnections(); server.close(); delete process.env.TROPILLA_CONN_TEST_KEY; }
});

test('an agent whose connector failed to load is in the error state naming the type; the hub still starts (card 28)', async () => {
  const dir = connectorsDir({ broken: { raw: '{' } });
  const mk = (type: string) => ({ host: '127.0.0.1', port: 0, dataDir: ':memory:', allowedHosts: [], connectorsDir: dir, agents: [{ id: 'a', type, options: {} }, { id: 'b', type: 'demo', options: {} }] }) as HubConfig;
  const { server } = await createHub(mk('echo'), { store: new Store(':memory:') });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  try {
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const agents = await (await fetch(`${base}/api/agents`)).json() as any[];
    const a = agents.find((x) => x.id === 'a'), b = agents.find((x) => x.id === 'b');
    assert.equal(a.state, 'error'); assert.match(a.error, /unknown connector type "echo"/);
    assert.equal(b.state, 'on', 'the other agent works');
    const r = await fetch(`${base}/api/runs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ agentId: 'a', message: 'hi' }) });
    assert.equal(r.status, 409); assert.equal((await r.json()).code, 'AGENT_UNAVAILABLE');
  } finally { server.closeAllConnections(); server.close(); }
});

import { builtinConnectors } from '../src/connectors/index.ts';
import { BUILTIN_CAPABILITIES } from '../src/server/describe.ts';

test('built-in capability declarations match what each connector object really implements', () => {
  assert.deepEqual(Object.keys(BUILTIN_CAPABILITIES).sort(), Object.keys(builtinConnectors).sort(), 'every built-in declares capabilities, and only built-ins do');
  const opts: Record<string, Record<string, unknown>> = {
    'openai-compat': { baseUrl: 'http://127.0.0.1:1/v1', model: 'm' }, hermes: { baseUrl: 'http://127.0.0.1:1', session: true }, 'agent-zero': { baseUrl: 'http://127.0.0.1:1', username: 'u', password: 'p' },
    openclaw: { url: 'ws://127.0.0.1:1', baseUrl: 'http://127.0.0.1:1/v1', tokenEnv: 'X_UNSET' }, claude: { apiKey: 'sk-ant-test-0000' }, demo: {},
  };
  for (const [type, caps] of Object.entries(BUILTIN_CAPABILITIES)) {
    const c = builtinConnectors[type]!({ id: `t-${type}`, type, options: opts[type] ?? {} }) as unknown as Record<string, unknown>;
    try {
      assert.equal(typeof c.stop === 'function', caps.includes('stop'), `${type}: stop`);
      assert.equal(typeof c.nudge === 'function', caps.includes('nudge'), `${type}: nudge`);
      assert.equal(typeof c.transcript === 'function', caps.includes('readback'), `${type}: readback`);
      assert.ok(!(caps.includes('history-hub') && caps.includes('history-agent')), `${type}: one history model`);
    } finally { (c.close as (() => void) | undefined)?.(); }
  }
});
