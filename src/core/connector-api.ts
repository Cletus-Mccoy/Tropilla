// SPDX-License-Identifier: Apache-2.0
/**
 * The connector plugin interface (apiVersion 1): a manifest next to the module, a context the hub hands the connector, and a loader that
 * reads a directory of connectors without rebuilding the image. Design: docs/CONNECTORS-DESIGN.md. Guide: docs/WRITING-A-CONNECTOR.md.
 *
 * A connector is code the operator installs and trusts, like a Caddy plugin: it runs in the hub process. What this module guarantees is
 * that a broken one is reported and skipped, never fatal, that it cannot name a file outside its own directory, that it cannot replace
 * a built-in, and that the secrets it asks for reach it only through `ctx.secret()` and never reach a log through `ctx.log`.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { secret as resolveSecret } from './config.ts';
import type { AgentConfig, Connector, ConnectorFactory } from './connector.ts';

/** The hub's connector interface. A connector whose manifest names another major is refused. */
export const CONNECTOR_API_VERSION = 1;

/** What a connector can declare. The hub and the page act on these; they are declared, not guessed. */
export const CAPABILITIES = ['stream', 'reasoning', 'tools', 'history-hub', 'history-agent', 'stop', 'nudge', 'sessions', 'readback', 'usage', 'approvals', 'subagents'] as const;
export type Capability = (typeof CAPABILITIES)[number];

export type ConfigField = {
  type: 'string' | 'number' | 'boolean' | 'array';
  enum?: (string | number)[];
  default?: unknown;
  'x-label'?: string;
  'x-help'?: string;
  /** A credential: never shown, never in `ctx.options`, read through `ctx.secret()` (as the field or as `<field>Env`). */
  'x-secret'?: boolean;
  /** Who may set it: the operator (`agent`) or each user (`user`, once there are accounts). */
  'x-scope'?: 'agent' | 'user';
};
export type ConfigSchema = { type: 'object'; properties: Record<string, ConfigField>; required?: string[] };

export type ConnectorManifest = {
  id: string;
  name: string;
  version: string;
  apiVersion: number;
  /** The module, relative to the manifest's directory. */
  entry: string;
  capabilities: Capability[];
  config?: ConfigSchema;
  /** Options a user sets per chat, in the same schema. Every field is optional and none is a secret; a run gets them as `RunInput.chatOptions`. */
  chatConfig?: ConfigSchema;
};

export type ConnectorContext = {
  agentId: string;
  /** The agent's non-secret options, validated against the manifest's config schema. Secret fields are not in here. */
  options: Record<string, unknown>;
  /**
   * A credential of this agent, resolved at the moment it is needed: the `<name>Env` variable or the value saved from the UI.
   * Never cached by the hub. `userId` is the user the run is for (the one built-in user until there are accounts).
   */
  secret(name: string, userId?: string): Promise<string | undefined>;
  /** A logger that blanks out every value `secret()` has returned. Use it instead of `console`. */
  log: { info(msg: string, data?: object): void; warn(msg: string, data?: object): void };
  /** A small private key-value space for this agent (a device identity, a cursor), outside the chat database. */
  state: { get(key: string): Promise<string | undefined>; set(key: string, value: string): Promise<void> };
};

export interface ConnectorModule {
  /** Called once per configured agent of this connector's type. The connector reads no `process.env` of its own: the context carries it all. */
  create(ctx: ConnectorContext): Connector;
}

export type ManifestResult = { ok: true; manifest: ConnectorManifest } | { ok: false; id?: string; error: string };

const ID = /^[a-z][a-z0-9-]{1,40}$/;
const VERSION = /^\d+\.\d+\.\d+([-+][0-9A-Za-z.+-]*)?$/;
const FIELD_TYPES = new Set(['string', 'number', 'boolean', 'array']);

