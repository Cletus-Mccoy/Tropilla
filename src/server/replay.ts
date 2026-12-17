// SPDX-License-Identifier: Apache-2.0
import type { AnyStoredEvent } from '../core/events.ts';

// Streams are stored as they came: one event per token. Replaying a long chat sent every one of them (a Hermes chat with
// 10k reasoning tokens was 12k events, 3 MB), and the page drew them one by one while the log looked empty.
// On replay only, runs of adjacent deltas for the same message (or tool call) in the same run are joined into one event.
// It keeps the first delta's seq (search hits and the page's anchors point at where a message starts) and carries `lastSeq`,
// the seq of the last delta it holds, which the stream uses for its resume point (`id:` and de-dupe), so a reconnect never
// repeats text. The store and the live stream are untouched: a run in progress still streams token by token.

type Delta = AnyStoredEvent & { delta: string; lastSeq?: number };
/** The seq a client should resume after: the last delta a joined event holds, else its own seq. */
export const resumeSeq = (e: AnyStoredEvent): number => (e as Delta).lastSeq ?? e.seq;
const KEY: Record<string, 'messageId' | 'toolCallId'> = {
  TEXT_MESSAGE_CONTENT: 'messageId',
  REASONING_CONTENT: 'messageId',
  TOOL_CALL_ARGS: 'toolCallId',
};

function keyOf(e: AnyStoredEvent): string | undefined {
  const k = KEY[e.type];
  if (!k) return undefined;
  const r = e as unknown as Record<string, unknown>;
  if (typeof r.delta !== 'string' || typeof r[k] !== 'string') return undefined;
  return `${e.type}\u0000${String(r.runId ?? '')}\u0000${String(r[k])}\u0000${r.fromAgent ? 1 : 0}`;
}

/** Join adjacent deltas of the same stream; everything else passes through in order. */
export function mergeDeltas(events: AnyStoredEvent[]): AnyStoredEvent[] {
  const out: AnyStoredEvent[] = [];
  let openKey: string | undefined;
  let parts: string[] = [];
  const close = () => {
    if (openKey !== undefined && parts.length > 1) (out[out.length - 1] as Delta).delta = parts.join('');
    openKey = undefined; parts = [];
  };
  for (const e of events) {
    const k = keyOf(e);
    if (k !== undefined && k === openKey) {
      parts.push((e as Delta).delta);
      (out[out.length - 1] as Delta).lastSeq = e.seq;
      continue;
    }
    close();
    if (k !== undefined) { openKey = k; parts = [(e as Delta).delta]; out.push({ ...e }); }
    else out.push(e);
  }
  close();
  return out;
}
