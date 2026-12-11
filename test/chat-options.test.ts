// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { test } from 'node:test';
import { builtinConnectors } from '../src/connectors/index.ts';
import { BUILTIN_CHAT_SCHEMAS } from '../src/connectors/schemas.ts';
import type { HubConfig } from '../src/core/config.ts';
import { chatSchemaProblem, validateManifest } from '../src/core/connector-api.ts';
import type { AgentConfig, Connector, RunInput } from '../src/core/connector.ts';
import type { HubEventBody } from '../src/core/events.ts';
import { createHub } from '../src/server/index.ts';
import { Store } from '../src/server/store.ts';

const listen = async (server: Server) => { await new Promise<void>((r) => server.listen(0, '127.0.0.1', r)); return `http://127.0.0.1:${(server.address() as { port: number }).port}`; };
const make = (type: string, options: Record<string, unknown>): Connector => builtinConnectors[type]!({ id: 'ag', type, options } as AgentConfig);
const input = (chatOptions?: Record<string, unknown>): RunInput => ({ threadId: 't1', runId: 'r1', message: 'hi', history: [], signal: new AbortController().signal, ...(chatOptions ? { chatOptions } : {}) });
const collect = async (it: AsyncIterable<HubEventBody>) => { const out: HubEventBody[] = []; for await (const e of it) out.push(e); return out; };
const used = (ev: HubEventBody[]) => (ev.find((e) => e.type === 'CUSTOM' && e.name === 'model') as { value?: unknown } | undefined)?.value;
const notes = (ev: HubEventBody[]) => ev.filter((e) => e.type === 'ACTIVITY').map((e) => (e as { activity: string }).activity);

/** An OpenAI-compatible server that records each request's model; with `models` it also answers /v1/models the way Hermes does. */
async function chatServer(models?: { id: string; parent: string | null }[]) {
  const s = { asked: [] as string[], models, modelsStatus: 200, listed: 0 };
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const c of req) raw += c;
    if (req.url === '/v1/models' && s.models) { s.listed++; res.writeHead(s.modelsStatus, { 'content-type': 'application/json' }); return void res.end(JSON.stringify({ object: 'list', data: s.models })); }
    if (req.url !== '/v1/chat/completions') return void res.writeHead(404).end();
    s.asked.push(JSON.parse(raw).model);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
  });
  const url = await listen(server);
  return { s, baseUrl: `${url}/v1`, close: () => { server.closeAllConnections(); server.close(); } };
}

/** Agent Zero's preset API (its _model_config plugin): contexts exist once created, and an override sits on the context. */
async function presetA0(presets = ['Default', 'Fast']) {
  const s = { contexts: new Map<string, string | null>(), writes: [] as string[], allowed: true, logs: [] as object[], autoCreate: true, failMessage: false };
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const c of req) raw += c;
    const send = (code: number, body: unknown) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(typeof body === 'string' ? body : JSON.stringify(body)); };
    if (req.url?.startsWith('/login')) { res.writeHead(302, { 'set-cookie': 'session=1; Path=/', location: '/' }); return void res.end(); }
    if (req.url === '/api/csrf_token') return send(200, { ok: true, token: 'csrf' });
    const b = raw ? JSON.parse(raw) : {};
    if (req.url === '/api/plugins/_model_config/model_presets') return send(200, { ok: true, presets: presets.map((name) => ({ name })) });
    if (req.url === '/api/plugins/_model_config/model_override') {
      if (!s.contexts.has(b.context_id)) return send(404, 'Context not found');
      const cur = s.contexts.get(b.context_id)!;
      if (b.action === 'get') return send(200, { override: cur ? { preset_name: cur } : null, allowed: s.allowed, configured_preset: 'Default', effective_preset: cur ?? 'Default' });
      if (b.action === 'set_preset' && !s.allowed) return send(403, 'Per-chat override is disabled');
      if (b.action === 'set_preset' && !presets.includes(b.preset_name)) return send(404, 'Preset not found');
      s.writes.push(b.action === 'clear' ? 'clear' : b.preset_name); s.contexts.set(b.context_id, b.action === 'clear' ? null : b.preset_name);
      return send(200, { ok: true });
    }
    if (req.url === '/api/chat_create') { s.contexts.set(b.new_context, null); s.writes.push('create'); return send(200, { ok: true }); }
    if (req.url === '/api/chat_remove') { s.contexts.delete(b.context); s.writes.push('remove'); return send(200, { message: 'Context removed.' }); }
    if (req.url === '/api/message_async' && s.failMessage) return send(500, 'busy');
    if (req.url === '/api/pause' && s.autoCreate && !s.contexts.has(b.context)) s.contexts.set(b.context, null);
    if (req.url === '/api/message_async') { s.writes.push('message'); s.logs.push({ no: s.logs.length, type: 'user', content: b.text }, { no: s.logs.length + 1, type: 'response', content: 'ok', kvps: { finished: true } }); }
    send(200, { ok: true, logs: s.logs, active: false, paused: false });
  });
  const baseUrl = await listen(server);
  return { s, options: { baseUrl, username: 'u', password: 'p', pollMs: 5 }, close: () => { server.closeAllConnections(); server.close(); } };
}

