// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { mapAgentEvent, openclaw, sameSession } from '../src/connectors/openclaw-ws.ts';
import type { HubEventBody } from '../src/core/events.ts';
import { fakeGateway } from './fake-gateway.ts';
import { limit, test } from './harness.ts';

/**
 * The OpenClaw event stream as a live gateway sends it (fixtures/openclaw-*.jsonl, captured 2026-11-10 from a hub run, session and run ids
 * replaced). The gateway tags events with the canonical key `agent:<agentId>:<key>`: a connector that compares the plain key never sees
 * one of them, and the run hangs open until the time limit.
 */
const collect = async (it: AsyncIterable<HubEventBody>) => { const out: HubEventBody[] = []; for await (const e of it) out.push(e); return out; };
const input = (threadId: string, message: string) => ({ threadId, runId: 'r1', message, history: [], signal: new AbortController().signal });
const fixture = (name: string) => readFileSync(fileURLToPath(new URL(`../fixtures/openclaw-${name}.jsonl`, import.meta.url)), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { event: string; payload: any });
const textOf = (ev: HubEventBody[]) => ev.filter((e) => e.type === 'TEXT_MESSAGE_CONTENT').map((e: any) => e.delta).join('');

async function replayRun(replay: { event: string; payload: any }[], extra: Record<string, unknown> = {}, stopBefore?: (r: { event: string; payload: any }) => boolean) {
  const gw = await fakeGateway({ token: 't', canonicalPrefix: 'agent:main:', replay, ...(stopBefore ? { replayStopBefore: stopBefore } : {}) });
  const conn = openclaw({ id: 'oc', type: 'openclaw', options: { url: gw.url, token: 't', agentId: 'main', maxSeconds: 20, ...extra } });
  try { return await collect(conn.run(input('th1', 'hello'))); } finally { conn.close?.(); gw.close(); }
}

test('events tagged with the canonical session key (agent:main:hub-x) reach the run: it gets its text and ends', async () => {
  const gw = await fakeGateway({ token: 't', canonicalPrefix: 'agent:main:' });
  const conn = openclaw({ id: 'oc', type: 'openclaw', options: { url: gw.url, token: 't', agentId: 'main', maxSeconds: 20 } });
  try {
    const ev = await collect(conn.run(input('th1', 'hello')));
    assert.equal(textOf(ev), 'Gateway says: hello');
    assert.equal(ev.at(-1)!.type, 'TEXT_MESSAGE_END');
    assert.ok(ev.some((e) => e.type === 'TOOL_CALL_START'));
  } finally { conn.close?.(); gw.close(); }
});

test('sameSession: the plain key, the canonical key and a key ending in :<key> match; another session and a key-less payload are handled', () => {
  assert.ok(sameSession({ sessionKey: 'hub-a' }, 'hub-a'));
  assert.ok(sameSession({ sessionKey: 'agent:main:hub-a' }, 'hub-a'));
  assert.ok(sameSession({ sessionKey: 'agent:main:hub-a' }, 'hub-a', 'agent:main:hub-a'));
  assert.ok(sameSession({ session: { key: 'agent:main:hub-a' } }, 'hub-a'));
  assert.ok(!sameSession({ sessionKey: 'agent:main:hub-b' }, 'hub-a'));
  assert.ok(!sameSession({ sessionKey: 'agent:main:xhub-a' }, 'hub-a'), 'a longer key that merely ends in the same letters is another session');
  assert.ok(sameSession({}, 'hub-a'));
});

test('a recorded plain answer: one text message, nothing unmapped, no zero usage stored', async () => {
  const ev = await replayRun(fixture('pong'));
  assert.deepEqual(ev.filter((e) => e.type !== 'ACTIVITY').map((e) => e.type), ['TEXT_MESSAGE_START', 'TEXT_MESSAGE_CONTENT', 'TEXT_MESSAGE_END']);
  assert.equal(textOf(ev), 'pong');
  assert.equal(ev.filter((e) => e.type === 'RAW' || e.type === 'CUSTOM').length, 0, 'lifecycle, run_status and the "usage unavailable" report are not stored as such');
  assert.ok(ev.findIndex((e) => e.type === 'ACTIVITY') < ev.findIndex((e) => e.type === 'TEXT_MESSAGE_START'), 'the gateway\'s progress steps come before the text, as status lines');
});

