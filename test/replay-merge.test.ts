// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import type { AnyStoredEvent } from '../src/core/events.ts';
import { createHub } from '../src/server/index.ts';
import { mergeDeltas, resumeSeq } from '../src/server/replay.ts';
import { Store } from '../src/server/store.ts';
import { test } from './harness.ts';

// Replaying a chat joins per-token deltas (text, reasoning, tool arguments) of the same stream into one event, so a long
// chat opens at once. Live events are not joined, and nothing changes in the store.

let seq = 0;
const ev = (o: Record<string, unknown>) => ({ threadId: 't', runId: 'r1', ts: 1000 + seq, seq: ++seq, ...o }) as unknown as AnyStoredEvent;
const text = (evs: AnyStoredEvent[], type: string, key: string, id: string) =>
  evs.filter((e) => e.type === type && (e as unknown as Record<string, unknown>)[key] === id).map((e) => (e as unknown as { delta: string }).delta).join('');

function sample(): AnyStoredEvent[] {
  seq = 0;
  return [
    ev({ type: 'USER_MESSAGE', text: 'hi' }), ev({ type: 'RUN_STARTED' }),
    ...'thinking it over'.split(/(?= )/).map((d) => ev({ type: 'REASONING_CONTENT', messageId: 'th', delta: d })),
    ev({ type: 'TOOL_CALL_START', toolCallId: 'c1', name: 'terminal' }),
    ...['{"command":', '"ls', ' -la"}'].map((d) => ev({ type: 'TOOL_CALL_ARGS', toolCallId: 'c1', delta: d })),
    ev({ type: 'TOOL_CALL_END', toolCallId: 'c1' }),
    ev({ type: 'TEXT_MESSAGE_START', messageId: 'm1', role: 'assistant' }),
    ...['Hel', 'lo ', 'the', 're'].map((d) => ev({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'm1', delta: d })),
    ev({ type: 'TEXT_MESSAGE_END', messageId: 'm1' }), ev({ type: 'RUN_FINISHED' }),
  ];
}

test('replay: adjacent deltas of one stream become one event with the same text, the first seq and a lastSeq; order and other events are kept', () => {
  const raw = sample(), out = mergeDeltas(raw);
  assert.deepEqual(out.map((e) => e.type), ['USER_MESSAGE', 'RUN_STARTED', 'REASONING_CONTENT', 'TOOL_CALL_START', 'TOOL_CALL_ARGS', 'TOOL_CALL_END',
    'TEXT_MESSAGE_START', 'TEXT_MESSAGE_CONTENT', 'TEXT_MESSAGE_END', 'RUN_FINISHED']);
  assert.equal(text(out, 'REASONING_CONTENT', 'messageId', 'th'), 'thinking it over');
  assert.equal(text(out, 'TOOL_CALL_ARGS', 'toolCallId', 'c1'), '{"command":"ls -la"}');
  assert.equal(text(out, 'TEXT_MESSAGE_CONTENT', 'messageId', 'm1'), 'Hello there');
  const lastContent = raw.filter((e) => e.type === 'TEXT_MESSAGE_CONTENT').at(-1)!;
  const merged = out.find((e) => e.type === 'TEXT_MESSAGE_CONTENT')!;
  const firstContent = raw.find((e) => e.type === 'TEXT_MESSAGE_CONTENT')!;
  assert.equal(merged.seq, firstContent.seq, 'keeps where the message starts (search hits and page anchors)');
  assert.equal((merged as unknown as { lastSeq: number }).lastSeq, lastContent.seq, 'carries the last delta it holds');
  assert.equal(resumeSeq(merged), lastContent.seq);
  assert.equal(resumeSeq(raw[0]!), raw[0]!.seq, 'a plain event resumes after itself');
  assert.equal((out.find((e) => e.type === 'TOOL_CALL_START') as unknown as { lastSeq?: number }).lastSeq, undefined, 'only joined deltas get lastSeq');
  for (let i = 1; i < out.length; i++) assert.ok(out[i]!.seq > out[i - 1]!.seq, 'seq stays increasing');
  assert.equal(out.at(-1)!.seq, raw.at(-1)!.seq, 'the last seq replayed is unchanged');
});

test('replay: the stored events are not changed', () => {
  const raw = sample(), copy = JSON.parse(JSON.stringify(raw));
  mergeDeltas(raw);
  assert.deepEqual(raw, copy);
});

test('replay: never joins across another event, another message, another run or an imported (fromAgent) turn', () => {
  seq = 0;
  const raw = [
    ev({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'a', delta: '1' }), ev({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'b', delta: '2' }),
    ev({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'b', delta: '3' }), ev({ type: 'TOOL_CALL_START', toolCallId: 'x', name: 'n' }),
    ev({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'b', delta: '4' }), ev({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'b', delta: '5', runId: 'r2' }),
    ev({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'b', delta: '6', runId: 'r2', fromAgent: true }),
    ev({ type: 'REASONING_CONTENT', messageId: 'b', delta: '7', runId: 'r2', fromAgent: true }),
  ];
  const out = mergeDeltas(raw);
  assert.deepEqual(out.map((e) => (e as unknown as { delta?: string }).delta ?? e.type), ['1', '23', 'TOOL_CALL_START', '4', '5', '6', '7']);
});

