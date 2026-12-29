// SPDX-License-Identifier: Apache-2.0
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { matchesAllowed } from '../core/netguard.ts';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Store } from './store.ts';
import type { AuditKind } from './audit.ts';

/**
 * Stage 1 of docs/AUTH.md: the single shared token, hardened, with no new dependency.
 *
 * - The token logs in once (`POST /api/login`) and the browser then holds an opaque session in an `HttpOnly`, `SameSite=Strict` cookie
 *   (`Secure` when the request came over HTTPS). Scripts keep sending `Authorization: Bearer <token>`, or a revocable API token.
 * - The token is never accepted in a URL, except on the page load of `/?token=...`, which logs in, sets the cookie and redirects to `/` (so
 *   bookmarks made by older versions keep working, and the token does not stay in the address bar).
 * - Failed logins and failed bearer attempts are counted per client address with an exponential back-off.
 * - A request that is authenticated by the cookie (an ambient credential) and changes state must come from this origin.
 */
export const COOKIE = 'tropilla_session';
const DAY = 86_400_000;
export const SESSION_TTL_MS = 30 * DAY;
export const MIN_TOKEN_LENGTH = 16;
const MAX_FAIL_KEYS = 5000;
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
// A session's ID token is stored encrypted with a key made from the session id itself. The hub keeps only a hash of that id, so the database
// alone does not give the token (which carries the person's name and address); only the browser that holds the cookie can.
const sessionKey = (id: string) => Buffer.from(hkdfSync('sha256', id, '', 'tropilla session id token', 32));
export function sealIdToken(id: string, idToken: string): string {
  const iv = randomBytes(12), c = createCipheriv('aes-256-gcm', sessionKey(id), iv);
  return Buffer.concat([iv, c.update(idToken, 'utf8'), c.final(), c.getAuthTag()]).toString('base64url');
}
export function openIdToken(id: string, sealed: string): string | undefined {
  try {
    const b = Buffer.from(sealed, 'base64url'), d = createDecipheriv('aes-256-gcm', sessionKey(id), b.subarray(0, 12));
    d.setAuthTag(b.subarray(-16));
    return Buffer.concat([d.update(b.subarray(12, -16)), d.final()]).toString('utf8');
  } catch { return undefined; }
}
const safeEqual = (a: string, b: string) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); };

/**
 * `userId` is the account the request acts as (card 52). In single-user mode (the shared token, a session it opened, or no token at all) that
 * is always the owner, the first admin; an API token acts as the user it was issued to, a session as the user who signed in.
 */
export type AuthResult = { ok: true; via: 'none' | 'bearer' | 'api-token' | 'cookie'; userId: string; readOnly?: boolean } | { ok: false; reason: 'missing' | 'invalid' | 'locked'; retryAfter?: number };

export class Auth {
  readonly required: boolean;
  private token: string | undefined;
  private store: Store;
  private allowedOrigins: string[];
  private allowedHostNames: Set<string>;
  private now: () => number;
  private fails = new Map<string, { n: number; last: number }>();
  private onEvent: (kind: AuditKind, ip: string, detail?: string, userId?: string) => void;
  /** Failures before the first delay, and the longest lockout in seconds. */
  readonly freeAttempts = 5;
  readonly maxLockSeconds = 300;
  private trustedProxies: string[];
  get failureKeys(): number { return this.fails.size; }

