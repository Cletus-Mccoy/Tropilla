import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { A0LogMapper } from '../src/connectors/agent-zero.ts';
import type { HubEventBody } from '../src/core/events.ts';

test('agent-zero mapper turns recorded poll snapshots into reasoning, tool call and answer', () => {
  const file = fileURLToPath(new URL('../fixtures/agent-zero-poll.jsonl', import.meta.url));
  const rows = readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const mapper = new A0LogMapper('run');
  const events: HubEventBody[] = [];
  for (const r of rows) {
    if (!r.poll) continue;
    // The connector starts polling after the stale greeting (item 0), so skip it here too.
    events.push(...mapper.push(r.poll.logs.filter((l: { no: number }) => l.no >= 1)));
    if (mapper.finished) break;
  }

  assert.ok(mapper.finished, 'the response item is marked finished');
  const types = events.map((e) => e.type);
  assert.ok(types.includes('REASONING_CONTENT'));
  assert.ok(types.includes('ACTIVITY'));

  const start = events.find((e) => e.type === 'TOOL_CALL_START');
  assert.ok(start && start.type === 'TOOL_CALL_START' && start.name === 'terminal');
  assert.equal(events.filter((e) => e.type === 'TOOL_CALL_ARGS').map((e) => (e as { delta: string }).delta).join(''), 'date');
  // Results are cumulative (command echo first, output later); the last one is the final output.
  const result = events.findLast((e) => e.type === 'TOOL_CALL_RESULT');
  assert.ok(result && result.type === 'TOOL_CALL_RESULT' && /2026/.test(result.content));
  assert.ok(types.indexOf('TOOL_CALL_END') > types.indexOf('TOOL_CALL_START'), 'tool call is closed');

  const text = events.filter((e) => e.type === 'TEXT_MESSAGE_CONTENT').map((e) => (e as { delta: string }).delta).join('');
  assert.match(text, /current system date and time/);
  assert.equal(types.filter((t) => t === 'TEXT_MESSAGE_START').length, 1);
  assert.equal(types.filter((t) => t === 'TEXT_MESSAGE_END').length, 1);
  assert.equal(types.filter((t) => t === 'RAW').length, 0, 'nothing unmapped');
  // Order the UI relies on: tool call precedes the answer.
  assert.ok(types.indexOf('TOOL_CALL_START') < types.indexOf('TEXT_MESSAGE_START'));
});

test('a new context greeting is not mistaken for the answer (regression from the first live deploy)', async () => {
  const { itemsAfterNewUserMessage, countUserItems } = await import('../src/connectors/agent-zero.ts');
  const file = fileURLToPath(new URL('../fixtures/agent-zero-poll.jsonl', import.meta.url));
  const rows = readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const last = rows.filter((r) => r.poll).at(-1).poll.logs;
  assert.equal(last[0].type, 'response', 'fixture starts with A0 greeting');

  // Baseline poll saw no user items yet (new context): the run starts at OUR user item.
  const mine = itemsAfterNewUserMessage(last, 0);
  assert.ok(mine.length > 0 && mine.every((l: { no: number }) => l.no >= 2), 'greeting (0) and user (1) excluded');
  // Before A0 logged our message nothing belongs to the run.
  assert.deepEqual(itemsAfterNewUserMessage([last[0]], 0), []);
  // A second turn in the same context: only items after the second user message count.
  assert.equal(countUserItems(last), 1);
  assert.deepEqual(itemsAfterNewUserMessage(last, 1), []);
});
