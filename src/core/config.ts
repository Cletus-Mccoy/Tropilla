// SPDX-License-Identifier: Apache-2.0
import { DEPRECATED_ENV_PREFIX, ENV_PREFIX, LEGACY_ENV_PREFIX } from './product.ts';
import { readFileSync } from 'node:fs';
import type { AgentConfig } from './connector.ts';

export type HubConfig = {
  host: string;
  port: number;
  dataDir: string;
  /** Name of the env var holding the access token. Unset = no auth (loopback only). */
  tokenEnv?: string;
  /** Outbound URLs that are always allowed (SSRF guard): hostnames, *.suffix, IPs or IPv4 CIDRs such as 100.64.0.0/10. */
  allowedHosts: string[];
  /** Allow private, tailnet (100.64/10), loopback and link-local targets. Same as TROPILLA_ALLOW_PRIVATE_URLS=1. Metadata addresses stay blocked. */
  allowPrivateUrls?: boolean;
  /** A hub run younger than this (ms, default 15000) is never closed because the agent looks idle: the agent may not have started yet. */
  staleRunMs?: number;
  agents: AgentConfig[];
  /** True when the config file lists the agents (declared mode: the UI only switches them on and off); false when it has no `agents` key
   * (managed mode: the UI adds and removes agents). Unset counts as declared (docs/AGENT-LIFECYCLE-DESIGN.md). */
  agentsDeclared?: boolean;
  /** A directory of out-of-tree connectors (each `<dir>/<name>/connector.json` plus its module), loaded at start without rebuilding the image; TROPILLA_CONNECTORS_DIR does the same. A broken one is reported in Settings → Connectors and skipped. */
  connectorsDir?: string;
  /** Origins (https://hub.example.com) allowed to make state-changing requests besides the one in the Host header, for proxies that rewrite Host. */
  allowedOrigins?: string[];
  /** false turns the update check off for good (the UI cannot turn it on); the URL it reads, a GitHub Releases "latest" answer or `{version, url}` JSON. */
  updateCheck?: boolean;
  updateCheckUrl?: string;
  /** Largest JSON request body in bytes (default 1000000) and the most event streams open at once (default 100). */
  maxBodyBytes?: number;
  maxStreams?: number;
  /** Addresses or IPv4 CIDRs of the reverse proxies in front of the hub: only their X-Forwarded-For is believed. TROPILLA_TRUSTED_PROXIES adds to the list. */
  trustedProxies?: string[];
  /** Requests a minute per client for the API, sign-ins and work-starting requests (0 = off); the environment variables TROPILLA_RATE_LIMIT, TROPILLA_LOGIN_RATE_LIMIT and TROPILLA_WRITE_RATE_LIMIT win. */
  rateLimits?: { api?: number; login?: number; write?: number };
  /** Optional LLM the hub itself uses for management tasks (see docs/MANAGEMENT-LLM.md). Absent or enabled:false = off. */
  manager?: ManagerConfig;
  /** The runner manager that starts one runner per command-line agent (docs/RUNNER.md, "Managed runners"): its address and the env var
   * holding its token (default RUNNER_MANAGER_TOKEN). Absent = every command-line agent uses a runner you start yourself. */
  runnerManager?: { url: string; tokenEnv?: string };
  /** Sign-in with an OpenID Connect provider (docs/AUTH.md stage 3, docs/OPERATIONS.md "Sign-in with OpenID Connect"). Absent = off. Needs an access token too. */
  oidc?: OidcConfig;
};

/** A generic OpenID Connect provider: discovery from the issuer, the authorization code flow with PKCE, state and nonce. */
export type OidcConfig = {
  /** The issuer URL; its /.well-known/openid-configuration is read. */
  issuer: string;
  clientId: string;
  /** The client secret: the env var that holds it (default TROPILLA_OIDC_CLIENT_SECRET), or a file that holds it. Never in the config itself. */
  clientSecretEnv?: string;
  clientSecretFile?: string;
  /** The address people open the hub at (https://hub.example.com); the redirect URL is <publicUrl>/api/auth/oidc/callback. */
  publicUrl: string;
  /** The button text: "Sign in with <label>" (default: the provider). */
  label?: string;
  /** Default ["openid", "profile", "email"]; "openid" is always sent. */
  scopes?: string[];
  /** How the client authenticates at the token endpoint (default client_secret_basic; none for a public client, PKCE only). */
  tokenAuthMethod?: 'client_secret_basic' | 'client_secret_post' | 'none';
  /** Who may sign in the first time, until an admin changes it: "invite" (only accounts an admin invited, the default) or "approval" (a new member, disabled until an admin enables them). */
  signup?: 'invite' | 'approval';
  /** Allow an http:// issuer (a provider on the same machine, tests). Off by default: tokens would cross the network in clear. */
  allowHttp?: boolean;
  /** In approval mode, at most this many new accounts wait for an admin at once (default 20); further first sign-ins are refused. */
  maxPendingSignups?: number;
  /** Sign out ends the provider's session too (OpenID Connect RP-Initiated Logout), for people who signed in through it. Off by default. */
  providerSignOut?: boolean;
};