async function startHub(store: Store, agents: AgentConfig[]) {
  const cfg: HubConfig = { host: '127.0.0.1', port: 0, dataDir: ':memory:', allowedHosts: [], agents };
  const { server } = await createHub(cfg, { store }); const base = await listen(server);
  const call = async (method: string, path: string, body?: unknown) => { const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }); return { status: r.status, json: (await r.json()) as any }; };
  const idle = async (id: string) => { for (let i = 0; i < 200; i++) { if (!(await call('GET', '/api/threads')).json.find((t: any) => t.id === id)?.running) return; await new Promise((r) => setTimeout(r, 10)); } assert.fail('the run did not end'); };
  return { call, idle, close: () => { server.closeAllConnections(); server.close(); } };
}

test('a manifest may declare chat options; a secret or a required one is refused', () => {
  const m = (chatConfig: unknown) => validateManifest({ id: 'my-agent', name: 'x', version: '1.0.0', apiVersion: 1, entry: './x.mjs', capabilities: ['stream'], chatConfig });
  const good = m({ type: 'object', properties: { tone: { type: 'string', enum: ['a', 'b'] } } });
  assert.ok(good.ok && good.manifest.chatConfig?.properties.tone);
  assert.match((m({ type: 'object', properties: { k: { type: 'string', 'x-secret': true } } }) as { error: string }).error, /chatConfig: field k: a chat option cannot be a secret/);
  assert.match((m({ type: 'object', properties: { k: { type: 'string' } }, required: ['k'] }) as { error: string }).error, /cannot be required/);
  assert.match((m({ type: 'object', properties: { k: { type: 'date' } } }) as { error: string }).error, /chatConfig: field k: type/);
  for (const [id, sc] of Object.entries(BUILTIN_CHAT_SCHEMAS)) { assert.ok(m(sc).ok, id); assert.equal(chatSchemaProblem(sc), undefined); }
});

test('openai-compat: without chatModels nothing to choose; with them the choice is sent and reported; one that left the list falls back and says so', async () => {
  const api = await chatServer();
  try {
    assert.deepEqual(await make('openai-compat', { baseUrl: api.baseUrl, model: 'big' }).chatChoices!('model'), []);
    const c = make('openai-compat', { baseUrl: api.baseUrl, model: 'big', chatModels: ['small', 'big', ' '] });
    assert.deepEqual(await c.chatChoices!('model'), ['big', 'small'], 'the default first, each name once'); assert.equal(await c.chatChoices!('other'), undefined);
    assert.equal(used(await collect(c.run(input()))), undefined);
    assert.equal(used(await collect(c.run(input({ model: 'small' })))), 'small');
    await collect(c.run(input({ model: null })));
    const ev = await collect(c.run(input({ model: 'gone' }))); assert.match(notes(ev)[0]!, /gone is no longer offered.*big/); assert.equal(used(ev), undefined);
    assert.deepEqual(api.s.asked, ['big', 'small', 'big', 'big']);
  } finally { api.close(); }
});

