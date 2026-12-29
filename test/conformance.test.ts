// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { builtinConnectors } from '../src/connectors/index.ts';
import type { Capability } from '../src/core/connector-api.ts';
import type { AgentConfig, Connector } from '../src/core/connector.ts';
import { canary, checkEvents, formatReport, runConformance, type Scenario } from '../src/core/conformance.ts';
import { scrub, safeUrlText, secretForms } from '../src/core/redact.ts';
import { BUILTIN_CAPABILITIES } from '../src/server/describe.ts';
import { fakeA0 } from './fake-a0.ts';
import { fakeGateway } from './fake-gateway.ts';
import { test } from './harness.ts';

// The device key file of the OpenClaw connector under test lands in this directory, which the kit scans for the canaries.
const DATA = mkdtempSync(join(tmpdir(), 'conf-data-'));
process.env.TROPILLA_DATA_DIR = DATA;

/** Everything the connectors print while a scenario runs. */
const logged: string[] = [];
for (const m of ['log', 'info', 'warn', 'error', 'debug'] as const) { const orig = console[m].bind(console); console[m] = (...a: unknown[]) => { logged.push(a.map(String).join(' ')); orig(...a); }; }

type Handler = (req: IncomingMessage, res: ServerResponse, body: string) => void;
async function backend(handler: Handler): Promise<{ url: string; close: () => void }> {
  const server: Server = createServer((req, res) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => handler(req, res, b)); });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, close: () => { server.closeAllConnections(); server.close(); } };
}
const sse = (res: ServerResponse) => res.writeHead(200, { 'content-type': 'text/event-stream' });
const chunk = (res: ServerResponse, delta: object, finish: string | null = null) => res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
/** An upstream that answers an error with everything it received: the way a debug proxy or a careless API echoes the request back. */
const echo = (req: IncomingMessage, body: string) => JSON.stringify({ headers: req.headers, url: req.url, body });

/** Scenarios for a connector that speaks OpenAI-compatible chat completions (openai-compat, hermes, the openclaw fallback). */
function chatScenarios(type: string, key: string, extra: Record<string, unknown> = {}): { scenarios: Scenario[]; connector: () => Connector } {
  const make = (url: string, o: Record<string, unknown> = {}): Connector => builtinConnectors[type]!({ id: `conf-${type}`, type, options: { baseUrl: `${url}/v1`, model: 'm', apiKey: key, ...extra, ...o } } as AgentConfig);
  const withBackend = (handler: Handler, o: Record<string, unknown> = {}) => async () => { const b = await backend(handler); return { connector: make(b.url, o), teardown: b.close }; };
  const ok: Handler = (_q, res) => {
    sse(res);
    chunk(res, { reasoning_content: 'thinking' }); chunk(res, { tool_calls: [{ index: 0, id: 'c1', function: { name: 'search', arguments: '{"q":' } }] });
    chunk(res, { tool_calls: [{ index: 0, function: { arguments: '"x"}' } }] }, 'tool_calls'); chunk(res, { content: 'Hel' }); chunk(res, { content: 'lo' });
    res.write('data: [DONE]\n\n'); res.end();
  };
  return {
    connector: () => make('http://127.0.0.1:1'),
    scenarios: [
      { name: 'streams a normal answer', expect: 'finish', setup: withBackend(ok) },
      { name: 'upstream refuses and echoes the request back', expect: 'fail', setup: withBackend((q, res, b) => { res.writeHead(401, { 'content-type': 'application/json' }); res.end(echo(q, b)); }) },
      { name: 'upstream fails inside the stream, echoing the request', expect: 'fail', setup: withBackend((q, res, b) => { sse(res); res.write(`data: ${JSON.stringify({ error: { type: 'auth', message: echo(q, b) } })}\n\n`); res.end(); }) },
      { name: 'upstream is silent after one chunk, then the run is cancelled', expect: 'cancel', cancelAfterEvents: 1, setup: withBackend((_q, res) => { sse(res); chunk(res, { content: 'partial' }); }) },
      { name: 'cancelled before the agent answers at all', expect: 'cancel', setup: withBackend(() => undefined) },
      { name: 'nothing listens', expect: 'fail', setup: async () => ({ connector: make('http://127.0.0.1:1') }) },
    ],
  };
}