export const OIDC_SIGNUP_MODES = ['invite', 'approval'] as const;

/** Check the oidc block and normalise it; throws with a message that names the field. */
export function checkOidcConfig(raw: unknown): OidcConfig {
  if (!raw || typeof raw !== 'object') throw new Error('oidc must be an object');
  const o = raw as Record<string, unknown>;
  const str = (k: string) => (typeof o[k] === 'string' && (o[k] as string).trim() ? (o[k] as string).trim() : undefined);
  const issuer = str('issuer'), clientId = str('clientId'), publicUrl = str('publicUrl');
  if (!issuer) throw new Error('oidc.issuer is required (the provider\'s issuer URL)');
  if (!clientId) throw new Error('oidc.clientId is required');
  if (!publicUrl) throw new Error('oidc.publicUrl is required (the address people open the hub at)');
  let iss: URL, pub: URL;
  try { iss = new URL(issuer); } catch { throw new Error('oidc.issuer is not a URL'); }
  try { pub = new URL(publicUrl); } catch { throw new Error('oidc.publicUrl is not a URL'); }
  if (o.allowHttp !== undefined && typeof o.allowHttp !== 'boolean') throw new Error('oidc.allowHttp must be true or false');
  if (o.providerSignOut !== undefined && typeof o.providerSignOut !== 'boolean') throw new Error('oidc.providerSignOut must be true or false');
  if (iss.protocol !== 'https:' && !(iss.protocol === 'http:' && o.allowHttp === true)) throw new Error('oidc.issuer must be https:// (set oidc.allowHttp for a provider on plain http)');
  if (iss.username || iss.password || iss.search || iss.hash) throw new Error('oidc.issuer must not carry a user, a query or a fragment');
  if (!/^https?:$/.test(pub.protocol) || pub.username || pub.password || pub.search || pub.hash || (pub.pathname !== '/' && pub.pathname !== '')) throw new Error('oidc.publicUrl must be an origin such as https://hub.example.com (no path, query or user)');
  if (o.scopes !== undefined && !(Array.isArray(o.scopes) && o.scopes.every((x) => typeof x === 'string' && /^[\x21\x23-\x5b\x5d-\x7e]+$/.test(x)))) throw new Error('oidc.scopes must be a list of scope names');
  if (o.tokenAuthMethod !== undefined && !['client_secret_basic', 'client_secret_post', 'none'].includes(o.tokenAuthMethod as string)) throw new Error('oidc.tokenAuthMethod must be client_secret_basic, client_secret_post or none');
  if (o.signup !== undefined && !OIDC_SIGNUP_MODES.includes(o.signup as 'invite')) throw new Error('oidc.signup must be invite or approval');
  if (o.clientSecretEnv !== undefined && (typeof o.clientSecretEnv !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(o.clientSecretEnv))) throw new Error('oidc.clientSecretEnv must be an environment variable name');
  if (o.clientSecretFile !== undefined && typeof o.clientSecretFile !== 'string') throw new Error('oidc.clientSecretFile must be a path');
  if (o.clientSecret !== undefined) throw new Error('oidc.clientSecret is not read from the config: put the secret in an environment variable (clientSecretEnv) or a file (clientSecretFile)');
  if (o.label !== undefined && (typeof o.label !== 'string' || o.label.length > 40)) throw new Error('oidc.label must be at most 40 characters');
  if (o.maxPendingSignups !== undefined && !(Number.isInteger(o.maxPendingSignups) && (o.maxPendingSignups as number) >= 1 && (o.maxPendingSignups as number) <= 1000)) throw new Error('oidc.maxPendingSignups must be a whole number from 1 to 1000');
  return {
    issuer, // compared with the provider's own value after URL normalisation, so a trailing slash does not matter
    clientId, publicUrl: pub.origin,
    ...(o.clientSecretEnv ? { clientSecretEnv: o.clientSecretEnv as string } : {}),
    ...(o.clientSecretFile ? { clientSecretFile: o.clientSecretFile as string } : {}),
    ...(o.label ? { label: (o.label as string).trim() } : {}),
    ...(o.scopes ? { scopes: o.scopes as string[] } : {}),
    ...(o.tokenAuthMethod ? { tokenAuthMethod: o.tokenAuthMethod as OidcConfig['tokenAuthMethod'] } : {}),
    ...(o.signup ? { signup: o.signup as OidcConfig['signup'] } : {}),
    ...(o.allowHttp ? { allowHttp: true } : {}),
    ...(o.providerSignOut ? { providerSignOut: true } : {}),
    ...(o.maxPendingSignups !== undefined ? { maxPendingSignups: o.maxPendingSignups as number } : {}),
  };
}