test('replay: events without a string delta pass through unchanged', () => {
  seq = 0;
  const raw = [ev({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'm' }), ev({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'm' }), ev({ type: 'RAW', data: 'x' })];
  assert.deepEqual(mergeDeltas(raw), raw);
});

test('hub: GET /events replays a token-by-token chat as a few events with the same text', async () => {
  const store = new Store(':memory:');
  store.createThread('t', 'a1', 'Long chat');
  const put = (o: Record<string, unknown>) => store.append({ threadId: 't', runId: 'r1', ts: Date.now(), seq: store.nextSeq('t'), ...o } as unknown as AnyStoredEvent);
  put({ type: 'USER_MESSAGE', text: 'go' }); put({ type: 'RUN_STARTED' });
  const words = Array.from({ length: 2000 }, (_, i) => `w${i} `);
  for (const w of words) put({ type: 'REASONING_CONTENT', messageId: 'th', delta: w });
  put({ type: 'TEXT_MESSAGE_START', messageId: 'm', role: 'assistant' });
  for (const w of words) put({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'm', delta: w });
  put({ type: 'TEXT_MESSAGE_END', messageId: 'm' }); put({ type: 'RUN_FINISHED' });
  const stored = store.events('t').length;

  const { server } = await createHub({ host: '127.0.0.1', port: 0, dataDir: ':memory:', allowedHosts: [], agents: [{ id: 'a1', type: 'openai-compat', options: { baseUrl: 'http://127.0.0.1:9/v1' } }] }, { store });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  /** Read the replay until `stop` holds; returns the events with the SSE id each came with. */
  const read = async (after: number, stop: (got: AnyStoredEvent[]) => boolean) => {
    const ac = new AbortController();
    try {
      const res = await fetch(`${base}/api/threads/t/events?after=${after}`, { signal: ac.signal });
      assert.equal(res.status, 200);
      const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
      const got: AnyStoredEvent[] = [], ids: number[] = []; let buf = '';
      while (!stop(got)) {
        const { value, done } = await reader.read(); if (done) break;
        buf += value;
        let i; while ((i = buf.indexOf('\n\n')) >= 0) {
          const lines = buf.slice(0, i).split('\n'); buf = buf.slice(i + 2);
          const data = lines.find((l) => l.startsWith('data: ')), id = lines.find((l) => l.startsWith('id: '));
          if (data) { got.push(JSON.parse(data.slice(6))); ids.push(Number(id?.slice(4))); }
        }
      }
      return { got, ids };
    } finally { ac.abort(); }
  };
  try {
    const { got: replayed, ids } = await read(0, (g) => g.some((e) => e.type === 'RUN_FINISHED'));
    assert.equal(stored, 4005);
    assert.equal(replayed.length, 7, 'USER_MESSAGE, RUN_STARTED, one REASONING_CONTENT, START, one CONTENT, END, RUN_FINISHED');
    assert.equal(text(replayed, 'REASONING_CONTENT', 'messageId', 'th'), words.join(''));
    assert.equal(text(replayed, 'TEXT_MESSAGE_CONTENT', 'messageId', 'm'), words.join(''));
    assert.equal(replayed.at(-1)!.seq, store.events('t').at(-1)!.seq, 'the page resumes from the same last seq');

    // The joined reasoning event starts at its first delta, but the stream's resume point (id:) is its last delta.
    const r = replayed.findIndex((e) => e.type === 'REASONING_CONTENT'), raw = store.events('t').filter((e) => e.type === 'REASONING_CONTENT');
    assert.equal(replayed[r]!.seq, raw[0]!.seq);
    assert.equal(ids[r], raw.at(-1)!.seq);
    // Resuming after that id repeats none of the reasoning text.
    const { got: tail } = await read(ids[r]!, (g) => g.some((e) => e.type === 'RUN_FINISHED'));
    assert.equal(tail.filter((e) => e.type === 'REASONING_CONTENT').length, 0);
    assert.equal(tail[0]!.type, 'TEXT_MESSAGE_START');
    // Resuming in the middle of a stream joins only what is left of it.
    const mid = raw[999]!.seq;
    const { got: half } = await read(mid, (g) => g.some((e) => e.type === 'RUN_FINISHED'));
    assert.equal(text(half, 'REASONING_CONTENT', 'messageId', 'th'), words.slice(1000).join(''));
  } finally { server.closeAllConnections(); server.close(); }
});
