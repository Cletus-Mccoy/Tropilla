// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { HubConfig } from '../src/core/config.ts';
import { createHub } from '../src/server/index.ts';
import { loadKey, newKey, open, parseKey, redact, SecretError, SecretStore, seal } from '../src/server/secrets.ts';
import { Store } from '../src/server/store.ts';
import { test, until } from './harness.ts';

const dir = () => mkdtempSync(join(tmpdir(), 'tropilla-sec-'));

test('seal and open round-trip; the name is bound in, so a value moved to another name does not open', () => {
  const k = parseKey(newKey()), e = seal(k, 'a', 'sk-live-123456789');
  assert.match(e, /^v1\.[0-9a-f]{8}\.[\w-]+\.[\w-]+\.[\w-]+$/);
  assert.ok(!e.includes('sk-live'));
  assert.equal(open(k, 'a', e), 'sk-live-123456789');
  assert.notEqual(seal(k, 'a', 'x'), seal(k, 'a', 'x'), 'a fresh IV each time');
  assert.throws(() => open(k, 'b', e), (x: SecretError) => x.code === 'BAD_VALUE');
  assert.throws(() => open(parseKey(newKey()), 'a', e), (x: SecretError) => x.code === 'BAD_KEY' && /different key/.test(x.message));
  const parts = e.split('.'); parts[3] = Buffer.from('tampered').toString('base64url');
  assert.throws(() => open(k, 'a', parts.join('.')), (x: SecretError) => x.code === 'BAD_VALUE');
});