export type ManagerConfig = {
  enabled?: boolean;
  /** OpenAI-compatible base URL, including /v1. */
  baseUrl: string;
  model: string;
  /** Name of the env var holding the key. The key itself is never stored in the config file or the database. */
  apiKeyEnv?: string;
  /** The key set from the web UI, read from the encrypted secret store by the hub. Never written to the config file. */
  apiKey?: string;
  /** Characters of each message sent to the model (default 400). */
  maxChars?: number;
  timeoutMs?: number;
  /** Extra attempts after a timeout, network error, 429 or 5xx, with an exponential back-off (default 2, at most 5). */
  retries?: number;
  /** First back-off in ms; doubles each retry (default 500). */
  retryBaseMs?: number;
  /** Background jobs make at most this many calls a minute (default 30). */
  ratePerMin?: number;
};

const DEFAULTS = { host: '127.0.0.1', port: 8787, dataDir: './data', allowedHosts: [] as string[] };

/** TROPILLA_<NAME>; the previous name's REMUDA_<NAME> still works (deprecated), and the oldest AGENT_HUB_<NAME> still works and wins when set, so existing deployments keep running. */
const envVar = (env: NodeJS.ProcessEnv, name: string): string | undefined =>
  env[`${LEGACY_ENV_PREFIX}_${name}`] ?? env[`${ENV_PREFIX}_${name}`] ?? env[`${DEPRECATED_ENV_PREFIX}_${name}`];

/** The names `envVar` reads, plus the Wrangler's key (src/core/manager.ts). A test keeps this list in step with the calls below. */
export const ALIASED_ENV_NAMES = ['ALLOWED_ORIGINS', 'CONFIG', 'CONNECTORS_DIR', 'DATA_DIR', 'HOST', 'MANAGER_KEY', 'OIDC_CLIENT_ID', 'OIDC_CLIENT_SECRET_FILE', 'OIDC_ISSUER', 'OIDC_LABEL', 'OIDC_PROVIDER_SIGN_OUT', 'OIDC_PUBLIC_URL', 'OIDC_SIGNUP', 'PORT', 'PUBLIC_URL', 'TOKEN', 'TRUSTED_PROXIES'];

/**
 * One line per REMUDA_* variable that is set and that the hub reads, printed at start: these names are removed in a later release.
 * Other REMUDA_* variables are left alone, because other projects use that name too. Names only, never a value.
 */
export const deprecatedEnvWarnings = (env: NodeJS.ProcessEnv = process.env): string[] =>
  ALIASED_ENV_NAMES.filter((n) => env[`${DEPRECATED_ENV_PREFIX}_${n}`]).map((n) =>
    `${DEPRECATED_ENV_PREFIX}_${n} is deprecated and stops working in a later release: rename it to ${ENV_PREFIX}_${n}${n === 'TOKEN' || n === 'MANAGER_KEY' ? ' (also in config.json, if it is named there)' : ''}`);

/**
 * The access token, resolved the one way login, Bearer and the Security tab all use: the variable named by `tokenEnv` when it is set, otherwise
 * the first set of AGENT_HUB_TOKEN (legacy, wins), TROPILLA_TOKEN and REMUDA_TOKEN (deprecated). A config that names a variable the
 * environment does not have therefore still finds the token an older deployment provides under its original name.
 */
export function resolveToken(tokenEnv: string | undefined, env: NodeJS.ProcessEnv = process.env): string | undefined {
  return (tokenEnv ? env[tokenEnv] : undefined) || envVar(env, 'TOKEN') || undefined;
}