/** A type's declaration describes its richest configuration; a mode that lacks a method (hermes without session, the openclaw HTTP fallback) declares less. */
async function check(type: string, key: string, canaries: string[], scenarios: Scenario[], scanDirs: string[] = [], connector?: Connector, capabilities: Capability[] = BUILTIN_CAPABILITIES[type]!) {
  logged.length = 0;
  const report = await runConformance({ type, capabilities, canaries, scenarios, logs: () => logged, scanDirs, ...(connector ? { connectorForCapabilities: connector } : {}) });
  assert.ok(report.ok, formatReport(report));
  assert.ok(report.checks.length >= scenarios.length * 3, 'every scenario ran its checks');
  void key;
}

test('the built-in connectors that speak chat completions conform: openai-compat, hermes (hub-sent), the openclaw fallback', async () => {
  for (const type of ['openai-compat', 'hermes', 'openclaw']) {
    const key = canary(type), hdr = canary('header');
    const { scenarios, connector } = chatScenarios(type, key, { headers: { 'x-extra-credential': hdr } });
    const c = connector();
    const caps = (BUILTIN_CAPABILITIES[type] ?? []).filter((x) => !['stop', 'nudge', 'readback', 'sessions', 'history-agent', 'subagents'].includes(x));
    await check(type, key, [key, hdr], scenarios, [DATA], c, [...caps, ...(caps.includes('history-hub') ? [] : ['history-hub' as Capability])]);
  }
});

test('hermes in session mode conforms, including a transcript read that fails with the request echoed', async () => {
  const key = canary('hermes');
  const make = (url: string): Connector => builtinConnectors.hermes!({ id: 'conf-hs', type: 'hermes', options: { baseUrl: `${url}/v1`, model: 'hermes-agent', apiKey: key, session: true } } as AgentConfig);
  const scenarios: Scenario[] = [
    {
      name: 'session run, then a transcript that the server refuses with an echo', expect: 'finish', transcript: true,
      setup: async () => {
        const b = await backend((q, res, body) => {
          if (q.url?.startsWith('/api/sessions/')) { res.writeHead(500, { 'content-type': 'application/json' }); return void res.end(echo(q, body)); }
          sse(res); chunk(res, { content: 'hi' }); res.write('data: [DONE]\n\n'); res.end();
        });
        return { connector: make(b.url), teardown: b.close };
      },
    },
    { name: 'session run, cancelled while silent', expect: 'cancel', cancelAfterEvents: 0, setup: async () => { const b = await backend((q, res) => { if (q.url?.startsWith('/api/sessions/')) { res.writeHead(404).end(); return; } sse(res); }); return { connector: make(b.url), teardown: b.close }; } },
  ];
  await check('hermes', key, [key], scenarios, [DATA], make('http://127.0.0.1:1'));
});

test('agent-zero conforms: a normal run, a run cancelled while the agent works, and an API error that echoes the session', async () => {
  const user = canary('a0user'), pass = canary('a0pass'), cookie = canary('a0cookie'), csrf = canary('a0csrf');
  const make = (baseUrl: string): Connector => builtinConnectors['agent-zero']!({ id: 'conf-a0', type: 'agent-zero', options: { baseUrl, username: user, password: pass, pollMs: 20, maxSeconds: 20 } } as AgentConfig);
  const withA0 = (mode: 'normal' | 'stuck') => async () => { const a = await fakeA0(mode); return { connector: make(a.baseUrl), teardown: a.close }; };
  const scenarios: Scenario[] = [
    { name: 'a normal run', expect: 'finish', setup: withA0('normal') },
    { name: 'cancelled while the agent works', expect: 'cancel', cancelAfterEvents: 0, setup: withA0('stuck') },
    {
      name: 'the API answers 500 and echoes the request (cookie, csrf header, body)', expect: 'fail',
      setup: async () => {
        const b = await backend((q, res, body) => {
          if (q.url?.startsWith('/login')) { res.writeHead(302, { 'set-cookie': `session=${cookie}; Path=/`, location: '/' }); return void res.end(); }
          if (q.url === '/api/csrf_token') { res.writeHead(200, { 'content-type': 'application/json' }); return void res.end(JSON.stringify({ ok: true, token: csrf })); }
          res.writeHead(500, { 'content-type': 'application/json' }); res.end(echo(q, body));
        });
        return { connector: make(b.url), teardown: b.close };
      },
    },
    { name: 'the login is refused', expect: 'fail', setup: async () => { const b = await backend((q, res, body) => { res.writeHead(200); res.end(echo(q, body)); }); return { connector: make(b.url), teardown: b.close }; } },
  ];
  await check('agent-zero', user, [user, pass, cookie, csrf], scenarios, [DATA], make('http://127.0.0.1:1'));
});