test('a recorded run with a shell tool: the call, its arguments and output, then the answer, in that order', async () => {
  const ev = await replayRun(fixture('tool'));
  const start = ev.find((e) => e.type === 'TOOL_CALL_START') as any;
  assert.equal(start.name, 'exec');
  const args = ev.filter((e) => e.type === 'TOOL_CALL_ARGS').map((e: any) => e.delta).join('');
  assert.match(args, /echo tropilla-probe-42/);
  const result = ev.find((e) => e.type === 'TOOL_CALL_RESULT') as any;
  assert.equal(result.toolCallId, start.toolCallId);
  assert.equal(result.content, 'tropilla-probe-42');
  assert.equal(ev.filter((e) => e.type === 'TOOL_CALL_END').length, 1, 'the partial-output "update" events are not extra ends');
  assert.equal(textOf(ev), 'It printed:\n\n```\ntropilla-probe-42\n```');
  assert.ok(ev.findIndex((e) => e.type === 'TOOL_CALL_END') < ev.findIndex((e) => e.type === 'TEXT_MESSAGE_START'));
  assert.equal(ev.filter((e) => e.type === 'RAW').length, 0, 'item and command_output repeat the tool events and are dropped');
  assert.equal(ev.at(-1)!.type, 'TEXT_MESSAGE_END');
});

test('a recorded run with two tool calls at once: both are opened, resulted and closed, the summary comes last', async () => {
  const ev = await replayRun(fixture('multi'));
  const starts = ev.filter((e) => e.type === 'TOOL_CALL_START') as any[];
  assert.equal(starts.length, 2);
  assert.notEqual(starts[0].toolCallId, starts[1].toolCallId);
  for (const s of starts) {
    assert.ok(ev.some((e: any) => e.type === 'TOOL_CALL_RESULT' && e.toolCallId === s.toolCallId));
    assert.ok(ev.some((e: any) => e.type === 'TOOL_CALL_END' && e.toolCallId === s.toolCallId));
  }
  assert.match(textOf(ev), /first-step.*second-step/s);
  assert.equal(ev.at(-1)!.type, 'TEXT_MESSAGE_END');
});

const chat = (state: string, extra: object = {}) => ({ event: 'chat', payload: { state, ...extra } });
const text = (t: string) => ({ message: { role: 'assistant', content: [{ type: 'text', text: t }] } });

test('text before and after tool calls: a replace delta ends a segment, the next one starts a new message, nothing is lost or repeated', async () => {
  // The shape of a live capture of a turn with an elevated shell call that the gateway refused, then a retry without elevation.
  const rows = [
    chat('delta', { deltaText: "I'll run", ...text("I'll run") }), chat('delta', { deltaText: ' both.' }),
    { event: 'agent', payload: { stream: 'tool', data: { phase: 'start', name: 'exec', toolCallId: 'c1', args: { command: 'sudo -n id', elevated: true } } } },
    chat('delta', { deltaText: '', replace: true, ...text('') }),
    { event: 'agent', payload: { stream: 'tool', data: { phase: 'result', name: 'exec', toolCallId: 'c1', isError: true, result: { content: [{ type: 'text', text: 'elevated is not available' }] } } } },
    chat('delta', { deltaText: 'Elevated is not', replace: true, ...text('Elevated is not') }), chat('delta', { deltaText: ' available.' }),
    { event: 'agent', payload: { stream: 'tool', data: { phase: 'start', name: 'exec', toolCallId: 'c2', args: { command: 'id' } } } },
    chat('delta', { deltaText: '', replace: true, ...text('') }),
    { event: 'agent', payload: { stream: 'tool', data: { phase: 'result', name: 'exec', toolCallId: 'c2', result: { content: [{ type: 'text', text: 'uid=1000' }] } } } },
    chat('delta', { deltaText: 'Done: uid 1000.', replace: true, ...text('Done: uid 1000.') }),
    chat('delta', { deltaText: '', replace: true, ...text('') }),
    chat('final', text('Done: uid 1000.')),
  ];
  const ev = await replayRun(rows);
  const starts = ev.filter((e) => e.type === 'TEXT_MESSAGE_START') as any[];
  assert.equal(starts.length, 3, 'three segments, three messages');
  assert.equal(new Set(starts.map((s) => s.messageId)).size, 3, 'with distinct ids');
  const by = (id: string) => ev.filter((e: any) => e.type === 'TEXT_MESSAGE_CONTENT' && e.messageId === id).map((e: any) => e.delta).join('');
  assert.deepEqual(starts.map((s) => by(s.messageId)), ["I'll run both.", 'Elevated is not available.', 'Done: uid 1000.']);
  assert.equal(ev.filter((e) => e.type === 'TEXT_MESSAGE_END').length, 3, 'every message is closed');
  assert.equal(ev.filter((e) => e.type === 'TEXT_MESSAGE_SNAPSHOT').length, 0, 'the final text equals the last segment: no duplicate');
  const errResult = ev.find((e: any) => e.type === 'TOOL_CALL_RESULT' && e.toolCallId === 'c1') as any;
  assert.equal(errResult.content, 'elevated is not available', 'a refused call still ends with its message');
  assert.ok(ev.some((e: any) => e.type === 'TOOL_CALL_END' && e.toolCallId === 'c1'));
});