/** Check a parsed connector.json. Pure: no file is touched. */
export function validateManifest(raw: unknown): ManifestResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: 'connector.json must be a JSON object' };
  const m = raw as Record<string, unknown>;
  const id = typeof m.id === 'string' ? m.id : undefined;
  const bad = (error: string): ManifestResult => ({ ok: false, ...(id ? { id } : {}), error });
  if (!id || !ID.test(id)) return bad('id must be lowercase letters, digits and dashes, starting with a letter (2 to 41 characters)');
  if (typeof m.name !== 'string' || !m.name.trim() || m.name.length > 80) return bad('name must be a non-empty string of at most 80 characters');
  if (typeof m.version !== 'string' || !VERSION.test(m.version)) return bad('version must look like 1.2.3');
  if (typeof m.apiVersion !== 'number' || !Number.isInteger(m.apiVersion) || m.apiVersion < 1) return bad('apiVersion must be a whole number, the connector API major it was written for');
  if (m.apiVersion !== CONNECTOR_API_VERSION) return bad(`built for connector API ${m.apiVersion}, but this hub speaks connector API ${CONNECTOR_API_VERSION}`);
  if (typeof m.entry !== 'string' || !m.entry || isAbsolute(m.entry) || m.entry.split(/[\\/]/).includes('..') || !/\.(m?js|m?ts)$/.test(m.entry)) return bad('entry must be a relative path to a .js, .mjs, .ts or .mts file inside the connector directory');
  if (!Array.isArray(m.capabilities)) return bad('capabilities must be an array');
  const caps = new Set<string>();
  for (const c of m.capabilities) {
    if (typeof c !== 'string' || !(CAPABILITIES as readonly string[]).includes(c)) return bad(`unknown capability ${JSON.stringify(c)} (known: ${CAPABILITIES.join(', ')})`);
    if (caps.has(c)) return bad(`capability ${c} is listed twice`);
    caps.add(c);
  }
  if (caps.has('history-hub') && caps.has('history-agent')) return bad('history-hub and history-agent exclude each other');
  if (m.config !== undefined) {
    const e = validateSchema(m.config);
    if (e) return bad(`config: ${e}`);
  }
  if (m.chatConfig !== undefined) {
    const e = validateSchema(m.chatConfig) ?? chatSchemaProblem(m.chatConfig as ConfigSchema);
    if (e) return bad(`chatConfig: ${e}`);
  }
  return { ok: true, manifest: { id, name: m.name.trim(), version: m.version, apiVersion: m.apiVersion, entry: m.entry, capabilities: [...caps] as Capability[], ...(m.config ? { config: m.config as ConfigSchema } : {}), ...(m.chatConfig ? { chatConfig: m.chatConfig as ConfigSchema } : {}) } };
}

/** What a chat option may not be: a credential (it is stored with the chat and shown on the page) or required (a chat always works without it). */
export function chatSchemaProblem(s: ConfigSchema): string | undefined {
  const secretField = Object.entries(s.properties).find(([, f]) => f['x-secret']);
  if (secretField) return `field ${secretField[0]}: a chat option cannot be a secret`;
  if (s.required?.length) return 'a chat option cannot be required';
  return undefined;
}

function validateSchema(s: unknown): string | undefined {
  if (!s || typeof s !== 'object' || Array.isArray(s)) return 'must be an object';
  const c = s as Record<string, unknown>;
  if (c.type !== 'object') return 'type must be "object"';
  if (!c.properties || typeof c.properties !== 'object' || Array.isArray(c.properties)) return 'properties must be an object';
  for (const [name, f] of Object.entries(c.properties as Record<string, unknown>)) {
    if (!/^[A-Za-z][A-Za-z0-9]{0,40}$/.test(name)) return `field name ${JSON.stringify(name)} must be letters and digits`;
    if (!f || typeof f !== 'object' || Array.isArray(f)) return `field ${name} must be an object`;
    const ff = f as Record<string, unknown>;
    if (typeof ff.type !== 'string' || !FIELD_TYPES.has(ff.type)) return `field ${name}: type must be one of string, number, boolean, array`;
    if (ff.enum !== undefined && (!Array.isArray(ff.enum) || !ff.enum.length || ff.enum.some((x) => typeof x !== 'string' && typeof x !== 'number'))) return `field ${name}: enum must be a non-empty array of strings or numbers`;
    if (ff['x-scope'] !== undefined && ff['x-scope'] !== 'agent' && ff['x-scope'] !== 'user') return `field ${name}: x-scope must be "agent" or "user"`;
    if (ff['x-secret'] !== undefined && typeof ff['x-secret'] !== 'boolean') return `field ${name}: x-secret must be true or false`;
    if (ff['x-secret'] && ff.default !== undefined) return `field ${name}: a secret has no default`;
  }
  if (c.required !== undefined && (!Array.isArray(c.required) || c.required.some((r) => typeof r !== 'string' || !(r in (c.properties as object))))) return 'required must list field names that exist';
  return undefined;
}

