// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GatewayClient, GatewayError, mapAgentEvent, openclaw } from '../src/connectors/openclaw-ws.ts';
import type { HubEventBody } from '../src/core/events.ts';
import type { HubConfig } from '../src/core/config.ts';
import { createHub } from '../src/server/index.ts';
import { Store } from '../src/server/store.ts';
import { fakeGateway } from './fake-gateway.ts';
import { deviceAuthPayloadV3, loadOrCreateIdentity, signDevice, verifyDevice } from '../src/connectors/openclaw-device.ts';
import { statSync } from 'node:fs';
import { test, until } from './harness.ts';

process.env.TROPILLA_DATA_DIR = mkdtempSync(join(tmpdir(), 'oc-data-')); // the device key file of the connectors under test lands here

const collect = async (it: AsyncIterable<HubEventBody>) => { const out: HubEventBody[] = []; for await (const e of it) out.push(e); return out; };
const input = (threadId: string, message: string) => ({ threadId, runId: 'r1', message, history: [], signal: new AbortController().signal });

test('handshake: the shared token goes in auth, protocol 4, operator scopes and the tool-events capabilities', async () => {
  const gw = await fakeGateway({ token: 's3cret' });
  const c = new GatewayClient({ url: gw.url, token: 's3cret' });
  try {
    await c.ready();
    const p = gw.connects[0];
    assert.deepEqual([p.minProtocol, p.maxProtocol, p.role, p.auth.token], [4, 4, 'operator', 's3cret']);
    assert.ok(p.scopes.includes('operator.read') && p.scopes.includes('operator.write'));
    assert.ok(p.caps.includes('tool-events') && p.caps.includes('chat-only-assistant-text'));
    assert.equal(p.device, undefined, 'no device unless a module signs one');
  } finally { c.close(); gw.close(); }
  const gw2 = await fakeGateway({ token: 's3cret' });
  try { await assert.rejects(new GatewayClient({ url: gw2.url, token: 'wrong' }).ready(), (e: GatewayError) => e.code === 'UNAUTHORIZED'); } finally { gw2.close(); }
  await assert.rejects(new GatewayClient({ url: 'ws://127.0.0.1:1', timeoutMs: 2000 }).ready(), (e: GatewayError) => /could not reach the OpenClaw gateway/.test(e.message));
});

test('the client id and mode are checked by the gateway: the default pair is cli/cli (the one a live gateway accepted), options override it, a rejection says what to set', async () => {
  const gw = await fakeGateway({ clientIds: ['gateway-client'], clientModes: ['backend'] });
  try {
    await assert.rejects(new GatewayClient({ url: gw.url }).ready(), (e: GatewayError) => e.code === 'INVALID_REQUEST' && /options\.clientId and options\.clientMode/.test(e.message));
    assert.deepEqual([gw.connects[0].client.id, gw.connects[0].client.mode], ['cli', 'cli'], 'the default pair');
    const c = new GatewayClient({ url: gw.url, clientId: 'gateway-client', clientMode: 'backend' }); await c.ready(); c.close();
    assert.deepEqual([gw.connects[1].client.id, gw.connects[1].client.mode], ['gateway-client', 'backend']);
  } finally { gw.close(); }
});

test('a device that needs pairing gets a message that says how to approve it', async () => {
  const gw = await fakeGateway({ requirePairing: true });
  try { await assert.rejects(new GatewayClient({ url: gw.url, token: 't' }).ready(), (e: GatewayError) => e.code === 'PAIRING_REQUIRED' && /openclaw devices approve req-42/.test(e.message) && /try again/.test(e.message)); } finally { gw.close(); }
});

test('a deviceModule signs the challenge (the scheme is not guessed here)', async () => {
  const gw = await fakeGateway(); const dir = mkdtempSync(join(tmpdir(), 'ocdev-')); const mod = join(dir, 'device.mjs');
  writeFileSync(mod, "export default async (c) => ({ id: 'dev-1', publicKey: 'pk', signature: 'sig:' + c.nonce, signedAt: c.ts, nonce: c.nonce });");
  const c = new GatewayClient({ url: gw.url, deviceModule: mod });
  try { await c.ready(); assert.deepEqual(gw.connects[0].device, { id: 'dev-1', publicKey: 'pk', signature: 'sig:n-1', signedAt: 1_800_000_000_000, nonce: 'n-1' }); } finally { c.close(); gw.close(); }
});