export function loadConfig(path: string | undefined, env = process.env): HubConfig {
  const file = path ?? envVar(env, 'CONFIG');
  const raw = file ? JSON.parse(readFileSync(file, 'utf8')) : {};
  const cfg: HubConfig = {
    ...DEFAULTS,
    ...raw,
    host: envVar(env, 'HOST') ?? raw.host ?? DEFAULTS.host,
    port: Number(envVar(env, 'PORT') ?? raw.port ?? DEFAULTS.port),
    dataDir: envVar(env, 'DATA_DIR') ?? raw.dataDir ?? DEFAULTS.dataDir,
    // No config at all, or no agents key: the built-in demo agent, so a fresh install works with nothing to set up.
    agents: raw.agents ?? [{ id: 'demo', name: 'Demo agent', type: 'demo', options: {} }],
    agentsDeclared: raw.agents !== undefined,
    // The token variable is named in the config; without one, TROPILLA_TOKEN (or the deprecated REMUDA_TOKEN) is used when it is set; the legacy AGENT_HUB_TOKEN wins, as for every other variable.
    tokenEnv: raw.tokenEnv ?? [`${LEGACY_ENV_PREFIX}_TOKEN`, `${ENV_PREFIX}_TOKEN`, `${DEPRECATED_ENV_PREFIX}_TOKEN`].find((n) => env[n]),
  };
  // TROPILLA_ALLOWED_ORIGINS: comma-separated origins or hosts, added to the config's allowedOrigins (Docker users have no config edit at hand).
  const extraOrigins = (envVar(env, 'ALLOWED_ORIGINS') ?? '').split(',').map((x) => x.trim()).filter(Boolean);
  if (extraOrigins.length) cfg.allowedOrigins = [...(cfg.allowedOrigins ?? []), ...extraOrigins];
  const proxies = (envVar(env, 'TRUSTED_PROXIES') ?? '').split(',').map((x) => x.trim()).filter(Boolean);
  if (proxies.length) cfg.trustedProxies = [...(cfg.trustedProxies ?? []), ...proxies];
  const cdir = envVar(env, 'CONNECTORS_DIR'); if (cdir) cfg.connectorsDir = cdir;
  // OpenID Connect sign-in from the environment (TROPILLA_OIDC_*): each variable that is set wins over the config file's field.
  const oidcEnv: Record<string, string | undefined> = {
    issuer: envVar(env, 'OIDC_ISSUER'), clientId: envVar(env, 'OIDC_CLIENT_ID'), clientSecretFile: envVar(env, 'OIDC_CLIENT_SECRET_FILE'),
    publicUrl: envVar(env, 'OIDC_PUBLIC_URL') ?? envVar(env, 'PUBLIC_URL'), label: envVar(env, 'OIDC_LABEL'), signup: envVar(env, 'OIDC_SIGNUP'),
  };
  const signOut = envVar(env, 'OIDC_PROVIDER_SIGN_OUT')?.trim().toLowerCase();
  if (signOut && !['true', 'false'].includes(signOut)) throw new Error(`${ENV_PREFIX}_OIDC_PROVIDER_SIGN_OUT must be true or false`);
  const oidcSet: Record<string, unknown> = Object.fromEntries(Object.entries(oidcEnv).filter(([, v]) => v !== undefined && v !== ''));
  if (signOut) oidcSet.providerSignOut = signOut === 'true';
  if (raw.oidc !== undefined || oidcSet.issuer) cfg.oidc = checkOidcConfig({ ...(raw.oidc ?? {}), ...oidcSet });
  if (cfg.manager && cfg.manager.enabled !== false && (!cfg.manager.baseUrl || !cfg.manager.model)) throw new Error('manager needs baseUrl and model');
  if (cfg.runnerManager !== undefined) {
    const rm = cfg.runnerManager as unknown;
    if (!rm || typeof rm !== 'object' || typeof (rm as any).url !== 'string' || !/^https?:\/\//.test((rm as any).url)) throw new Error('runnerManager needs url (http:// or https://)');
    if ((rm as any).tokenEnv !== undefined && (typeof (rm as any).tokenEnv !== 'string' || !/^[A-Z_][A-Z0-9_]*$/.test((rm as any).tokenEnv))) throw new Error('runnerManager.tokenEnv must be an environment variable name');
  }
  const ids = new Set<string>();
  for (const a of cfg.agents) {
    if (!a.id || !a.type) throw new Error('every agent needs id and type');
    if (a.enabled !== undefined && typeof a.enabled !== 'boolean') throw new Error(`agent ${a.id}: enabled must be true or false`);
    if (a.contextWindow !== undefined && (!Number.isInteger(a.contextWindow) || a.contextWindow < 1)) throw new Error(`agent ${a.id}: contextWindow must be a whole number of tokens`);
    if (ids.has(a.id)) throw new Error(`duplicate agent id: ${a.id}`);
    ids.add(a.id);
  }
  return cfg;
}

/** Resolve a secret option: `<name>Env` names an env var, `<name>` is a literal. */
export function secret(options: Record<string, unknown>, name: string, env = process.env): string | undefined {
  const envName = options[`${name}Env`];
  if (typeof envName === 'string') return env[envName];
  const literal = options[name];
  return typeof literal === 'string' ? literal : undefined;
}

export function isLoopback(host: string): boolean {
  return host === '127.0.0.1' || host === '::1' || host === 'localhost';
}