const typeOk = (f: ConfigField, v: unknown): boolean =>
  f.type === 'array' ? Array.isArray(v) && v.every((x) => typeof x === 'string') : typeof v === f.type;

/** Check an agent's options against the manifest's schema; returns the problems (empty = fine). A secret may be given as `<name>` or `<name>Env`. */
export function checkOptions(manifest: Pick<ConnectorManifest, 'config'>, options: Record<string, unknown>): string[] {
  const props = manifest.config?.properties ?? {};
  const out: string[] = [];
  for (const r of manifest.config?.required ?? []) {
    const f = props[r]!;
    const given = options[r] !== undefined && options[r] !== '' || (f['x-secret'] && typeof options[`${r}Env`] === 'string' && options[`${r}Env`] !== '');
    if (!given && f.default === undefined) out.push(`option "${r}" is required`);
  }
  for (const [k, f] of Object.entries(props)) {
    const v = options[k];
    if (v === undefined) continue;
    if (!typeOk(f, v)) out.push(`option "${k}" must be a ${f.type}`);
    else if (f.enum && !f.enum.includes(v as string | number)) out.push(`option "${k}" must be one of ${f.enum.join(', ')}`);
  }
  return out;
}

/** The options a connector may see: the schema's defaults filled in, secret fields (and their `<name>Env`) left out. */
export function publicOptions(manifest: ConnectorManifest, options: Record<string, unknown>): Record<string, unknown> {
  const props = manifest.config?.properties ?? {};
  const secrets = new Set(Object.entries(props).filter(([, f]) => f['x-secret']).flatMap(([k]) => [k, `${k}Env`]));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(props)) if (!v['x-secret'] && v.default !== undefined) out[k] = v.default;
  for (const [k, v] of Object.entries(options ?? {})) if (!secrets.has(k)) out[k] = v;
  return out;
}

/** Blank out every secret value a logger is about to print. Values shorter than 4 characters are not tracked (they would blank ordinary words). */
export function redactor(): { track(v: string): void; apply(s: string): string } {
  const seen = new Set<string>();
  return {
    track: (v) => { if (v.length >= 4) seen.add(v); },
    apply: (s) => { let o = s; for (const v of [...seen].sort((a, b) => b.length - a.length)) o = o.split(v).join('***'); return o; },
  };
}

