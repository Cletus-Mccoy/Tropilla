// SPDX-License-Identifier: Apache-2.0
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Configuration } from 'openid-client';
import type { OidcConfig } from '../core/config.ts';
import { guardedFetch } from '../core/netguard.ts';
import { ENV_PREFIX } from '../core/product.ts';

/**
 * Sign-in with an OpenID Connect provider (docs/AUTH.md stage 3, the documented fallback: `openid-client` for the protocol, the hub's own
 * stage 1 sessions for everything after it). This file only speaks the protocol: it builds the authorization request and checks the answer.
 * Who the identity is to the hub (an invited account, a new member awaiting approval, nobody) is decided by the caller.
 *
 * - The authorization code flow with PKCE (S256), `state` and `nonce`, all three random per sign-in and kept on the server, never in the URL
 *   the hub hands out beyond what the provider needs.
 * - `openid-client` checks the ID token: the signature against the provider's published keys (non-repudiation checks switched on), `iss` against the discovered issuer, `aud`
 *   (and `azp`) against the client id, `nonce`, `exp` and `iat`. The discovered issuer must match the configured one.
 * - Every request to the provider goes through the SSRF guard, like every other URL the hub fetches (a provider on a private address needs
 *   `allowPrivateUrls` or an `allowedHosts` entry).
 * - `openid-client` is the hub's one production dependency (in the image by default), imported only when `oidc` is configured.
 */

/** What a successful sign-in proves: the provider's issuer and the subject, plus profile claims that only fill in a name. */
export type OidcIdentity = { issuer: string; subject: string; email?: string; emailVerified?: boolean; name?: string };
/** A sign-in that is under way: what the callback must check, and the invite it was started with (if any). */
type Pending = { verifier: string; nonce: string; invite?: string; at: number };

export const PENDING_TTL_MS = 10 * 60_000;
const MAX_PENDING = 1000;

export class OidcError extends Error {
  /** A short reason for the audit log and the page: never a token, a code or a claim value. */
  readonly reason: string;
  constructor(reason: string, message = reason) { super(message); this.name = 'OidcError'; this.reason = reason; }
}

type Lib = typeof import('openid-client');

/** Load the optional library, with a message that says how to get it when it is missing. */
export async function loadOidcLibrary(): Promise<Lib> {
  try { return await import('openid-client'); } catch (e) {
    throw new Error(`oidc is configured but the openid-client package is not installed (${(e as Error).message.split('\n')[0]}): run npm ci --omit=dev in the hub's directory`);
  }
}

/** The client secret: from the file when one is named, otherwise from the environment variable (default TROPILLA_OIDC_CLIENT_SECRET). */
export function readClientSecret(cfg: OidcConfig, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (cfg.clientSecretFile) {
    let s: string; try { s = readFileSync(cfg.clientSecretFile, 'utf8').trim(); } catch (e) { throw new Error(`oidc.clientSecretFile could not be read: ${(e as NodeJS.ErrnoException).code ?? 'error'}`); }
    if (!s) throw new Error('oidc.clientSecretFile is empty');
    return s;
  }
  const name = cfg.clientSecretEnv ?? `${ENV_PREFIX}_OIDC_CLIENT_SECRET`;
  return env[name]?.trim() || undefined;
}

export class Oidc {
  readonly cfg: OidcConfig;
  readonly redirectUri: string;
  private lib: Lib;
  private secret: string | undefined;
  private config: Promise<Configuration> | undefined;
  private pending = new Map<string, Pending>();
  private now: () => number;

  constructor(cfg: OidcConfig, lib: Lib, o: { secret?: string; now?: () => number } = {}) {
    this.cfg = cfg; this.lib = lib; this.secret = o.secret; this.now = o.now ?? Date.now;
    this.redirectUri = `${cfg.publicUrl}/api/auth/oidc/callback`;
    const method = cfg.tokenAuthMethod ?? 'client_secret_basic';
    if (method !== 'none' && !this.secret) throw new Error(`oidc: no client secret (set ${cfg.clientSecretEnv ?? `${ENV_PREFIX}_OIDC_CLIENT_SECRET`} or oidc.clientSecretFile), or set tokenAuthMethod to none for a public client`);
  }

  get label(): string { return this.cfg.label ?? 'your identity provider'; }

  /** The provider's metadata, read once; a failure is not cached, so the next sign-in tries again. */
  private discover(): Promise<Configuration> {
    if (this.config) return this.config;
    const { discovery, customFetch, allowInsecureRequests, enableNonRepudiationChecks, ClientSecretBasic, ClientSecretPost, None } = this.lib;
    const method = this.cfg.tokenAuthMethod ?? 'client_secret_basic';
    const auth = method === 'none' ? None() : method === 'client_secret_post' ? ClientSecretPost(this.secret) : ClientSecretBasic(this.secret);
    const p = discovery(new URL(this.cfg.issuer), this.cfg.clientId, { redirect_uris: [this.redirectUri], response_types: ['code'] }, auth, {
      [customFetch]: (url: string, init: RequestInit) => guardedFetch(url, init),
      // The ID token's signature is always checked against the provider's keys. The library would otherwise trust a token from the token
      // endpoint on the strength of TLS alone (which OpenID Connect allows); checking costs one cached key-set fetch and also covers allowHttp.
      execute: [enableNonRepudiationChecks, ...(this.cfg.allowHttp ? [allowInsecureRequests] : [])],
      timeout: 15,
    });
    this.config = p;
    p.catch(() => { if (this.config === p) this.config = undefined; });
    return p;
  }

  /** The origin of the provider's authorization endpoint (the invite page's form posts to the hub, which redirects there), or undefined when the metadata cannot be read. */
  async authorizationOrigin(): Promise<string | undefined> {
    try { const ep = (await this.discover()).serverMetadata().authorization_endpoint; return ep ? new URL(ep).origin : undefined; } catch { return undefined; }
  }

