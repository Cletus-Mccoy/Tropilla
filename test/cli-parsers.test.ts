// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createParser, PRESET_IDS } from '../src/connectors/cli-parsers.ts';
import type { HubEventBody } from '../src/core/events.ts';
import { test } from './harness.ts';

// Real captures (2026-11-11) of Codex 0.167.1, Qwen Code 0.27.2 and OpenCode 1.19.5 running one shell command through a mock
// OpenAI-compatible gateway (fixtures/cli-*.jsonl; paths and ids scrubbed). The agents' own models were the mock's canned answers: these
// tests pin what each CLI's event stream looks like and how it becomes hub events, not how well a model uses tools.
const lines = (name: string) => readFileSync(new URL(`../fixtures/${name}.jsonl`, import.meta.url), 'utf8').split('\n').filter(Boolean);
function run(preset: string, name: string) {
  const p = createParser(preset, 'run1');
  const ev: HubEventBody[] = [];
  for (const l of lines(name)) ev.push(...p.feed(l));
  ev.push(...p.end());
  return { p, ev };
}
const types = (ev: HubEventBody[]) => ev.map((e) => e.type);
const text = (ev: HubEventBody[]) => ev.filter((e) => e.type === 'TEXT_MESSAGE_CONTENT').map((e: any) => e.delta).join('');

test('the preset list is the four agents', () => assert.deepEqual(PRESET_IDS, ['codex', 'qwen-code', 'opencode', 'claude-code']));

test('codex: a shell call and the answer; the thread id is the session; usage counts cached tokens inside the prompt; the metadata notice is not an error', () => {
  const { p, ev } = run('codex', 'cli-codex-tool');
  assert.deepEqual(types(ev), ['ACTIVITY', 'TOOL_CALL_START', 'TOOL_CALL_ARGS', 'TOOL_CALL_END', 'TOOL_CALL_RESULT', 'TEXT_MESSAGE_START', 'TEXT_MESSAGE_CONTENT', 'TEXT_MESSAGE_END']);
  const start = ev.find((e) => e.type === 'TOOL_CALL_START') as any;
  assert.equal(start.name, 'shell');
  assert.deepEqual(JSON.parse((ev.find((e) => e.type === 'TOOL_CALL_ARGS') as any).delta), { command: "/bin/bash -lc 'echo spike-ok'" });
  assert.equal((ev.find((e) => e.type === 'TOOL_CALL_RESULT') as any).content, 'spike-ok\n');
  assert.equal(text(ev), 'The command printed spike-ok.');
  assert.equal(p.sessionId, '01a1cac5-8b1f-76a0-bbaf-f446dcb1e91f');
  assert.deepEqual(p.usage, { prompt_tokens: 222, completion_tokens: 44, input_tokens: 222, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 });
  assert.equal(p.error, undefined);
});

test('codex: a dead gateway makes the agent say "Reconnecting" forever; after four the parser calls the run hopeless, once-only activity before that', () => {
  const p = createParser('codex', 'run1');
  const ev: HubEventBody[] = [];
  let fatalAt = -1;
  lines('cli-codex-down').forEach((l, i) => { ev.push(...p.feed(l)); if (p.fatal && fatalAt < 0) fatalAt = i; });
  ev.push(...p.end());
  assert.ok(p.fatal, 'fatal after repeated reconnects');
  assert.match(p.error!, /model gateway is not answering/);
  assert.equal(ev.filter((e: any) => e.type === 'ACTIVITY' && /not answering/.test(e.activity)).length, 1, 'one notice, not one per retry');
});

test('codex: turn.failed is the error; a top-level error alone does not fail a run that completes', () => {
  const p = createParser('codex', 'r');
  p.feed('{"type":"thread.started","thread_id":"t1"}');
  p.feed('{"type":"error","message":"stream disconnected, retrying"}');
  p.feed('{"type":"turn.completed","usage":{"input_tokens":5,"output_tokens":1}}');
  p.end();
  assert.equal(p.error, undefined);
  const q = createParser('codex', 'r');
  q.feed('{"type":"turn.started"}'); q.feed('{"type":"turn.failed","error":{"message":"rate limited (429)"}}'); q.end();
  assert.equal(q.error, 'rate limited (429)');
  const w = createParser('codex', 'r');
  w.feed('{"type":"error","message":"boom"}'); w.end();
  assert.equal(w.error, 'boom', 'an error and no completed turn is a failure');
});