test('a run: the session is created and subscribed, text streams from chat events, tool calls and usage come from agent events', async () => {
  const gw = await fakeGateway({ token: 't' });
  const conn = openclaw({ id: 'oc', type: 'openclaw', options: { url: gw.url, token: 't', agentId: 'main' } });
  try {
    const ev = await collect(conn.run(input('th1', 'hello')));
    const types = ev.map((e) => e.type);
    assert.deepEqual(types.slice(0, 4), ['TOOL_CALL_START', 'TOOL_CALL_ARGS', 'TOOL_CALL_RESULT', 'TOOL_CALL_END']);
    assert.ok(types.includes('CUSTOM'));
    assert.equal(ev.filter((e) => e.type === 'TEXT_MESSAGE_CONTENT').map((e: any) => e.delta).join('') + '', 'Gateway says: hello');
    assert.equal(types.at(-1), 'TEXT_MESSAGE_END');
    const usage = ev.find((e) => e.type === 'CUSTOM') as any; assert.deepEqual(usage.value, { prompt_tokens: 12, completion_tokens: 9 });
    const methods = gw.seen.map((s) => s.method);
    assert.deepEqual(methods.slice(0, 4), ['sessions.resolve', 'sessions.create', 'sessions.messages.subscribe', 'chat.send']);
    const sent = gw.seen.find((x) => x.method === 'chat.send')!;
    assert.equal(sent.params.sessionKey, 'hub-th1'); assert.equal(sent.params.agentId, 'main'); assert.equal(sent.params.idempotencyKey, 'r1');
    assert.deepEqual(methods.slice(4), ['sessions.describe'], 'after the reply: the session row for the context meter, nothing else');
  } finally { conn.close?.(); gw.close(); }
});

test('mapAgentEvent: tool phases, usage keys, unknown streams are kept as RAW, assistant text is left to chat events', () => {
  assert.deepEqual(mapAgentEvent({ stream: 'assistant', data: { delta: 'x' } }), []);
  assert.deepEqual(mapAgentEvent({ stream: 'tool', data: { phase: 'error', id: 'a', name: 'n', error: 'boom' } }).map((e) => e.type), ['TOOL_CALL_RESULT', 'TOOL_CALL_END']);
  assert.equal(mapAgentEvent({ stream: 'tool', data: { phase: 'weird' } })[0]!.type, 'RAW');
  assert.equal(mapAgentEvent({ stream: 'mystery', data: {} })[0]!.type, 'RAW');
  assert.equal(mapAgentEvent({ stream: 'usage', data: { prompt_tokens: 1, completion_tokens: 2 } })[0]!.type, 'CUSTOM');
});

test('stop aborts the run: chat.abort goes out and the run ends as cancelled', async () => {
  const gw = await fakeGateway(); gw.holdNextRun();
  const conn = openclaw({ id: 'oc', type: 'openclaw', options: { url: gw.url } });
  try {
    const run = collect(conn.run(input('th2', 'long one')));
    await until(() => gw.seen.some((s) => s.method === 'chat.send'), 'the message to reach the gateway');
    await conn.stop!('th2');
    await assert.rejects(run, /cancelled/);
    assert.deepEqual(gw.aborted(), ['hub-th2']);
  } finally { conn.close?.(); gw.close(); }
});

test('without a WebSocket url the openai-compatible fallback is used; with neither, the config error says what to set', () => {
  const c = openclaw({ id: 'oc', type: 'openclaw', options: { baseUrl: 'http://127.0.0.1:9/v1', model: 'openclaw/main' } });
  assert.equal(c.transcript, undefined, 'the fallback has no read-back');
  assert.throws(() => openclaw({ id: 'oc', type: 'openclaw', options: {} }), /options\.url .* options\.baseUrl/);
});

