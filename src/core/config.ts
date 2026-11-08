import { readFileSync } from 'node:fs';
import type { AgentConfig } from './connector.ts';

export type HubConfig = {
  host: string;
  port: number;
  dataDir: string;
  /** Name of the env var holding the access token. Unset = no auth (loopback only). */
  tokenEnv?: string;
  /** Allowed hosts connectors may call (SSRF guard). Empty = no restriction. */
  allowedHosts: string[];
  agents: AgentConfig[];
};

const DEFAULTS = { host: '127.0.0.1', port: 8787, dataDir: './data', allowedHosts: [] as string[] };

export function loadConfig(path: string | undefined, env = process.env): HubConfig {
  const file = path ?? env.AGENT_HUB_CONFIG;
  const raw = file ? JSON.parse(readFileSync(file, 'utf8')) : {};
  const cfg: HubConfig = {
    ...DEFAULTS,
    ...raw,
    host: env.AGENT_HUB_HOST ?? raw.host ?? DEFAULTS.host,
    port: Number(env.AGENT_HUB_PORT ?? raw.port ?? DEFAULTS.port),
    dataDir: env.AGENT_HUB_DATA_DIR ?? raw.dataDir ?? DEFAULTS.dataDir,
    agents: raw.agents ?? [],
  };
  const ids = new Set<string>();
  for (const a of cfg.agents) {
    if (!a.id || !a.type) throw new Error('every agent needs id and type');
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
