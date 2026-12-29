// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { builtinConnectors } from '../src/connectors/index.ts';
import { AgentBusyError, type AgentConfig, type Connector, type RunInput } from '../src/core/connector.ts';
import { canary, formatReport, runConformance, type Scenario } from '../src/core/conformance.ts';
import type { HubEventBody } from '../src/core/events.ts';
import { BUILTIN_CAPABILITIES } from '../src/server/describe.ts';
import { BUILTIN_SCHEMAS } from '../src/connectors/schemas.ts';
import { startRunner } from './cli-harness.ts';
import { test, until } from './harness.ts';

const logged: string[] = [];
for (const m of ['log', 'info', 'warn', 'error', 'debug'] as const) { const orig = console[m].bind(console); console[m] = (...a: unknown[]) => { logged.push(a.map(String).join(' ')); orig(...a); }; }

const fixture = (name: string) => readFileSync(new URL(`../fixtures/${name}.jsonl`, import.meta.url), 'utf8').split('\n').filter(Boolean);
const make = (o: Record<string, unknown>): Connector => builtinConnectors.cli!({ id: 'cli1', type: 'cli', options: { preset: 'codex', model: 'chat', gatewayUrl: 'http://gateway.test:4000/v1', ...o } } as AgentConfig);
const input = (message: string, over: Partial<RunInput> = {}): RunInput => ({ threadId: 't1', runId: 'r1', message, history: [], signal: new AbortController().signal, ...over });
const collect = async (it: AsyncIterable<HubEventBody>) => { const out: HubEventBody[] = []; for await (const e of it) out.push(e); return out; };
const types = (ev: HubEventBody[]) => ev.map((e) => e.type);
const text = (ev: HubEventBody[]) => ev.filter((e) => e.type === 'TEXT_MESSAGE_CONTENT').map((e: any) => e.delta).join('');
const usage = (ev: HubEventBody[]) => (ev.find((e) => e.type === 'CUSTOM' && (e as any).name === 'usage') as any)?.value;