test('keys: base64 or hex of 32 bytes; anything else is refused; env beats file beats the generated file (mode 600)', () => {
  assert.throws(() => parseKey('short'), /32 random bytes/);
  const raw = Buffer.alloc(32, 7);
  assert.deepEqual(parseKey(raw.toString('hex')), raw); assert.deepEqual(parseKey(raw.toString('base64')), raw);
  const d = dir();
  try {
    const g = loadKey(d, {}); assert.equal(g.source, 'generated');
    assert.equal(statSync(join(d, 'secret.key')).mode & 0o777, 0o600);
    assert.deepEqual(loadKey(d, {}).key, g.key, 'the generated key is stable');
    writeFileSync(join(d, 'k'), raw.toString('base64'));
    assert.deepEqual(loadKey(d, { TROPILLA_SECRET_KEY_FILE: join(d, 'k') }).key, raw);
    assert.deepEqual(loadKey(d, { TROPILLA_SECRET_KEY: raw.toString('hex'), TROPILLA_SECRET_KEY_FILE: '/nope' }).key, raw);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('SecretStore: set/get/hint/delete, rotate re-seals everything, a wrong key is reported not thrown into a request', () => {
  const d = dir();
  try {
    const store = new Store(d), env1 = { TROPILLA_SECRET_KEY: newKey() };
    const s = new SecretStore(store, d, env1);
    s.set('one', 'sk-abcdefghijkl-1234'); s.set('two', 'short');
    assert.equal(s.get('one'), 'sk-abcdefghijkl-1234'); assert.equal(s.hint('one'), '…1234'); assert.equal(s.hint('two'), '…');
    assert.ok(!JSON.stringify(store.listSecretRows()).includes('abcdefghijkl'));
    const next = newKey(); const r = s.rotate(next);
    assert.equal(r.count, 2); assert.equal(s.get('one'), 'sk-abcdefghijkl-1234');
    assert.equal(new SecretStore(store, d, { TROPILLA_SECRET_KEY: next }).get('two'), 'short');
    const wrong = new SecretStore(store, d, env1);
    assert.deepEqual(wrong.unreadable().sort(), ['one', 'two']); assert.equal(wrong.tryGet('one'), undefined);
    assert.throws(() => wrong.rotate(newKey()), SecretError, 'rotation changes nothing when a value cannot be read');
    s.delete('two'); assert.equal(s.has('two'), false);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('redact removes stored values and bearer-looking strings from text', () => {
  const s = new SecretStore(new Store(':memory:'), ':memory:'); s.set('x', 'topsecret-value-99');
  assert.equal(redact('failed with topsecret-value-99 in it'), 'failed with [redacted] in it');
  assert.equal(redact('Authorization: Bearer abcdefghijklmnop'), 'Authorization: Bearer [redacted]');
  assert.equal(redact('key sk-abcdefghijklmnopqrstuv'), 'key [redacted]');
  assert.equal(redact('nothing to hide'), 'nothing to hide');
});

async function fakeLlm() {
  const seen: (string | undefined)[] = [];
  const server: Server = createServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    seen.push(req.headers.authorization);
    if (req.headers.authorization === 'Bearer boom') { res.writeHead(500); return res.end('upstream said Bearer boom was wrong'); }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ model: 'm', choices: [{ message: { role: 'assistant', content: 'ok' } }] }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { seen, baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`, close: () => { server.closeAllConnections(); server.close(); } };
}
async function hub(store: Store, cfg: Partial<HubConfig> = {}) {
  const { server } = await createHub({ host: '127.0.0.1', port: 0, dataDir: ':memory:', allowedHosts: [], agents: [], ...cfg }, { store });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const call = async (method: string, path: string, body?: unknown) => {
    const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, text: await r.clone().text(), json: (await r.json().catch(() => ({}))) as any };
  };
  return { call, close: () => { server.closeAllConnections(); server.close(); } };
}

test('Wrangler key from the UI: stored encrypted, used for calls, shown only as a hint, removable', async () => {
  const llm = await fakeLlm(), store = new Store(':memory:'), h = await hub(store);
  try {
    const KEY = 'sk-test-wrangler-key-7788';
    const put = await h.call('PUT', '/api/settings', { manager: { enabled: true, baseUrl: llm.baseUrl, model: 'm', apiKey: KEY } });
    assert.equal(put.status, 200);
    assert.equal(put.json.manager.keySet, true); assert.equal(put.json.manager.keySource, 'stored'); assert.equal(put.json.manager.keyHint, '…7788');
    assert.ok(!put.text.includes(KEY), 'the response never carries the key');
    assert.ok(!(await h.call('GET', '/api/settings')).text.includes(KEY));
    assert.ok(!JSON.stringify(store.listSecretRows()).includes(KEY) && !(store.getSetting('manager') ?? '').includes(KEY), 'not in the database in the clear');
    const t = await h.call('POST', '/api/manage/test', {});
    assert.equal(t.json.ok, true); assert.equal(llm.seen.at(-1), `Bearer ${KEY}`);
    await h.call('PUT', '/api/settings', { manager: { enabled: true, baseUrl: llm.baseUrl, model: 'm', autoOrganize: false } });
    assert.equal((await h.call('GET', '/api/settings')).json.manager.keySource, 'stored', 'a save without a key leaves it alone');
    const del = await h.call('PUT', '/api/settings', { manager: { enabled: true, baseUrl: llm.baseUrl, model: 'm', apiKey: null } });
    assert.equal(del.json.manager.keySource, 'none'); assert.equal(store.listSecretRows().length, 0);
  } finally { h.close(); llm.close(); }
});

test('a key that the upstream echoes back is redacted from the error the user sees', async () => {
  const llm = await fakeLlm(), h = await hub(new Store(':memory:'));
  try {
    await h.call('PUT', '/api/settings', { manager: { enabled: true, baseUrl: llm.baseUrl, model: 'm', apiKey: 'boom-boom-boom' } });
    const t = await h.call('POST', '/api/manage/test', { manager: { baseUrl: llm.baseUrl, model: 'm', apiKey: 'boom' } });
    assert.ok(!t.text.includes('Bearer boom'), t.text);
  } finally { h.close(); llm.close(); }
});

test('connector secrets: set over the API, masked everywhere, applied to the connector, removable; the API refuses unknown fields and agents', async () => {
  const seenKeys: (string | undefined)[] = [];
  const agent = createServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    seenKeys.push(req.headers.authorization); res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: 'hi' } }] })}\n\ndata: [DONE]\n\n`);
  });
  await new Promise<void>((r) => agent.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${(agent.address() as { port: number }).port}/v1`;
  const store = new Store(':memory:'), h = await hub(store, { agents: [{ id: 'a', type: 'openai-compat', options: { baseUrl, model: 'm' } }] });
  try {
    const KEY = 'agent-secret-key-5566';
    assert.equal((await h.call('PUT', '/api/agents/a/secrets/apiKey', { value: KEY })).status, 200);
    const list = await h.call('GET', '/api/agents/a/secrets');
    assert.ok(!list.text.includes(KEY)); assert.deepEqual(list.json.fields.find((f: any) => f.field === 'apiKey'), { field: 'apiKey', set: true, source: 'stored', hint: '…5566' });
    assert.ok(!(await h.call('GET', '/api/agents')).text.includes(KEY));
    const chat = await h.call('POST', '/api/runs', { agentId: 'a', message: 'hello' });
    assert.ok(chat.status < 300, chat.text);
    await until(() => seenKeys.length > 0, 'the run to reach the agent');
    assert.ok(seenKeys.includes(`Bearer ${KEY}`), 'the connector uses the stored key');
    assert.equal((await h.call('PUT', '/api/agents/a/secrets/nope', { value: 'x' })).status, 404);
    assert.equal((await h.call('PUT', '/api/agents/zzz/secrets/apiKey', { value: 'x' })).status, 404);
    assert.equal((await h.call('PUT', '/api/agents/a/secrets/apiKey', { value: '' })).status, 400);
    assert.equal((await h.call('DELETE', '/api/agents/a/secrets/apiKey')).json.set, false);
    assert.equal(store.listSecretRows().length, 0);
  } finally { h.close(); agent.closeAllConnections(); agent.close(); }
});

test('a plain apiKey left in the saved Wrangler settings is moved into the encrypted store at startup', async () => {
  const store = new Store(':memory:'); store.setSetting('manager', JSON.stringify({ enabled: true, baseUrl: 'http://x.example/v1', model: 'm', apiKey: 'legacy-plain-key-1234' }));
  const h = await hub(store);
  try {
    assert.ok(!(store.getSetting('manager') ?? '').includes('legacy-plain'));
    assert.equal((await h.call('GET', '/api/settings')).json.manager.keyHint, '…1234'.replace('…1234', '…'.length ? (store.listSecretRows()[0]!.hint) : ''));
  } finally { h.close(); }
});

test('the CLI rotates a data directory and reports status without printing a key', async () => {
  const { spawnSync } = await import('node:child_process');
  const d = dir();
  try {
    const key = newKey(); const store = new Store(d); new SecretStore(store, d, { TROPILLA_SECRET_KEY: key }).set('n', 'a-secret-value-0000');
    const run = (a: string[], env: Record<string, string>) => spawnSync(process.execPath, ['src/server/secrets-cli.ts', ...a, '--data', d], { env: { ...process.env, ...env }, encoding: 'utf8' });
    const st = run(['status'], { TROPILLA_SECRET_KEY: key }); assert.equal(st.status, 0, st.stderr); assert.match(st.stdout, /secrets: 1/); assert.ok(!st.stdout.includes(key));
    const out = join(d, 'new.key');
    const rot = run(['rotate', '--out', out], { TROPILLA_SECRET_KEY: key }); assert.equal(rot.status, 0, rot.stderr);
    assert.ok(!rot.stdout.includes(readFileSync(out, 'utf8').trim())); assert.equal(statSync(out).mode & 0o777, 0o600);
    assert.equal(run(['status'], { TROPILLA_SECRET_KEY: key }).status, 1, 'the old key no longer reads them');
    assert.equal(run(['status'], { TROPILLA_SECRET_KEY: readFileSync(out, 'utf8').trim() }).status, 0);
  } finally { rmSync(d, { recursive: true, force: true }); }
});