  constructor(o: { token?: string; store: Store; allowedOrigins?: string[]; trustedProxies?: string[]; now?: () => number; onEvent?: (kind: AuditKind, ip: string, detail?: string, userId?: string) => void }) {
    this.onEvent = o.onEvent ?? (() => {});
    this.token = o.token; this.required = !!o.token; this.store = o.store; this.allowedOrigins = (o.allowedOrigins ?? []).map((x) => x.toLowerCase().replace(/\/$/, '')); this.now = o.now ?? Date.now;
    this.trustedProxies = o.trustedProxies ?? [];
    if (o.token) {
      if (o.token.length < MIN_TOKEN_LENGTH) console.warn(`[tropilla] the access token is shorter than ${MIN_TOKEN_LENGTH} characters and can be guessed: use a random one (openssl rand -hex 24).`);
      this.revokeOnTokenChange(o.token);
    }
    this.allowedHostNames = new Set((o.allowedOrigins ?? []).map((x) => { try { return new URL(/^[a-z]+:\/\//i.test(x) ? x : `http://${x}`).hostname.toLowerCase(); } catch { return ''; } }).filter(Boolean));
  }

  /** Changing the access token signs everyone out and revokes the API tokens, so rotating a leaked token locks the other party out. */
  private revokeOnTokenChange(token: string): void {
    const [salt, want] = (this.store.getSetting('tokenFingerprint') ?? '').split(':');
    const print = (s: string) => scryptSync(token, s, 32).toString('hex');
    if (salt && want && safeEqual(print(salt), want)) return;
    if (salt && want) {
      const n = this.store.revokeAllAccess(this.now());
      console.warn(`[tropilla] the access token changed: ${n.sessions} session(s) signed out, ${n.apiTokens} API token(s) revoked.`);
      this.onEvent('token_revoked', '', `access token changed: ${n.sessions} sessions, ${n.apiTokens} API tokens`);
    }
    const fresh = randomBytes(16).toString('hex');
    this.store.setSetting('tokenFingerprint', `${fresh}:${print(fresh)}`);
  }

  /**
   * The client address used for the limiter: the TCP peer. Only when the peer is listed in `trustedProxies` is the LAST X-Forwarded-For
   * entry (the one that proxy appended) used instead; otherwise anyone could pick their own address and walk around the back-off.
   */
  clientKey(req: IncomingMessage): string {
    const peer = (req.socket.remoteAddress ?? '?').replace(/^::ffff:(?=\d+\.)/i, '');
    if (!this.trustedProxies.length || !matchesAllowed(this.trustedProxies, peer, peer)) return peer;
    const xff = String(req.headers['x-forwarded-for'] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    return xff.length ? xff[xff.length - 1]!.slice(0, 64) : peer;
  }

  /** Seconds this client must wait, or 0. */
  lockedFor(key: string): number {
    const f = this.fails.get(key); if (!f || f.n < this.freeAttempts) return 0;
    const wait = Math.min(this.maxLockSeconds, 2 ** (f.n - this.freeAttempts)) * 1000 - (this.now() - f.last);
    return wait > 0 ? Math.ceil(wait / 1000) : 0;
  }
  recordFail(key: string) {
    const f = this.fails.get(key); const stale = f && this.now() - f.last > 15 * 60_000;
    this.fails.delete(key); // re-inserted at the end, so the first entries are the ones idle longest
    this.fails.set(key, { n: (stale ? 0 : f?.n ?? 0) + 1, last: this.now() });
    for (const k of this.fails.keys()) { if (this.fails.size <= MAX_FAIL_KEYS) break; this.fails.delete(k); }
  }
  recordOk(key: string) { this.fails.delete(key); }

  isToken(given: string): boolean { return !!this.token && !!given && safeEqual(given, this.token); }

  private cookieSession(req: IncomingMessage): string | undefined {
    const raw = String(req.headers.cookie ?? ''); const m = raw.split(/;\s*/).find((c) => c.startsWith(COOKIE + '='));
    return m ? decodeURIComponent(m.slice(COOKIE.length + 1)) : undefined;
  }

  /** Who is this request? Bearer token or API token first (explicit credentials), then the session cookie. A wrong credential counts as a failure. */
  check(req: IncomingMessage): AuthResult {
    if (!this.required) return { ok: true, via: 'none', userId: this.store.ownerId };
    const key = this.clientKey(req); const wait = this.lockedFor(key);
    if (wait) { this.onEvent('login_locked', key, 'api'); return { ok: false, reason: 'locked', retryAfter: wait }; }
    const bearer = /^Bearer (.+)$/i.exec(String(req.headers.authorization ?? ''))?.[1];
    if (bearer) {
      if (this.isToken(bearer)) { this.recordOk(key); return { ok: true, via: 'bearer', userId: this.store.ownerId }; }
      const api = this.store.useApiToken(sha(bearer), this.now());
      if (api) { this.recordOk(key); return { ok: true, via: 'api-token', userId: api.userId, readOnly: api.readOnly }; }
      this.recordFail(key); this.onEvent('auth_failed', key, 'bearer credential not accepted'); return { ok: false, reason: 'invalid' };
    }
    const sid = this.cookieSession(req);
    const user = sid ? this.store.touchAuthSession(sha(sid), this.now(), SESSION_TTL_MS) : undefined;
    if (user) return { ok: true, via: 'cookie', userId: user };
    return { ok: false, reason: sid ? 'invalid' : 'missing' };
  }

  /** A state-changing request that rides on the cookie must come from this origin: the Origin header matches Host (or the allow-list); with no Origin, Sec-Fetch-Site must say same-origin or none. */
  originOk(req: IncomingMessage): boolean {
    const origin = req.headers.origin;
    if (typeof origin === 'string' && origin) {
      let host: string; try { host = new URL(origin).host.toLowerCase(); } catch { return false; }
      // Behind a proxy the Host may be rewritten; the browser-facing host is then in X-Forwarded-Host (a page on another site cannot set it: a custom header would need a CORS preflight it cannot pass).
      const hosts = [String(req.headers.host ?? ''), String(req.headers['x-forwarded-host'] ?? '').split(',')[0]!.trim()].map((x) => x.toLowerCase());
      return hosts.includes(host) || this.allowedOrigins.includes(origin.toLowerCase().replace(/\/$/, ''));
    }
    const site = req.headers['sec-fetch-site'];
    return site === 'same-origin' || site === 'none';
  }

  /** For a hub with no token: may this state-changing request run? Scripts send neither header; a browser's request from another site does. */
  openRequestOk(req: IncomingMessage): boolean {
    if (req.headers.origin) return this.originOk(req);
    const site = req.headers['sec-fetch-site'];
    return site !== 'cross-site' && site !== 'same-site';
  }

  /**
   * Inbound Host allow-list, the DNS-rebinding defence for a hub with no access token: a page on evil.example whose name is re-pointed at
   * 127.0.0.1 reaches the hub, but its requests still carry `Host: evil.example`. With no token the Host must be `localhost`, an IP literal
   * (a rebinding name is never an IP literal: the browser sends what was typed) or listed (a host, or the host of an `allowedOrigins` entry).
   * With a token set every request needs a credential the rebinding page does not have, so any Host passes (a proxy, a tailnet name).
   */
  hostOk(req: IncomingMessage): boolean {
    if (this.required) return true;
    const raw = String(req.headers.host ?? '').trim().toLowerCase();
    if (!raw) return false;
    const m = raw.match(/^(\[[0-9a-f:.]+\]|[^:]+)(?::\d+)?$/);
    if (!m) return false;
    const host = m[1]!;
    if (host === 'localhost' || host.endsWith('.localhost') || host.startsWith('[') || /^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return true;
    return this.allowedHostNames.has(host);
  }

  /** Log in with the token: a new session cookie. Returns the Set-Cookie value, or the reason it failed. */
  login(req: IncomingMessage, given: string): { ok: true; cookie: string } | { ok: false; status: 401 | 429; retryAfter?: number } {
    const key = this.clientKey(req); const wait = this.lockedFor(key);
    if (wait) { this.onEvent('login_locked', key, 'login'); return { ok: false, status: 429, retryAfter: wait }; }
    if (!this.isToken(given)) { this.recordFail(key); this.onEvent('login_failed', key); return { ok: false, status: 401 }; }
    this.recordOk(key); this.onEvent('login_ok', key, undefined, this.store.ownerId); // the shared token signs in as the owner
    return { ok: true, cookie: this.openSession(req, this.store.ownerId) };
  }
  /**
   * A new browser session for a user: the one session mechanism, whichever way they proved who they are (the shared token, or OpenID
   * Connect). Returns the Set-Cookie value. Only a hash of the session id is stored. `idToken` is given when signing out must also end the
   * provider's session (oidc.providerSignOut).
   */
  openSession(req: IncomingMessage, userId: string, idToken?: string): string {
    const id = randomBytes(32).toString('base64url');
    this.store.createAuthSession(sha(id), this.now(), SESSION_TTL_MS, String(req.headers['user-agent'] ?? '').slice(0, 120), userId, idToken ? sealIdToken(id, idToken) : undefined);
    return this.cookie(req, id, SESSION_TTL_MS / 1000);
  }
  /** Did the browser reach us over HTTPS (directly, or through a proxy that says so)? Cookies are then marked Secure. */
  isHttps(req: IncomingMessage): boolean {
    return !!(req.socket as { encrypted?: boolean }).encrypted || String(req.headers['x-forwarded-proto'] ?? '').split(',')[0]!.trim() === 'https';
  }
  /** The ID token this browser's session was opened with, when one was kept. Read it before `logout`, which removes it. */
  sessionIdToken(req: IncomingMessage): string | undefined {
    const sid = this.cookieSession(req), sealed = sid ? this.store.authSessionIdToken(sha(sid)) : undefined;
    return sid && sealed ? openIdToken(sid, sealed) : undefined;
  }
  logout(req: IncomingMessage): string {
    const sid = this.cookieSession(req);
    if (sid) { const user = this.store.authSessionUser(sha(sid)); this.store.deleteAuthSession(sha(sid)); this.onEvent('logout', this.clientKey(req), undefined, user); }
    return this.cookie(req, '', 0);
  }
  private cookie(req: IncomingMessage, value: string, maxAge: number): string {
    return `${COOKIE}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${Math.floor(maxAge)}${this.isHttps(req) ? '; Secure' : ''}`;
  }

  /** A new API token: shown once, stored hashed. */
  newApiToken(name: string, o: { expiresInDays?: number | null; readOnly?: boolean; userId?: string } = {}): { id: number; token: string; expiresAt: number | null } {
    const token = 'tpk_' + randomBytes(24).toString('base64url'), expiresAt = o.expiresInDays ? this.now() + o.expiresInDays * DAY : null;
    return { id: this.store.createApiToken(name.slice(0, 60), sha(token), this.now(), { expiresAt, readOnly: o.readOnly, hint: token.slice(-4), userId: o.userId ?? this.store.ownerId }), token, expiresAt };
  }
}

/** Security headers for every response. The CSP lists the hashes of the page's inline scripts (the page is one file), so nothing injected runs. */
export function securityHeaders(scriptHashes: string[] = []): Record<string, string> {
  const csp = ["default-src 'self'", `script-src ${scriptHashes.length ? scriptHashes.map((h) => `'sha256-${h}'`).join(' ') : "'self'"}`, "style-src 'self' 'unsafe-inline'", "img-src 'self' data:", "connect-src 'self'", "font-src 'self' data:", "object-src 'none'", "base-uri 'none'", "form-action 'self'", "frame-ancestors 'none'"].join('; ');
  return { 'content-security-policy': csp, 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer', 'permissions-policy': 'camera=(), microphone=(), geolocation=()', 'cross-origin-opener-policy': 'same-origin' };
}

/** The sha256 (base64) of every inline `<script>` body in a page. */
export function inlineScriptHashes(html: string): string[] {
  const out: string[] = [];
  for (const m of html.matchAll(/<script(?![^>]*\ssrc=)[^>]*>([\s\S]*?)<\/script>/g)) out.push(createHash('sha256').update(m[1]!).digest('base64'));
  return out;
}

export class BodyTooLarge extends Error { constructor() { super('request body too large'); this.name = 'BodyTooLarge'; } }
export const sendJson = (res: ServerResponse, code: number, body: unknown, extra: Record<string, string | number> = {}) => { res.writeHead(code, { 'content-type': 'application/json', ...extra }); res.end(JSON.stringify(body)); };