/** A stand-in for the runner that records what the connector sent and answers with canned frames. */
async function fakeRunner(frames: (body: any, n: number) => any[], opts: { status?: number; error?: string; hang?: boolean } = {}) {
  const seen: { path: string; headers: Record<string, any>; body?: any }[] = [];
  const server: Server = createServer((req, res) => {
    let raw = ''; req.on('data', (c) => (raw += c));
    req.on('end', () => {
      let body: any; try { body = JSON.parse(raw); } catch { /* none */ }
      seen.push({ path: req.url!, headers: req.headers, body });
      if (req.url!.endsWith('/cancel')) { res.writeHead(202, { 'content-type': 'application/json' }); return void res.end('{"ok":true}'); }
      if (opts.status && opts.status !== 200) { res.writeHead(opts.status, { 'content-type': 'application/json' }); return void res.end(JSON.stringify({ error: opts.error ?? 'refused' })); }
      res.writeHead(200, { 'content-type': 'application/x-ndjson' });
      res.write(JSON.stringify({ t: 'start', runId: '11111111-1111-1111-1111-111111111111' }) + '\n');
      for (const f of frames(body, seen.length)) res.write(JSON.stringify(f) + '\n');
      if (opts.hang) return;
      res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { seen, url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, close: () => { server.closeAllConnections(); server.close(); } };
}
const framesOf = (name: string, exit: object = { code: 0, signal: null, reason: 'done' }) => [...fixture(name).map((line) => ({ t: 'out', line })), { t: 'exit', ...exit }];

test('the request: preset, prompt, model, gateway and key go to the runner with its own token, in the user\'s workspace; no command is ever sent', async () => {
  const rn = await fakeRunner(() => framesOf('cli-codex-tool'));
  try {
    await collect(make({ runnerUrl: rn.url, runnerToken: 'tok-0123456789abcdef', apiKey: 'sk-gw-0123456789', project: 'proj-a', timeoutSeconds: 120 }).run(input('hello there', { userId: 'ann' })));
    const r = rn.seen[0]!;
    assert.equal(r.path, '/v1/runs'); assert.equal(r.headers.authorization, 'Bearer tok-0123456789abcdef');
    assert.deepEqual(r.body, { preset: 'codex', prompt: 'hello there', model: 'chat', baseUrl: 'http://gateway.test:4000/v1', apiKey: 'sk-gw-0123456789', workspace: { user: 'ann', project: 'proj-a' }, timeoutSec: 120 });
    assert.ok(!('command' in r.body) && !('args' in r.body) && !('argv' in r.body));
  } finally { rn.close(); }
});

test('events of a codex run: a shell card with its output, the answer, exact usage; the session id is kept and the next turn resumes it', async () => {
  const rn = await fakeRunner(() => framesOf('cli-codex-tool'));
  try {
    const c = make({ runnerUrl: rn.url, runnerToken: 'tok-0123456789abcdef' });
    const ev = await collect(c.run(input('run echo', { history: [] })));
    assert.deepEqual(types(ev), ['ACTIVITY', 'TOOL_CALL_START', 'TOOL_CALL_ARGS', 'TOOL_CALL_END', 'TOOL_CALL_RESULT', 'TEXT_MESSAGE_START', 'TEXT_MESSAGE_CONTENT', 'TEXT_MESSAGE_END', 'CUSTOM']);
    assert.equal(text(ev), 'The command printed spike-ok.');
    assert.deepEqual(usage(ev), { prompt_tokens: 222, completion_tokens: 44, input_tokens: 222, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 });
    assert.equal(rn.seen[0]!.body.sessionId, undefined);
    await collect(c.run(input('and now?', { history: [{ role: 'user', text: 'run echo' }, { role: 'assistant', text: 'done' }], runId: 'r2' })));
    assert.equal(rn.seen[1]!.body.sessionId, '01a1cac5-8b1f-76a0-bbaf-f446dcb1e91f', 'the CLI\'s own session is resumed');
    assert.equal(rn.seen[1]!.body.prompt, 'and now?', 'the history is not resent when the agent has its session');
    const other = await collect(c.run(input('different chat', { threadId: 't2', history: [{ role: 'user', text: 'earlier question' }, { role: 'assistant', text: 'earlier answer' }] })));
    assert.ok(other.length);
    assert.equal(rn.seen[2]!.body.sessionId, undefined);
    assert.match(rn.seen[2]!.body.prompt, /Earlier in this conversation:\nUser: earlier question\n\nAssistant: earlier answer\n\nNew message from the user:\ndifferent chat/, 'a chat with no known session gets its history in front of the message');
  } finally { rn.close(); }
});

test('qwen code and opencode runs map the same way', async () => {
  for (const [preset, fx, sid] of [['qwen-code', 'cli-qwen-tool', '213fe7c5-59e0-4260-9447-455e1e0d1ec0'], ['opencode', 'cli-opencode-tool', 'ses_e35399b25ffehefjR3oBDgf2r8']] as const) {
    const rn = await fakeRunner(() => framesOf(fx));
    try {
      const c = make({ runnerUrl: rn.url, runnerToken: 'tok-0123456789abcdef', preset });
      const ev = await collect(c.run(input('go')));
      assert.equal(text(ev), 'The command printed spike-ok.', preset); assert.ok(types(ev).includes('TOOL_CALL_RESULT'), preset); assert.equal(usage(ev).completion_tokens, 44, preset);
      await collect(c.run(input('again', { runId: 'r2' }))); assert.equal(rn.seen[1]!.body.sessionId, sid, preset);
    } finally { rn.close(); }
  }
});

test('failures say what is wrong, in words: a refused token, a busy runner, an unreachable runner, a missing setting, exits, limits, an agent error', async () => {
  const fail = async (c: Connector, pattern: RegExp, msg = 'hi') => { await assert.rejects(collect(c.run(input(msg))), pattern); };
  const rn401 = await fakeRunner(() => [], { status: 401 });
  try { await fail(make({ runnerUrl: rn401.url, runnerToken: 'tok-0123456789abcdef' }), /runner refused the token \(401\)/); } finally { rn401.close(); }
  const rn429 = await fakeRunner(() => [], { status: 429, error: 'too many runs at once (limit 2)' });
  try { // a full runner is "busy", not a failure: the hub waits and tries again (AgentBusyError)
    await assert.rejects(collect(make({ runnerUrl: rn429.url, runnerToken: 'tok-0123456789abcdef' }).run(input('hi'))), (e: unknown) => e instanceof AgentBusyError && /runner is busy: too many runs at once/.test((e as Error).message));
  } finally { rn429.close(); }
  await fail(make({ runnerUrl: 'http://127.0.0.1:1', runnerToken: 'tok-0123456789abcdef' }), /could not reach the runner at http:\/\/127\.0\.0\.1:1/);
  await fail(make({ runnerToken: 'tok-0123456789abcdef' }), /no runner configured/);
  await fail(make({ runnerUrl: 'http://x.test' }), /no runner token/);
  await fail(make({ runnerUrl: 'http://x.test', runnerToken: 'tok-0123456789abcdef', preset: 'vim' }), /unknown preset "vim"/);
  await fail(make({ runnerUrl: 'http://x.test', runnerToken: 'tok-0123456789abcdef' }), /message is empty/, '  ');
  const cases: [object[], RegExp][] = [
    [[{ t: 'exit', code: null, signal: 'SIGTERM', reason: 'timeout' }], /longer than the time limit/],
    [[{ t: 'exit', code: null, signal: 'SIGTERM', reason: 'idle' }], /printed nothing for too long/],
    [[{ t: 'exit', code: null, signal: 'SIGTERM', reason: 'output-limit' }], /more output than the runner allows/],
    [[{ t: 'err', line: 'spawn codex ENOENT' }, { t: 'exit', code: null, signal: null, reason: 'spawn-failed' }], /could not start codex: spawn codex ENOENT/],
    [[{ t: 'err', line: 'bad news' }, { t: 'exit', code: 3, signal: null, reason: 'done' }], /codex exited with code 3: bad news/],
    [[{ t: 'out', line: '{"type":"turn.started"}' }, { t: 'exit', code: 0, signal: null, reason: 'done' }], /finished without saying anything/],
    [[{ t: 'out', line: '{"type":"turn.failed","error":{"message":"rate limited (429)"}}' }, { t: 'exit', code: 1, signal: null, reason: 'done' }], /rate limited \(429\)/],
    [[{ t: 'out', line: '{"type":"thread.started","thread_id":"x"}' }], /without an exit report/],
  ];
  for (const [frames, pattern] of cases) { const rn = await fakeRunner(() => frames); try { await fail(make({ runnerUrl: rn.url, runnerToken: 'tok-0123456789abcdef' }), pattern); } finally { rn.close(); } }
});

test('a dead gateway: codex only says "Reconnecting"; the connector cancels the run and says what is wrong instead of waiting for the time limit', async () => {
  const rn = await fakeRunner(() => [...fixture('cli-codex-down').map((line) => ({ t: 'out', line })), ...Array.from({ length: 50 }, () => ({ t: 'out', line: '{"type":"error","message":"Reconnecting... waiting for network"}' }))]);
  try {
    await assert.rejects(collect(make({ runnerUrl: rn.url, runnerToken: 'tok-0123456789abcdef' }).run(input('hi'))), /model gateway is not answering/);
  } finally { rn.close(); }
});

test('stop asks the runner to cancel the run, and aborting ends the run as cancelled', async () => {
  const rn = await fakeRunner(() => framesOf('cli-codex-tool').slice(0, -1), { hang: true }); // it works, and never exits by itself
  try {
    const c = make({ runnerUrl: rn.url, runnerToken: 'tok-0123456789abcdef' });
    let events = 0;
    const settled = (async () => { for await (const _ of c.run(input('long job'))) events++; })().then(() => 'done', (e) => String(e.message));
    await until(() => events > 0, 'the run to be under way');
    await c.stop!('t1');
    assert.equal(await settled, 'cancelled');
    assert.ok(rn.seen.some((s) => s.path === '/v1/runs/11111111-1111-1111-1111-111111111111/cancel'), 'the runner was told to kill the process group');
  } finally { rn.close(); }
});

test('the manifest side: the connector declares what it does, has a schema with the two secrets, and a user-scope key', () => {
  assert.deepEqual(BUILTIN_CAPABILITIES.cli, ['stream', 'reasoning', 'tools', 'stop', 'usage', 'history-hub']);
  const s = BUILTIN_SCHEMAS.cli!;
  assert.deepEqual(s.required, ['preset', 'model', 'gatewayUrl']); // the runner address and token: only for a runner of your own (a managed one gets both), so the connector checks them
  assert.equal((s.properties.runnerToken as any)['x-secret'], true); assert.equal((s.properties.apiKey as any)['x-secret'], true); assert.equal((s.properties.apiKey as any)['x-scope'], 'user');
  assert.deepEqual((s.properties.preset as any).enum, ['codex', 'qwen-code', 'opencode', 'claude-code']);
});

test('the connector conforms against the real runner: four agents\' captured streams, agent errors that print the key, a dead gateway, a refused token, a stuck agent cancelled', async () => {
  const gatewayKey = canary('gateway'), token = 'runner-token-0123456789abcdef', wrongToken = canary('wrongtoken');
  const rn = await startRunner({ idleSeconds: 20 });
  const alone = await startRunner({ idleSeconds: 20, presets: ['claude-code'], commands: { 'claude-code': rn.cfg.commands.codex! } }); // claude-code never shares a runner (EXCLUSIVE_PRESETS)
  const mk = (o: Record<string, unknown> = {}) => make({ runnerUrl: rn.url, runnerToken: token, apiKey: gatewayKey, ...o });
  const at = (preset: string, message: string, over: Record<string, unknown> = {}) => ({ input: { message }, setup: async () => ({ connector: mk({ preset, ...over }) }) });
  const scenarios: Scenario[] = [
    { name: 'codex captured stream', expect: 'finish', ...at('codex', 'FIXTURE:cli-codex-tool') },
    { name: 'qwen code captured stream', expect: 'finish', ...at('qwen-code', 'FIXTURE:cli-qwen-tool') },
    { name: 'opencode captured stream', expect: 'finish', ...at('opencode', 'FIXTURE:cli-opencode-tool') },
    { name: 'claude code captured stream, on a runner of its own', expect: 'finish', ...at('claude-code', 'FIXTURE:cli-claude-tool', { runnerUrl: alone.url }) },
    { name: 'the agent prints the gateway key on stdout and stderr and exits 1', expect: 'fail', ...at('codex', 'LEAK') },
    { name: 'the agent exits non-zero', expect: 'fail', ...at('opencode', 'EXIT:2') },
    { name: 'codex against a dead gateway', expect: 'fail', ...at('codex', 'FIXTURE:cli-codex-down') },
    { name: 'qwen code against a dead gateway', expect: 'fail', ...at('qwen-code', 'FIXTURE:cli-qwen-down') },
    { name: 'the runner refuses a wrong token (which is also a canary)', expect: 'fail', input: { message: 'hello' }, setup: async () => ({ connector: mk({ runnerToken: wrongToken }) }) },
    { name: 'a stuck agent, cancelled after its first line', expect: 'cancel', cancelAfterEvents: 0, cancelWithinMs: 5000, ...at('codex', 'HANG') },
    { name: 'a silent agent, cancelled right away', expect: 'cancel', cancelWithinMs: 5000, ...at('qwen-code', 'SILENT') },
    { name: 'nothing listens at the runner address', expect: 'fail', input: { message: 'hello' }, setup: async () => ({ connector: make({ runnerUrl: 'http://127.0.0.1:1', runnerToken: token, apiKey: gatewayKey }) }) },
  ];
  try {
    logged.length = 0;
    const report = await runConformance({ type: 'cli', capabilities: BUILTIN_CAPABILITIES.cli!, canaries: [gatewayKey, token, wrongToken], scenarios, logs: () => logged, connectorForCapabilities: mk() });
    assert.ok(report.ok, formatReport(report));
  } finally { rn.close(); alone.close(); }
});
