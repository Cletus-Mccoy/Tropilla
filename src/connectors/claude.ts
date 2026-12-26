// SPDX-License-Identifier: Apache-2.0
import type { AgentConfig, Connector, ConnectorFactory, RunInput } from '../core/connector.ts';
import { secret } from '../core/config.ts';
import { detectedWindow, lookupAnthropicWindow } from '../core/context-window.ts';
import { guardedFetch } from '../core/netguard.ts';
import { safeUrlText, scrub } from '../core/redact.ts';
import { modelChoices, modelFor } from './chat-model.ts';
import type { HubEventBody } from '../core/events.ts';
import { readSse } from '../core/sse.ts';

/**
 * Claude through the Anthropic Messages API (https://docs.anthropic.com/en/api/messages-streaming), with the user's own API key.
 *
 * It maps the stream the API documents: text deltas to the message, extended-thinking deltas to the Thinking block, and every tool block
 * (`tool_use`, `server_tool_use` and the `*_tool_result` blocks such as web search) to tool cards. Usage is exact (the API reports it), and
 * is reported as prompt tokens (input plus cache read plus cache creation) and completion tokens, which is what the hub's stats store.
 * The hub resends the conversation every turn (`history-hub`): the Messages API keeps no session.
 *
 * No SDK: the hub keeps runtime dependencies to the sign-in client, and the streaming protocol is plain server-sent events. Tools that need to run something
 * (a shell, files) are not part of this connector: the API can only call them on the client, and the hub runs none. What it can show are
 * the tools Anthropic runs for you (web search, with `webSearch: true`). Running Claude Code as an agent with its own tools is the CLI
 * connector of the connector roadmap (docs/CONNECTORS-DESIGN.md), which needs the runner.
 *
 * Terms: Anthropic's terms require an API key (Claude Console or a supported cloud) for products built on Claude; a Claude subscription
 * login is never used or stored here (docs/CONNECTORS-DESIGN.md, section 8).
 *
 * options: apiKey | apiKeyEnv (the key; `apiKeyEnv: "ANTHROPIC_API_KEY"` is the usual way), model (default claude-sonnet-5-5), baseUrl
 * (default https://api.anthropic.com; a gateway that speaks /v1/messages works), maxTokens (8192), system, thinkingBudget (tokens; 0 = off,
 * otherwise at least 1024 and below maxTokens), webSearch (true adds Anthropic's web search tool), webSearchMaxUses (5),
 * webSearchTool (the tool type, default web_search_20250305), maxRetries (2: a 429, 503 or 529 before any output is retried after the
 * time the API asks for, at most 30 s), maxContinuations (4: how many times a run the API paused is continued).
 */
export const API_VERSION = '2023-06-01';
const DEFAULT_MODEL = 'claude-sonnet-5-5';
const DEFAULT_BASE = 'https://api.anthropic.com';

type Block = Record<string, any> & { type: string };
type Msg = { role: 'user' | 'assistant'; content: string | Block[] };

/** The conversation as the API wants it: starts with a user turn, no empty text, neighbours of the same role joined. */
export function toMessages(history: { role: 'user' | 'assistant'; text: string }[], message: string): Msg[] {
  const out: Msg[] = [];
  const push = (role: 'user' | 'assistant', text: string) => {
    if (!text.trim()) return;
    const last = out.at(-1);
    if (last && last.role === role && typeof last.content === 'string') last.content += `\n\n${text}`;
    else out.push({ role, content: text });
  };
  for (const t of history) push(t.role, t.text);
  while (out.length && out[0]!.role !== 'user') out.shift(); // a conversation must open with the user
  push('user', message);
  return out;
}