test('openclaw (WebSocket) conforms: a normal run, a cancelled run, a refused token, and an address that carries a token in its query', async () => {
  const token = canary('octoken'), password = canary('ocpass');
  const make = (url: string, o: Record<string, unknown> = {}): Connector => builtinConnectors.openclaw!({ id: 'conf-oc', type: 'openclaw', options: { url, token, password, agentId: 'main', timeoutMs: 3000, ...o } } as AgentConfig);
  const scenarios: Scenario[] = [
    { name: 'a normal run', expect: 'finish', transcript: true, setup: async () => { const g = await fakeGateway({ token }); return { connector: make(g.url), teardown: g.close }; } },
    { name: 'cancelled while the gateway holds the run', expect: 'cancel', cancelAfterEvents: 0, cancelWithinMs: 3000, setup: async () => { const g = await fakeGateway({ token }); g.holdNextRun(); return { connector: make(g.url), teardown: g.close }; } },
    { name: 'the gateway refuses the token', expect: 'fail', setup: async () => { const g = await fakeGateway({ token: 'a-different-token' }); return { connector: make(g.url), teardown: g.close }; } },
    { name: 'the address is wrong and carries the token in its query string', expect: 'fail', setup: async () => ({ connector: make(`ws://127.0.0.1:1/ws?token=${token}`) }) },
  ];
  await check('openclaw', token, [token, password], scenarios, [DATA], make('ws://127.0.0.1:1'));
});

test('claude conforms: the documented stream, a search with tool cards, an API error and an in-stream error that echo the request, a dropped stream, a silent API cancelled', async () => {
  const key = canary('anthropic');
  const fx = (name: string) => readFileSync(new URL(`../fixtures/${name}.sse`, import.meta.url), 'utf8');
  const make = (url: string, o: Record<string, unknown> = {}): Connector => builtinConnectors.claude!({ id: 'conf-cl', type: 'claude', options: { apiKey: key, baseUrl: url, maxRetries: 0, webSearch: true, ...o } } as AgentConfig);
  const withBackend = (handler: Handler) => async () => { const b = await backend(handler); return { connector: make(b.url), teardown: b.close }; };
  const sseOf = (body: string): Handler => (_q, res) => { sse(res); res.end(body); };
  const scenarios: Scenario[] = [
    { name: 'the documented plain stream', expect: 'finish', setup: withBackend(sseOf(fx('claude-plain'))) },
    { name: 'thinking, a web search the API runs, citations', expect: 'finish', setup: withBackend(sseOf(fx('claude-search'))) },
    { name: 'a turn cut off at the token limit', expect: 'finish', setup: withBackend(sseOf(fx('claude-max-tokens'))) },
    { name: 'the API refuses and echoes the request (key header included)', expect: 'fail', setup: withBackend((q, res, b) => { res.writeHead(401, { 'content-type': 'application/json' }); res.end(echo(q, b)); }) },
    { name: 'the API refuses with an error whose message quotes the key', expect: 'fail', setup: withBackend((q, res) => { res.writeHead(400, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { type: 'invalid_request_error', message: `bad request from ${q.headers['x-api-key']}` } })); }) },
    { name: 'an error inside the stream, echoing the request', expect: 'fail', setup: withBackend((q, res, b) => { sse(res); res.write(`event: error\ndata: ${JSON.stringify({ type: 'error', error: { type: 'api_error', message: echo(q, b) } })}\n\n`); res.end(); }) },
    { name: 'the stream drops before the end', expect: 'fail', setup: withBackend(sseOf(fx('claude-plain').split('event: message_delta')[0]!)) },
    { name: 'silent API (pings only), cancelled', expect: 'cancel', cancelAfterEvents: 0, setup: withBackend((_q, res) => { sse(res); res.write('event: ping\ndata: {"type": "ping"}\n\n'); }) },
    { name: 'cancelled before the API answers at all', expect: 'cancel', setup: withBackend(() => undefined) },
    { name: 'nothing listens', expect: 'fail', setup: async () => ({ connector: make('http://127.0.0.1:1') }) },
  ];
  await check('claude', key, [key], scenarios, [DATA], make('http://127.0.0.1:1'));
});

