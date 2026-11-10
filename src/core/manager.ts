// SPDX-License-Identifier: Apache-2.0
import type { ManagerConfig } from './config.ts';

/**
 * The hub's own LLM for management tasks. It is not an agent connector: it never runs a chat, has no
 * tools and only ever returns a suggestion that the user confirms. Each task is one method here, so a
 * new use (auto-titles, summaries, search query rewriting) is a new method plus a route, nothing else.
 * Design: docs/MANAGEMENT-LLM.md.
 */
export type SuggestProjectInput = {
  title: string;
  /** The first turns of the chat, already in order. */
  turns: { role: 'user' | 'assistant'; text: string }[];
  projects: { id: string; name: string }[];
};
export type ProjectSuggestion = { projectId: string | null; confidence: number; reason: string };

export type SuggestTitleInput = { title: string; turns: { role: 'user' | 'assistant'; text: string }[] };

/** A model's title, cleaned: one line, no quotes or markdown, at most 6 words and 60 characters; undefined when nothing usable. */
export function cleanTitle(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  let s = raw.split('\n')[0]!.replace(/[*_`#>]/g, '').replace(/^[\s"'“”‘’«»]+|[\s"'“”‘’«»]+$/g, '').replace(/[.:;,!\s]+$/g, '').replace(/\s+/g, ' ').trim();
  const words = s.split(' ').filter(Boolean);
  if (words.length > 6) s = words.slice(0, 6).join(' ');
  if (!s || s.length > 60) return undefined;
  return s;
}

export type ProposeProjectsInput = {
  /** Unsorted chats, each cut to its title and first turns. */
  chats: { id: string; title: string; turns: { role: 'user' | 'assistant'; text: string }[] }[];
  /** Existing project names, so a proposal does not repeat one. */
  existing: string[];
  /** Names the user already dismissed, so they are not proposed again. */
  dismissed: string[];
};
export type ProjectProposal = { name: string; description: string; members: { id: string; confidence: number }[] };

/** A model's project name: one line, no markup, at most 40 characters; undefined when nothing usable. */
export function cleanProjectName(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const s = raw.split('\n')[0]!.replace(/[*_`#>]/g, '').replace(/[\s"'“”‘’«».:;,!]+$/g, '').replace(/^[\s"'“”‘’«»]+/, '').replace(/\s+/g, ' ').trim();
  return s && s.length <= 40 ? s : undefined;
}

/** Why a management LLM call failed, in words a person can act on; `retryable` calls are tried again with a back-off. */
export class ManagerError extends Error {
  readonly kind: 'timeout' | 'network' | 'auth' | 'not-found' | 'rate-limit' | 'upstream' | 'bad-response';
  readonly retryable: boolean;
  readonly retryAfterMs?: number;
  constructor(kind: ManagerError['kind'], message: string, retryAfterMs?: number) {
    super(message);
    this.name = 'ManagerError';
    this.kind = kind;
    this.retryable = kind === 'timeout' || kind === 'network' || kind === 'rate-limit' || kind === 'upstream';
    if (retryAfterMs !== undefined) this.retryAfterMs = retryAfterMs;
  }
}

/** The error for an HTTP status from the management LLM. */
export function statusError(status: number, retryAfter?: string | null): ManagerError {
  if (status === 401 || status === 403) return new ManagerError('auth', `the Wrangler refused the key (${status}): check the key variable in Settings`);
  if (status === 404) return new ManagerError('not-found', 'the Wrangler does not know this URL or model (404): check the base URL and model in Settings');
  if (status === 408 || status === 429) {
    const s = Number(retryAfter);
    return new ManagerError('rate-limit', `the Wrangler is busy or rate limiting (${status})`, Number.isFinite(s) && s > 0 ? Math.min(30, s) * 1000 : undefined);
  }
  if (status >= 500) return new ManagerError('upstream', `the Wrangler had a server error (${status})`);
  return new ManagerError('upstream', `the Wrangler answered ${status}`);
}

/** One management LLM call, numbers only (no prompt or answer text); `estimated` when the endpoint reported no usage. */
export type ManagerCall = { purpose: string; model: string; promptTokens: number; completionTokens: number; totalTokens: number; latencyMs: number; ok: boolean; estimated: boolean; threadId?: string };
export type CallOpts = { signal?: AbortSignal; /** The chat this call is about, for the usage record. */ threadId?: string };

export interface Manager {
  proposeProjects(input: ProposeProjectsInput, opts?: CallOpts): Promise<ProjectProposal[]>;
  suggestProject(input: SuggestProjectInput, opts?: CallOpts): Promise<ProjectSuggestion>;
  suggestTitle(input: SuggestTitleInput, opts?: CallOpts): Promise<{ title: string | null }>;
  /** A tiny round trip, to check the URL, key and model before anything real is sent. */
  ping(): Promise<{ model: string }>;
}

const SYSTEM =
  'You file chats into projects. Answer with one JSON object and nothing else: ' +
  '{"projectId": <one of the given ids, or null if none fits>, "confidence": <0..1>, "reason": "<one short sentence>"}. ' +
  'Never invent an id. Prefer null over a weak match.';

const TITLE_SYSTEM =
  'You name chats. Answer with one JSON object and nothing else: {"title": "<a short descriptive title, at most 6 words, in the same language as the chat, no quotes, no trailing punctuation>"}. ' +
  'Describe what the chat is about, not how it starts. If you cannot tell, use {"title": null}.';

const PROPOSE_SYSTEM =
  'You group chats into new projects. Answer with one JSON object and nothing else: ' +
  '{"proposals": [{"name": "<2 to 4 words, same language as the chats>", "description": "<one short sentence>", "members": [{"id": "<a given chat id>", "confidence": <0..1>}]}]}. ' +
  'Only propose a project when at least three chats clearly belong together. Use each chat at most once. Never invent an id. ' +
  'Do not repeat an existing project or a dismissed name. Answer {"proposals": []} when nothing fits.';

/** The first JSON object in a model answer, tolerating code fences and chatter around it. */
export function parseJsonObject(text: string): Record<string, unknown> | undefined {
  const m = text.match(/\{[\s\S]*\}/);
  if (!m) return undefined;
  try { return JSON.parse(m[0]) as Record<string, unknown>; } catch { return undefined; }
}

/** The management LLM key's default variable, and the previous default that keeps working. */
export const DEFAULT_KEY_ENV = 'TROPILLA_MANAGER_KEY';
export const DEPRECATED_KEY_ENV = 'REMUDA_MANAGER_KEY';

/**
 * The key for a configured variable name. TROPILLA_MANAGER_KEY is the default; when it is named (or nothing is named) and only the
 * deprecated REMUDA_MANAGER_KEY is set, that one is used, so a deployment that has not renamed its variable keeps working.
 */
export function managerKey(name: string | undefined, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (!name) return env[DEFAULT_KEY_ENV] ?? env[DEPRECATED_KEY_ENV] ?? undefined;
  return env[name] ?? (name === DEFAULT_KEY_ENV ? env[DEPRECATED_KEY_ENV] : undefined);
}

export function makeManager(cfg: ManagerConfig, env = process.env, onCall?: (c: ManagerCall) => void): Manager | undefined {
  if (cfg.enabled === false) return undefined;
  const base = cfg.baseUrl.replace(/\/$/, '');
  const key = managerKey(cfg.apiKeyEnv, env);
  const max = cfg.maxChars ?? 400;
  const clip = (s: string) => (s.length > max ? `${s.slice(0, max)}…` : s);

  const retries = Math.max(0, Math.min(5, cfg.retries ?? 2)), retryBase = cfg.retryBaseMs ?? 500;
  const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((r) => { if (signal?.aborted) return r(); const h = setTimeout(r, ms); signal?.addEventListener('abort', () => { clearTimeout(h); r(); }, { once: true }); });

  /** One attempt: plain, no tools, no streaming. Failures become a ManagerError that says what to check. */
  async function attempt(messages: { role: string; content: string }[], signal: AbortSignal | undefined, extra: Record<string, unknown>) {
    const ms = cfg.timeoutMs ?? 30_000;
    const timeout = AbortSignal.timeout(ms);
    let res: Response;
    try {
      res = await fetch(`${base}/chat/completions`, {
        method: 'POST',
        signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
        headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) },
        body: JSON.stringify({ model: cfg.model, temperature: 0, stream: false, messages, ...extra }),
      });
    } catch (err) {
      if (signal?.aborted) throw err; // the caller cancelled: not a failure
      if (timeout.aborted) throw new ManagerError('timeout', `the Wrangler did not answer within ${Math.round(ms / 1000)} s`);
      throw new ManagerError('network', `the Wrangler could not be reached (${String((err as { cause?: { code?: string } }).cause?.code ?? (err as Error).message)}): check the base URL and that it is running`);
    }
    if (!res.ok) throw statusError(res.status, res.headers.get('retry-after'));
    let body: { model?: string; usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number }; choices?: { message?: { content?: string } }[] };
    try { body = (await res.json()) as typeof body; } catch { throw new ManagerError('bad-response', 'the Wrangler did not return JSON: is the base URL an OpenAI-compatible /v1 endpoint?'); }
    const text = body.choices?.[0]?.message?.content;
    if (typeof text !== 'string') throw new ManagerError('bad-response', 'the Wrangler answered without a message: is the base URL an OpenAI-compatible /v1 endpoint?');
    return { text, model: body.model ?? cfg.model, usage: body.usage };
  }

  /** One chat completion, retried with an exponential back-off (and the server's Retry-After) on timeouts, network errors, 429 and 5xx; never on a bad key or URL. Recorded once, as numbers only. */
  async function complete(purpose: string, messages: { role: string; content: string }[], opts: CallOpts = {}, extra: Record<string, unknown> = {}, maxRetries = retries) {
    const t0 = Date.now();
    const record = (ok: boolean, text = '', model = cfg.model, usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number }) => {
      if (!onCall) return;
      const exact = typeof usage?.total_tokens === 'number' || (typeof usage?.prompt_tokens === 'number' && typeof usage?.completion_tokens === 'number');
      const prompt = exact ? Number(usage?.prompt_tokens ?? 0) : Math.ceil(messages.reduce((n, m) => n + m.content.length, 0) / 4);
      const completion = exact ? Number(usage?.completion_tokens ?? 0) : Math.ceil(text.length / 4);
      const total = exact && typeof usage?.total_tokens === 'number' ? usage.total_tokens : prompt + completion;
      try { onCall({ purpose, model, promptTokens: prompt, completionTokens: completion, totalTokens: total, latencyMs: Date.now() - t0, ok, estimated: !exact, ...(opts.threadId ? { threadId: opts.threadId } : {}) }); } catch { /* bookkeeping never breaks a call */ }
    };
    for (let n = 0; ; n++) {
      try { const r = await attempt(messages, opts.signal, extra); record(true, r.text, r.model, r.usage); return r; }
      catch (err) {
        if (opts.signal?.aborted || !(err instanceof ManagerError) || !err.retryable || n >= maxRetries) { if (!opts.signal?.aborted) record(false); throw err; }
        await sleep(err.retryAfterMs ?? retryBase * 2 ** n, opts.signal);
      }
    }
  }

  return {
    async ping() {
      const r = await complete('test', [{ role: 'user', content: 'Reply with the single word: ok' }], {}, { max_tokens: 8 }, 0); // a connection test answers at once, without retrying
      return { model: r.model };
    },
    async suggestTitle(input, opts) {
      const turns = input.turns.slice(0, 4).map((x) => `${x.role}: ${clip(x.text)}`).join('\n');
      const r = await complete('suggest-title', [{ role: 'system', content: TITLE_SYSTEM }, { role: 'user', content: `Current title: ${clip(input.title)}\n${turns}` }], opts);
      const out = parseJsonObject(r.text);
      return { title: cleanTitle(out?.title) ?? null };
    },
    async proposeProjects(input, opts) {
      const chats = input.chats.map((c) => `- id ${c.id}: ${clip(c.title)} | ${c.turns.slice(0, 2).map((x) => `${x.role}: ${clip(x.text).replace(/\s+/g, ' ')}`).join(' | ')}`).join('\n');
      const r = await complete(
        'propose-projects',
        [
          { role: 'system', content: PROPOSE_SYSTEM },
          { role: 'user', content: `Existing projects: ${input.existing.join(', ') || '(none)'}\nDismissed names: ${input.dismissed.join(', ') || '(none)'}\n\nChats:\n${chats}` },
        ],
        opts,
      );
      const raw = parseJsonObject(r.text)?.proposals;
      const known = new Set(input.chats.map((c) => c.id)), used = new Set<string>(), out: ProjectProposal[] = [];
      for (const p of Array.isArray(raw) ? raw : []) {
        const name = cleanProjectName((p as { name?: unknown }).name);
        if (!name) continue;
        const members: ProjectProposal['members'] = [];
        for (const m of Array.isArray((p as { members?: unknown }).members) ? (p as { members: { id?: unknown; confidence?: unknown }[] }).members : []) {
          const c = Number(m?.confidence);
          if (typeof m?.id !== 'string' || !known.has(m.id) || used.has(m.id) || !Number.isFinite(c)) continue;
          used.add(m.id); members.push({ id: m.id, confidence: Math.min(1, Math.max(0, c)) });
        }
        out.push({ name, description: String((p as { description?: unknown }).description ?? '').slice(0, 200), members });
      }
      return out;
    },
    async suggestProject(input, opts) {
      const turns = input.turns.slice(0, 4).map((t) => `${t.role}: ${clip(t.text)}`).join('\n');
      const projects = input.projects.map((p) => `- ${p.id}: ${p.name}`).join('\n');
      const r = await complete(
        'suggest-project',
        [
          { role: 'system', content: SYSTEM },
          { role: 'user', content: `Projects:\n${projects}\n\nChat title: ${clip(input.title)}\n${turns}` },
        ],
        opts,
      );
      const out = parseJsonObject(r.text);
      const id = typeof out?.projectId === 'string' && input.projects.some((p) => p.id === out.projectId) ? out.projectId : null;
      const c = Number(out?.confidence);
      return { projectId: id, confidence: id && Number.isFinite(c) ? Math.min(1, Math.max(0, c)) : 0, reason: String(out?.reason ?? '').slice(0, 200) };
    },
  };
}