test('claude and cli send the chosen model in their own request', async () => {
  const bodies: any[] = [];
  const server = createServer(async (req, res) => { let raw = ''; for await (const c of req) raw += c; bodies.push(JSON.parse(raw)); res.writeHead(400, { 'content-type': 'application/json' }); res.end('{"error":"stop here"}'); });
  const url = await listen(server);
  try {
    await assert.rejects(collect(make('claude', { apiKey: 'sk-ant-test-0123456789', baseUrl: url, model: 'm1', chatModels: ['m2'] }).run(input({ model: 'm2' }))));
    await assert.rejects(collect(make('cli', { runnerUrl: url, runnerToken: 'tok-0123456789', preset: 'codex', gatewayUrl: 'http://gw.test/v1', model: 'm1', chatModels: ['m2'] }).run(input({ model: 'm2' }))));
    assert.deepEqual(bodies.map((b) => b.model), ['m2', 'm2']);
  } finally { server.closeAllConnections(); server.close(); }
});

test('hermes: the choices are its model routes; a route it does not have is never sent, because Hermes would silently use its default', async () => {
  const api = await chatServer([{ id: 'hermes-agent', parent: null }, { id: 'big', parent: 'hermes-agent' }, { id: 'small', parent: 'hermes-agent' }]);
  try {
    const c = make('hermes', { baseUrl: api.baseUrl, model: 'hermes-agent', routesCacheSeconds: 0 });
    assert.deepEqual(await c.chatChoices!('model'), ['big', 'small'], 'the routes, without the agent itself');
    assert.equal(used(await collect(c.run(input({ model: 'small' })))), 'small');
    api.s.models = [{ id: 'hermes-agent', parent: null }];
    assert.deepEqual(await c.chatChoices!('model'), []);
    const ev = await collect(c.run(input({ model: 'small' }))); assert.match(notes(ev)[0]!, /does not offer small/); assert.equal(used(ev), undefined);
    api.s.modelsStatus = 500; await assert.rejects(c.chatChoices!('model'), /hermes models: 500/);
    assert.match(notes(await collect(c.run(input({ model: 'small' }))))[0]!, /did not say which models/);
    assert.deepEqual(api.s.asked, ['small', 'hermes-agent', 'hermes-agent']);
  } finally { api.close(); }
});

test('hermes: the routes are kept for a while, so a chat with a choice does not ask Hermes for them on every message', async () => {
  const api = await chatServer([{ id: 'hermes-agent', parent: null }, { id: 'big', parent: 'hermes-agent' }]);
  try {
    const c = make('hermes', { baseUrl: api.baseUrl, model: 'hermes-agent' });
    assert.deepEqual(await c.chatChoices!('model'), ['big']);
    api.s.models = [{ id: 'hermes-agent', parent: null }]; // removed in Hermes: still offered until the kept list is a minute old
    assert.equal(used(await collect(c.run(input({ model: 'big' })))), 'big');
    assert.equal(used(await collect(c.run(input({ model: 'big' })))), 'big');
    assert.equal(api.s.listed, 1, 'one look at the routes for the menu and two messages');
    assert.deepEqual(await make('hermes', { baseUrl: api.baseUrl, model: 'hermes-agent', routesCacheSeconds: 0 }).chatChoices!('model'), [], 'without the cache the change shows at once');
  } finally { api.close(); }
});