test('a final answer with no deltas before it still shows; a final that differs from the streamed text replaces it', async () => {
  const onlyFinal = await replayRun([chat('final', text('straight to final'))]);
  assert.equal(textOf(onlyFinal), 'straight to final');
  assert.equal(onlyFinal.at(-1)!.type, 'TEXT_MESSAGE_END');
  const revised = await replayRun([chat('delta', { deltaText: 'draft', ...text('draft') }), chat('final', text('draft, revised'))]);
  const snap = revised.find((e) => e.type === 'TEXT_MESSAGE_SNAPSHOT') as any;
  assert.equal(snap.text, 'draft, revised');
});

test('a run whose lifecycle ended but sent no final chat event is closed with its terminal reply, not left open', async () => {
  const rows = [
    chat('delta', { deltaText: 'partial', ...text('partial') }),
    { event: 'agent', payload: { stream: 'lifecycle', data: { phase: 'end', aborted: false, terminalReply: { disposition: 'visible', text: 'partial answer, complete' } } } },
  ];
  const started = Date.now();
  const ev = await replayRun(rows, { finalGraceMs: 60 });
  assert.ok(Date.now() - started < limit(5000));
  assert.equal(ev.at(-1)!.type, 'TEXT_MESSAGE_END');
  assert.equal((ev.find((e) => e.type === 'TEXT_MESSAGE_SNAPSHOT') as any).text, 'partial answer, complete', 'the terminal reply is the authoritative text');
});

test('an error state ends the run with the gateway message; an aborted state is a cancel', async () => {
  await assert.rejects(replayRun([chat('error', { errorMessage: 'model unavailable' })]), /model unavailable/);
  await assert.rejects(replayRun([chat('aborted')]), /cancelled/);
});

test('mapAgentEvent: usage with numbers is kept, "unavailable" is not an event, update is silent, item/command_output/run_status are dropped', () => {
  assert.deepEqual(mapAgentEvent({ stream: 'usage', data: { outputTokens: 0, usageReport: { state: 'unavailable' } } }), []);
  assert.equal((mapAgentEvent({ stream: 'usage', data: { usage: { inputTokens: 5, outputTokens: 7 } } })[0] as any).value.completion_tokens, 7);
  assert.deepEqual(mapAgentEvent({ stream: 'tool', data: { phase: 'update', toolCallId: 'x', name: 'exec', partialResult: { content: [] } } }), []);
  for (const stream of ['item', 'command_output', 'lifecycle']) assert.deepEqual(mapAgentEvent({ stream, data: { phase: 'start' } }), []);
});

test('mapAgentEvent: the gateway\'s progress steps (seen live) are status lines, only when sent; a seq gap notice is readable', () => {
  const act = (p: any) => mapAgentEvent(p).map((e: any) => e.activity);
  assert.deepEqual(act({ stream: 'run_status', data: { phase: 'preparing_workspace' } }), ['Preparing workspace…']);
  assert.deepEqual(act({ stream: 'run_status', data: { phase: 'preparing_context' } }), ['Preparing context…']);
  assert.deepEqual(act({ stream: 'run_status', data: { phase: 'starting_model' } }), ['Starting the model…']);
  assert.deepEqual(act({ stream: 'run_status', data: { phase: 'loading_skills' } }), ['Loading skills…'], 'a step not seen yet still reads as words');
  assert.deepEqual(act({ stream: 'lifecycle', data: { phase: 'model', provider: 'ollama', model: 'chat' } }), ['Model is working…']);
  assert.deepEqual(act({ stream: 'lifecycle', data: { phase: 'model', provider: null, model: null } }), [], 'the closing model event (no model) says nothing');
  assert.deepEqual(act({ stream: 'lifecycle', data: { phase: 'finishing', stopReason: 'stop' } }), ['Finishing…']);
  assert.deepEqual(act({ stream: 'lifecycle', data: { phase: 'end' } }), []);
  const gap = mapAgentEvent({ stream: 'error', data: { reason: 'seq gap', expected: 3, received: 4 } })[0] as any;
  assert.equal(gap.activity, 'OpenClaw: seq gap (expected event 3, got 4)');
  assert.deepEqual(gap.detail, { reason: 'seq gap', expected: 3, received: 4 }, 'the notice itself is kept');
  assert.equal(mapAgentEvent({ stream: 'error', data: { odd: 1 } })[0]!.type, 'RAW', 'an error of another shape stays RAW');
});