/** The JSON body of a request: also used by tools/capture-claude.ts so a capture is of exactly what the connector sends. */
export function buildRequest(o: Record<string, unknown>, messages: Msg[], adaptiveThinking = false): Record<string, unknown> {
  const maxTokens = Math.max(1, Math.min(128_000, Number(o.maxTokens ?? 8192)));
  const budget = Number(o.thinkingBudget ?? 0);
  const body: Record<string, unknown> = { model: String(o.model || DEFAULT_MODEL), max_tokens: maxTokens, messages, stream: true };
  if (typeof o.system === 'string' && o.system.trim()) body.system = o.system;
  if (budget > 0 && adaptiveThinking) { // newer models refuse a fixed budget ('thinking.type.enabled is not supported') and take adaptive thinking with an effort
    body.thinking = { type: 'adaptive' };
    body.output_config = { effort: budget >= 8000 ? 'high' : budget >= 3000 ? 'medium' : 'low' };
  } else if (budget > 0) body.thinking = { type: 'enabled', budget_tokens: Math.max(1024, Math.min(budget, maxTokens - 1)) };
  if (o.webSearch === true) body.tools = [{ type: String(o.webSearchTool || 'web_search_20250305'), name: 'web_search', max_uses: Math.max(1, Number(o.webSearchMaxUses ?? 5)) }];
  return body;
}

/** The text a tool-result block shows: search hits as `title - url` lines, an error as its code, anything else as trimmed JSON. */
export function resultText(b: Block): string {
  const c = b.content;
  if (Array.isArray(c)) {
    const lines = c.map((x: Block) => (x && typeof x === 'object' && (x.title || x.url) ? `${x.title ?? ''}${x.title && x.url ? ' - ' : ''}${x.url ?? ''}` : typeof x?.text === 'string' ? x.text : JSON.stringify(x))).filter(Boolean);
    return lines.slice(0, 10).join('\n').slice(0, 4000);
  }
  if (c && typeof c === 'object') return c.error_code ? `error: ${c.error_code}` : c.type === 'web_search_tool_result_error' ? `error: ${c.error_code ?? 'unknown'}` : JSON.stringify(c).slice(0, 4000);
  return typeof c === 'string' ? c.slice(0, 4000) : '';
}

/** A failed request in words a person can act on. The key never appears: `clean` blanks it, and whatever the API echoed back. */
export function explainError(status: number, bodyText: string, clean: (s: string) => string, retryAfter?: string): string {
  let type = '', message = '';
  try { const j = JSON.parse(bodyText); type = String(j?.error?.type ?? ''); message = String(j?.error?.message ?? ''); } catch { message = bodyText.slice(0, 300); }
  const detail = clean(message || bodyText).slice(0, 300);
  if (status === 401 || type === 'authentication_error') return `Anthropic refused the API key (401): check the key in this agent's settings${detail ? ` (${detail})` : ''}`;
  if (status === 403 || type === 'permission_error') return `Anthropic says this key may not do that (403)${detail ? `: ${detail}` : ''}`;
  if (status === 404 || type === 'not_found_error') return `Anthropic does not know that model or address (404): check Model${detail ? ` (${detail})` : ''}`;
  if (status === 413 || type === 'request_too_large') return 'the conversation is too large for one request (413)';
  if (status === 429 || type === 'rate_limit_error') return `Anthropic rate limit reached (429)${retryAfter ? `, retry after ${retryAfter}s` : ''}${detail ? `: ${detail}` : ''}`;
  if (status === 529 || type === 'overloaded_error') return 'Anthropic is overloaded right now (529): try again in a moment';
  if (status >= 500) return `Anthropic had an error (${status})${detail ? `: ${detail}` : ''}`;
  return `Anthropic refused the request (${status}${type ? ' ' + type : ''})${detail ? `: ${detail}` : ''}`;
}

/** An error event inside a stream (the HTTP status was 200 already). */
export function streamError(type: string, message: string, clean: (s: string) => string): string {
  if (type === 'overloaded_error') return 'Anthropic is overloaded right now: try again in a moment';
  if (type === 'rate_limit_error') return `Anthropic rate limit reached${message ? `: ${clean(message).slice(0, 300)}` : ''}`;
  return `Anthropic reported an error while answering${type ? ` (${type})` : ''}${message ? `: ${clean(message).slice(0, 300)}` : ''}`;
}