/** The per-agent private state: a JSON file (mode 0600) in `<dataDir>/connector-state/`, or memory when the data directory is `:memory:`. */
function stateStore(dataDir: string, agentId: string): ConnectorContext['state'] {
  const mem = new Map<string, string>();
  if (dataDir === ':memory:') return { get: async (k) => mem.get(k), set: async (k, v) => { mem.set(k, v); } };
  const dir = join(dataDir, 'connector-state');
  const file = join(dir, `${/^[A-Za-z0-9._-]{1,60}$/.test(agentId) && agentId !== '.' && agentId !== '..' ? agentId : createHash('sha256').update(agentId).digest('hex').slice(0, 32)}.json`);
  const read = (): Record<string, string> => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return {}; } };
  return {
    get: async (k) => read()[k],
    set: async (k, v) => {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const next = { ...read(), [k]: v };
      const tmp = `${file}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(next), { mode: 0o600 });
      renameSync(tmp, file);
    },
  };
}

/** Wrap a connector module as the factory the hub already knows: checks the options, builds the context, calls `create`. */
export function moduleToFactory(manifest: ConnectorManifest, mod: ConnectorModule, o: { dataDir: string; env?: NodeJS.ProcessEnv; sink?: (level: 'info' | 'warn', line: string) => void }): ConnectorFactory {
  const sink = o.sink ?? ((level, line) => (level === 'warn' ? console.warn(line) : console.log(line)));
  return (agent: AgentConfig): Connector => {
    const problems = checkOptions(manifest, agent.options ?? {});
    if (problems.length) throw new Error(`agent ${agent.id} (${manifest.id}): ${problems.join('; ')}`);
    const red = redactor();
    const fmt = (data?: object) => (data === undefined ? '' : ` ${JSON.stringify(data)}`);
    const line = (level: 'info' | 'warn', msg: string, data?: object) => sink(level, red.apply(`[${manifest.id}:${agent.id}] ${msg}${fmt(data)}`));
    const secretFields = new Set(Object.entries(manifest.config?.properties ?? {}).filter(([, f]) => f['x-secret']).map(([k]) => k));
    const ctx: ConnectorContext = {
      agentId: agent.id,
      options: publicOptions(manifest, agent.options ?? {}),
      secret: async (name) => {
        if (!secretFields.has(name)) throw new Error(`"${name}" is not declared as a secret (x-secret) in the manifest of ${manifest.id}`);
        const v = resolveSecret(agent.options ?? {}, name, o.env ?? process.env);
        if (v) red.track(v);
        return v || undefined;
      },
      log: { info: (m, d) => line('info', m, d), warn: (m, d) => line('warn', m, d) },
      state: stateStore(o.dataDir, agent.id),
    };
    return mod.create(ctx);
  };
}

export type LoadedConnector = { manifest: ConnectorManifest; dir: string };
export type LoadFailure = { dir: string; id?: string; error: string };
export type LoadResult = { factories: Record<string, ConnectorFactory>; loaded: LoadedConnector[]; failures: LoadFailure[] };

/**
 * Read every `<dir>/<name>/connector.json`, check it, import its entry and build the factory. Anything wrong with one connector (bad
 * manifest, another API major, a missing or throwing module, an id that is taken, an entry that points outside its directory) is one
 * entry in `failures` and the rest still load: a broken connector is reported in Settings → Connectors, never fatal.
 */
export async function loadConnectorDir(dir: string, o: { dataDir: string; reserved: Iterable<string>; env?: NodeJS.ProcessEnv; sink?: (level: 'info' | 'warn', line: string) => void; importFn?: (url: string) => Promise<any> }): Promise<LoadResult> {
  const res: LoadResult = { factories: {}, loaded: [], failures: [] };
  const taken = new Set(o.reserved);
  const importFn = o.importFn ?? ((u: string) => import(u));
  let names: string[];
  try {
    if (!existsSync(dir)) { res.failures.push({ dir, error: 'the connectors directory does not exist' }); return res; }
    names = readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
  } catch (e) { res.failures.push({ dir, error: `cannot read the connectors directory: ${(e as Error).message}` }); return res; }
  for (const name of names) {
    const cdir = join(dir, name);
    const manifestPath = join(cdir, 'connector.json');
    if (!existsSync(manifestPath)) continue; // not a connector: a shared helper folder, for example
    const fail = (error: string, id?: string) => res.failures.push({ dir: cdir, ...(id ? { id } : {}), error });
    let raw: unknown;
    try { raw = JSON.parse(readFileSync(manifestPath, 'utf8')); } catch (e) { fail(`connector.json is not valid JSON: ${(e as Error).message}`); continue; }
    const v = validateManifest(raw);
    if (!v.ok) { fail(v.error, v.id); continue; }
    const m = v.manifest;
    if (taken.has(m.id)) { fail(`the id "${m.id}" is already taken (a built-in or another connector)`, m.id); continue; }
    let entry: string;
    try {
      entry = realpathSync(resolve(cdir, m.entry));
      const root = realpathSync(cdir);
      if (entry !== root && !entry.startsWith(root + sep)) { fail('entry resolves to a file outside the connector directory', m.id); continue; }
    } catch { fail(`entry ${m.entry} does not exist`, m.id); continue; }
    let mod: any;
    try { mod = await importFn(pathToFileURL(entry).href); } catch (e) { fail(`the module failed to load: ${String((e as Error).message ?? e).slice(0, 200)}`, m.id); continue; }
    const create = mod?.default?.create ?? mod?.create;
    if (typeof create !== 'function') { fail('the module must export `create(ctx)` (as a named export or on the default export)', m.id); continue; }
    taken.add(m.id);
    res.factories[m.id] = moduleToFactory(m, { create }, { dataDir: o.dataDir, ...(o.env ? { env: o.env } : {}), ...(o.sink ? { sink: o.sink } : {}) });
    res.loaded.push({ manifest: m, dir: cdir });
  }
  return res;
}