test('thinking (seen live): each thought is one reasoning block fed by its deltas; the persisted marker adds nothing', () => {
  const th = (data: any) => mapAgentEvent({ stream: 'thinking', runId: 'r1', data });
  assert.deepEqual(th({ text: 'The', delta: 'The', itemId: 'i1' }), [{ type: 'REASONING_CONTENT', messageId: 'r1-r-i1', delta: 'The' }]);
  assert.deepEqual(th({ text: 'The user wants', delta: ' user wants', itemId: 'i1' }), [{ type: 'REASONING_CONTENT', messageId: 'r1-r-i1', delta: ' user wants' }], 'the delta, not the whole text so far');
  assert.equal((th({ text: 'Let', delta: 'Let', itemId: 'i2' })[0] as any).messageId, 'r1-r-i2', 'a new thought is a new block');
  assert.deepEqual(th({ phase: 'persisted', itemId: 'i1', messageId: 'm1', messageRunId: 'r1' }), []);
  assert.equal(th({ something: 'else' })[0]!.type, 'RAW', 'another shape is kept');
});

test('a final that repeats every segment of the turn (seen live) is not shown again; new text after them still is', async () => {
  const rows = (final: string) => [
    chat('delta', { deltaText: "I'll check.", ...text("I'll check.") }),
    { event: 'agent', payload: { stream: 'tool', data: { phase: 'start', name: 'exec', toolCallId: 'c1', args: {} } } },
    chat('delta', { deltaText: '', replace: true, ...text('') }),
    { event: 'agent', payload: { stream: 'tool', data: { phase: 'result', name: 'exec', toolCallId: 'c1', result: 'ok' } } },
    chat('delta', { deltaText: 'All good.', replace: true, ...text('All good.') }),
    chat('delta', { deltaText: '', replace: true, ...text('') }),
    chat('final', text(final)),
  ];
  const same = await replayRun(rows("I'll check.\n\nAll good."));
  assert.equal(same.filter((e) => e.type === 'TEXT_MESSAGE_START').length, 2, 'two segments, no third message with both again');
  assert.equal(textOf(same), "I'll check.All good.");
  const more = await replayRun(rows("I'll check.\n\nAll good.\n\nOne more thing."));
  assert.equal(textOf(more), "I'll check.All good.One more thing.", 'only the part not shown yet');
});

test('mapAgentEvent: tool input deltas, compaction markers and text-less plan updates (seen live 2026-12-09) never reach the chat as RAW (card 34)', () => {
  assert.deepEqual(mapAgentEvent({ stream: 'tool', data: { phase: 'input_delta', toolCallId: 'chatcmpl-tool-1', name: 'write', diff: { added: 3, removed: 0 } } }), []);
  assert.deepEqual(mapAgentEvent({ stream: 'compaction', data: { phase: 'start', itemId: 'c04f63c1' } }), [{ type: 'ACTIVITY', activity: 'Compacting the conversation…' }]);
  assert.deepEqual(mapAgentEvent({ stream: 'compaction', data: { phase: 'end', itemId: 'c04f63c1', completed: true, outcome: 'ok' } }), []);
  const failed = mapAgentEvent({ stream: 'compaction', data: { phase: 'end', itemId: 'c', completed: false, willRetry: true } });
  assert.equal(failed.length, 1); assert.equal((failed[0] as any).activity, 'Compaction did not complete, retrying');
  assert.deepEqual(mapAgentEvent({ stream: 'plan', data: { phase: 'update' } }), []);
  assert.equal(mapAgentEvent({ stream: 'compaction', data: { phase: 'other' } })[0]!.type, 'RAW', 'an unknown compaction shape stays RAW');
  assert.equal(mapAgentEvent({ stream: 'tool', data: { phase: 'mystery', toolCallId: 'x' } })[0]!.type, 'RAW', 'an unknown tool phase stays RAW');
});