const sleep = (ms: number, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
  if (signal.aborted) return reject(new Error('cancelled'));
  const h = setTimeout(resolve, ms); signal.addEventListener('abort', () => { clearTimeout(h); reject(new Error('cancelled')); }, { once: true });
});

export const claude: ConnectorFactory = (agent: AgentConfig): Connector => {
  const o = agent.options;
  const apiKey = secret(o, 'apiKey') || ''; // a missing key does not stop the hub from starting (the key can be set from the agent's settings): the run says so
  const base = String(o.baseUrl || DEFAULT_BASE).replace(/\/$/, '');
  const url = `${base}${base.endsWith('/v1') ? '' : '/v1'}/messages`;
  const clean = (s: string) => scrub(s, [apiKey]);
  const maxRetries = Math.max(0, Math.min(5, Number(o.maxRetries ?? 2)));
  const maxContinuations = Math.max(0, Math.min(10, Number(o.maxContinuations ?? 4)));
  // The context window from the Models API (max_input_tokens), or from a gateway's model list under the same address (card 41).
  const window = detectedWindow((signal) => (apiKey ? lookupAnthropicWindow(base, String(o.model || DEFAULT_MODEL), apiKey, API_VERSION, { signal }) : Promise.resolve(undefined)));

  return {
    contextWindow: () => window.get(),
    async chatChoices(field) { return field === 'model' ? modelChoices(o, String(o.model || DEFAULT_MODEL)) : undefined; },
    async *run(input: RunInput): AsyncGenerator<HubEventBody> {
      if (!apiKey) throw new Error('no API key for this agent: set it in its settings (Settings → Connectors → Settings), or name an environment variable with options.apiKeyEnv, for example "ANTHROPIC_API_KEY"');
      const pick = modelFor(input, o, String(o.model || DEFAULT_MODEL));
      if (pick.note) yield { type: 'ACTIVITY', activity: pick.note };
      if (pick.chosen) yield { type: 'CUSTOM', name: 'model', value: pick.chosen };
      const messages: Msg[] = toMessages(input.history, input.message);
      let promptTokens = 0, completionTokens = 0, cacheRead = 0, cacheWrite = 0, inputOnly = 0, sawUsage = false, lastPrompt = 0; // totals over every request of the run
      let seq = 0;
      let adaptive = false; // set when the API says this model wants adaptive thinking, and kept for the rest of the run

      for (let round = 0; ; round++) {
        // 1. the request, retried while nothing has been shown (a 429 or a busy API says so before any output)
        let res: Response | undefined;
        for (let attempt = 0; ; attempt++) {
          try {
            res = await guardedFetch(url, { method: 'POST', signal: input.signal, headers: { 'content-type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': API_VERSION }, body: JSON.stringify(buildRequest({ ...o, model: pick.model }, messages, adaptive)) });
          } catch (e) {
            if (input.signal.aborted) throw new Error('cancelled');
            throw new Error(clean(`could not reach Anthropic at ${safeUrlText(base)}: ${(e as Error).message}`));
          }
          if (res.ok && res.body) break;
          const text = await res.text().catch(() => '');
          if (res.status === 400 && !adaptive && Number(o.thinkingBudget ?? 0) > 0 && /thinking\.type\.enabled/.test(text) && /adaptive/.test(text)) { adaptive = true; attempt--; continue; }
          const retryable = res.status === 429 || res.status === 503 || res.status === 529;
          if (retryable && attempt < maxRetries) {
            const ra = Number(res.headers.get('retry-after'));
            await sleep(Math.min(30_000, Number.isFinite(ra) && ra >= 0 ? ra * 1000 : 1000 * 2 ** attempt), input.signal);
            continue;
          }
          throw new Error(explainError(res.status, text, clean, res.headers.get('retry-after') ?? undefined));
        }

        // 2. the stream: blocks by index, kept whole so a paused run can be continued
        const blocks = new Map<number, Block & { _json?: string; _text?: string; _think?: string; _sig?: string; _open?: boolean; _id?: string }>();
        let stop: string | null = null;
        const u = { input: 0, read: 0, write: 0, out: 0 }; // this request's usage: message_start has the input side, message_delta the running output (and may restate the input)
        const closeOpen = function* (): Generator<HubEventBody> { for (const b of blocks.values()) if (b._open) { b._open = false; if (b.type === 'text') yield { type: 'TEXT_MESSAGE_END', messageId: b._id! }; else if (b._json !== undefined) yield { type: 'TOOL_CALL_END', toolCallId: String(b.id) }; } };
        try {
          for await (const msg of readSse(res.body!)) {
            if (msg.event === 'ping' || !msg.data) continue;
            let d: any;
            try { d = JSON.parse(msg.data); } catch { yield { type: 'RAW', source: 'claude', data: clean(msg.data).slice(0, 2000) }; continue; }
            const t: string = msg.event || d.type;
            if (t === 'error' || d.type === 'error') throw new Error(streamError(String(d?.error?.type ?? ''), String(d?.error?.message ?? ''), clean));
            if (t === 'message_start') {
              const mu = d.message?.usage ?? {};
              u.input = Number(mu.input_tokens ?? 0); u.read = Number(mu.cache_read_input_tokens ?? 0); u.write = Number(mu.cache_creation_input_tokens ?? 0); u.out = Number(mu.output_tokens ?? 0);
              sawUsage = true;
            } else if (t === 'content_block_start') {
              const cb = d.content_block ?? {}; const idx = Number(d.index);
              const b: Block & Record<string, any> = { ...cb, _open: true };
              if (cb.type === 'text') { b._id = `${input.runId}-m${seq++}`; b._text = typeof cb.text === 'string' ? cb.text : ''; yield { type: 'TEXT_MESSAGE_START', messageId: b._id, role: 'assistant' }; if (b._text) yield { type: 'TEXT_MESSAGE_CONTENT', messageId: b._id, delta: b._text }; }
              else if (cb.type === 'thinking') { b._id = `${input.runId}-r${seq++}`; b._think = typeof cb.thinking === 'string' ? cb.thinking : ''; b._sig = typeof cb.signature === 'string' ? cb.signature : ''; if (b._think) yield { type: 'REASONING_CONTENT', messageId: b._id, delta: b._think }; }
              else if (cb.type === 'tool_use' || cb.type === 'server_tool_use' || cb.type === 'mcp_tool_use') { b._json = ''; yield { type: 'TOOL_CALL_START', toolCallId: String(cb.id), name: String(cb.name ?? 'tool') }; }
              else if (typeof cb.type === 'string' && cb.type.endsWith('_tool_result')) { b._open = false; yield { type: 'TOOL_CALL_RESULT', toolCallId: String(cb.tool_use_id ?? cb.id ?? ''), content: resultText(cb) }; }
              else if (cb.type !== 'redacted_thinking') yield { type: 'RAW', source: `claude:block:${cb.type}`, data: clean(JSON.stringify(cb)).slice(0, 2000) };
              blocks.set(idx, b);
            } else if (t === 'content_block_delta') {
              const b = blocks.get(Number(d.index)); const dl = d.delta ?? {};
              if (!b) { yield { type: 'RAW', source: 'claude:delta', data: dl }; continue; }
              if (dl.type === 'text_delta') { b._text = (b._text ?? '') + dl.text; yield { type: 'TEXT_MESSAGE_CONTENT', messageId: b._id!, delta: String(dl.text) }; }
              else if (dl.type === 'thinking_delta') { b._think = (b._think ?? '') + dl.thinking; yield { type: 'REASONING_CONTENT', messageId: b._id!, delta: String(dl.thinking) }; }
              else if (dl.type === 'signature_delta') b._sig = (b._sig ?? '') + dl.signature;
              else if (dl.type === 'input_json_delta') { b._json = (b._json ?? '') + dl.partial_json; if (dl.partial_json) yield { type: 'TOOL_CALL_ARGS', toolCallId: String(b.id), delta: String(dl.partial_json) }; }
              else if (dl.type === 'citations_delta') yield { type: 'RAW', source: 'claude:citation', data: clean(JSON.stringify(dl.citation ?? dl)).slice(0, 2000) };
              else yield { type: 'RAW', source: `claude:${dl.type ?? 'delta'}`, data: clean(JSON.stringify(dl)).slice(0, 2000) };
            } else if (t === 'content_block_stop') {
              const b = blocks.get(Number(d.index));
              if (b?._open) { b._open = false; if (b.type === 'text') yield { type: 'TEXT_MESSAGE_END', messageId: b._id! }; else if (b._json !== undefined) yield { type: 'TOOL_CALL_END', toolCallId: String(b.id) }; }
            } else if (t === 'message_delta') {
              if (d.delta?.stop_reason) stop = String(d.delta.stop_reason);
              const md = d.usage ?? {}; // cumulative for this request: it replaces, never adds
              if (typeof md.output_tokens === 'number') u.out = md.output_tokens;
              if (typeof md.input_tokens === 'number' && md.input_tokens > 0) u.input = md.input_tokens;
              if (typeof md.cache_read_input_tokens === 'number' && md.cache_read_input_tokens > 0) u.read = md.cache_read_input_tokens;
              if (typeof md.cache_creation_input_tokens === 'number' && md.cache_creation_input_tokens > 0) u.write = md.cache_creation_input_tokens;
            } else if (t === 'message_stop') { /* the stream ends */ }
            else yield { type: 'RAW', source: `claude:${t}`, data: clean(msg.data).slice(0, 2000) };
          }
        } catch (e) { // a failed or cancelled run still leaves a whole record: close what was opened, then fail
          yield* closeOpen();
          throw input.signal.aborted ? new Error('cancelled') : e;
        }
        yield* closeOpen(); // a stream that ended mid-block (the connection dropped): close what was opened so the record is whole, then fail below
        inputOnly += u.input; cacheRead += u.read; cacheWrite += u.write; promptTokens += u.input + u.read + u.write; completionTokens += u.out;
        if (u.input + u.read + u.write > 0) lastPrompt = u.input + u.read + u.write; // the latest request's prompt: the context fill
        if (stop === null) throw new Error('the stream from Anthropic ended before the answer was complete (the connection dropped)');

        if (stop === 'pause_turn' && round < maxContinuations) {
          // the API paused a long server-tool turn: send what it has back as the assistant turn and let it carry on
          const content: Block[] = [...blocks.entries()].sort((a, b) => a[0] - b[0]).map(([, b]) => {
            const { _json, _text, _think, _sig, _open, _id, ...rest } = b as Record<string, any>;
            void _open; void _id;
            if (rest.type === 'text') return { ...rest, text: _text ?? '' } as unknown as Block;
            if (rest.type === 'thinking') return { ...rest, thinking: _think ?? '', signature: _sig ?? '' } as unknown as Block;
            if (_json !== undefined) { let input = {}; try { input = _json ? JSON.parse(_json) : {}; } catch { /* keep {} */ } return { ...rest, input } as unknown as Block; }
            return rest as unknown as Block;
          });
          messages.push({ role: 'assistant', content });
          continue;
        }
        if (stop === 'max_tokens') yield { type: 'ACTIVITY', activity: 'The answer was cut off at the token limit (raise Longest answer in this agent\'s settings).' };
        else if (stop === 'refusal') yield { type: 'ACTIVITY', activity: 'The model declined to answer this request.' };
        else if (stop === 'pause_turn') yield { type: 'ACTIVITY', activity: 'The model paused a long tool run and was continued as far as allowed; ask it to carry on.' };
        break;
      }
      if (sawUsage) yield { type: 'CUSTOM', name: 'usage', value: { prompt_tokens: promptTokens, completion_tokens: completionTokens, input_tokens: inputOnly, cache_read_input_tokens: cacheRead, cache_creation_input_tokens: cacheWrite, ...(lastPrompt ? { context_tokens: lastPrompt } : {}) } };
    },
  };
};