test('the demo agent conforms: a normal answer, a table, and a long answer cancelled mid-way', async () => {
  const make = (): Connector => builtinConnectors.demo!({ id: 'conf-demo', type: 'demo', options: { delayMs: 1 } } as AgentConfig);
  const scenarios: Scenario[] = [
    { name: 'the introduction', expect: 'finish', setup: async () => ({ connector: make() }) },
    { name: 'a tool card', expect: 'finish', input: { message: 'tool' }, setup: async () => ({ connector: make() }) },
    { name: 'a long answer, cancelled after a few events', expect: 'cancel', input: { message: 'long' }, cancelAfterEvents: 5, setup: async () => ({ connector: builtinConnectors.demo!({ id: 'conf-demo2', type: 'demo', options: { delayMs: 5 } } as AgentConfig) }) },
  ];
  await check('demo', 'none', [canary('unused')], scenarios, [DATA], make());
});

test('the kit catches what it claims to: leaks (plain and encoded, in events, errors, logs and files), bad events, a deaf cancel, a silent failure, a capability that lies', async () => {
  const k = canary('leaky');
  const mk = (run: Connector['run'], extra: Partial<Connector> = {}): Connector => ({ run, ...extra });
  const one = async (name: string, expect: Scenario['expect'], connector: Connector, extra: Partial<Scenario> = {}, caps: string[] = []) =>
    runConformance({ type: 't', capabilities: caps as never, canaries: [k], scenarios: [{ name, expect, setup: async () => ({ connector }), ...extra }], logs: () => logged });
  const failed = (r: Awaited<ReturnType<typeof one>>, check: string) => r.checks.find((c) => c.check === check && !c.ok);

  // a leak in an event, in base64, in the error, in a log line, in a file
  assert.ok(failed(await one('ev', 'finish', mk(async function* () { yield { type: 'RAW', source: 's', data: `x ${k} y` }; })), 'no secret leaks'));
  assert.ok(failed(await one('b64', 'finish', mk(async function* () { yield { type: 'RAW', source: 's', data: Buffer.from(k).toString('base64') }; })), 'no secret leaks'));
  assert.ok(failed(await one('err', 'fail', mk(async function* () { throw new Error(`upstream said ${encodeURIComponent(k)}`); })), 'no secret leaks'));
  logged.length = 0;
  const r = await one('log', 'finish', mk(async function* () { console.warn(`key is ${k}`); }));
  assert.ok(failed(r, 'no secret leaks')); logged.length = 0;
  const dir = mkdtempSync(join(tmpdir(), 'conf-leak-')); (await import('node:fs')).writeFileSync(join(dir, 'state.json'), JSON.stringify({ k }));
  const rf = await runConformance({ type: 't', capabilities: [], canaries: [k], scanDirs: [dir], scenarios: [{ name: 'f', expect: 'finish', setup: async () => ({ connector: mk(async function* () { /* nothing */ }) }) }] });
  assert.ok(failed(rf, 'no secret leaks'));
  // a clean connector passes the same checks
  const clean = await one('clean', 'finish', mk(async function* () { yield { type: 'TEXT_MESSAGE_START', messageId: 'm', role: 'assistant' }; yield { type: 'TEXT_MESSAGE_CONTENT', messageId: 'm', delta: 'ok' }; yield { type: 'TEXT_MESSAGE_END', messageId: 'm' }; }));
  assert.ok(clean.ok, formatReport(clean));
  // events
  assert.ok(failed(await one('started', 'finish', mk(async function* () { yield { type: 'RUN_STARTED' } as never; })), 'events'));
  assert.ok(failed(await one('open', 'finish', mk(async function* () { yield { type: 'TEXT_MESSAGE_START', messageId: 'm', role: 'assistant' }; })), 'events'));
  assert.ok(failed(await one('orphan', 'finish', mk(async function* () { yield { type: 'TOOL_CALL_END', toolCallId: 'x' }; })), 'events'));
  assert.ok(failed(await one('shape', 'finish', mk(async function* () { yield { type: 'TEXT_MESSAGE_CONTENT', messageId: 1, delta: 2 } as never; })), 'events'));
  assert.ok(failed(await one('unknown', 'finish', mk(async function* () { yield { type: 'TELEPORT' } as never; })), 'events'));
  // the end of the run
  assert.ok(failed(await one('deaf', 'cancel', mk(async function* () { await new Promise((res) => setTimeout(res, 3000)); }), { cancelWithinMs: 200 }), 'ends within 200 ms of cancel'));
  assert.ok(failed(await one('quiet', 'fail', mk(async function* () { /* finishes although the agent failed */ })), 'fails with a message'));
  assert.ok(failed(await one('mute', 'fail', mk(async function* () { throw new Error(''); })), 'fails with a message'));
  // capabilities
  const caps = await one('c', 'finish', mk(async function* () { /* nothing */ }, { stop: async () => undefined }), {}, ['nudge']);
  assert.ok(failed(caps, 'capability stop') && failed(caps, 'capability nudge'));
  // a scenario whose setup throws is a failed check, not a crash of the kit
  const bad = await runConformance({ type: 't', capabilities: [], canaries: [k], scenarios: [{ name: 'boom', expect: 'finish', setup: async () => { throw new Error('no backend'); } }] });
  assert.ok(!bad.ok && bad.checks[0]!.check === 'setup');
});