test('codex: file changes, an MCP call, a web search and a plan become tool cards and activity', () => {
  const p = createParser('codex', 'r');
  const ev = [
    ...p.feed('{"type":"item.completed","item":{"id":"a","type":"file_change","changes":[{"path":"src/x.ts","kind":"update"}],"status":"completed"}}'),
    ...p.feed('{"type":"item.completed","item":{"id":"b","type":"mcp_tool_call","server":"docs","tool":"search","arguments":{"q":"x"},"result":{"content":"hit"},"status":"completed"}}'),
    ...p.feed('{"type":"item.completed","item":{"id":"c","type":"web_search","query":"tropilla"}}'),
    ...p.feed('{"type":"item.updated","item":{"id":"d","type":"todo_list","items":[{"text":"one","completed":true},{"text":"two","completed":false}]}}'),
    ...p.end(),
  ];
  const names = ev.filter((e) => e.type === 'TOOL_CALL_START').map((e: any) => e.name);
  assert.deepEqual(names, ['file_change', 'docs.search', 'web_search']);
  assert.equal((ev.find((e) => e.type === 'TOOL_CALL_RESULT' && (e as any).toolCallId === 'a') as any).content, 'update src/x.ts');
  assert.deepEqual((ev.find((e) => e.type === 'ACTIVITY') as any).detail, ['[x] one', '[ ] two']);
});

test('qwen code: streamed blocks become text and a tool card in order, the tool result is attached, the whole assistant messages are not repeated', () => {
  const { p, ev } = run('qwen-code', 'cli-qwen-tool');
  assert.deepEqual(types(ev), ['TOOL_CALL_START', 'TOOL_CALL_ARGS', 'TOOL_CALL_END', 'TOOL_CALL_RESULT', 'TEXT_MESSAGE_START', 'TEXT_MESSAGE_CONTENT', 'TEXT_MESSAGE_CONTENT', 'TEXT_MESSAGE_CONTENT', 'TEXT_MESSAGE_CONTENT', 'TEXT_MESSAGE_END']);
  assert.equal((ev[0] as any).name, 'run_shell_command');
  assert.equal((ev.find((e) => e.type === 'TOOL_CALL_RESULT') as any).content, 'spike-ok');
  assert.equal(text(ev), 'The command printed spike-ok.');
  assert.equal(p.sessionId, '213fe7c5-59e0-4260-9447-455e1e0d1ec0');
  assert.deepEqual(p.usage, { prompt_tokens: 222, completion_tokens: 44, input_tokens: 222, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 });
  assert.equal(p.error, undefined);
});

test('qwen code: an unreachable gateway ends in a result with is_error: that is the error, and the "[API Error" text is not shown as an answer', () => {
  const { p, ev } = run('qwen-code', 'cli-qwen-down');
  assert.match(p.error!, /Connection error.*ECONNREFUSED/);
  assert.equal(text(ev), '', 'the error text the agent printed as a message is not an answer');
});

test('opencode: a tool part with its output and a whole text part; the session id is on every line; tokens from each step add up', () => {
  const { p, ev } = run('opencode', 'cli-opencode-tool');
  assert.deepEqual(types(ev), ['TOOL_CALL_START', 'TOOL_CALL_ARGS', 'TOOL_CALL_END', 'TOOL_CALL_RESULT', 'TEXT_MESSAGE_START', 'TEXT_MESSAGE_CONTENT', 'TEXT_MESSAGE_END']);
  assert.equal((ev[0] as any).name, 'bash');
  assert.deepEqual(JSON.parse((ev[1] as any).delta), { command: 'echo spike-ok' });
  assert.equal((ev[3] as any).content, 'spike-ok\n');
  assert.equal(text(ev), 'The command printed spike-ok.');
  assert.equal(p.sessionId, 'ses_e35399b25ffehefjR3oBDgf2r8');
  assert.deepEqual(p.usage, { prompt_tokens: 222, completion_tokens: 44, input_tokens: 222, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 });
});

