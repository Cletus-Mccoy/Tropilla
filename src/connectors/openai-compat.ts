// SPDX-License-Identifier: Apache-2.0
import type { AgentConfig, Connector, ConnectorFactory, RunInput } from '../core/connector.ts';
import { secret } from '../core/config.ts';
import { detectedWindow, lookupContextWindow } from '../core/context-window.ts';
import { guardedFetch } from '../core/netguard.ts';
import type { HubEventBody } from '../core/events.ts';
import { scrub } from '../core/redact.ts';
import { readSse, type SseMessage } from '../core/sse.ts';
import { modelChoices, modelFor } from './chat-model.ts';

/**
 * Any OpenAI-compatible /chat/completions stream (Hermes API server, OpenClaw
 * gateway, LiteLLM, vLLM, ...). Maps text, reasoning and structured tool_calls.
 * Agents that report progress inline in the text stream will show it as text
 * until a dedicated connector parses their markers.
 *
 * options: baseUrl (…/v1), model, chatModels? (the models a chat may pick from), apiKey | apiKeyEnv, headers?, streamUsage? (true asks the server for token usage in the stream, which
 * makes the generation stats exact and feeds the chat's context meter; off by default because a strict server may reject the extra field)
 */
/** Maps a named SSE event (event: <name>) to hub events; return undefined to fall back to RAW. */
export type NamedEventHandler = (msg: SseMessage) => HubEventBody[] | undefined;

/**
 * Node's fetch reports a stream that broke off as a bare "terminated"; the reason is in `cause`. Say which it was: nothing arrived for
 * five minutes (fetch's own body timeout: a long tool call that sends no progress), or the connection was closed (the agent, or a proxy
 * in between). Errors that are not a cut stream keep their message.
 */
export function streamCut(err: unknown): string {
  const e = err as { message?: string; cause?: { code?: string; name?: string; message?: string } };
  const c = e?.cause;
  if (c?.code === 'UND_ERR_BODY_TIMEOUT') return 'the agent sent nothing for 5 minutes and the stream was dropped (a long step without progress updates); the agent may still be working on it';
  if (c?.code === 'UND_ERR_SOCKET' || c?.code === 'ECONNRESET' || c?.code === 'UND_ERR_CLOSED') return `the connection to the agent was closed mid-reply (${c.message ?? c.code}): the agent or a proxy in between dropped it; the agent may still be working on it`;
  if (c) return `${e.message ?? 'stream error'} (${c.code ?? c.name ?? 'cause'}: ${c.message ?? ''})`;
  return String(e?.message ?? err);
}

/** The run's error when a stream closes without a finish_reason or [DONE] (an agent restarted mid-reply closes it cleanly). */
export const STREAM_ENDED_EARLY = 'the stream ended before the agent finished (no finish_reason or [DONE]): the agent was restarted or a proxy closed the connection, so the reply above is cut short; the agent may still be working on it';

/**
 * A plain model server answers each run with one model call, so the prompt tokens of its usage report are the conversation's context fill:
 * they also go out as `context_tokens`. Only for this connector type: agents behind the same protocol (Hermes) add up the prompts of every
 * model call of their own tool loop.
 *
 * The window comes from the same server (card 41): vLLM's model list (`max_model_len`) or a LiteLLM gateway's model info, asked with the
 * agent's own key and headers in the background (src/core/context-window.ts).
 */
export const openaiCompat: ConnectorFactory = (agent: AgentConfig): Connector => {
  const base = makeOpenaiCompat(agent);
  const o = agent.options, apiKey = secret(o, 'apiKey');
  const headers = { ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}), ...((o.headers as Record<string, string> | undefined) ?? {}) };
  const window = detectedWindow((signal) => lookupContextWindow(String(o.baseUrl ?? ''), String(o.model ?? agent.id), headers, { signal }));
  return {
    ...base,
    contextWindow: () => window.get(),
    async *run(input: RunInput) {
      for await (const ev of base.run(input)) {
        if (ev.type === 'CUSTOM' && ev.name === 'usage' && ev.value && typeof ev.value === 'object') {
          const u = ev.value as { prompt_tokens?: unknown };
          if (typeof u.prompt_tokens === 'number' && u.prompt_tokens > 0) { yield { ...ev, value: { ...u, context_tokens: u.prompt_tokens } }; continue; }
        }
        yield ev;
      }
    },
  };
};

/**
 * Agent-held session over chat completions: the hub sends only the new message plus a header that names the session (the hub thread id),
 * and sends its own history once, on the first turn, when `needsSeed` says the agent has no such session yet.
 */
export type SessionMode = { header: string; needsSeed: (threadId: string, signal: AbortSignal) => Promise<boolean> };

/** Which model a run uses; a connector whose agent has its own rules for it (Hermes) replaces the default, `modelFor`. */
export type PickModel = (input: RunInput) => Promise<ReturnType<typeof modelFor>>;