test('agent-zero: a chat made only to carry its preset is removed again when the message cannot be sent', async () => {
  const a0 = await presetA0();
  try {
    const c = make('agent-zero', a0.options); a0.s.autoCreate = false; a0.s.failMessage = true;
    await assert.rejects(collect(c.run(input({ preset: 'Fast' }))));
    assert.deepEqual(a0.s.writes.splice(0), ['create', 'Fast', 'remove']); assert.equal(a0.s.contexts.has('t1'), false, 'no empty chat left in Agent Zero');
    a0.s.contexts.set('t1', null);
    await assert.rejects(collect(c.run(input({ preset: 'Fast' }))));
    assert.deepEqual(a0.s.writes.splice(0), ['Fast'], 'a chat Agent Zero already had is never removed');
  } finally { a0.close(); }
});

test('agent-zero: the preset is set before the message, only when it differs; a change made in Agent Zero is reported; the default clears it', async () => {
  const a0 = await presetA0();
  try {
    const c = make('agent-zero', a0.options);
    assert.deepEqual(await c.chatChoices!('preset'), ['Default', 'Fast']);
    await collect(c.run(input())); assert.deepEqual(a0.s.writes.splice(0), ['message'], 'no choice: Agent Zero is left alone');
    assert.equal(used(await collect(c.run(input({ preset: 'Fast' })))), 'Fast'); assert.deepEqual(a0.s.writes.splice(0), ['Fast', 'message']);
    assert.deepEqual(notes(await collect(c.run(input({ preset: 'Fast' })))), []); assert.deepEqual(a0.s.writes.splice(0), ['message'], 'already right: nothing written');
    a0.s.contexts.set('t1', 'Default');
    assert.match(notes(await collect(c.run(input({ preset: 'Fast' }))))[0]!, /changed to Default in Agent Zero: set back to Fast/); a0.s.writes.length = 0;
    await collect(make('agent-zero', a0.options).run(input({ preset: null }))); assert.deepEqual(a0.s.writes.splice(0), ['clear', 'message'], 'back to the default, also after a hub restart');
    await collect(c.run(input({ preset: null }))); assert.deepEqual(a0.s.writes.splice(0), ['message']);
  } finally { a0.close(); }
});

test('agent-zero: an unknown chat is created first; a refusal and a missing preset fail the run in plain words, and the message is not sent', async () => {
  const a0 = await presetA0(), one = await presetA0(['Default']);
  try {
    const c = make('agent-zero', a0.options); a0.s.autoCreate = false;
    await collect(c.run(input({ preset: 'Fast' }))); assert.deepEqual(a0.s.writes.splice(0), ['create', 'Fast', 'message']);
    await assert.rejects(collect(c.run(input({ preset: 'Gone' }))), /no model preset "Gone" any more/);
    a0.s.contexts.set('t1', null); a0.s.allowed = false;
    await assert.rejects(collect(c.run(input({ preset: 'Fast' }))), /does not allow a model preset per chat/);
    assert.deepEqual(a0.s.writes, []);
    assert.deepEqual(await make('agent-zero', one.options).chatChoices!('preset'), [], 'only the default preset: nothing to choose');
  } finally { a0.close(); one.close(); }
});

