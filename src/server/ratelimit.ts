// SPDX-License-Identifier: Apache-2.0
/**
 * Request rate limits (docs/OPERATIONS.md): one token bucket per client address and class of request, in memory.
 *
 * - `api`: every authenticated /api/ request. The default is generous (600 a minute with a full-minute burst): the page itself makes a
 *   handful of requests per screen, so only a script gone wrong or someone hammering the hub reaches it.
 * - `login`: sign-in attempts (20 a minute), on top of the failed-attempt back-off in auth.ts.
 * - `write`: requests that start work or create credentials (starting a run, creating an API token, a Wrangler call: 60 a minute).
 * A refused request gets 429 with `Retry-After`. The limiter never stores more than `MAX_KEYS` clients; the oldest idle ones go first.
 */
export type RateClass = 'api' | 'login' | 'write';
export const DEFAULT_LIMITS: Record<RateClass, number> = { api: 600, login: 20, write: 60 };
const MAX_KEYS = 5000;

export class RateLimiter {
  private buckets = new Map<string, { tokens: number; at: number }>();
  private perMinute: Record<RateClass, number>;
  private now: () => number;
  constructor(o: { api?: number; login?: number; write?: number; now?: () => number } = {}) {
    this.perMinute = { api: o.api ?? DEFAULT_LIMITS.api, login: o.login ?? DEFAULT_LIMITS.login, write: o.write ?? DEFAULT_LIMITS.write };
    this.now = o.now ?? Date.now;
  }
  /** 0 = off for that class. */
  limit(cls: RateClass): number { return this.perMinute[cls]; }

  /** Take one request. `ok: false` carries the seconds until a request would be let through. */
  take(cls: RateClass, key: string): { ok: true } | { ok: false; retryAfter: number } {
    const cap = this.perMinute[cls]; if (!cap) return { ok: true };
    const id = `${cls}|${key}`, t = this.now(), rate = cap / 60_000; // tokens per millisecond
    const b = this.buckets.get(id) ?? { tokens: cap, at: t };
    b.tokens = Math.min(cap, b.tokens + (t - b.at) * rate); b.at = t;
    this.buckets.delete(id); this.buckets.set(id, b); // keeps Map order = least recently used first
    if (this.buckets.size > MAX_KEYS) for (const k of this.buckets.keys()) { this.buckets.delete(k); if (this.buckets.size <= MAX_KEYS * 0.9) break; }
    if (b.tokens >= 1) { b.tokens -= 1; return { ok: true }; }
    return { ok: false, retryAfter: Math.max(1, Math.ceil((1 - b.tokens) / rate / 1000)) };
  }
}

/** Limits from TROPILLA_RATE_LIMIT (api requests a minute, 0 = off), TROPILLA_LOGIN_RATE_LIMIT and TROPILLA_WRITE_RATE_LIMIT. */
export function limitsFromEnv(env: NodeJS.ProcessEnv = process.env): { api?: number; login?: number; write?: number } {
  const n = (v: string | undefined) => { const x = Number(v); return v !== undefined && v !== '' && Number.isInteger(x) && x >= 0 && x <= 1_000_000 ? x : undefined; };
  return { api: n(env.TROPILLA_RATE_LIMIT), login: n(env.TROPILLA_LOGIN_RATE_LIMIT), write: n(env.TROPILLA_WRITE_RATE_LIMIT) };
}
