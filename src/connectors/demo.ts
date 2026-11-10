// SPDX-License-Identifier: Apache-2.0
import type { AgentConfig, Connector, ConnectorFactory, RunInput } from '../core/connector.ts';
import type { HubEventBody } from '../core/events.ts';
import { PRODUCT_NAME } from '../core/product.ts';

/**
 * A built-in agent that needs no external service, so a fresh install works at once and every part of the UI can be tried:
 * streaming text, reasoning, a tool card, a table, a code block, and Stop and Nudge on a long answer.
 * Say `table`, `code`, `tool` or `long` (anything else gets the introduction). Answers are canned; nothing leaves the machine.
 *
 * options: delayMs (pause between chunks, default 18; tests use 0).
 */
export const demo: ConnectorFactory = (agent: AgentConfig): Connector => {
  const delayMs = Number(agent.options?.delayMs ?? 18);
  const nudged = new Set<string>(); // threads whose long answer was nudged: it wraps up instead of carrying on

  const wait = (ms: number, signal: AbortSignal) =>
    new Promise<void>((resolve, reject) => {
      if (signal.aborted) return reject(new Error('cancelled'));
      const h = setTimeout(resolve, ms);
      signal.addEventListener('abort', () => { clearTimeout(h); reject(new Error('cancelled')); }, { once: true });
    });

  async function* text(id: string, s: string, signal: AbortSignal): AsyncGenerator<HubEventBody> {
    yield { type: 'TEXT_MESSAGE_START', messageId: id, role: 'assistant' };
    for (let i = 0; i < s.length; i += 6) {
      if (delayMs) await wait(delayMs, signal);
      yield { type: 'TEXT_MESSAGE_CONTENT', messageId: id, delta: s.slice(i, i + 6) };
    }
    yield { type: 'TEXT_MESSAGE_END', messageId: id };
  }

  async function* think(id: string, s: string, signal: AbortSignal): AsyncGenerator<HubEventBody> {
    for (let i = 0; i < s.length; i += 10) {
      if (delayMs) await wait(delayMs, signal);
      yield { type: 'REASONING_CONTENT', messageId: id, delta: s.slice(i, i + 10) };
    }
  }

  const INTRO = (said: string) =>
    `Hi, I am the built-in demo agent of ${PRODUCT_NAME}. I run inside the hub, so nothing here calls an external service.\n\n` +
    `You said: “${said}”\n\nTry one of these words to see what the interface can show:\n\n` +
    '- **table**: a table in an answer\n- **code**: a code block\n- **tool**: a tool call card with its result\n- **long**: a slow answer, so you can press **Stop** or **Nudge**\n\n' +
    'To chat with a real agent, add it to `config.json` (see the README) and restart.';

  const TABLE =
    'Here is a table, as an agent might report a status check:\n\n| Service | State | Latency |\n|---|:--:|--:|\n| api | ok | 42 ms |\n| worker | ok | 130 ms |\n| scheduler | **degraded** | 910 ms |\n\nColumns can be aligned left, centre or right.';

  const CODE =
    'A code block, with a copy button when you hover it:\n\n```ts\nexport async function retry<T>(fn: () => Promise<T>, tries = 3): Promise<T> {\n  for (let i = 1; ; i++) {\n    try { return await fn(); } catch (err) { if (i >= tries) throw err; }\n  }\n}\n```\n\nInline `code` looks like this.';

  return {
    async *run(input: RunInput): AsyncGenerator<HubEventBody> {
      const msg = input.message.toLowerCase();
      const id = `${input.runId}-m`;
      const sig = input.signal;
      nudged.delete(input.threadId);
      if (/\btable\b/.test(msg)) {
        yield* think(`${id}r`, 'The user wants a table. I will write one.', sig);
        yield* text(id, TABLE, sig);
      } else if (/\bcode\b/.test(msg)) {
        yield* text(id, CODE, sig);
      } else if (/\b(tool|search)\b/.test(msg)) {
        yield* think(`${id}r`, 'I should look this up with the search tool before answering.', sig);
        const call = `${input.runId}-call`;
        yield { type: 'TOOL_CALL_START', toolCallId: call, name: 'search_docs' };
        yield { type: 'TOOL_CALL_ARGS', toolCallId: call, delta: '{"query": "how do I use the demo agent"}' };
        if (delayMs) await wait(delayMs * 12, sig);
        yield { type: 'TOOL_CALL_END', toolCallId: call };
        yield { type: 'TOOL_CALL_RESULT', toolCallId: call, content: '1. README: Quick start\n2. docs/WRITING-A-CONNECTOR.md: add your own agent\n3. docs/ARCHITECTURE.md: how events flow' };
        yield* text(id, 'The search tool found three pages. The **README** has the quick start, and **docs/WRITING-A-CONNECTOR.md** explains how to add your own agent. Expand the tool card above to see the raw result.', sig);
      } else if (/\b(long|slow|stop|nudge)\b/.test(msg)) {
        yield { type: 'TEXT_MESSAGE_START', messageId: id, role: 'assistant' };
        for (let i = 1; i <= 60; i++) {
          if (nudged.has(input.threadId)) {
            yield { type: 'TEXT_MESSAGE_CONTENT', messageId: id, delta: '\n\nGot your nudge, so I will wrap up here.' };
            break;
          }
          await wait(Math.max(delayMs, 1) * 14, sig);
          yield { type: 'TEXT_MESSAGE_CONTENT', messageId: id, delta: `Step ${i} of 60: still working.\n\n` };
        }
        yield { type: 'TEXT_MESSAGE_END', messageId: id };
      } else {
        yield* text(id, INTRO(input.message.replace(/\s+/g, ' ').trim().slice(0, 120)), sig);
      }
    },
    // Simulated: the hub aborts the request itself; these only let Stop and Nudge be tried against an agent with the same hooks as a real one.
    async stop(threadId) { nudged.delete(threadId); },
    async nudge(threadId) { nudged.add(threadId); },
  };
};