test('the hub: a choice is checked, stored with the chat, passed to every run, recorded in the stats, and survives a settings change and a restart', async () => {
  const api = await chatServer(), store = new Store(':memory:');
  const agents = (): AgentConfig[] => [{ id: 'oa', type: 'openai-compat', options: { baseUrl: api.baseUrl, model: 'big', chatModels: ['big', 'small'] } }, { id: 'plain', type: 'openai-compat', options: { baseUrl: api.baseUrl, model: 'big' } }];
  let h = await startHub(store, agents());
  try {
    const f = (await h.call('GET', '/api/agents/oa/chat-options')).json.fields;
    assert.deepEqual([f.length, f[0].name, f[0].enum, f[0].default, f[0].value], [1, 'model', ['big', 'small'], 'big', null]);
    assert.deepEqual((await h.call('GET', '/api/agents/plain/chat-options')).json.fields, [], 'nothing to choose, nothing to show');
    // a new chat: a bad choice creates nothing
    assert.equal((await h.call('POST', '/api/runs', { agentId: 'oa', message: 'x', chatOptions: { model: 'nope' } })).status, 400);
    assert.equal((await h.call('POST', '/api/runs', { agentId: 'plain', message: 'x', chatOptions: { model: 'small' } })).status, 400);
    assert.equal((await h.call('GET', '/api/threads')).json.length, 0);
    const { threadId: id } = (await h.call('POST', '/api/runs', { agentId: 'oa', message: 'one', chatOptions: { model: 'small' } })).json; await h.idle(id);
    assert.equal((await h.call('POST', '/api/runs', { agentId: 'oa', threadId: id, message: 'x', chatOptions: { model: 'big' } })).status, 400, 'an existing chat is changed with PUT');
    // refusals
    const put = (options: unknown) => h.call('PUT', `/api/threads/${id}/options`, { options });
    for (const bad of [{ model: 'nope' }, { model: 3 }, { model: '' }, { constructor: 'x' }, { apiKey: 'x' }, 'x', null]) assert.equal((await put(bad)).status, 400, JSON.stringify(bad));
    assert.equal((await h.call('PUT', '/api/threads/none/options', { options: {} })).status, 404);
    // a connector rebuild and a restart keep it
    assert.equal((await h.call('PUT', '/api/agents/oa/settings', { options: { streamUsage: true } })).status, 200);
    h.close(); h = await startHub(store, agents());
    await h.call('POST', '/api/runs', { agentId: 'oa', threadId: id, message: 'two' }); await h.idle(id);
    const back = await put({ model: null }); assert.equal(back.json.fields[0].value, null); assert.deepEqual(store.chatOptions(id), { model: null }, 'going back is remembered, so a connector can undo what it set');
    await h.call('POST', '/api/runs', { agentId: 'oa', threadId: id, message: 'three' }); await h.idle(id);
    assert.deepEqual(api.s.asked, ['small', 'small', 'big']);
    assert.deepEqual((await h.call('GET', `/api/threads/${id}/stats`)).json.runs.map((r: any) => r.model).sort(), ['big', 'small', 'small']);
  } finally { h.close(); api.close(); }
});

test('the hub: an agent that cannot be asked hides an unset option, keeps showing a set one, and refuses a change it cannot check', async () => {
  const api = await chatServer([{ id: 'hermes-agent', parent: null }, { id: 'small', parent: 'hermes-agent' }]), store = new Store(':memory:');
  const h = await startHub(store, [{ id: 'he', type: 'hermes', options: { baseUrl: api.baseUrl, model: 'hermes-agent', routesCacheSeconds: 0 } }]);
  try {
    const { threadId: id } = (await h.call('POST', '/api/runs', { agentId: 'he', message: 'one', chatOptions: { model: 'small' } })).json; await h.idle(id);
    api.s.modelsStatus = 503;
    assert.deepEqual((await h.call('GET', '/api/agents/he/chat-options')).json.fields, []);
    const f = (await h.call('GET', `/api/threads/${id}/options`)).json.fields; assert.deepEqual([f[0].enum, f[0].value], [['small'], 'small']);
    assert.equal((await h.call('PUT', `/api/threads/${id}/options`, { options: { model: 'small' } })).status, 502);
    assert.equal((await h.call('PUT', `/api/threads/${id}/options`, { options: { model: null } })).status, 200, 'the default needs no check');
  } finally { h.close(); api.close(); }
});

test('the page draws the options from what the server sends, with the settings form\'s own controls, and names no option itself', () => {
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  const i = html.indexOf('async function loadChatOpts('), f = html.slice(i, html.indexOf('\nasync function ', i + 10));
  assert.match(f, /fieldInput\(/); assert.match(f, /fieldValue\(f, inp\)/); assert.match(f, /box\.hidden = true/);
  assert.ok(!/'model'|'preset'/.test(f), 'the page knows no option by name');
  assert.match(html, /<div id="copts" role="group" aria-label="[^"]+" hidden>/);
});