async function hub(gwUrl: string) {
  const cfg: HubConfig = { host: '127.0.0.1', port: 0, dataDir: ':memory:', allowedHosts: [], agents: [{ id: 'oc', type: 'openclaw', history: 'none', options: { url: gwUrl } }] };
  const store = new Store(':memory:'); const { server } = await createHub(cfg, { store });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const call = async (method: string, path: string, body?: unknown) => { const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }); return { status: r.status, json: await r.json().catch(() => ({})) as any }; };
  return { store, call, close: () => { server.closeAllConnections(); server.close(); } };
}
const send = async (x: Awaited<ReturnType<typeof hub>>, message: string, threadId?: string) => {
  const ended = (id: string) => x.store.events(id).filter((e) => e.type === 'RUN_FINISHED' || e.type === 'RUN_ERROR').length;
  const before = threadId ? ended(threadId) : 0;
  const r = await x.call('POST', '/api/runs', { agentId: 'oc', message, threadId }); const id = r.json.threadId as string;
  await until(() => ended(id) > before, 'the run to end');
  return id;
};

test('sync: in step after a hub chat; typed in OpenClaw itself is imported once, tagged, undoable; a repeat adds nothing', async () => {
  const gw = await fakeGateway(); const x = await hub(gw.url);
  try {
    assert.equal(((await x.call('GET', '/api/agents')).json as any[])[0].canSync, true);
    const id = await send(x, 'first');
    assert.equal(x.store.events(id).some((e) => e.type === 'RUN_ERROR'), false);
    assert.deepEqual([(await x.call('POST', `/api/threads/${id}/sync`)).json.status, x.store.history(id).length], ['in-sync', 2]);
    gw.sessions.get(`hub-${id}`)!.push({ role: 'user', content: 'typed in OpenClaw', timestamp: 1_800_000_100 }, { role: 'assistant', content: [{ type: 'text', text: 'answered there' }], timestamp: 1_800_000_105 });
    const r = (await x.call('POST', `/api/threads/${id}/sync`)).json;
    assert.deepEqual([r.status, r.imported], ['imported', 2]);
    assert.equal(x.store.events(id).filter((e) => e.fromAgent)[0]!.ts, 1_800_000_100_000);
    assert.equal((await x.call('POST', `/api/threads/${id}/sync`)).json.imported, 0, 'never duplicated');
    assert.equal((await x.call('POST', `/api/threads/${id}/sync/undo`, { batch: r.batch })).status, 200);
    assert.equal((await x.call('POST', `/api/threads/${id}/sync`)).json.imported, 0, 'and not brought back');
  } finally { x.close(); gw.close(); }
});

test('sync: older history pages are followed; a deleted session and a reset are reported as gone; a connection without operator.read is reported, nothing lost', async () => {
  const gw = await fakeGateway({ pageSize: 2 }); const x = await hub(gw.url);
  try {
    const id = await send(x, 'one'); await send(x, 'two', id); await send(x, 'three', id); // 6 turns in 3 pages of 2
    assert.deepEqual([(await x.call('POST', `/api/threads/${id}/sync`)).json.status, x.store.history(id).length], ['in-sync', 6], 'all pages matched, none imported twice');
    const mine = JSON.stringify(x.store.events(id));
    gw.sessions.get(`hub-${id}`)!.unshift({ role: 'system', content: 'x', __openclaw: { kind: 'reset' } }); // the session was reset after everything we know
    const rows = gw.sessions.get(`hub-${id}`)!; gw.sessions.set(`hub-${id}`, [rows[0]!, { role: 'user', content: 'a new start' }]);
    assert.equal((await x.call('POST', `/api/threads/${id}/sync`)).json.status, 'gone');
    gw.sessions.delete(`hub-${id}`);
    assert.equal((await x.call('POST', `/api/threads/${id}/sync`)).json.status, 'gone');
    assert.equal(JSON.stringify(x.store.events(id)), mine, 'the hub transcript is untouched');
  } finally { x.close(); gw.close(); }
  const ro = await fakeGateway({ scopes: ['operator.write'] }); const y = await hub(ro.url);
  try {
    const id = await send(y, 'hello'); const r = (await y.call('POST', `/api/threads/${id}/sync`)).json;
    assert.equal(r.status, 'unavailable'); assert.match(r.reason, /operator\.read/);
  } finally { y.close(); ro.close(); }
});