test('opencode: an error event is the error; a failing tool is a result, not a failed run', () => {
  const p = createParser('opencode', 'r');
  const ev = p.feed('{"type":"tool_use","sessionID":"s","part":{"type":"tool","tool":"bash","callID":"c1","state":{"status":"error","input":{"command":"false"},"error":"exit 1"}}}');
  assert.equal((ev.at(-1) as any).content, 'error: exit 1');
  assert.equal(p.error, undefined);
  p.feed('{"type":"error","sessionID":"s","error":{"name":"APIError","data":{"message":"model not found"}}}');
  assert.equal(p.error, 'model not found');
});

test('a line that is not JSON goes out as RAW (nothing the agent said is lost); an unknown event is dropped; end() closes an open tool call', () => {
  for (const preset of PRESET_IDS) {
    const p = createParser(preset, 'r');
    const ev = p.feed('Warning: something on stdout');
    assert.equal(ev[0]!.type, 'RAW'); assert.equal((ev[0] as any).source, `cli:${preset}`);
    assert.deepEqual(p.feed('{"type":"some_future_event","x":1}'), []);
  }
  const p = createParser('qwen-code', 'r');
  p.feed('{"type":"stream_event","event":{"type":"message_start","message":{"id":"m"}}}');
  p.feed('{"type":"stream_event","event":{"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"t1","name":"read_file"}}}');
  assert.deepEqual(p.end(), [{ type: 'TOOL_CALL_END', toolCallId: 't1' }], 'a stopped run leaves no open tool call');
});

test('an unknown preset is refused', () => assert.throws(() => createParser('nope', 'r'), /unknown preset/));

// A live run on 2026-11-11 (Qwen Code against a vLLM model) showed the answer twice: this Qwen Code sends no message id at message_start, so the
// whole assistant message that follows the stream was taken for a new message. Models also start their answers with blank lines.
function feedAll(preset: string, objs: unknown[]) {
  const p = createParser(preset, 'run1');
  const ev: HubEventBody[] = [];
  for (const o of objs) ev.push(...p.feed(JSON.stringify(o)));
  ev.push(...p.end());
  return ev;
}
const messages = (ev: HubEventBody[]) => ev.filter((e) => e.type === 'TEXT_MESSAGE_START').length;

test('qwen code: a streamed answer is shown once even when message_start carries no id, and its leading blank lines are dropped', () => {
  const ev = feedAll('qwen-code', [
    { type: 'stream_event', event: { type: 'message_start', message: {} } },
    { type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
    { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '\n\n' } } },
    { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } } },
    { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } },
    { type: 'stream_event', event: { type: 'message_stop' } },
    { type: 'assistant', message: { id: 'abc', content: [{ type: 'text', text: '\n\nok' }] } },
    { type: 'result', is_error: false, usage: { input_tokens: 10, output_tokens: 2 } },
  ]);
  assert.equal(messages(ev), 1);
  assert.equal(text(ev), 'ok');
  assert.deepEqual(types(ev).filter((t) => t.startsWith('TEXT_')), ['TEXT_MESSAGE_START', 'TEXT_MESSAGE_CONTENT', 'TEXT_MESSAGE_END']);
});

test('qwen code: two streamed messages with no ids are each shown once, and a block that only holds blank lines is not a message', () => {
  const stream = (t: string) => [
    { type: 'stream_event', event: { type: 'message_start', message: {} } },
    { type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
    { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: t } } },
    { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } },
    { type: 'assistant', message: { id: `m-${t.length}`, content: [{ type: 'text', text: t }] } },
  ];
  const ev = feedAll('qwen-code', [...stream('first'), ...stream('\n\n'), ...stream('second')]);
  assert.equal(messages(ev), 2);
  assert.equal(text(ev), 'firstsecond');
});