  /** Read the provider's metadata now, so a wrong issuer shows in the log at start rather than at the first sign-in. */
  async check(): Promise<void> {
    const config = await this.discover();
    if (this.cfg.providerSignOut && !config.serverMetadata().end_session_endpoint) console.warn('[tropilla] oidc.providerSignOut is on, but the provider offers no end_session_endpoint: Sign out ends the hub\'s session only');
  }

  /** Start a sign-in: the provider's authorization URL and the state that ties the callback to this browser. */
  async start(o: { invite?: string } = {}): Promise<{ url: string; state: string }> {
    const lib = this.lib;
    let config: Configuration;
    try { config = await this.discover(); } catch (e) { throw new OidcError('provider unreachable', `the provider's metadata could not be read: ${(e as Error).message}`); }
    const verifier = lib.randomPKCECodeVerifier(), nonce = lib.randomNonce(), state = randomBytes(32).toString('base64url');
    const scopes = new Set(['openid', ...(this.cfg.scopes ?? ['profile', 'email'])]);
    const url = lib.buildAuthorizationUrl(config, {
      redirect_uri: this.redirectUri, scope: [...scopes].join(' '), response_type: 'code',
      code_challenge: await lib.calculatePKCECodeChallenge(verifier), code_challenge_method: 'S256', state, nonce,
    });
    this.prune();
    this.pending.set(state, { verifier, nonce, ...(o.invite ? { invite: o.invite } : {}), at: this.now() });
    return { url: url.href, state };
  }

  private prune() {
    const cutoff = this.now() - PENDING_TTL_MS;
    for (const [k, v] of this.pending) if (v.at < cutoff) this.pending.delete(k);
    for (const k of this.pending.keys()) { if (this.pending.size < MAX_PENDING) break; this.pending.delete(k); } // the oldest go first
  }

  /**
   * Finish a sign-in from the callback's query. `browserState` is the state from this browser's cookie: it must equal the state in the URL,
   * so a callback URL planted in someone else's browser (login CSRF) does nothing. Each state works once.
   */
  async finish(query: URLSearchParams, browserState: string | undefined): Promise<OidcIdentity & { invite?: string; idToken?: string }> {
    const state = query.get('state') ?? '';
    if (!state || !browserState || state !== browserState) throw new OidcError('state mismatch');
    const p = this.pending.get(state);
    this.pending.delete(state);
    if (!p || this.now() - p.at > PENDING_TTL_MS) throw new OidcError('sign-in expired');
    const err = query.get('error');
    if (err) throw new OidcError(`provider refused: ${err.replace(/[^\w.-]/g, '').slice(0, 40)}`);
    const config = await this.discover().catch((e) => { throw new OidcError('provider unreachable', (e as Error).message); });
    const current = new URL(this.redirectUri); current.search = query.toString();
    let claims: Record<string, unknown> | undefined, idToken: string | undefined;
    try {
      const tokens = await this.lib.authorizationCodeGrant(config, current, { pkceCodeVerifier: p.verifier, expectedNonce: p.nonce, expectedState: state, idTokenExpected: true });
      claims = tokens.claims() as Record<string, unknown> | undefined;
      if (this.cfg.providerSignOut) idToken = tokens.id_token; // kept only for signing out there (signOutUrl)
    } catch (e) {
      const code = (e as { code?: string }).code;
      throw new OidcError(`token check failed${code ? `: ${String(code).slice(0, 60)}` : ''}`, (e as Error).message);
    }
    if (!claims || typeof claims.sub !== 'string' || !claims.sub || typeof claims.iss !== 'string') throw new OidcError('no subject in the ID token');
    // OpenID Connect caps the subject at 255 ASCII characters; a longer one is refused, not cut (two cut subjects could collide).
    if (claims.sub.length > 255) throw new OidcError('subject too long');
    const str = (v: unknown, max: number) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined);
    const name = str(claims.name, 60) ?? str(claims.preferred_username, 60);
    return {
      issuer: claims.iss, subject: claims.sub,
      ...(str(claims.email, 254) ? { email: str(claims.email, 254), emailVerified: claims.email_verified === true } : {}),
      ...(name ? { name } : {}),
      ...(p.invite ? { invite: p.invite } : {}),
      ...(idToken ? { idToken } : {}),
    };
  }

  /**
   * Where the browser goes to end the provider's session as well (OpenID Connect RP-Initiated Logout), with the ID token that opened the
   * hub's session as the hint, so the provider knows whose session it is and can send the browser back to the hub. Undefined when the
   * provider has no such endpoint or cannot be read right now: signing out of the hub never waits for or depends on the provider.
   */
  async signOutUrl(idToken: string): Promise<string | undefined> {
    let timer: NodeJS.Timeout | undefined;
    try {
      const config = await Promise.race([this.discover(), new Promise<never>((_, no) => { timer = setTimeout(() => no(new Error('no answer in time')), 3000); })]);
      return this.lib.buildEndSessionUrl(config, { id_token_hint: idToken, post_logout_redirect_uri: `${this.cfg.publicUrl}/` }).href;
    } catch (e) {
      console.warn(`[tropilla] oidc: signed out of the hub only, not at the provider: ${(e as Error).message}`);
      return undefined;
    } finally { clearTimeout(timer); }
  }
}

/** Load the library and build the client; the provider is contacted at the first sign-in (and once in the background by the caller). */
export async function createOidc(cfg: OidcConfig, o: { env?: NodeJS.ProcessEnv; now?: () => number } = {}): Promise<Oidc> {
  return new Oidc(cfg, await loadOidcLibrary(), { secret: readClientSecret(cfg, o.env), now: o.now });
}