export function makeOpenaiCompat(agent: AgentConfig, onNamedEvent?: NamedEventHandler, session?: SessionMode, pickModel?: PickModel): Connector {
  const o = agent.options;
  const baseUrl = String(o.baseUrl ?? '').replace(/\/$/, '');
  const model = String(o.model ?? agent.id);
  if (!baseUrl) throw new Error(`agent ${agent.id}: options.baseUrl is required`);
  const apiKey = secret(o, 'apiKey');
  // What an upstream error may echo back (the request headers): the key and every configured header value never leave in an error message.
  const held = [apiKey, ...Object.values((o.headers as Record<string, unknown> | undefined) ?? {}).map((v) => (typeof v === 'string' ? v : undefined))];
  const clean = (text: string) => scrub(text, held);

  return {
    async chatChoices(field) { return field === 'model' ? modelChoices(o, model) : undefined; },
    async *run(input: RunInput): AsyncGenerator<HubEventBody> {
      const pick = pickModel ? await pickModel(input) : modelFor(input, o, model);
      if (pick.note) yield { type: 'ACTIVITY', activity: pick.note };
      if (pick.chosen) yield { type: 'CUSTOM', name: 'model', value: pick.chosen };
      const seed = !session || (input.history.length > 0 && (await session.needsSeed(input.threadId, input.signal)));
      const messages = [
        ...(seed ? input.history.map((t) => ({ role: t.role, content: t.text })) : []),
        { role: 'user', content: input.message },
      ];
      const res = await guardedFetch(`${baseUrl}/chat/completions`, {
        method: 'POST',
        signal: input.signal,
        headers: {
          'content-type': 'application/json',
          ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
          ...((o.headers as Record<string, string> | undefined) ?? {}),
          ...(session ? { [session.header]: input.threadId } : {}),
        },
        body: JSON.stringify({ model: pick.model, messages, stream: true, ...(o.streamUsage === true ? { stream_options: { include_usage: true } } : {}) }),
      });
      if (!res.ok || !res.body) {
        throw new Error(clean(`upstream ${res.status}: ${(await res.text()).slice(0, 300)}`));
      }

      // One message per stretch of text between tool calls. Hermes runs its tools server-side and reports them as named events in the middle
      // of one completion, so text before a tool and the answer after it arrive on one stream: under a single message id the answer was
      // appended to the text above the tool calls (card 37). A tool call therefore closes the open text, and what follows gets a new id.
      let seg = 0, segUsed = false;
      let messageId = `${input.runId}-m`;
      let textOpen = false;
      function* breakText(evs: Iterable<HubEventBody>): Generator<HubEventBody> {
        for (const ev of evs) {
          if (ev.type === 'TOOL_CALL_START' && segUsed) {
            if (textOpen) { yield { type: 'TEXT_MESSAGE_END', messageId }; textOpen = false; }
            messageId = `${input.runId}-m${++seg}`; segUsed = false;
          }
          yield ev;
        }
      }
      const openTools = new Map<number, string>(); // index -> toolCallId
      // A finished stream says so: a finish_reason, then [DONE]. An agent that is restarted mid-reply may close the response cleanly,
      // which looks like a normal end; without either marker the reply was cut short and the run must not count as finished.
      let ended = false;

      try {
      for await (const msg of readSse(res.body)) {
        if (msg.data === '[DONE]') { ended = true; break; }
        if (msg.event) {
          const mapped = onNamedEvent?.(msg);
          if (mapped) yield* breakText(mapped);
          else yield { type: 'RAW', source: `openai-compat:${msg.event}`, data: msg.data };
          continue;
        }
        let chunk: any;
        try {
          chunk = JSON.parse(msg.data);
        } catch {
          yield { type: 'RAW', source: 'openai-compat', data: msg.data };
          continue;
        }
        if (chunk?.error) {
          // The server reports a failure inside the stream (HTTP 200 already sent): this is a failed run, not output.
          if (textOpen) { yield { type: 'TEXT_MESSAGE_END', messageId }; textOpen = false; }
          const e = chunk.error;
          throw new Error(clean(typeof e === 'string' ? e : `${e.type ?? 'error'}: ${e.message ?? JSON.stringify(e)}`));
        }
        if (chunk.choices?.[0]?.finish_reason) ended = true;
        if (chunk.usage && typeof chunk.usage === 'object') yield { type: 'CUSTOM', name: 'usage', value: chunk.usage }; // with or without a delta in the same chunk
        const delta = chunk.choices?.[0]?.delta;
        if (!delta) {
          if (!chunk.usage) yield { type: 'RAW', source: 'openai-compat', data: chunk };
          continue;
        }
        const reasoning = delta.reasoning_content ?? delta.reasoning;
        if (typeof reasoning === 'string' && reasoning) {
          segUsed = true;
          yield { type: 'REASONING_CONTENT', messageId, delta: reasoning };
        }
        for (const tc of delta.tool_calls ?? []) {
          const idx = tc.index ?? 0;
          if (!openTools.has(idx)) {
            const id = tc.id ?? `${input.runId}-t${idx}`;
            openTools.set(idx, id);
            yield* breakText([{ type: 'TOOL_CALL_START', toolCallId: id, name: tc.function?.name ?? '' }]);
          }
          if (tc.function?.arguments) {
            yield { type: 'TOOL_CALL_ARGS', toolCallId: openTools.get(idx)!, delta: tc.function.arguments };
          }
        }
        if (typeof delta.content === 'string' && delta.content) {
          if (!textOpen) {
            textOpen = true; segUsed = true;
            yield { type: 'TEXT_MESSAGE_START', messageId, role: 'assistant' };
          }
          yield { type: 'TEXT_MESSAGE_CONTENT', messageId, delta: delta.content };
        }
        if (chunk.choices?.[0]?.finish_reason === 'tool_calls') {
          for (const id of openTools.values()) yield { type: 'TOOL_CALL_END', toolCallId: id };
          openTools.clear();
        }
      }
      } catch (err) {
        if (input.signal.aborted) throw err;
        throw new Error(clean(streamCut(err)));
      }
      for (const id of openTools.values()) yield { type: 'TOOL_CALL_END', toolCallId: id };
      if (textOpen) yield { type: 'TEXT_MESSAGE_END', messageId };
      if (!ended && !input.signal.aborted) throw new Error(STREAM_ENDED_EARLY); // what arrived is kept above; the run fails instead of passing as complete
    },
  };
}
