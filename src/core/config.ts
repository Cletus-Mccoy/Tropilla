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
};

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
