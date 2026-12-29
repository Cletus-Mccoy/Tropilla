// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { openclaw, spawnWatch } from '../src/connectors/openclaw-ws.ts';
import type { AgentConfig } from '../src/core/connector.ts';
import type { HubEventBody } from '../src/core/events.ts';
import { fakeGateway } from './fake-gateway.ts';
import { test } from './harness.ts';

// Card 47: after sessions_spawn and sessions_yield the parent's run ends while it waits for its sub-agent; the page must show that.
// The receipt's shape as a live OpenClaw 2026.12 gateway returned it (ids, label and model replaced).
const childKey = 'agent:main:subagent:1512707e-08c6-4d1c-b2e7-3339794ab3bc';
const receipt = JSON.stringify({ status: 'accepted', childSessionKey: childKey, label: 'Port check', runId: '76308adc-d682-4890-acaf-746c71791347', mode: 'run', expectsCompletionMessage: true, context: 'isolated', taskName: 'port-check', note: 'The final reply returns to the requester as a completion event.', resolvedModel: 'local/model' });

test('spawnWatch: a yield after a spawn receipt gives one waiting event naming the children; a yield alone or a plain tool does not', () => {
  const w = spawnWatch();
  const feed = (evs: HubEventBody[]) => evs.map((e) => w.see(e)).filter(Boolean);
  assert.deepEqual(feed([{ type: 'TOOL_CALL_START', toolCallId: 'a', name: 'exec' }, { type: 'TOOL_CALL_RESULT', toolCallId: 'a', content: '{"status":"yielded"}' }]), [], 'not a yield tool');
  assert.deepEqual(feed([{ type: 'TOOL_CALL_START', toolCallId: 'y0', name: 'sessions_yield' }, { type: 'TOOL_CALL_RESULT', toolCallId: 'y0', content: '{"status":"yielded"}' }]), [], 'nothing spawned yet');
  const out = feed([
    { type: 'TOOL_CALL_START', toolCallId: 's', name: 'sessions_spawn' }, { type: 'TOOL_CALL_RESULT', toolCallId: 's', content: receipt },
    { type: 'TOOL_CALL_START', toolCallId: 'y', name: 'sessions_yield' }, { type: 'TOOL_CALL_RESULT', toolCallId: 'y', content: '{"status":"yielded","acknowledgment":"back soon"}' },
    { type: 'TOOL_CALL_START', toolCallId: 'y2', name: 'sessions_yield' }, { type: 'TOOL_CALL_RESULT', toolCallId: 'y2', content: '{"status":"yielded"}' },
  ]);
  assert.deepEqual(out, [{ type: 'CUSTOM', name: 'waiting', value: { for: 'subagent', children: [{ key: childKey, label: 'Port check' }] } }], 'once per run');
});

test('openclaw: a run that spawns and yields ends with the waiting event before its close', async () => {
  const tool = (data: object) => ({ event: 'agent', payload: { stream: 'tool', data } });
  const gw = await fakeGateway({ replay: [
    tool({ phase: 'start', toolCallId: 's1', name: 'sessions_spawn', args: { task: 'check ports' } }), tool({ phase: 'result', toolCallId: 's1', name: 'sessions_spawn', result: receipt }),
    tool({ phase: 'start', toolCallId: 'y1', name: 'sessions_yield', args: {} }), tool({ phase: 'result', toolCallId: 'y1', name: 'sessions_yield', result: { status: 'yielded' } }),
    { event: 'chat', payload: { state: 'final', message: { role: 'assistant', content: [] } } },
  ] });
  const c = openclaw({ id: 'oc', type: 'openclaw', options: { url: gw.url, device: false } } as AgentConfig);
  try {
    const ev: HubEventBody[] = []; for await (const e of c.run({ threadId: 't1', runId: 'r1', message: 'go', history: [], signal: new AbortController().signal })) ev.push(e);
    const w = ev.filter((e) => e.type === 'CUSTOM' && e.name === 'waiting');
    assert.equal(w.length, 1); assert.deepEqual((w[0] as { value: { children: { key: string }[] } }).value.children.map((x) => x.key), [childKey]);
  } finally { c.close?.(); gw.close(); }
});

test('the page turns a waiting run into a busy line with the time since, cleared by the answer, a new message or a new run', () => {
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  assert.match(html, /case 'CUSTOM': if \(e\.name === 'waiting' && e\.value && e\.value\.for === 'subagent'\) els\.waiting =/);
  assert.match(html, /case 'RUN_FINISHED': \{ const w = els\.waiting; endRun\(\);.*if \(w\) startWait\(e\.ts, w\);/);
  assert.match(html, /case 'USER_MESSAGE': \{ stopWait\(\);/);
  assert.match(html, /case 'RUN_STARTED': stopWait\(\);/);
  assert.match(html, /case 'TEXT_MESSAGE_START': \{ if \(e\.fromAgent\) stopWait\(\);/, 'the late answer, brought in by sync, ends the wait');
  assert.match(html, /function endRun\(\) \{ stopWait\(\);/, 'switching chats ends it too');
  assert.match(html, /Waiting for \$\{who\} to report back · \$\{waitAgo\(Date\.now\(\) - t0\)\}/);
  assert.match(html, /waitPoll = setInterval\(\(\) => \{ if \(!document\.hidden\) syncChat\(false\); \}, 8000\);/, 'reads back from the agent more often while waiting');
  const ago = new Function(`${html.match(/const waitAgo = \(ms\) => \{.*?\};/)![0]} return waitAgo;`)() as (ms: number) => string;
  assert.deepEqual([ago(4200), ago(65_000), ago(3_599_000)], ['4 s', '1 min 05 s', '59 min 59 s']);
});