test('the v3 device payload is exactly what the OpenClaw source builds: field order, comma-joined scopes, empty token, lower-cased metadata', () => {
  assert.equal(deviceAuthPayloadV3({ deviceId: 'abc', clientId: 'cli', clientMode: 'cli', role: 'operator', scopes: ['operator.read', 'operator.write'], signedAtMs: 1_800_000_000_000, nonce: 'n-1', platform: ' Linux ', deviceFamily: undefined }),
    'v3|abc|cli|cli|operator|operator.read,operator.write|1800000000000||n-1|linux|');
  assert.equal(deviceAuthPayloadV3({ deviceId: 'abc', clientId: 'cli', clientMode: 'cli', role: 'operator', scopes: [], signedAtMs: 5, token: 'tok', nonce: 'n', platform: 'DARWIN', deviceFamily: 'Mac' }), 'v3|abc|cli|cli|operator||5|tok|n|darwin|mac');
});

test('the device identity: Ed25519, id = sha256 of the raw public key, the file is mode 600 and reused; the signature verifies and tampering breaks it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ocid-')); const file = join(dir, 'sub', 'device.json');
  const id = loadOrCreateIdentity(file);
  assert.equal(Buffer.from(id.publicKey, 'base64url').length, 32, 'the raw 32-byte key, base64url');
  assert.match(id.id, /^[0-9a-f]{64}$/);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(loadOrCreateIdentity(file), id, 'the same identity on the next start');
  const params = { client: { id: 'cli', mode: 'cli', platform: 'linux' }, role: 'operator', scopes: ['operator.read'], auth: { token: 'tok' } };
  const dev = signDevice(id, { nonce: 'n-9', ts: 1_800_000_000_123 }, params);
  assert.equal(dev.signedAt, 1_800_000_000_123); assert.equal(dev.nonce, 'n-9');
  assert.equal(verifyDevice(dev, params), true);
  assert.equal(verifyDevice(dev, { ...params, scopes: ['operator.write'] }), false, 'the scopes are part of what is signed');
  assert.equal(verifyDevice(dev, { ...params, auth: { token: 'other' } }), false, 'and so is the token');
  assert.equal(verifyDevice({ ...dev, nonce: 'n-10' }, params), false);
});

test('pairing: without a device the shared token is accepted but gets no scopes (read-back says what to do); with one, the hub asks for pairing, an operator approves, then it reads', async () => {
  const approved = new Set<string>(); const gw = await fakeGateway({ pairing: { approved } });
  try {
    // no device: connected, but sessions and history are forbidden
    const plain = openclaw({ id: 'oc', type: 'openclaw', options: { url: gw.url, token: 't', device: false } });
    const tr = await plain.transcript!('thread-x').catch((e: Error) => e);
    gw.sessions.set('hub-thread-x', []);
    const t2 = await plain.transcript!('thread-x');
    assert.match(t2.unavailable ?? '', /paired device|openclaw devices approve/, 'actionable: ' + String(t2.unavailable ?? (tr as Error)?.message));
    plain.close?.();
    // with a device: the first connect asks for pairing, with the request id to approve
    const key = join(mkdtempSync(join(tmpdir(), 'ocp-')), 'device.json'); const id = loadOrCreateIdentity(key);
    const withDev = openclaw({ id: 'oc', type: 'openclaw', options: { url: gw.url, token: 't', deviceKeyFile: key } });
    await assert.rejects(withDev.transcript!('thread-x'), (e: Error) => /openclaw devices approve req-/.test(e.message) && /try again/.test(e.message));
    const last = gw.connects.at(-1); assert.equal(last.device.id, id.id); assert.ok(last.scopes.includes('operator.read'));
    approved.add(id.id); // the owner runs: openclaw devices approve <requestId>
    gw.sessions.set('hub-thread-x', [{ role: 'user', content: 'hello' }]);
    const t3 = await withDev.transcript!('thread-x');
    assert.deepEqual([t3.exists, t3.turns.length], [true, 1], 'once approved, history can be read');
    withDev.close?.();
  } finally { gw.close(); }
});
