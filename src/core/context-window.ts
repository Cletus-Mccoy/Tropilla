// SPDX-License-Identifier: Apache-2.0
import { guardedFetch } from './netguard.ts';

/**
 * The model's context window, read from the server the agent already talks to (card 41, docs/STATS.md "Context fill"), so a deployer does not
 * have to set `contextWindow` per agent. Read-only GET requests with the key the agent already uses; every failure is quiet (undefined).
 *
 * What is asked, in order, until one answers:
 *  1. `GET <baseUrl>/models`: the model's entry in the list. vLLM puts `max_model_len` on it; the Anthropic API `max_input_tokens`; some
 *     other servers `context_length` or `context_window`. A plain OpenAI-style list (LiteLLM, Ollama) has none of these and is skipped.
 *  2. `GET <baseUrl>/model/info`: a LiteLLM gateway (served under `/v1` too). Its entries name the public model (`model_name`) and carry
 *     `model_info.max_input_tokens` from LiteLLM's model map or the gateway's own config. Any key may call it: the gateway lists the models
 *     that key may use. With several deployments under one name the smallest window is taken.
 */

/** How long one request may take before it is given up. */
export const LOOKUP_TIMEOUT_MS = 5000;

type Fetch = (url: string, init: RequestInit) => Promise<Response>;

const tokens = (v: unknown): number | undefined => (typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : undefined);

/** The window a model entry states, from the fields the known servers use. */
export function windowOf(entry: unknown): number | undefined {
  if (!entry || typeof entry !== 'object') return undefined;
  const e = entry as Record<string, unknown>;
  return tokens(e.max_model_len) ?? tokens(e.max_input_tokens) ?? tokens(e.context_length) ?? tokens(e.context_window);
}

async function getJson(url: string, headers: Record<string, string>, signal: AbortSignal | undefined, fetchFn: Fetch): Promise<any> {
  const t = AbortSignal.timeout(LOOKUP_TIMEOUT_MS);
  const res = await fetchFn(url, { method: 'GET', headers: { accept: 'application/json', ...headers }, signal: signal ? AbortSignal.any([signal, t]) : t });
  if (!res.ok) { await res.body?.cancel().catch(() => undefined); return undefined; }
  return res.json();
}

/** The window from a vLLM-style model list, then from a LiteLLM model info list. Undefined when neither says it. */
export async function lookupContextWindow(baseUrl: string, model: string, headers: Record<string, string> = {}, o: { signal?: AbortSignal; fetchFn?: Fetch } = {}): Promise<number | undefined> {
  const base = baseUrl.replace(/\/+$/, '');
  if (!base || !model) return undefined;
  const fetchFn: Fetch = o.fetchFn ?? ((u, i) => guardedFetch(u, i));
  try {
    const list = await getJson(`${base}/models`, headers, o.signal, fetchFn);
    const hit = Array.isArray(list?.data) ? list.data.find((m: any) => m && m.id === model) : undefined;
    const w = windowOf(hit);
    if (w) return w;
  } catch { /* the next source may answer */ }
  try {
    const info = await getJson(`${base}/model/info`, headers, o.signal, fetchFn);
    const found: number[] = (Array.isArray(info?.data) ? info.data : [])
      .filter((m: any) => m && m.model_name === model)
      .map((m: any) => tokens(m.model_info?.max_input_tokens))
      .filter((n: number | undefined): n is number => !!n);
    if (found.length) return Math.min(...found);
  } catch { /* not a LiteLLM gateway, or not reachable from here */ }
  return undefined;
}

/**
 * The Anthropic Models API (`GET /v1/models/{id}` reports `max_input_tokens`), then the same lookup as above for a gateway that speaks the
 * Messages API under the same address. `base` is the API root with or without `/v1`.
 */
export async function lookupAnthropicWindow(base: string, model: string, apiKey: string, version = '2023-06-01', o: { signal?: AbortSignal; fetchFn?: Fetch } = {}): Promise<number | undefined> {
  const root = base.replace(/\/+$/, '');
  const v1 = root.endsWith('/v1') ? root : `${root}/v1`;
  if (!model) return undefined;
  const fetchFn: Fetch = o.fetchFn ?? ((u, i) => guardedFetch(u, i));
  const headers = { ...(apiKey ? { 'x-api-key': apiKey } : {}), 'anthropic-version': version }; // what the Messages API calls send
  try {
    const w = windowOf(await getJson(`${v1}/models/${encodeURIComponent(model)}`, headers, o.signal, fetchFn));
    if (w) return w;
  } catch { /* try the gateway shapes */ }
  return lookupContextWindow(v1, model, headers, { ...o, fetchFn });
}

/**
 * The detected window of one connector instance (one agent with the options in force, so one model): `get()` returns what is known now and
 * never waits. When nothing fresh is known it starts the lookup in the background; the answer is kept for `ttlMs` (6 hours), a failure for
 * `retryMs` (15 minutes) before it is asked again. A changed model builds a new connector, so a new cache.
 */
export function detectedWindow(lookup: (signal: AbortSignal) => Promise<number | undefined>, o: { ttlMs?: number; retryMs?: number; now?: () => number } = {}): { get(): number | undefined } {
  const ttl = o.ttlMs ?? 6 * 3600_000, retry = o.retryMs ?? 15 * 60_000, now = o.now ?? Date.now;
  let value: number | undefined, until = 0, pending = false;
  return {
    get() {
      if (!pending && now() >= until) {
        pending = true;
        lookup(AbortSignal.timeout(LOOKUP_TIMEOUT_MS * 3))
          .then((w) => { const ok = tokens(w); if (ok) value = ok; until = now() + (ok ? ttl : retry); }, () => { until = now() + retry; })
          .finally(() => { pending = false; });
      }
      return value; // a known window stays in use while it is asked again
    },
  };
}