test('opencode: a text part that is only blank lines is not a message, and the others lose their leading blank lines', () => {
  const part = (id: string, t: string) => ({ type: 'text', sessionID: 's', part: { id, type: 'text', text: t } });
  const ev = feedAll('opencode', [part('p1', '\n\n'), part('p2', '\n\nIt printed hello')]);
  assert.equal(messages(ev), 1);
  assert.equal(text(ev), 'It printed hello');
});

// The real shape of a Qwen Code run (captured live 2026-11-11 against a vLLM model, ids shortened): message_start names the first message, and
// an `assistant` event follows EACH streamed content block with an id of its own (the thinking block's, then the text block's). The 0.13.1 fix
// matched by "a stream since the last assistant message" and showed the answer twice because the thinking block's whole message used it up.
test('qwen code: a whole assistant message follows every streamed block with its own id; the text is shown once', () => {
  const ev = feedAll('qwen-code', [
    { type: 'system', subtype: 'init', session_id: 's1' },
    { type: 'stream_event', event: { type: 'message_start', message: { id: 'A' } } },
    { type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } } },
    { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'hm' } } },
    { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } },
    { type: 'assistant', message: { id: 'A', content: [{ type: 'thinking', thinking: 'hm' }] } },
    { type: 'stream_event', event: { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } } },
    { type: 'stream_event', event: { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: '\n\nok' } } },
    { type: 'stream_event', event: { type: 'content_block_stop', index: 1 } },
    { type: 'assistant', message: { id: 'B', content: [{ type: 'text', text: '\n\nok' }] } },
    { type: 'stream_event', event: { type: 'message_stop' } },
    { type: 'result', is_error: false, result: '\n\nok', usage: { input_tokens: 12692, output_tokens: 22 } },
  ]);
  assert.equal(messages(ev), 1);
  assert.equal(text(ev), 'ok');
});

test('qwen code: a tool call after a streamed text block, each with its whole message, becomes one text and one card', () => {
  const ev = feedAll('qwen-code', [
    { type: 'stream_event', event: { type: 'message_start', message: { id: 'A' } } },
    { type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
    { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Running it' } } },
    { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } },
    { type: 'assistant', message: { id: 'A', content: [{ type: 'text', text: 'Running it' }] } },
    { type: 'stream_event', event: { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 't1', name: 'run_shell_command' } } },
    { type: 'stream_event', event: { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"command":"echo hi"}' } } },
    { type: 'stream_event', event: { type: 'content_block_stop', index: 1 } },
    { type: 'assistant', message: { id: 'B', content: [{ type: 'tool_use', id: 't1', name: 'run_shell_command', input: { command: 'echo hi' } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'hi\n' }] } },
    { type: 'result', is_error: false, usage: { input_tokens: 5, output_tokens: 3 } },
  ]);
  assert.equal(messages(ev), 1);
  assert.equal(text(ev), 'Running it');
  assert.equal(ev.filter((e) => e.type === 'TOOL_CALL_START').length, 1);
});

// Captured 2026-12-05 from Claude Code 2.1.316 reading a two-line file (paths scrubbed).
test('claude-code: a read call, the streamed answer once, the session id and usage with cache tokens', () => {
  const { p, ev } = run('claude-code', 'cli-claude-tool');
  assert.equal((ev.find((e) => e.type === 'TOOL_CALL_START') as any).name, 'Read');
  assert.equal(ev.filter((e) => e.type === 'TOOL_CALL_START').length, 1, 'the repeated assistant message adds nothing');
  assert.equal(ev.filter((e) => e.type === 'TEXT_MESSAGE_START').length, 1);
  assert.match((ev.find((e) => e.type === 'TOOL_CALL_RESULT') as any).content, /alpha/);
  assert.match(text(ev), /alpha[\s\S]*beta/);
  assert.ok(p.sessionId);
  assert.ok(p.usage!.completion_tokens > 0);
  const u = p.usage!;
  assert.equal(u.prompt_tokens, (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0));
  assert.equal(p.error, undefined);
});