test('checkEvents: what a well-formed run looks like', () => {
  const good = [
    { type: 'REASONING_CONTENT', messageId: 'm', delta: 'hm' }, { type: 'TOOL_CALL_START', toolCallId: 't', name: 'x' }, { type: 'TOOL_CALL_ARGS', toolCallId: 't', delta: '{}' },
    { type: 'TOOL_CALL_RESULT', toolCallId: 't', content: 'r' }, { type: 'TOOL_CALL_END', toolCallId: 't' }, { type: 'TEXT_MESSAGE_START', messageId: 'a', role: 'assistant' },
    { type: 'TEXT_MESSAGE_CONTENT', messageId: 'a', delta: 'x' }, { type: 'TEXT_MESSAGE_END', messageId: 'a' }, { type: 'CUSTOM', name: 'usage', value: {} }, { type: 'RAW', source: 's', data: 1 },
  ] as never[];
  assert.deepEqual(checkEvents(good, true), []);
  assert.equal(checkEvents(good.slice(0, 7), true).length, 1, 'a message left open');
  assert.equal(checkEvents(good.slice(0, 3), true).length, 1, 'a tool call left open');
  assert.equal(checkEvents(good.slice(0, 7), false).length, 0, 'a failed or cancelled run may leave things open');
});

test('redact helpers: forms, scrub and safe URLs', () => {
  const k = 'sk-test-0123456789abcdef';
  assert.ok(secretForms(k).length >= 2 && secretForms('a b&c=d/é').length >= 3, 'plain, URL-encoded and base64 forms');
  const text = `plain ${k} enc ${encodeURIComponent(k)} b64 ${Buffer.from(k).toString('base64')} h Authorization: Bearer abcdefghijklmnop`;
  const out = scrub(text, [k, undefined, 'abc']);
  assert.ok(!out.includes(k) && !out.includes(Buffer.from(k).toString('base64')) && !out.includes('abcdefghijklmnop'));
  assert.equal(scrub('keep abc here', ['abc']), 'keep abc here', 'a value under 4 characters is not tracked');
  assert.equal(safeUrlText('ws://user:pw@host:1/ws?token=zzz'), 'ws://host:1/ws');
  assert.equal(safeUrlText('not a url'), 'not a url');
});
