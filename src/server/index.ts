// SPDX-License-Identifier: Apache-2.0
import { assertUrlAllowed, envAllowsPrivate, setNetPolicy } from '../core/netguard.ts';
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { builtinLoaders } from '../connectors/loaders.ts';
import { deprecatedEnvWarnings, isLoopback, loadConfig, resolveToken, type HubConfig, type ManagerConfig } from '../core/config.ts';
import { CONNECTOR_API_VERSION, loadConnectorDir, type ConfigField, type ConfigSchema, type ConnectorManifest, type LoadFailure } from '../core/connector-api.ts';
import { checkValue, describeFields, missingRequired, otherOptions, secretNames, type SecretState } from '../core/agent-settings.ts';
import { BUILTIN_CHAT_SCHEMAS, BUILTIN_SCHEMAS } from '../connectors/schemas.ts';
import { AgentBusyError, type AgentConfig, type Connector, type ConnectorFactory } from '../core/connector.ts';
import type { AnyStoredEvent, HubEventBody } from '../core/events.ts';
import { makeManager, allowedKeyEnvs, currentKeyEnv, sameOrigin, managerKey, type Manager } from '../core/manager.ts';
import { DEFAULT_RETENTION_DAYS } from './stats.ts';
import { builtinSetup, pluginSetup, withHubNotes } from '../connectors/setup.ts';
import { BUILTIN_CAPABILITIES, CONNECTOR_INFO, checkAgent, describeAgent } from './describe.ts';
import { PRODUCT_NAME } from '../core/product.ts';
import { AutoOrganizer, type AutoOptions } from './auto-organize.ts';
import { Jobs } from './jobs.ts';
import { reconcile, turnHash } from './sync.ts';
import { checkColor } from '../core/color.ts';
import { UpdateChecker, runningVersion, DEFAULT_UPDATE_URL } from './updates.ts';
import { Auth, BodyTooLarge, inlineScriptHashes, securityHeaders } from './auth.ts';
import { auditRetentionDays, AUDIT_GROUPS } from './audit.ts';
import { RateLimiter, limitsFromEnv } from './ratelimit.ts';
import { mergeDeltas, resumeSeq } from './replay.ts';
import { Store, USER_ROLES, type UserRole, type UserRow } from './store.ts';
import { runnerManagerClient, type RunnerManagerClient } from './runner-manager-client.ts';
import { hintOf, redact, SecretStore } from './secrets.ts';
import { createOidc } from '../auth/oidc.ts';
import { INVITE_TTL_MS, inviteHash, newInviteCode, oidcRoutes, type SignupMode } from './oidc-routes.ts';

/** Connector options that hold a credential: they can be set from the UI and are then stored encrypted. */
const AGENT_SECRET_FIELDS = ['apiKey', 'token', 'password', 'username'];

/** A proposed project needs at least this many chats: two is a coincidence. */
const MIN_PROPOSAL_MEMBERS = 3;
const WEB_DIR = join(dirname(fileURLToPath(import.meta.url)), '../../web');

/**
 * The hub-wide routes only an admin may use (card 52): the hub's settings and credentials, adding, removing and configuring agents, the
 * runners, the audit log, usage across all users and the update switch. Everything else is per user and scoped to the caller's own data.
 */
export function adminOnly(path: string, method: string): boolean {
  const write = !['GET', 'HEAD', 'OPTIONS'].includes(method);
  if (['/api/audit', '/api/settings', '/api/manage/test', '/api/stats', '/api/stats/settings', '/api/runners', '/api/connectors', '/api/users', '/api/auth/signup'].includes(path) || /^\/api\/users\/[\w-]+(?:\/(?:invite|identities))?$/.test(path)) return true;
  if (path === '/api/update' || path === '/api/agents') return write;
  const a = /^\/api\/agents\/[\w-]+(?:\/(secrets(?:\/\w+)?|settings|enabled|prefs))?$/.exec(path);
  return !!a && (write || /^(secrets|settings)/.test(a[1] ?? ''));
}

export async function createHub(cfg: HubConfig, opts: { token?: string; store?: Store; auto?: AutoOptions; fetchFn?: typeof fetch; updateDelayMs?: number; loaders?: Record<string, () => Promise<ConnectorFactory>>; runnerManager?: RunnerManagerClient; runnerRetryMs?: number; runnerHeartbeatMs?: number; busyRetryMs?: number } = {}): Promise<{ server: Server; store: Store }> {
  const token = opts.token ?? resolveToken(cfg.tokenEnv);
  if (!token && !isLoopback(cfg.host)) {
    throw new Error(`refusing to bind ${cfg.host} without auth: set tokenEnv in the config (or bind to 127.0.0.1)`);
  }
  // OpenID Connect sign-in is added on top of the access token, which stays the owner's way in (to invite themselves, and when the provider is down).
  if (cfg.oidc && !token) throw new Error('oidc needs an access token as well (tokenEnv / TROPILLA_TOKEN): the owner uses it to invite themselves and as the way in when the provider is down');
  const oidc = cfg.oidc ? await createOidc(cfg.oidc) : undefined;
  if (oidc) oidc.check().catch((e) => console.warn(`[tropilla] oidc: the provider's metadata could not be read yet (sign-in retries it): ${(e as Error).message}`));

  setNetPolicy({ allowPrivate: cfg.allowPrivateUrls ?? envAllowsPrivate(), allowedHosts: cfg.allowedHosts ?? [] });
  // Connector types: a loader per type. Built-in modules are imported only when an agent that is switched on needs them; plugins and
  // the connectors directory are declared by the deployer and loaded at start (docs/AGENT-LIFECYCLE-DESIGN.md).
  const loaders: Record<string, () => Promise<ConnectorFactory>> = { ...(opts.loaders ?? builtinLoaders) };
  for (const a of cfg.agents ?? []) { // say at startup which configured URLs the guard will refuse, instead of leaving it to the first failed run
    for (const [k, v] of Object.entries(a.options ?? {})) { // the URLs live in options
      if (typeof v !== 'string' || !/^(https?|wss?):\/\//i.test(v)) continue;
      await assertUrlAllowed(v, { protocols: ['http:', 'https:', 'ws:', 'wss:'] }).catch((e) => console.warn(`[tropilla] agent ${a.id}: ${k} ${(e as Error).message}`));
    }
  }

  for (const spec of (cfg as HubConfig & { plugins?: string[] }).plugins ?? []) {
    const mod = await import(spec);
    for (const [k, f] of Object.entries((mod.connectors ?? {}) as Record<string, ConnectorFactory>)) loaders[k] = async () => f;
  }
  // Connectors from a directory (connector.json + module): a broken one is reported in Settings → Connectors and skipped, never fatal.
  const loadedManifests: Record<string, ConnectorManifest> = {};
  const pluginDirs: Record<string, string> = {}; // where a loaded connector lives, for its SETUP.md
  let connectorFailures: LoadFailure[] = [];
  if (cfg.connectorsDir) {
    const r = await loadConnectorDir(cfg.connectorsDir, { dataDir: cfg.dataDir, reserved: Object.keys(loaders) });
    for (const [k, f] of Object.entries(r.factories)) loaders[k] = async () => f;
    for (const l of r.loaded) { loadedManifests[l.manifest.id] = l.manifest; pluginDirs[l.manifest.id] = l.dir; }
    connectorFailures = r.failures;
    for (const l of r.loaded) console.log(`[tropilla] connector ${l.manifest.id} ${l.manifest.version} loaded from ${l.dir}`);
    for (const f of r.failures) console.warn(`[tropilla] connector at ${f.dir} not loaded: ${f.error}`);
  }
  const store = opts.store ?? new Store(cfg.dataDir);
  // Managed mode (no agents in the config file): the agents live in the database and the page adds and removes them. The first start seeds
  // the default agent list once; after that the stored list is the list, so a removed demo agent stays removed (docs/AGENT-LIFECYCLE-DESIGN.md).
  const managed = cfg.agentsDeclared === false;
  if (managed) {
    if (!store.getSetting('agentsSeeded')) { for (const a of cfg.agents) store.putAgent(a); store.setSetting('agentsSeeded', '1'); }
    cfg.agents.splice(0, cfg.agents.length, ...store.listAgents());
  }
  // Secrets set from the UI live encrypted in the database (AES-256-GCM, master key from TROPILLA_SECRET_KEY, a key file, or a generated file in the data dir).
  const secrets = new SecretStore(store, cfg.dataDir);
  const bad = secrets.unreadable();
  if (bad.length) console.warn(`[tropilla] ${bad.length} stored secret(s) cannot be read with the current key (${secrets.keyId}): ${bad.join(', ')}. Set the key they were written with, or enter them again.`);
  if (secrets.source === 'generated') console.warn(`[tropilla] secret key generated at ${cfg.dataDir}/secret.key; back it up with the data, or set TROPILLA_SECRET_KEY (docs/OPERATIONS.md, "Secrets").`);
  // A key typed into the Wrangler form before secrets were encrypted would sit in the settings as plain text: move it.
  try { const m = JSON.parse(store.getSetting('manager') ?? 'null'); if (m && typeof m.apiKey === 'string') { if (m.apiKey) secrets.set('manager.apiKey', m.apiKey); delete m.apiKey; store.setSetting('manager', JSON.stringify(m)); } } catch { /* not JSON: leave it */ }
  for (const a of cfg.agents) for (const [k, v] of Object.entries(a.options ?? {})) if (AGENT_SECRET_FIELDS.includes(k) && typeof v === 'string' && v) console.warn(`[tropilla] agent ${a.id}: ${k} is a literal in the config file; use ${k}Env, or set it in the UI so it is stored encrypted.`);
  /** The config schema of an agent's connector type: a built-in's, or the one in an out-of-tree connector's manifest. Undefined for a connector with none (the older plugin route). */
  const schemaOf = (a: HubConfig['agents'][number]): ConfigSchema | undefined => loadedManifests[a.type]?.config ?? BUILTIN_SCHEMAS[a.type];
  /** The credential fields of an agent: the ones its schema marks `x-secret`; without a schema, the usual names. */
  const secretFieldsOf = (a: HubConfig['agents'][number]): string[] => { const sc = schemaOf(a); return sc ? secretNames(sc) : AGENT_SECRET_FIELDS; };
  /** Options edited from the page, saved as an overlay on the config file's: `{ agentId: { field: value } }`. */
  const readOverlay = (): Record<string, Record<string, unknown>> => { try { const j = JSON.parse(store.getSetting('agentOptions') ?? '{}'); return j && typeof j === 'object' && !Array.isArray(j) ? j : {}; } catch { return {}; } };
  const writeOverlay = (all: Record<string, Record<string, unknown>>) => { for (const k of Object.keys(all)) if (!Object.keys(all[k]!).length) delete all[k]; store.setSetting('agentOptions', Object.keys(all).length ? JSON.stringify(all) : null); };
  /** The agent's options: the config file's, the page's saved edits over them, and any UI-set secret over those. */
  const agentOptions = (a: HubConfig['agents'][number]) => {
    const o: Record<string, unknown> = { ...a.options, ...(readOverlay()[a.id] ?? {}) };
    for (const f of new Set([...secretFieldsOf(a), ...AGENT_SECRET_FIELDS])) { const v = secrets.tryGet(`agent.${a.id}.${f}`); if (v !== undefined) { o[f] = v; delete o[`${f}Env`]; } }
    return { ...a, options: o };
  };
  /** The model name the stats record for an agent: the option in force (a page edit counts), or the connector's default. */
  const modelOf = (a: HubConfig['agents'][number]): string | null => { const m = agentOptions(a).options.model, d = schemaOf(a)?.properties.model?.default; return typeof m === 'string' && m ? m : typeof d === 'string' ? d : null; };
  /** Where a credential of an agent comes from, for the form: never its value. */
  const secretState = (a: HubConfig['agents'][number], f: string): SecretState => {
    const stored = secrets.has(`agent.${a.id}.${f}`), o = a.options ?? {}, envName = typeof o[`${f}Env`] === 'string' ? (o[`${f}Env`] as string) : undefined;
    const set = stored || typeof o[f] === 'string' && !!o[f] || (!!envName && !!process.env[envName]);
    return { set, source: stored ? 'stored' : envName ? 'env' : typeof o[f] === 'string' && o[f] ? 'config' : 'none', hint: secrets.hint(`agent.${a.id}.${f}`) ?? null, ...(envName && !stored ? { envName } : {}) };
  };
  // Agents are switched on or off at runtime (docs/AGENT-LIFECYCLE-DESIGN.md): the config gives the starting value (`enabled`, default on),
  // a switch from the page is stored over it. Only agents that are on have a connector. One that cannot be built (unknown type, a module
  // that fails to load, options its factory refuses) is in the error state with a message; it never stops the hub.
  const connectors = new Map<string, Connector>();
  let queueReady = false; // set once the queue's state exists: an agent that comes up after that starts its chats' queues
  type AgentStatus = { state: 'on' | 'off' | 'error'; error?: string };
  const status = new Map<string, AgentStatus>();
  const readEnabled = (): Record<string, boolean> => { try { const j = JSON.parse(store.getSetting('agentEnabled') ?? '{}'); return j && typeof j === 'object' && !Array.isArray(j) ? j : {}; } catch { return {}; } };
  const writeEnabled = (all: Record<string, boolean>) => store.setSetting('agentEnabled', Object.keys(all).length ? JSON.stringify(all) : null);
  const isEnabled = (a: AgentConfig): boolean => { const v = readEnabled()[a.id]; return typeof v === 'boolean' ? v : a.enabled !== false; };
  const factoryCache = new Map<string, Promise<ConnectorFactory>>();
  /** The factory of a connector type, imported once. A failed import is not cached, so the next switch-on tries again. */
  const factoryOf = (type: string): Promise<ConnectorFactory> => {
    const load = Object.hasOwn(loaders, type) ? loaders[type] : undefined;
    if (!load) return Promise.reject(new Error(`unknown connector type "${type}"`));
    let p = factoryCache.get(type);
    if (!p) { p = load(); factoryCache.set(type, p); p.catch(() => factoryCache.delete(type)); }
    return p;
  };
  // Managed runners (docs/RUNNER-MANAGER-DESIGN.md): the runner manager starts an agent's own runner when the agent is switched on and
  // removes it when it is switched off. The hub only asks; it never touches Docker.
  const runnerMgr: RunnerManagerClient | undefined = opts.runnerManager ?? (cfg.runnerManager?.url ? runnerManagerClient(cfg.runnerManager) : undefined);
  const runnerHosts = new Set<string>(), managedUrls = new Map<string, string>(); // agent id -> its managed runner's address, for the check
  /** The agent uses a managed runner: `runner: "managed"`, or a command-line agent with no runner address of its own while the hub has a manager. */
  const usesManagedRunner = (a: AgentConfig): boolean => {
    const o = agentOptions(a).options;
    return o.runner === 'managed' || (a.type === 'cli' && o.runner !== 'manual' && !o.runnerUrl && !!runnerMgr);
  };
  /** Ask the manager for the agent's runner and hand its address and token to the connector. A new runner's token is stored encrypted. */
  async function withManagedRunner(a: AgentConfig): Promise<AgentConfig> {
    if (!runnerMgr) throw new Error('this agent uses a managed runner, but the hub has no runnerManager in its config (docs/RUNNER.md, "Managed runners")');
    const preset = typeof a.options.preset === 'string' ? a.options.preset : '';
    if (!preset) throw new Error('choose the command-line agent (preset) in this agent\'s settings');
    const key = `agent.${a.id}.runnerToken`, stored = secrets.tryGet(key);
    const r = await runnerMgr.ensure(a.id, preset, !stored); // no stored token: ask for a new runner, so the hub knows its token
    if (r.token) secrets.set(key, r.token);
    const runnerToken = r.token ?? stored;
    managedUrls.set(a.id, r.url);
    if (!runnerToken) throw new Error('the runner manager kept a runner the hub has no token for');
    try { const h = new URL(r.url).hostname; if (!runnerHosts.has(h)) { runnerHosts.add(h); setNetPolicy({ allowedHosts: [...(cfg.allowedHosts ?? []), ...runnerHosts] }); } } catch { /* ensure() checked the address */ }
    const { runnerTokenEnv: _env, ...rest } = a.options;
    return { ...a, options: { ...rest, runnerUrl: r.url, runnerToken } };
  }
  /** Remove the agent's managed runner (and, when the agent is removed, its workspace). A manager that cannot be reached is only logged. */
  async function dropManagedRunner(a: AgentConfig, volume: boolean) {
    if (!runnerMgr || !usesManagedRunner(a)) return;
    try { await runnerMgr.remove(a.id, volume); } catch (e) { console.warn(`[tropilla] agent ${a.id}: could not remove its runner: ${redact(String((e as Error).message))}`); }
  }
  /** A new connector for the agent with the options in force; throws when its type is unknown, its module fails or it refuses them. */
  const build = async (a: AgentConfig): Promise<Connector> => {
    const factory = await factoryOf(a.type);
    const eff = agentOptions(a);
    return factory(usesManagedRunner(a) ? await withManagedRunner(eff) : eff);
  };
  /** Make `c` the agent's connector and close the one it replaces. */
  const install = (a: AgentConfig, c: Connector): AgentStatus => {
    const old = connectors.get(a.id); connectors.set(a.id, c); if (old !== c) old?.close?.();
    if (queueReady) queueAgentBack(a.id); // switched on, or loaded again: its waiting messages go out without waiting for the next send
    const st: AgentStatus = { state: 'on' }; status.set(a.id, st); return st;
  };
  /** Build the agent's connector (replacing and closing an older one), or record why it cannot run. Off agents get no connector. */
  async function bringUp(a: AgentConfig): Promise<AgentStatus> {
    const old = connectors.get(a.id);
    if (!isEnabled(a)) { connectors.delete(a.id); old?.close?.(); await dropManagedRunner(a, false); const st: AgentStatus = { state: 'off' }; status.set(a.id, st); return st; }
    try {
      const c = await build(a);
      if (!cfg.agents.includes(a)) { c.close?.(); if (!cfg.agents.some((x) => x.id === a.id)) { await dropManagedRunner(a, true); secrets.delete(`agent.${a.id}.runnerToken`); } return { state: 'off' }; } // removed meanwhile
      if (!isEnabled(a)) { c.close?.(); return await bringUp(a); } // switched off while it was being built (a slow runner start): honour the switch
      return install(a, c);
    } catch (e) {
      connectors.delete(a.id); old?.close?.();
      const st: AgentStatus = { state: 'error', error: redact(String((e as Error).message ?? e)).slice(0, 300) };
      status.set(a.id, st); console.warn(`[tropilla] agent ${a.id} is not available: ${st.error}`); return st;
    }
  }
  // Per-chat options: the connector declares them (`chatConfig`) and knows what they mean; the hub stores, checks, shows and passes them on.
  type ChatOptions = Record<string, unknown>;
  const chatSchemaOf = (a: AgentConfig): ConfigSchema | undefined => (loadedManifests[a.type] ? loadedManifests[a.type]!.chatConfig : BUILTIN_CHAT_SCHEMAS[a.type]);
  /** The chat schema with the values the agent offers right now; a field with nothing to choose is left out. `failed`: fields the agent could not be asked about. */
  async function liveChatSchema(a: AgentConfig): Promise<{ schema: ConfigSchema; failed: Set<string> }> {
    const c = connectors.get(a.id), declared = c ? chatSchemaOf(a) : undefined, failed = new Set<string>();
    const fields = await Promise.all(Object.entries(declared?.properties ?? {}).map(async ([name, f]): Promise<[string, ConfigField] | undefined> => {
      let choices: (string | number)[] | undefined;
      try { choices = await c!.chatChoices?.(name, AbortSignal.timeout(4000)); } catch (e) { failed.add(name); console.warn(`[tropilla] agent ${a.id}: no choices for ${name}: ${redact(String((e as Error).message ?? e)).slice(0, 200)}`); return [name, f]; }
      return !choices ? [name, f] : choices.length ? [name, { ...f, enum: choices }] : undefined;
    }));
    return { schema: { type: 'object', properties: Object.fromEntries(fields.filter((x) => x !== undefined)) }, failed };
  }
  /** What the page draws: each field with its choices, the agent's own value (the default for a chat) and the chat's. */
  async function chatOptionsView(a: AgentConfig | undefined, saved: ChatOptions) {
    if (!a) return { fields: [] };
    const { schema, failed } = await liveChatSchema(a), own = agentOptions(a).options, credentials = new Set([...secretFieldsOf(a), ...AGENT_SECRET_FIELDS]);
    const set = Object.fromEntries(Object.entries(saved).filter(([, v]) => v !== null));
    // a field whose choices are unknown right now is shown only when the chat has a value for it, with that value as the one choice
    for (const name of failed) if (name in set) schema.properties[name] = { ...schema.properties[name]!, enum: [set[name] as string] }; else delete schema.properties[name];
    const defaults = Object.fromEntries(Object.keys(schema.properties).filter((k) => !credentials.has(k) && own[k] !== undefined).map((k) => [k, own[k]]));
    return { fields: describeFields(schema, defaults, {}, () => ({ set: false, source: 'none', hint: null })).map((f) => ({ name: f.name, type: f.type, label: f.label, ...(f.help ? { help: f.help } : {}), ...(f.enum ? { enum: f.enum } : {}), default: f.secret ? null : f.value, value: set[f.name] ?? null })) };
  }
  /** Check a change to a chat's options; `null` goes back to the agent's own value. */
  async function checkChatOptions(a: AgentConfig, changes: unknown): Promise<{ ok: true; options: ChatOptions } | { ok: false; code: number; error: string }> {
    if (!changes || typeof changes !== 'object' || Array.isArray(changes)) return { ok: false, code: 400, error: 'options must be an object' };
    const { schema, failed } = await liveChatSchema(a), options: ChatOptions = {};
    for (const [name, v] of Object.entries(changes)) {
      const declared = chatSchemaOf(a)?.properties ?? {};
      if (!Object.hasOwn(declared, name)) return { ok: false, code: 400, error: `"${name}" is not a chat option of this agent` };
      if (v === null) { options[name] = null; continue; }
      const f = Object.hasOwn(schema.properties, name) ? schema.properties[name]! : undefined, label = declared[name]!['x-label'] ?? name;
      if (failed.has(name)) return { ok: false, code: 502, error: `${label}: the agent could not be asked what it offers` };
      if (!f || v === '') return { ok: false, code: 400, error: `${label}: this agent offers nothing to choose` };
      const c = await checkValue(name, f, v);
      if (!c.ok) return { ok: false, code: 400, error: c.error };
      options[name] = c.value;
    }
    return { ok: true, options };
  }
  for (const a of cfg.agents) await bringUp(a);
  // A managed runner that could not be started (the manager was not up yet, Docker was busy) is tried again in the background, so the
  // order the services start in does not matter. Only agents that are on, in the error state and use a managed runner.
  const retrying = new Set<string>();
  const runnerRetry = runnerMgr ? setInterval(() => {
    for (const a of cfg.agents) {
      if (status.get(a.id)?.state !== 'error' || retrying.has(a.id) || !isEnabled(a) || !usesManagedRunner(a)) continue;
      retrying.add(a.id);
      bringUp(a).then((st) => { if (st.state === 'on') console.log(`[tropilla] agent ${a.id}: its runner is up`); }).finally(() => retrying.delete(a.id));
    }
  }, opts.runnerRetryMs ?? 30_000) : undefined;
  runnerRetry?.unref();
  // Heartbeat: the manager removes owned runners no hub asked for within its grace period after it started (orphan sweep), and it
  // keeps that list in memory. So the hub asks again for every managed agent that is on, well inside the grace period: after a manager
  // restart its runners are claimed again instead of swept. A runner that is gone (swept, removed by hand) comes back with a new token,
  // and the agent's connector is rebuilt with it. A manager that cannot be reached is only logged; the runner may still be fine.
  const runnerBeat = runnerMgr ? setInterval(() => {
    for (const a of cfg.agents) {
      if (status.get(a.id)?.state !== 'on' || retrying.has(a.id) || !isEnabled(a) || !usesManagedRunner(a)) continue;
      // The options in force (config plus what Settings saved), as withManagedRunner uses: an agent added in Settings has its preset
      // only there, and a preset changed in Settings must not make each beat recreate the runner with the old one.
      const o = agentOptions(a).options;
      const preset = typeof o.preset === 'string' ? o.preset : '';
      const key = `agent.${a.id}.runnerToken`;
      if (!preset || !secrets.tryGet(key)) continue;
      retrying.add(a.id);
      runnerMgr.ensure(a.id, preset, false)
        .then(async (r) => {
          if (!cfg.agents.includes(a)) { // removed while we asked: undo what the ask made, unless a new agent already took the id
            if (!cfg.agents.some((x) => x.id === a.id)) { await runnerMgr.remove(a.id, true); secrets.delete(key); }
            return;
          }
          if (!r.token) return;
          secrets.set(key, r.token);
          console.log(`[tropilla] agent ${a.id}: its runner was gone and is started again`);
          await bringUp(a);
        })
        .catch((e) => console.warn(`[tropilla] agent ${a.id}: runner heartbeat failed: ${redact(String((e as Error).message))}`))
        .finally(() => retrying.delete(a.id));
    }
  }, opts.runnerHeartbeatMs ?? 120_000) : undefined;
  runnerBeat?.unref();

  // The management LLM: the config file gives the defaults, settings saved from the UI override them.
  // The key is only ever an env var name; it is read from the environment and never stored.
  type SavedManager = Partial<Pick<ManagerConfig, 'enabled' | 'baseUrl' | 'model' | 'apiKeyEnv' | 'maxChars'>> & { dailyTokenCap?: number; autoOrganize?: boolean; autoTitle?: boolean; /** percent, 50 to 100 */ autoThreshold?: number };
  const savedManager = (): SavedManager | undefined => {
    try { const s = store.getSetting('manager'); return s ? (JSON.parse(s) as SavedManager) : undefined; } catch { return undefined; }
  };
  /** True when connection settings (not just the user's preferences) were saved from the UI. */
  const savedConnection = () => { const s = savedManager(); return !!s && ('baseUrl' in s || 'model' in s || 'enabled' in s); };
  const effectiveManager = (): ManagerConfig | undefined => {
    const saved = savedManager();
    if (!cfg.manager && !saved) return undefined;
    const stored = secrets.tryGet('manager.apiKey');
    const e = { baseUrl: '', model: '', ...cfg.manager, ...saved, ...(stored ? { apiKey: stored } : {}) };
    // A name saved before the restriction (or edited into the database) is not read: the default applies.
    if (e.apiKeyEnv && !allowedKeyEnvs(cfg.manager?.apiKeyEnv).includes(e.apiKeyEnv)) e.apiKeyEnv = cfg.manager?.apiKeyEnv ?? '';
    if (e.apiKeyEnv) e.apiKeyEnv = currentKeyEnv(e.apiKeyEnv)!; // a saved old name whose variable is gone means the current one
    return e;
  };
  let manager: Manager | undefined;
  const rebuildManager = () => {
    const e = effectiveManager();
    manager = e && e.enabled !== false && e.baseUrl && e.model ? makeManager(e, process.env, (c) => store.stats.recordManagerCall(c)) : undefined;
  };
  rebuildManager();
  const jobs = new Jobs(store);
  jobs.resumeInterrupted(store, manager, effectiveManager()?.ratePerMin); // a job that was running when the hub stopped carries on
  /** Automatic sorting is off unless the saved settings turn it on, and it needs a working management LLM. */
  let proposing = false; // one proposal call at a time
  const syncing = new Set<string>(); // chats being read back from their agent right now
  const autoSettings = () => { const a = savedManager(); return { enabled: a?.autoOrganize === true, titles: a?.autoTitle === true, threshold: Math.min(100, Math.max(50, a?.autoThreshold ?? 90)) / 100 }; };
  /** The optional daily token cap for the management LLM (0 or unset: none). When today's use reaches it, the automatic features pause. */
  const dailyCap = () => Math.max(0, Number(savedManager()?.dailyTokenCap ?? 0)) || 0;
  const capReached = () => { const c = dailyCap(); return c > 0 && store.stats.managerTokensToday() >= c; };
  const retentionDays = () => { const n = Number(store.getSetting('statsRetentionDays')); return Number.isInteger(n) && n >= 1 && n <= 3650 ? n : DEFAULT_RETENTION_DAYS; };
  const pruneStats = () => { try { store.stats.prune(retentionDays()); store.audit.prune(auditRetentionDays()); } catch { /* bookkeeping only */ } };
  pruneStats();
  const pruneTimer = setInterval(pruneStats, 6 * 3600_000); pruneTimer.unref?.();
  const managerView = () => {
    const e = effectiveManager();
    return {
      enabled: !!e && e.enabled !== false, baseUrl: e?.baseUrl ?? '', model: e?.model ?? '', apiKeyEnv: e?.apiKeyEnv ?? '', maxChars: e?.maxChars ?? 400,
      keySet: !!e?.apiKey || !!managerKey(e?.apiKeyEnv), keyHint: secrets.hint('manager.apiKey') ?? null, keySource: e?.apiKey ? 'stored' : managerKey(e?.apiKeyEnv) ? 'env' : 'none', ready: !!manager, source: savedConnection() ? 'saved' : cfg.manager ? 'config' : 'none',
      autoOrganize: autoSettings().enabled, autoTitle: autoSettings().titles, autoThreshold: Math.round(autoSettings().threshold * 100),
      dailyTokenCap: dailyCap(), capReached: capReached(), tokensToday: store.stats.managerTokensToday(),
      auto: { busy: auto.busy, moved: auto.stats.moved, renamed: auto.stats.renamed, failed: auto.stats.failed, lastError: auto.lastError, checked: auto.stats.checked, backoffUntil: auto.backoffUntil },
    };
  };
  /** Validate settings coming from the UI. Returns the cleaned object or an error message. */
  const checkManagerInput = (raw: unknown): SavedManager | string => {
    if (!raw || typeof raw !== 'object') return 'manager settings are required';
    const m = raw as Record<string, unknown>;
    const out: SavedManager = { enabled: m.enabled === true };
    const baseUrl = typeof m.baseUrl === 'string' ? m.baseUrl.trim() : '';
    const model = typeof m.model === 'string' ? m.model.trim() : '';
    if (baseUrl) {
      try { if (!/^https?:$/.test(new URL(baseUrl).protocol)) return 'baseUrl must be an http(s) URL'; } catch { return 'baseUrl must be a valid URL'; }
    }
    if (out.enabled && (!baseUrl || !model)) return 'baseUrl and model are required to turn the Wrangler on';
    if (model.length > 200) return 'model is too long';
    const env = typeof m.apiKeyEnv === 'string' ? m.apiKeyEnv.trim() : '';
    if (env && !/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(env)) return 'apiKeyEnv must be the NAME of an environment variable (letters, digits, underscore), not a key';
    if (env && !allowedKeyEnvs(cfg.manager?.apiKeyEnv).includes(env)) return `apiKeyEnv must be one of ${allowedKeyEnvs(cfg.manager?.apiKeyEnv).join(', ')} (another name can be set as manager.apiKeyEnv in the config file)`;
    if (m.maxChars !== undefined && m.maxChars !== null && m.maxChars !== '') {
      const n = Number(m.maxChars);
      if (!Number.isInteger(n) || n < 50 || n > 4000) return 'maxChars must be a whole number from 50 to 4000';
      out.maxChars = n;
    }
    if (m.dailyTokenCap !== undefined && m.dailyTokenCap !== null && m.dailyTokenCap !== '') {
      const n = Number(m.dailyTokenCap);
      if (!Number.isInteger(n) || n < 0 || n > 1_000_000_000) return 'dailyTokenCap must be a whole number of tokens (0 for no cap)';
      out.dailyTokenCap = n;
    }
    const prefs = checkAutoPrefs(m); // present only when the caller sent them: a Settings save leaves the user's preferences alone
    if (typeof prefs === 'string') return prefs;
    return { ...out, ...prefs, baseUrl, model, apiKeyEnv: env };
  };
  /** The user's automatic-housekeeping preferences (toggles and the confidence threshold), saved apart from the connection settings. */
  function checkAutoPrefs(raw: Record<string, unknown>): Pick<SavedManager, 'autoOrganize' | 'autoTitle' | 'autoThreshold'> | string {
    const out: Pick<SavedManager, 'autoOrganize' | 'autoTitle' | 'autoThreshold'> = {};
    if ('autoOrganize' in raw) out.autoOrganize = raw.autoOrganize === true;
    if ('autoTitle' in raw) out.autoTitle = raw.autoTitle === true;
    if (raw.autoThreshold !== undefined && raw.autoThreshold !== null && raw.autoThreshold !== '') {
      const n = Number(raw.autoThreshold);
      if (!Number.isInteger(n) || n < 50 || n > 100) return 'autoThreshold must be a whole number from 50 to 100';
      out.autoThreshold = n;
    }
    return out;
  }
  const bus = new EventEmitter();
  bus.setMaxListeners(0);
  const active = new Map<string, AbortController>(); // threadId -> running run
  const activeRun = new Map<string, string>(); // threadId -> runId of that run
  const busyWait = new Set<string>(); // chats whose run waits for a busy agent to take it (AgentBusyError): not stale, just waiting
  const draining = new Set<string>(); // chats whose next queued message is being sent: the queue is not started twice
  const holdQueue = new Set<string>(); // chats where the queue waits a moment (a nudge restarts the run first)
  const runStartedAt = new Map<string, number>();
  const reachSeen = new Map<string, boolean>(); // agentId -> the last answer of the reachability check, so only a change lands on the timeline
  const auto = new AutoOrganizer(
    store,
    { manager: () => manager, settings: autoSettings, ratePerMin: () => effectiveManager()?.ratePerMin, busy: () => !!jobs.running() || proposing || capReached(), isRunning: (id) => active.has(id) },
    opts.auto,
  );
  auto.sync(); // the backlog is looked at on start when automatic sorting was left on

  // Authentication (docs/AUTH.md, stage 1): the same shared token (TROPILLA_TOKEN), now behind a login that sets an HttpOnly SameSite cookie.
  const auth = new Auth({ token, store, allowedOrigins: cfg.allowedOrigins, trustedProxies: cfg.trustedProxies, onEvent: (kind, ip, detail, user) => store.audit.record(kind, { ip, detail, user }) });
  const maxBody = cfg.maxBodyBytes ?? 1_000_000, maxStreams = cfg.maxStreams ?? 100;
  let streams = 0;
  /** Who may sign in with the provider the first time: an admin's choice in the page, over the config's default (invite only). */
  const signupMode = (): SignupMode => { const v = store.getSetting('oidcSignup'); return v === 'invite' || v === 'approval' ? v : cfg.oidc?.signup ?? 'invite'; };
  const baseHeaders = securityHeaders();
  // Per-agent options a user can change (the first slice of "Per-agent options in the UI"): display name and colour now; the record is a plain
  // object per agent id so a default project or a system prompt can join later. Saved in the settings table, over the config's defaults.
  type AgentPrefs = { color?: string; name?: string };
  const readPrefs = (): Record<string, AgentPrefs> => { try { return JSON.parse(store.getSetting('agentPrefs') ?? '{}') as Record<string, AgentPrefs>; } catch { return {}; } };
  const configColor = (a: { id: string; color?: string }) => { if (a.color === undefined) return undefined; const c = checkColor(a.color); if ('error' in c) throw new Error(`agent ${a.id}: ${c.error}`); return c.hex; };
  for (const a of cfg.agents) configColor(a); // a bad colour in the config stops the start with a message, not a grey avatar
  /** Whether an agent is switched on, what state it is in and why, and whether the page's switch overrides the config. */
  const lifecycleView = (id: string) => {
    const a = cfg.agents.find((x) => x.id === id), st = status.get(id) ?? { state: 'off' as const };
    return { enabled: a ? isEnabled(a) : false, state: st.state, error: st.error ?? null, enabledSource: Object.hasOwn(readEnabled(), id) ? 'ui' : 'config', ...(a && usesManagedRunner(a) ? { runner: 'managed' as const } : {}) };
  };
  const agentView = (a: { id: string; name?: string; type: string; color?: string }) => {
    const p = readPrefs()[a.id] ?? {}, base = a.name ?? a.id, def = configColor(a) ?? null;
    return { id: a.id, name: p.name ?? base, baseName: base, type: a.type, color: p.color ?? def, defaultColor: def, custom: { color: !!p.color, name: !!p.name }, canSync: !!connectors.get(a.id)?.transcript, canSubagents: !!connectors.get(a.id)?.subagentTranscript, ...lifecycleView(a.id) };
  };
  const ver = runningVersion();
  const upd = new UpdateChecker({ current: ver.version, url: cfg.updateCheckUrl ?? DEFAULT_UPDATE_URL, envOff: /^(off|0|false|no)$/i.test(process.env.TROPILLA_UPDATE_CHECK ?? '') || /^(1|true|yes|on)$/i.test(process.env.TROPILLA_AIRGAPPED ?? ''), configOn: cfg.updateCheck !== false, get: (k) => store.getSetting(k), set: (k, v) => store.setSetting(k, v), ...(opts.fetchFn ? { fetchFn: opts.fetchFn } : {}) });
  const updFirst = setTimeout(() => void upd.check(), opts.updateDelayMs ?? 60_000); updFirst.unref?.();
  const updTimer = setInterval(() => void upd.check(), 6 * 3600_000); updTimer.unref?.(); // asks at most once a day: the check itself skips while the cached answer is fresh

  const emit = (e: AnyStoredEvent) => {
    store.append(e);
    bus.emit(e.threadId, e);
  };

  async function runAgent(threadId: string, runId: string, agentId: string, message: string) {
    const agent = cfg.agents.find((a) => a.id === agentId)!;
    const ac = new AbortController();
    active.set(threadId, ac);
    activeRun.set(threadId, runId); runStartedAt.set(threadId, Date.now());
    const push = (body: HubEventBody) => {
      if (active.get(threadId) !== ac) return; // this run was reset: a late event from it must not land in the log after the closing one
      emit({ ...body, seq: store.nextSeq(threadId), threadId, runId, ts: Date.now() } as AnyStoredEvent);
    };
    const history = agent.history === 'none' ? [] : store.history(threadId).slice(0, -1); // exclude the message just stored
    // Generation stats: time, first output, size and tool calls are measured here; tokens come from the connector's usage event when it
    // sends one, otherwise they are estimated from the text (characters / 4) and flagged as such.
    const t0 = Date.now(); let ttft: number | null = null, toolCalls = 0; let usage: { prompt?: number; completion?: number } | undefined, usedModel: string | undefined;
    // Context fill: the connector reports the prompt size of its latest model call (`context_tokens`) and, when it knows it, the window
    // (`context_window`); the latest report wins. The agent's own `contextWindow` setting overrides the window. Sent on RUN_FINISHED.
    let ctxUsed: number | undefined, ctxMax: number | undefined;
    // A window read from the agent's model server (card 41) is the last resort; asking now starts the lookup in the background, so it is
    // usually known by the end of this run. Not asked when the agent's setting decides anyway.
    if (agent.contextWindow === undefined) connectors.get(agentId)?.contextWindow?.();
    const chars = new Map<string, number>();
    const measure = (ev: HubEventBody) => {
      if ((ev.type === 'TEXT_MESSAGE_CONTENT' || ev.type === 'REASONING_CONTENT' || ev.type === 'TEXT_MESSAGE_SNAPSHOT') && ttft === null) ttft = Date.now() - t0;
      if (ev.type === 'TEXT_MESSAGE_CONTENT') chars.set(ev.messageId, (chars.get(ev.messageId) ?? 0) + ev.delta.length);
      else if (ev.type === 'TEXT_MESSAGE_SNAPSHOT') chars.set(ev.messageId, ev.text.length);
      else if (ev.type === 'TOOL_CALL_START') toolCalls++;
      else if (ev.type === 'CUSTOM' && ev.name === 'model' && typeof ev.value === 'string' && ev.value) usedModel = ev.value.slice(0, 200); // the connector says which model this run uses
      else if (ev.type === 'CUSTOM' && ev.name === 'usage' && ev.value && typeof ev.value === 'object') {
        const u = ev.value as { prompt_tokens?: unknown; completion_tokens?: unknown };
        if (typeof u.prompt_tokens === 'number' || typeof u.completion_tokens === 'number') { // per field: a later report that has only one of the two must not wipe the other
          usage = { ...usage, ...(typeof u.prompt_tokens === 'number' ? { prompt: u.prompt_tokens } : {}), ...(typeof u.completion_tokens === 'number' ? { completion: u.completion_tokens } : {}) };
        }
        const c = ev.value as { context_tokens?: unknown; context_window?: unknown };
        if (typeof c.context_tokens === 'number' && Number.isFinite(c.context_tokens) && c.context_tokens > 0) ctxUsed = Math.round(c.context_tokens);
        if (typeof c.context_window === 'number' && Number.isFinite(c.context_window) && c.context_window > 0) ctxMax = Math.round(c.context_window);
      }
    };
    const finish = (status: 'ok' | 'error' | 'cancelled') => { // stored before the closing event, so the page can read it as soon as the run ends
      try {
        const outChars = [...chars.values()].reduce((n, v) => n + v, 0);
        const exact = usage && Number.isFinite(usage.completion);
        store.stats.recordRun({
          runId, threadId, agentId, ts: t0, model: usedModel ?? modelOf(agent), durationMs: Date.now() - t0, ttftMs: ttft, outChars,
          promptTokens: exact && Number.isFinite(usage!.prompt) ? usage!.prompt! : null, completionTokens: exact ? usage!.completion! : outChars ? Math.ceil(outChars / 4) : null,
          estimated: !exact && outChars > 0, toolCalls, status,
        });
        const secs = Math.max(1, Math.round((Date.now() - t0) / 1000));
        store.stats.recordActivity(status === 'ok' ? 'run_ok' : status === 'cancelled' ? 'run_cancelled' : 'run_failed', agentId, threadId, `${secs}s`);
      } catch { /* bookkeeping never fails a run */ }
    };
    // Only what the connector still declares: an option of an older connector version stays stored but is not passed on.
    const known = chatSchemaOf(agent)?.properties ?? {}, chatOptions = Object.fromEntries(Object.entries(store.chatOptions(threadId)).filter(([k]) => Object.hasOwn(known, k)));
    push({ type: 'RUN_STARTED' });
    try {
      // A busy agent (AgentBusyError before any event) is asked again with backoff until it takes the run or the user stops it.
      for (let attempt = 0, yielded = false, told = false; ; attempt++) {
        const c = connectors.get(agentId);
        if (!c) throw new Error('the agent was switched off');
        try {
          for await (const ev of c.run({ threadId, runId, message, history, signal: ac.signal, userId: 'owner', ...(Object.keys(chatOptions).length ? { chatOptions } : {}) })) { yielded = true; measure(ev); push(ev); }
          break;
        } catch (err) {
          if (!(err instanceof AgentBusyError) || yielded || ac.signal.aborted) throw err;
          const wait = err.retryAfterMs ?? Math.min(30_000, (opts.busyRetryMs ?? 2000) * 2 ** Math.min(attempt, 8));
          if (!told) { push({ type: 'ACTIVITY', activity: 'Waiting: the agent is busy', detail: { reason: redact(err.message) } }); told = true; }
          busyWait.add(threadId);
          try { await sleepUnless(wait, ac.signal); } finally { busyWait.delete(threadId); }
        }
      }
      finish('ok');
      // The setting and the detected window belong to the agent's own model: with another model picked for this chat only the run's own report counts.
      const other = usedModel !== undefined && usedModel !== modelOf(agent);
      const max = other ? ctxMax : agent.contextWindow ?? ctxMax ?? (ctxUsed ? connectors.get(agentId)?.contextWindow?.() : undefined);
      push(ctxUsed ? { type: 'RUN_FINISHED', context: { used: ctxUsed, ...(max ? { max } : {}) } } : { type: 'RUN_FINISHED' });
    } catch (err) {
      finish(ac.signal.aborted ? 'cancelled' : 'error');
      push({ type: 'RUN_ERROR', message: ac.signal.aborted ? 'cancelled' : redact(String((err as Error).message ?? err)) });
      // A failing agent gets no more messages from the queue until the user resumes it (a Stop pauses it in the cancel route).
      if (!ac.signal.aborted && store.pauseQueue(threadId, 'error', Date.now())) queueChanged(threadId);
    } finally {
      if (active.get(threadId) === ac) { active.delete(threadId); activeRun.delete(threadId); drainQueue(threadId); } // the closing event is stored: the next queued message may go
    }
  }

  /** Resolves after `ms`, or rejects at once when the run is stopped. */
  function sleepUnless(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      if (signal.aborted) return reject(new Error('cancelled'));
      const t = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, ms);
      const onAbort = () => { clearTimeout(t); reject(new Error('cancelled')); };
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  /** Store the user's message and start the run for it (detached: it survives client disconnects). */
  function startRun(threadId: string, agentId: string, message: string): string {
    const runId = randomUUID();
    emit({ type: 'USER_MESSAGE', text: message, seq: store.nextSeq(threadId), threadId, runId, ts: Date.now() });
    void runAgent(threadId, runId, agentId, message);
    return runId;
  }

  /** The run id queue events are filed under: the open run's, or the last run's when none is open. */
  const queueRunId = (threadId: string) => activeRun.get(threadId) ?? store.lastRunEvent(threadId)?.runId ?? 'queue';
  function queueChanged(threadId: string) {
    const paused = store.queuePaused(threadId);
    emit({ type: 'QUEUE_CHANGED', queue: store.queue(threadId), ...(paused ? { paused } : {}), seq: store.nextSeq(threadId), threadId, runId: queueRunId(threadId), ts: Date.now() });
  }

  /** An agent came up (switched on, or loaded after a restart): start the queues of its chats that are not paused. */
  function queueAgentBack(agentId: string): void {
    for (const id of store.queuedThreads()) if (store.getThread(id)?.agentId === agentId) drainQueue(id);
  }

  /**
   * Send the chat's next queued message when nothing runs there. Choosing it and starting its run happen in one synchronous step, so a
   * message sent meanwhile lands behind it in the queue. While the agent itself still says it is working (it finishes after the hub's run
   * closed), the hub waits and asks again, for as long as it says so: Tropilla sends only to an idle agent, so the agent never queues a
   * message of its own. Send now (POST /api/threads/:id/queue/send-now) is the way past an agent that keeps saying it is working.
   * A paused queue (Stop, or a run error) sends nothing until it is resumed.
   */
  function drainQueue(threadId: string, attempt = 0): void {
    if (active.has(threadId) || draining.has(threadId) || holdQueue.has(threadId) || store.queuePaused(threadId)) return;
    const t = store.getThread(threadId);
    if (!t) return;
    if (!connectors.has(t.agentId)) return; // the agent is off: the messages stay queued until it is back and the chat is used again
    if (!store.queue(threadId).length) return;
    draining.add(threadId);
    void agentState(threadId).then((st) => {
      draining.delete(threadId);
      if (active.has(threadId) || holdQueue.has(threadId) || store.queuePaused(threadId)) return;
      if (st === 'working') { const r = setTimeout(() => drainQueue(threadId, attempt + 1), Math.min(10_000, 500 * (attempt + 1))); r.unref?.(); return; }
      const next = store.queue(threadId)[0]; // read again: it may have been edited or removed while the agent was asked
      if (!next || !connectors.has(t.agentId) || !store.unqueue(threadId, next.id)) { if (next) drainQueue(threadId); return; }
      dbg(`chat ${threadId}: sending queued message ${next.id}`);
      queueChanged(threadId);
      startRun(threadId, t.agentId, next.text);
    });
  }

  const dbg = (msg: string) => { if (/^(1|true|on)$/i.test(process.env.TROPILLA_DEBUG ?? '')) console.debug(`[tropilla] ${msg}`); };

  /** A run that the log shows as open but that nothing is running (the hub restarted, or the run was lost) is closed with an event, so the page stops waiting for it. */
  function closeOrphanRun(threadId: string, why = 'interrupted'): boolean {
    if (active.has(threadId)) return false;
    const last = store.lastRunEvent(threadId);
    if (last?.type !== 'RUN_STARTED') return false;
    dbg(`chat ${threadId}: closing run ${last.runId} that the log shows open with nothing running (${why})`);
    emit({ type: 'RUN_ERROR', message: why, seq: store.nextSeq(threadId), threadId, runId: last.runId, ts: Date.now() } as AnyStoredEvent);
    return true;
  }
  for (const t of store.listThreads()) closeOrphanRun(t.id);
  queueReady = true;
  for (const id of store.queuedThreads()) drainQueue(id); // messages queued before a restart go out now, in order (a paused queue stays paused)

  /** Clear the hub's own run state for a chat without touching the agent. */
  async function resetRun(threadId: string, why = 'reset'): Promise<boolean> {
    const ac = active.get(threadId);
    if (ac) {
      const runId = activeRun.get(threadId);
      ac.abort();
      for (let i = 0; i < 15 && active.get(threadId) === ac; i++) await new Promise((r) => setTimeout(r, 100));
      if (active.get(threadId) === ac) { // the connector did not let go: drop its bookkeeping and close the run in the log ourselves
        active.delete(threadId); activeRun.delete(threadId);
        if (store.lastRunEvent(threadId)?.type === 'RUN_STARTED') emit({ type: 'RUN_ERROR', message: why, seq: store.nextSeq(threadId), threadId, runId: runId ?? 'reset', ts: Date.now() } as AnyStoredEvent);
        drainQueue(threadId); // a message queued behind the reset run is never dropped
      }
      return true;
    }
    return closeOrphanRun(threadId, why);
  }

  /** The hub has a run open for this chat, it is old enough to judge, and the agent itself says it is idle. */
  async function runIsStale(threadId: string): Promise<boolean> {
    if (!active.has(threadId) || busyWait.has(threadId) || Date.now() - (runStartedAt.get(threadId) ?? 0) < (cfg.staleRunMs ?? 15000)) return false;
    return (await agentState(threadId)) === 'idle';
  }

  /** What the agent says about this chat: 'working', 'idle' or 'unknown'. */
  async function agentState(threadId: string): Promise<'working' | 'idle' | 'unknown'> {
    const agentId = store.getThread(threadId)?.agentId, c = agentId ? connectors.get(agentId) : undefined;
    if (!c?.state) return 'unknown';
    try { const s = await c.state(threadId, AbortSignal.timeout(4000)); return s.working === undefined ? 'unknown' : s.working ? 'working' : 'idle'; } catch { return 'unknown'; }
  }

  /** Abort the request, then tell the agent itself to stop (best effort: some keep working after a disconnect). */
  async function stopRun(threadId: string) {
    active.get(threadId)?.abort();
    const agentId = store.getThread(threadId)?.agentId;
    await (agentId ? connectors.get(agentId)?.stop?.(threadId) : undefined)?.catch?.(() => undefined);
  }

  const json = (res: ServerResponse, code: number, body: unknown) => {
    res.writeHead(code, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  const readBody = async (req: IncomingMessage) => {
    if (Number(req.headers['content-length'] ?? 0) > maxBody) throw new BodyTooLarge();
    const chunks: Buffer[] = []; let size = 0;
    for await (const c of req) {
      size += (c as Buffer).length;
      if (size > maxBody) throw new BodyTooLarge();
      chunks.push(c as Buffer);
    }
    const s = Buffer.concat(chunks).toString('utf8');
    return s ? JSON.parse(s) : {};
  };

  // The audit log (docs/OPERATIONS.md): who (how the request was authenticated), from where, what. Short facts, never a value.
  const actorOf = (w: { via: string }) => (w.via === 'bearer' ? 'token' : w.via === 'cookie' ? 'session' : w.via === 'api-token' ? 'api-token' : 'open');
  const audit = (kind: Parameters<typeof store.audit.record>[0], req: import('node:http').IncomingMessage, w: { via: string; userId?: string }, detail = '') => store.audit.record(kind, { actor: actorOf(w), user: w.userId ?? '', ip: auth.clientKey(req), detail });

  // Rate limits (src/server/ratelimit.ts): per client address; the environment wins over the config.
  const limiter = new RateLimiter({ ...cfg.rateLimits, ...Object.fromEntries(Object.entries(limitsFromEnv()).filter(([, v]) => v !== undefined)) });
  /** Takes one request from a class; answers 429 with Retry-After and returns true when the client is over its limit. */
  const overLimit = (cls: 'api' | 'login' | 'write', req: IncomingMessage, res: ServerResponse): boolean => {
    const ip = auth.clientKey(req), r = limiter.take(cls, ip); if (r.ok) return false;
    store.audit.record('rate_limited', { ip, detail: `${cls}: ${req.method} ${(req.url ?? '').split('?')[0]!.replace(/\/[0-9a-f-]{8,}/gi, '/:id').slice(0, 60)}` });
    res.setHeader('retry-after', String(r.retryAfter)); json(res, 429, { error: 'too many requests', retryAfter: r.retryAfter }); return true;
  };

  const oidcHandler = oidc ? oidcRoutes({ oidc, auth, store, signup: signupMode, overLimit, originOk: (req) => auth.originOk(req), maxBody: Math.min(maxBody, 8192) }) : undefined;
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url!, 'http://x');
      const path = url.pathname;

      for (const [k, v] of Object.entries(baseHeaders)) res.setHeader(k, v);
      if (path.startsWith('/api/')) res.setHeader('cache-control', 'no-store');
      // DNS-rebinding defence for a hub without a token: refuse a Host that is not localhost, an IP literal or listed in allowedOrigins.
      if (!auth.hostOk(req)) {
        store.audit.record('auth_failed', { ip: auth.clientKey(req), detail: `host not allowed: ${String(req.headers.host ?? '').slice(0, 80)}` });
        return json(res, 421, { error: 'host not allowed: this hub has no access token, so it only answers localhost, an IP address or a host listed in allowedOrigins' });
      }

      if (path === '/api/version' && req.method === 'GET') return json(res, 200, { name: PRODUCT_NAME, version: ver.version, commit: ver.commit, date: ver.date }); // public: the login screen shows it
      if (path === '/healthz' || path === '/api/health') return json(res, 200, { ok: true }); // both answer without a token (the second is for monitors that expect an /api path)
      if (path === '/' || path === '/index.html') {
        // A bookmark from before 0.9.0 (/?token=...) still logs in: the token is exchanged for the cookie and the address is cleaned. This is the only place a token in a URL is read.
        const qt = url.searchParams.get('token');
        if (qt && auth.required && req.method === 'GET') {
          const r = auth.login(req, qt);
          if (r.ok) { console.warn('login with ?token= in the URL (deprecated: it ends up in logs and history); the page logs in and drops it'); res.writeHead(303, { location: '/', 'set-cookie': r.cookie, 'cache-control': 'no-store' }); return res.end(); }
        }
        const html = readFileSync(join(WEB_DIR, 'index.html'), 'utf8');
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache', 'content-security-policy': securityHeaders(inlineScriptHashes(html))['content-security-policy']! });
        return res.end(html);
      }
      // Session endpoints: public by design (they are how a browser gets or drops its session).
      if (path === '/api/login' && req.method === 'POST') {
        if (req.headers.origin && !auth.originOk(req)) return json(res, 403, { error: 'cross-origin request refused' });
        if (overLimit('login', req, res)) return;
        const { token: given } = await readBody(req);
        if (!auth.required) return json(res, 200, { ok: true });
        const r = auth.login(req, typeof given === 'string' ? given.trim() : '');
        if (!r.ok) return r.status === 429 ? (res.setHeader('retry-after', String(r.retryAfter)), json(res, 429, { error: 'too many failed attempts', retryAfter: r.retryAfter })) : json(res, 401, { error: 'invalid token' });
        res.setHeader('set-cookie', r.cookie);
        return json(res, 200, { ok: true });
      }
      if (path === '/api/logout' && req.method === 'POST') {
        if (req.headers.origin && !auth.originOk(req)) return json(res, 403, { error: 'cross-origin request refused' });
        const idToken = oidc?.cfg.providerSignOut ? auth.sessionIdToken(req) : undefined;
        res.setHeader('set-cookie', auth.logout(req)); // the hub's session ends first, whatever the provider does
        const next = idToken ? await oidc!.signOutUrl(idToken) : undefined;
        return json(res, 200, { ok: true, ...(next ? { next } : {}) });
      }
      if (path === '/api/session' && req.method === 'GET') {
        const c = auth.check(req);
        return json(res, 200, { required: auth.required, authenticated: c.ok, ...(oidc ? { oidc: { label: oidc.label } } : {}) }); // unchanged without a provider
      }
      if (oidcHandler && await oidcHandler(req, res, url)) return;
      // Icons and logos: always revalidated (ETag + no-cache), so a release shows its new icon at once instead of a day later.
      // A 304 costs one small request. Logo and icon images come from web/assets, flat names only (lowercase letters, digits
      // and dashes, .png, .svg or .ico), so no directory traversal is possible; the page needs them before it has a token.
      const asset = /^\/assets\/([a-z0-9][a-z0-9-]*\.(png|svg|ico))$/.exec(path);
      const staticFile = path === '/favicon.ico' ? join(WEB_DIR, 'assets', 'favicon.ico') : path === '/favicon.svg' ? join(WEB_DIR, 'favicon.svg') : asset ? join(WEB_DIR, 'assets', asset[1]!) : undefined;
      if (staticFile && (req.method === 'GET' || req.method === 'HEAD')) {
        if (!existsSync(staticFile)) return json(res, 404, { error: 'not found' });
        const body = readFileSync(staticFile);
        const etag = `"${createHash('sha1').update(body).digest('hex').slice(0, 20)}"`;
        const headers = {
          etag, 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff',
          'content-type': staticFile.endsWith('.png') ? 'image/png' : staticFile.endsWith('.ico') ? 'image/x-icon' : 'image/svg+xml',
        };
        if (req.headers['if-none-match']?.split(',').some((v) => v.trim().replace(/^W\//, '') === etag)) { res.writeHead(304, headers); return res.end(); }
        res.writeHead(200, { ...headers, 'content-length': body.length });
        return res.end(req.method === 'HEAD' ? undefined : body);
      }
      const who = auth.check(req);
      if (!who.ok) {
        if (who.reason === 'locked') { res.setHeader('retry-after', String(who.retryAfter)); return json(res, 429, { error: 'too many failed attempts', retryAfter: who.retryAfter }); }
        return json(res, 401, { error: url.searchParams.has('token') ? 'a token in the URL is not accepted: log in, or send an Authorization: Bearer header' : 'unauthorized' });
      }
      if (who.via === 'api-token' && who.readOnly && !['GET', 'HEAD', 'OPTIONS'].includes(req.method ?? 'GET')) return json(res, 403, { error: 'this API token is read-only' });
      if (who.via === 'cookie' && !['GET', 'HEAD', 'OPTIONS'].includes(req.method ?? 'GET') && !auth.originOk(req)) return json(res, 403, { error: 'cross-origin request refused' });
      // With no token nothing proves who is asking, so a state change must not come from another web page: no foreign Origin, no
      // cross-site or same-site browser request, and a body must say it is JSON (which a page cannot send cross-origin without a preflight).
      if (who.via === 'none' && !['GET', 'HEAD', 'OPTIONS'].includes(req.method ?? 'GET')) {
        if (!auth.openRequestOk(req)) return json(res, 403, { error: 'cross-origin request refused' });
        const hasBody = Number(req.headers['content-length'] ?? 0) > 0 || req.headers['transfer-encoding'] !== undefined;
        if (hasBody && !/^application\/json\s*(;|$)/i.test(String(req.headers['content-type'] ?? ''))) return json(res, 415, { error: 'send content-type: application/json' });
      }
      if (path.startsWith('/api/') && overLimit('api', req, res)) return;
      // Accounts (card 52): every request acts as one user. Their chats, projects, proposals, jobs, automatic moves and renames, search
      // and API tokens are theirs alone: another user's are answered as unknown (404), never as forbidden, so their existence does not leak.
      // The hub-wide routes (settings, credentials, agents, the audit log, usage across users) are for admins.
      const me = who.userId, user = store.getUser(me);
      if (!user || user.disabledAt) return json(res, 401, { error: 'unauthorized' });
      if (user.role !== 'admin' && adminOnly(path, req.method ?? 'GET')) return json(res, 403, { error: 'only an admin can do this', code: 'ADMIN_ONLY' });
      // Which agents this user may use: an admin every one, a member those an admin granted (none by default). An agent a member may not
      // use is left out of every list; using it (a message, a nudge, a read-back, its options or a reachability check) is refused.
      const granted = user.role === 'admin' ? null : new Set(store.agentGrants(me));
      const canUse = (agentId: string) => !granted || granted.has(agentId);
      const notAllowed = () => json(res, 403, { error: 'this agent is not available to you: ask an admin', code: 'AGENT_NOT_ALLOWED' });
      if (req.method === 'POST' && (path === '/api/runs' || path === '/api/tokens' || path.startsWith('/api/manage/')) && overLimit('write', req, res)) return;

      // API tokens are for chatting and reading from scripts: the hub's settings, credentials and connection tests need the shared token or a browser session.
      if (who.via === 'api-token' && !['GET', 'HEAD', 'OPTIONS'].includes(req.method ?? 'GET') && (path === '/api/settings' || path === '/api/manage/test' || path === '/api/update' || path === '/api/stats/settings' || /^\/api\/agents\/[\w-]+\/(secrets(\/\w+)?|settings)$/.test(path))) return json(res, 403, { error: 'an API token cannot change settings or credentials' });
      // API tokens for scripts: revocable, shown once, stored hashed. Managing them needs the shared token or a browser session, never another API token.
      if (path === '/api/tokens' || /^\/api\/tokens\/\d+$/.test(path)) {
        if (!auth.required) return json(res, 400, { error: 'API tokens are only available when the hub has an access token (TROPILLA_TOKEN)' });
        if (who.via === 'api-token') return json(res, 403, { error: 'an API token cannot manage API tokens' });
        if (path === '/api/tokens' && req.method === 'GET') return json(res, 200, { tokens: store.listApiTokens(Date.now(), me) });
        if (path === '/api/tokens' && req.method === 'POST') {
          const { name, expiresInDays, readOnly } = await readBody(req);
          if (typeof name !== 'string' || !name.trim() || name.length > 60) return json(res, 400, { error: 'name must be 1 to 60 characters' });
          if (expiresInDays !== undefined && expiresInDays !== null && !(Number.isInteger(expiresInDays) && expiresInDays >= 1 && expiresInDays <= 3650)) return json(res, 400, { error: 'expiresInDays must be a whole number of days from 1 to 3650, or null for no expiry' });
          if (readOnly !== undefined && typeof readOnly !== 'boolean') return json(res, 400, { error: 'readOnly must be true or false' });
          const t = auth.newApiToken(name.trim(), { expiresInDays: expiresInDays ?? null, readOnly: readOnly === true, userId: me });
          audit('token_created', req, who, `${name.trim()}${readOnly === true ? ', read-only' : ''}, ${expiresInDays ? `${expiresInDays} days` : 'never expires'}`);
          return json(res, 201, { id: t.id, name: name.trim(), token: t.token, hint: t.token.slice(-4), expiresAt: t.expiresAt, readOnly: readOnly === true, note: 'shown once: store it now' });
        }
        const d = path.match(/^\/api\/tokens\/(\d+)$/);
        if (d && req.method === 'DELETE') return store.revokeApiToken(Number(d[1]), Date.now(), me) ? (audit('token_revoked', req, who, `token ${d[1]}`), json(res, 200, { ok: true })) : json(res, 404, { error: 'unknown or already revoked token' });
      }

      if (req.method === 'GET' && path === '/api/agents') {
        return json(res, 200, cfg.agents.filter((a) => canUse(a.id)).map(agentView));
      }
      // Who is asking: the page shows the users page to admins only (the routes below check it again).
      if (req.method === 'GET' && path === '/api/me') return json(res, 200, { id: user.id, name: user.name, role: user.role, owner: user.id === store.ownerId });
      // Users (card 52), admins only: who has an account, their role, whether they are disabled, and which agents a member may use.
      const userView = (u: UserRow) => ({ ...u, owner: u.id === store.ownerId, agents: u.role === 'admin' ? null : store.agentGrants(u.id), identities: store.userIdentities(u.id), pending: store.signupWaiting(u.id), invite: store.userInvite(u.id) });
      const checkAgents = (v: unknown): string[] | string => (Array.isArray(v) && v.every((x) => typeof x === 'string' && cfg.agents.some((a) => a.id === x)) ? (v as string[]) : 'agents must be a list of agent ids');
      if (path === '/api/users' && req.method === 'GET') return json(res, 200, { users: store.listUsers().map(userView), signup: oidc ? signupMode() : null });
      // Sign-in with the provider (docs/AUTH.md stage 3): the sign-up policy, invites that bind a provider login to an account, and unlinking.
      if (path === '/api/auth/signup' && req.method === 'GET') return json(res, 200, { oidc: !!oidc, mode: signupMode() });
      if (path === '/api/auth/signup' && req.method === 'PUT') {
        const { mode } = await readBody(req);
        if (mode !== 'invite' && mode !== 'approval') return json(res, 400, { error: 'mode must be invite or approval' });
        store.setSetting('oidcSignup', mode);
        audit('settings_changed', req, who, `sign-up policy (${mode})`);
        return json(res, 200, { oidc: !!oidc, mode });
      }
      const ui = path.match(/^\/api\/users\/([\w-]+)\/(invite|identities)$/);
      if (ui) {
        const u = store.getUser(ui[1]!); if (!u) return json(res, 404, { error: 'unknown user' });
        if (who.via === 'api-token') return json(res, 403, { error: 'an API token cannot manage sign-in' });
        if (ui[2] === 'invite' && req.method === 'POST') {
          if (!oidc) return json(res, 400, { error: 'sign-in with an identity provider is not configured (oidc)' });
          // An invite is the key to an account, so: the owner's account only by the owner (or the access token, which acts as the owner),
          // another admin's only by the owner, and never for an account that already has a linked login (unlink first: an explicit,
          // audited step). Otherwise an admin could invite the owner, complete it with a second provider login and read the owner's chats.
          if ((u.id === store.ownerId || u.role === 'admin') && me !== store.ownerId) return json(res, 403, { error: u.id === store.ownerId ? 'only the owner can invite the owner account' : 'only the owner can invite an admin account', code: 'OWNER_ONLY' });
          if (store.userIdentities(u.id).length) return json(res, 409, { error: 'this account already has a linked provider login: unlink it first (DELETE /api/users/:id/identities)', code: 'ALREADY_LINKED' });
          const { email } = await readBody(req);
          if (email !== undefined && email !== null && !(typeof email === 'string' && /^[^\s@]{1,64}@[^\s@]{1,190}$/.test(email.trim()))) return json(res, 400, { error: 'email must be an e-mail address, or left out' });
          const code = newInviteCode(), now = Date.now();
          store.createInvite(u.id, inviteHash(code), now, INVITE_TTL_MS, me, typeof email === 'string' ? email.trim() : undefined);
          audit('invite_created', req, who, u.id);
          return json(res, 201, { url: `${oidc.cfg.publicUrl}/api/auth/oidc/start?invite=${code}`, expiresAt: now + INVITE_TTL_MS, emailRequired: typeof email === 'string', note: 'shown once: send it to the person privately; it works once, names the account before it links anything, and links the provider login that completes it to this account' });
        }
        if (ui[2] === 'invite' && req.method === 'DELETE') { // the link stops working; who may take it back is who may make it
          if ((u.id === store.ownerId || u.role === 'admin') && me !== store.ownerId) return json(res, 403, { error: 'only the owner can revoke an invite for the owner or an admin account', code: 'OWNER_ONLY' });
          const open = store.userInvite(u.id); store.deleteUserInvites(u.id);
          if (open) audit('invite_revoked', req, who, u.id);
          return json(res, 200, { removed: open ? 1 : 0 });
        }
        if (ui[2] === 'identities' && req.method === 'GET') return json(res, 200, { identities: store.userIdentities(u.id) });
        if (ui[2] === 'identities' && req.method === 'DELETE') {
          // An admin unlinks their own login or a member's; the owner's and other admins' only the owner (it also signs them out).
          if ((u.id === store.ownerId || u.role === 'admin') && u.id !== me && me !== store.ownerId) return json(res, 403, { error: 'only the owner can unlink the login of the owner or another admin', code: 'OWNER_ONLY' });
          const n = store.unbindIdentities(u.id);
          // The user's browser sessions end with it (a session opened by the unlinked login must not live on for 30 days); API tokens stay.
          const ended = n ? store.deleteUserSessions(u.id) : 0;
          if (n) audit('identity_unlinked', req, who, `${u.id} (${n} login(s), ${ended} session(s) ended)`);
          return json(res, 200, { removed: n });
        }
      }
      if (path === '/api/users' && req.method === 'POST') {
        const b = await readBody(req);
        if (typeof b.name !== 'string' || !b.name.trim() || b.name.trim().length > 60) return json(res, 400, { error: 'name must be 1 to 60 characters' });
        const role = (b.role ?? 'member') as UserRole;
        if (!USER_ROLES.includes(role)) return json(res, 400, { error: `role must be one of: ${USER_ROLES.join(', ')}` });
        const agents = b.agents === undefined ? [] : checkAgents(b.agents);
        if (typeof agents === 'string') return json(res, 400, { error: agents });
        const u = store.createUser({ name: b.name, role });
        store.setAgentGrants(u.id, agents);
        audit('user_created', req, who, `${u.id} (${role})`); // the id, not the name
        return json(res, 201, userView(u));
      }
      const us = path.match(/^\/api\/users\/([\w-]+)$/);
      if (us && req.method === 'PATCH') {
        const u = store.getUser(us[1]!); if (!u) return json(res, 404, { error: 'unknown user' });
        const b = await readBody(req);
        if (b.name !== undefined && (typeof b.name !== 'string' || !b.name.trim() || b.name.trim().length > 60)) return json(res, 400, { error: 'name must be 1 to 60 characters' });
        if (b.role !== undefined && !USER_ROLES.includes(b.role)) return json(res, 400, { error: `role must be one of: ${USER_ROLES.join(', ')}` });
        if (b.disabled !== undefined && typeof b.disabled !== 'boolean') return json(res, 400, { error: 'disabled must be true or false' });
        const agents = b.agents === undefined ? undefined : checkAgents(b.agents);
        if (typeof agents === 'string') return json(res, 400, { error: agents });
        // The owner always stays a working admin, and nobody locks themselves out: there is always someone who can undo a mistake.
        // Only the owner changes another admin's role: a demoted admin could otherwise be invited by any admin and taken over.
        if (u.role === 'admin' && b.role !== undefined && b.role !== u.role && u.id !== me && me !== store.ownerId) return json(res, 403, { error: 'only the owner can change an admin\'s role', code: 'OWNER_ONLY' });
        if ((u.id === store.ownerId || u.id === me) && ((b.role !== undefined && b.role !== 'admin') || b.disabled === true)) return json(res, 409, { error: u.id === store.ownerId ? 'the owner stays an admin and cannot be disabled' : 'you cannot demote or disable yourself' });
        if (b.name !== undefined || b.role !== undefined) store.updateUser(u.id, { name: b.name, role: b.role });
        if (b.disabled !== undefined) store.setUserDisabled(u.id, b.disabled);
        // An open invite was made for the account as it was: a new role or a disabled account voids it.
        if ((b.role !== undefined && b.role !== u.role) || b.disabled === true) store.deleteUserInvites(u.id);
        if (agents) store.setAgentGrants(u.id, agents);
        audit('user_changed', req, who, `${u.id}: ${['name', 'role', 'disabled', 'agents'].filter((k) => b[k] !== undefined).join(', ')}${b.role ? ` (${b.role})` : ''}${b.disabled !== undefined ? ` (${b.disabled ? 'disabled' : 'enabled'})` : ''}`);
        return json(res, 200, userView(store.getUser(u.id)!));
      }
      if (req.method === 'GET' && path === '/api/audit') {
        if (who.via === 'api-token') return json(res, 403, { error: 'an API token cannot read the audit log' });
        const num = (k: string) => Number(url.searchParams.get(k)) || undefined;
        const group = url.searchParams.get('group') ?? undefined;
        if (group && !AUDIT_GROUPS[group]) return json(res, 400, { error: `group must be one of: ${Object.keys(AUDIT_GROUPS).join(', ')}` });
        return json(res, 200, { entries: store.audit.list({ group, before: num('before'), limit: num('limit') }), total: store.audit.count(), retentionDays: auditRetentionDays() });
      }
      if (req.method === 'GET' && path === '/api/activity') {
        const q = url.searchParams, before = q.get('before'), agent = q.get('agent');
        if (before !== null && !/^\d+$/.test(before)) return json(res, 400, { error: 'before must be an entry id' });
        return json(res, 200, store.stats.activity({ ...(agent ? { agentId: agent } : {}), ...(before ? { before: Number(before) } : {}), limit: 50, owner: me }).filter((r) => r.agentId === null || canUse(r.agentId)));
      }
      // Home cards: one row per agent, running first, then by last activity. Numbers and titles only, no message text.
      if (req.method === 'GET' && path === '/api/overview') {
        const threads = store.listThreads(me), nums = store.stats.overview(Date.now(), me);
        const rows = cfg.agents.filter((a) => canUse(a.id)).map((a) => {
          const mine = threads.filter((t) => t.agentId === a.id), runningT = mine.find((t) => active.has(t.id));
          const lastT = [...mine].sort((x, y) => Math.max(y.lastAt, y.createdAt) - Math.max(x.lastAt, x.createdAt))[0];
          const n = nums.find((x) => x.agentId === a.id);
          return {
            agentId: a.id, state: runningT ? 'running' : n?.lastStatus && n.lastStatus !== 'ok' && n.lastStatus !== 'cancelled' ? 'failed' : 'idle',
            ...(runningT ? { runningThread: { id: runningT.id, title: runningT.title }, runningSince: runStartedAt.get(runningT.id) ?? Date.now() } : {}),
            ...(lastT ? { lastThread: { id: lastT.id, title: lastT.title }, lastAt: Math.max(lastT.lastAt, lastT.createdAt) } : {}),
            repliesToday: n?.repliesToday ?? 0, ...(n?.tokens ? { tokens: n.tokens, outputTokens: n.outputTokens, estimated: n.estimated } : {}),
          };
        });
        const rank = (r: { state: string }) => (r.state === 'running' ? 0 : 1);
        return json(res, 200, rows.sort((x, y) => rank(x) - rank(y) || ((y as { lastAt?: number }).lastAt ?? 0) - ((x as { lastAt?: number }).lastAt ?? 0)));
      }
      if (req.method === 'GET' && path === '/api/threads') return json(res, 200, store.listThreads(me).map((t) => ({ ...t, running: active.has(t.id) })));
      if (req.method === 'GET' && path === '/api/projects') return json(res, 200, store.listProjects(me));
      if (req.method === 'POST' && path === '/api/projects') {
        const { name } = await readBody(req);
        if (typeof name !== 'string' || !name.trim()) return json(res, 400, { error: 'name is required' });
        return json(res, 201, store.createProject(randomUUID(), name, me));
      }
      const pj = path.match(/^\/api\/projects\/([\w-]+)$/);
      if (pj) {
        if (!store.getProject(pj[1]!, me)) return json(res, 404, { error: 'unknown project' });
        if (req.method === 'PATCH') {
          const { name } = await readBody(req);
          if (typeof name !== 'string' || !name.trim()) return json(res, 400, { error: 'name is required' });
          store.renameProject(pj[1]!, name);
          return json(res, 200, store.getProject(pj[1]!));
        }
        if (req.method === 'DELETE') {
          store.deleteProject(pj[1]!);
          return json(res, 200, { ok: true });
        }
      }
      const tp = path.match(/^\/api\/threads\/([\w-]+)$/);
      if (tp && req.method === 'PATCH') {
        if (!store.getThread(tp[1]!, me)) return json(res, 404, { error: 'unknown thread' });
        const body = await readBody(req);
        const hasProject = 'projectId' in body, hasDismiss = 'autoDismissed' in body, hasTitle = 'title' in body;
        if (!hasProject && !hasDismiss && !hasTitle) return json(res, 400, { error: 'projectId, autoDismissed or title is required' });
        if (hasTitle && (typeof body.title !== 'string' || !body.title.trim() || body.title.length > 120)) return json(res, 400, { error: 'title must be 1 to 120 characters' });
        if (hasProject && body.projectId !== null && (typeof body.projectId !== 'string' || !store.getProject(body.projectId, me))) {
          return json(res, 400, { error: 'projectId must be an existing project id or null' });
        }
        if (hasDismiss && typeof body.autoDismissed !== 'boolean') return json(res, 400, { error: 'autoDismissed must be true or false' });
        if (body.via === 'organize') { if (hasProject && body.projectId) store.stats.recordOutcome('approved'); if (hasDismiss && body.autoDismissed === true) store.stats.recordOutcome('rejected'); }
        if (hasProject) store.setThreadProject(tp[1]!, body.projectId as string | null); // a move by hand also marks the chat as decided
        if (hasDismiss) store.setAutoDismissed(tp[1]!, body.autoDismissed as boolean);
        if (hasTitle) store.setThreadTitle(tp[1]!, (body.title as string).trim()); // a rename by hand: the auto-titler never overwrites it
        return json(res, 200, store.getThread(tp[1]!));
      }
      if (tp && req.method === 'DELETE') { // delete a chat and everything the hub stores for it; the agent's own session is not touched
        const id = tp[1]!;
        if (!store.getThread(id, me)) return json(res, 404, { error: 'unknown thread' });
        // A running reply or a read-back would write into a chat that is gone: the user stops it first. No await between this check and the delete.
        if (active.has(id)) return json(res, 409, { error: 'a reply is running in this chat; stop it first', code: 'RUN_ACTIVE' });
        if (syncing.has(id)) return json(res, 409, { error: 'this chat is being read back from its agent; try again in a moment', code: 'SYNC_ACTIVE' });
        store.deleteThread(id);
        audit('thread_deleted', req, who, `chat ${id}`); // the id only, never the title
        return json(res, 200, { ok: true });
      }
      // Per-chat options: of a chat, and (GET only) what a new chat with an agent could set.
      const co = path.match(/^\/api\/threads\/([\w-]+)\/options$/);
      if (co && (req.method === 'GET' || req.method === 'PUT')) {
        const th = store.getThread(co[1]!, me); if (!th) return json(res, 404, { error: 'unknown thread' });
        const a = cfg.agents.find((x) => x.id === th.agentId);
        if (req.method === 'PUT') {
          if (!canUse(th.agentId)) return notAllowed();
          if (!a || !connectors.has(a.id)) return json(res, 409, { error: 'the agent of this chat is not available', code: 'AGENT_UNAVAILABLE' });
          const r = await checkChatOptions(a, (await readBody(req))?.options);
          if (!r.ok) return json(res, r.code, { error: r.error });
          // Read after the check, which may have waited for the agent. From here to the write there is no await, so two quick changes from two
          // tabs cannot interleave and lose one: each merges into what the other wrote; on the same field the later one wins.
          const before = store.chatOptions(th.id);
          // Going back to the default is kept as null once a value was set: a connector that put the choice on the agent's own session can undo it.
          for (const [k, v] of Object.entries(r.options)) if (v !== null || k in before) before[k] = v;
          store.setChatOptions(th.id, before);
        }
        return json(res, 200, await chatOptionsView(a, store.chatOptions(th.id)));
      }
      const aco = path.match(/^\/api\/agents\/([\w-]+)\/chat-options$/);
      if (aco && req.method === 'GET') {
        const a = cfg.agents.find((x) => x.id === aco[1]); if (!a) return json(res, 404, { error: 'unknown agent' });
        if (!canUse(a.id)) return notAllowed();
        return json(res, 200, await chatOptionsView(a, {}));
      }
      // Read-through sync (0.7.6, docs/SYNC.md): messages typed or produced directly in an agent that keeps its own session.
      const sy = path.match(/^\/api\/threads\/([\w-]+)\/sync(?:\/(undo))?$/);
      if (sy && req.method === 'POST') {
        const id = sy[1]!, th = store.getThread(id, me);
        if (!th) return json(res, 404, { error: 'unknown thread' });
        if (!canUse(th.agentId)) return notAllowed();
        if (sy[2] === 'undo') {
          const { batch } = await readBody(req);
          if (!Number.isInteger(batch)) return json(res, 400, { error: 'batch is required' });
          const turns = store.batchTurns(id, batch);
          return store.undoSync(id, batch, turns.map(turnHash)) ? json(res, 200, { ok: true }) : json(res, 409, { error: 'nothing to undo' });
        }
        const c = connectors.get(th.agentId);
        if (!c?.transcript) return json(res, 200, { supported: false, status: 'in-sync', imported: 0 });
        closeOrphanRun(id);
        if (await runIsStale(id)) { dbg(`chat ${id}: sync found a stale run (the agent is idle): closing it`); await resetRun(id, 'reset'); }
        if (active.has(id) || syncing.has(id)) return json(res, 200, { supported: true, status: 'busy', imported: 0 });
        syncing.add(id);
        try {
          const t = await c.transcript(id);
          if (t.unavailable) return json(res, 200, { supported: true, status: 'unavailable', imported: 0, reason: t.unavailable });
          const r = reconcile(store.history(id), t, store.syncIgnored(id));
          let imported = 0, batch: number | undefined;
          if (r.status === 'missing' && r.missing.length) {
            const before = store.nextSeq(id) - 1;
            const out = store.importTurns(id, r.missing);
            imported = out.count; batch = out.batch;
            for (const e of store.events(id, before)) bus.emit(id, e); // an open chat shows them at once
          }
          return json(res, 200, { supported: true, status: imported ? 'imported' : r.status === 'missing' ? 'in-sync' : r.status, imported, batch, hubOnly: r.hubOnly, agentTurns: t.turns.length });
        } catch (err) { return json(res, 502, { error: String((err as Error).message ?? err) }); }
        finally { syncing.delete(id); }
      }
      // Sub-agent transcripts (card 35, docs/SUBAGENTS-RESEARCH.md approach A): read from the agent on demand, never stored. Read-only, so a
      // read-only API token may use them. A child is read only when it belongs to the thread: the connector lists it as one of the thread's
      // sub-agents, or (a connector without a list, OpenClaw) its id appears in a tool result stored for this thread.
      /** `text` names `id` as a whole token (not as part of a longer key). */
      const named = (text: string, id: string) => { for (let i = text.indexOf(id); i >= 0; i = text.indexOf(id, i + 1)) { if (!/[\w:.-]/.test(text[i - 1] ?? '') && !/[\w:.-]/.test(text[i + id.length] ?? '')) return true; } return false; };
      const sa = path.match(/^\/api\/threads\/([\w-]+)\/subagents(?:\/([^/]{1,400}))?$/);
      if (sa && req.method === 'GET') {
        const id = sa[1]!, th = store.getThread(id, me);
        if (!th) return json(res, 404, { error: 'unknown thread' });
        if (!canUse(th.agentId)) return notAllowed();
        const c = connectors.get(th.agentId);
        if (!c?.subagentTranscript) return json(res, 501, { error: 'this agent cannot show sub-agent transcripts', code: 'NOT_SUPPORTED' });
        let ref: string | undefined;
        try { ref = sa[2] === undefined ? undefined : decodeURIComponent(sa[2]); } catch { return json(res, 400, { error: 'bad sub-agent id' }); }
        try {
          if (ref === undefined) return json(res, 200, { listed: !!c.subagents, subagents: c.subagents ? await c.subagents(id, AbortSignal.timeout(20_000)) : [] });
          if (!ref.trim()) return json(res, 400, { error: 'bad sub-agent id' });
          const mine = c.subagents
            ? (await c.subagents(id, AbortSignal.timeout(20_000))).some((x) => x.id === ref)
            : ref.length >= 8 && store.events(id).some((e) => e.type === 'TOOL_CALL_RESULT' && typeof e.content === 'string' && named(e.content, ref!));
          if (!mine) return json(res, 404, { error: 'this chat has no such sub-agent (the agent may have deleted it)', code: 'UNKNOWN_SUBAGENT' });
          const t = await c.subagentTranscript(id, ref, AbortSignal.timeout(30_000));
          return json(res, 200, { id: ref, ...t });
        } catch (err) { // the agent's own error code (a gateway's NOT_FOUND, TIMEOUT, ...) goes along, so the page can say what failed
          const code = (err as { code?: unknown }).code, name = (err as Error).name;
          return json(res, 502, { error: String((err as Error).message ?? err).slice(0, 300), code: typeof code === 'string' && /^[A-Z_]{2,40}$/.test(code) ? code : name === 'TimeoutError' ? 'TIMEOUT' : 'AGENT_ERROR' });
        }
      }
      const asec = path.match(/^\/api\/agents\/([\w-]+)\/secrets(?:\/(\w+))?$/);
      if (asec) {
        const a = cfg.agents.find((x) => x.id === asec[1]); if (!a) return json(res, 404, { error: 'unknown agent' });
        const field = asec[2];
        if (!field && req.method === 'GET') { // names and masked hints only; a value never leaves the hub
          return json(res, 200, { fields: secretFieldsOf(a).map((f) => ({ field: f, ...secretState(a, f) })) });
        }
        if (field && secretFieldsOf(a).includes(field) && (req.method === 'PUT' || req.method === 'DELETE')) {
          if (req.method === 'PUT') {
            const { value } = await readBody(req);
            if (typeof value !== 'string' || !value || value.length > 4096) return json(res, 400, { error: 'value must be a non-empty string of at most 4096 characters' });
            secrets.set(`agent.${a.id}.${field}`, value);
            audit('secret_set', req, who, `${a.id} ${field}`);
          } else { secrets.delete(`agent.${a.id}.${field}`); audit('secret_cleared', req, who, `${a.id} ${field}`); }
          await bringUp(a); // the connector picks the new value up now (an agent in the error state may come up with it)
          return json(res, 200, { field, set: secrets.has(`agent.${a.id}.${field}`), hint: secrets.hint(`agent.${a.id}.${field}`) ?? null });
        }
        return json(res, 404, { error: 'not found' });
      }
      const aset = path.match(/^\/api\/agents\/([\w-]+)\/settings$/);
      if (aset && (req.method === 'GET' || req.method === 'PUT')) {
        const a = cfg.agents.find((x) => x.id === aset[1]); if (!a) return json(res, 404, { error: 'unknown agent' });
        const schema = schemaOf(a);
        if (!schema) return json(res, 200, { agentId: a.id, type: a.type, schema: false, fields: [], other: Object.keys(a.options ?? {}).sort() }); // the older plugin route: no schema, nothing to draw
        const view = () => ({ agentId: a.id, type: a.type, schema: true, fields: describeFields(schema, a.options ?? {}, readOverlay()[a.id] ?? {}, (f) => secretState(a, f)), other: otherOptions(schema, a.options ?? {}), ...(usesManagedRunner(a) ? { runner: 'managed' } : {}) });
        if (req.method === 'GET') return json(res, 200, view());
        const body = await readBody(req);
        const changes = body?.options;
        if (!changes || typeof changes !== 'object' || Array.isArray(changes) || !Object.keys(changes).length) return json(res, 400, { error: 'options must be an object with at least one field' });
        const next: Record<string, unknown> = {}, errors: Record<string, string> = {};
        for (const [name, v] of Object.entries(changes as Record<string, unknown>)) {
          const f = Object.hasOwn(schema.properties, name) ? schema.properties[name] : undefined; // own fields only: "constructor" is not a setting
          if (!f) { errors[name] = `"${name}" is not a setting of this connector`; continue; }
          const c = await checkValue(name, f, v);
          if (!c.ok) errors[name] = c.error; else next[name] = c.value;
        }
        if (Object.keys(errors).length) return json(res, 400, { error: Object.values(errors)[0], errors });
        const all = readOverlay(), before = { ...(all[a.id] ?? {}) }, mine = { ...before };
        for (const [k, v] of Object.entries(next)) { if (v === null) delete mine[k]; else mine[k] = v; }
        const effective = { ...(a.options ?? {}), ...mine };
        const missing = missingRequired(schema, effective, (f) => secretState(a, f).set);
        if (missing.length) return json(res, 400, { error: `${missing.join(', ')} ${missing.length > 1 ? 'are' : 'is'} required`, errors: Object.fromEntries(missing.map((m) => [m, 'required'])) });
        all[a.id] = mine; writeOverlay(all);
        if (isEnabled(a)) { // the connector is rebuilt with the new options now
          let c: Connector | undefined, err = '';
          try { c = await build(a); } catch (e) { err = redact(String((e as Error).message ?? e)); }
          if (c) install(a, c);
          else if (connectors.has(a.id)) { all[a.id] = before; writeOverlay(all); return json(res, 400, { error: err }); } // a working agent keeps its connector and options
          else status.set(a.id, { state: 'error', error: err.slice(0, 300) }); // a broken one stays broken, with the new reason
        }
        audit('agent_settings_changed', req, who, `${a.id}: ${Object.keys(next).join(', ')}`); // names only: a value may be an address with credentials
        return json(res, 200, view());
      }
      if (req.method === 'GET' && path === '/api/agent-mode') return json(res, 200, { mode: managed ? 'managed' : 'declared' });
      if (req.method === 'POST' && path === '/api/agents') { // managed mode: add an agent; its settings are filled in afterwards with the settings form
        if (!managed) return json(res, 409, { error: 'the agents are declared in the config file', code: 'AGENTS_DECLARED' });
        const b = await readBody(req);
        const id = typeof b?.id === 'string' ? b.id.trim() : '', type = typeof b?.type === 'string' ? b.type : '', name = typeof b?.name === 'string' ? b.name.trim().slice(0, 60) : '';
        if (!/^[A-Za-z0-9][\w-]{0,39}$/.test(id)) return json(res, 400, { error: 'id: letters, digits, - and _, at most 40, starting with a letter or digit' });
        if (cfg.agents.some((a) => a.id === id)) return json(res, 409, { error: `an agent with id ${id} exists` });
        if (store.listThreads().some((t) => t.agentId === id)) return json(res, 409, { error: `id ${id} still has chats of a removed agent; pick another id` });
        if (!Object.hasOwn(loaders, type)) return json(res, 400, { error: `unknown connector type "${type}"` });
        if (b.history !== undefined && b.history !== 'full' && b.history !== 'none') return json(res, 400, { error: 'history must be full or none' });
        if (b.color !== undefined) { const c = typeof b.color === 'string' ? checkColor(b.color) : { error: 'color must be a string' }; if ('error' in c) return json(res, 400, { error: c.error }); }
        const a: AgentConfig = { id, type, options: {}, ...(name ? { name } : {}), ...(b.history ? { history: b.history } : {}), ...(b.color ? { color: b.color } : {}) };
        store.putAgent(a); cfg.agents.push(a);
        const st = await bringUp(a); // usually 'error' until the required settings are filled in: the card says which
        audit('agent_added', req, who, `${a.id} (${a.type})`);
        return json(res, 201, { ...agentView(a), state: st.state });
      }
      const adel = path.match(/^\/api\/agents\/([\w-]+)$/);
      if (adel && req.method === 'DELETE') { // managed mode: remove an agent; its chats stay, read-only
        if (!managed) return json(res, 409, { error: 'the agents are declared in the config file', code: 'AGENTS_DECLARED' });
        const i = cfg.agents.findIndex((x) => x.id === adel[1]); if (i < 0) return json(res, 404, { error: 'unknown agent' });
        const a = cfg.agents[i]!;
        cfg.agents.splice(i, 1); store.deleteAgent(a.id); store.dropAgentGrants(a.id); // first, before any await: a heartbeat or build in flight then sees it is gone
        const held = [...active.keys()].filter((tid) => store.getThread(tid)?.agentId === a.id);
        for (const tid of held) holdQueue.add(tid); // the stopped run must not hand its chat's queue to the agent being removed
        try {
          for (const tid of held) { await stopRun(tid); await resetRun(tid, 'agent removed'); }
          connectors.get(a.id)?.close?.(); connectors.delete(a.id); status.delete(a.id);
        } finally { for (const tid of held) holdQueue.delete(tid); }
        await dropManagedRunner(a, true); // its runner and its workspace volume
        secrets.delete(`agent.${a.id}.runnerToken`);
        for (const f of new Set([...secretFieldsOf(a), ...AGENT_SECRET_FIELDS])) secrets.delete(`agent.${a.id}.${f}`);
        const ov = readOverlay(); delete ov[a.id]; writeOverlay(ov);
        const en = readEnabled(); delete en[a.id]; writeEnabled(en);
        const pr = readPrefs(); if (pr[a.id]) { delete pr[a.id]; store.setSetting('agentPrefs', Object.keys(pr).length ? JSON.stringify(pr) : null); }
        audit('agent_removed', req, who, a.id);
        return json(res, 200, { ok: true });
      }
      const aen = path.match(/^\/api\/agents\/([\w-]+)\/enabled$/);
      if (aen && (req.method === 'PUT' || req.method === 'DELETE')) { // switch an agent on or off; DELETE goes back to the config's value
        const a = cfg.agents.find((x) => x.id === aen[1]); if (!a) return json(res, 404, { error: 'unknown agent' });
        const all = readEnabled();
        if (req.method === 'PUT') {
          const { enabled } = await readBody(req);
          if (typeof enabled !== 'boolean') return json(res, 400, { error: 'enabled must be true or false' });
          all[a.id] = enabled;
        } else delete all[a.id];
        const wasOn = connectors.has(a.id);
        writeEnabled(all);
        const held = wasOn && !isEnabled(a) ? [...active.keys()].filter((tid) => store.getThread(tid)?.agentId === a.id) : [];
        for (const tid of held) holdQueue.add(tid); // the stopped run must not hand its chat's queue to the agent being switched off
        let st: AgentStatus;
        try {
          for (const tid of held) { await stopRun(tid); await resetRun(tid, 'agent switched off'); }
          st = await bringUp(a); // switched on: its queues start (queueAgentBack)
        } finally { for (const tid of held) holdQueue.delete(tid); }
        audit('agent_enabled_changed', req, who, `${a.id}: ${req.method === 'DELETE' ? 'config' : isEnabled(a) ? 'on' : 'off'} (${st.state})`);
        return json(res, 200, { id: a.id, ...lifecycleView(a.id) });
      }
      const ap = path.match(/^\/api\/agents\/([\w-]+)\/prefs$/);
      if (ap && req.method === 'PUT') {
        const a = cfg.agents.find((x) => x.id === ap[1]); if (!a) return json(res, 404, { error: 'unknown agent' });
        const body = await readBody(req); const all = readPrefs(), p: AgentPrefs = { ...(all[a.id] ?? {}) };
        if ('color' in body) { if (body.color === null) delete p.color; else { const c = checkColor(body.color); if ('error' in c) return json(res, 400, { error: c.error }); p.color = c.hex; } }
        if ('name' in body) { if (body.name === null) delete p.name; else if (typeof body.name !== 'string' || !body.name.trim() || body.name.trim().length > 40) return json(res, 400, { error: 'name must be 1 to 40 characters' }); else p.name = body.name.trim(); }
        if (Object.keys(p).length) all[a.id] = p; else delete all[a.id];
        store.setSetting('agentPrefs', Object.keys(all).length ? JSON.stringify(all) : null);
        audit('agent_prefs_changed', req, who, `${a.id}: ${Object.keys(body).filter((k) => k === 'color' || k === 'name').join(', ')}`);
        return json(res, 200, agentView(a));
      }
      if (path === '/api/update' && req.method === 'GET') return json(res, 200, upd.view());
      if (path === '/api/update' && req.method === 'PUT') {
        const { enabled } = await readBody(req);
        if (typeof enabled !== 'boolean') return json(res, 400, { error: 'enabled must be true or false' });
        if (upd.locked) return json(res, 409, { error: 'the update check is switched off by the environment or the config' });
        upd.setEnabled(enabled); audit('update_check_changed', req, who, enabled ? 'on' : 'off'); if (enabled) void upd.check();
        return json(res, 200, upd.view());
      }
      // Generation stats (numbers only; see docs/STATS.md).
      const ts = path.match(/^\/api\/threads\/([\w-]+)\/stats$/);
      if (ts && req.method === 'GET') {
        if (!store.getThread(ts[1]!, me)) return json(res, 404, { error: 'unknown thread' });
        return json(res, 200, { runs: store.stats.runsForThread(ts[1]!), totals: store.stats.threadTotals(ts[1]!) });
      }
      if (path === '/api/stats' && req.method === 'GET') {
        const r = /^(\d{1,3})d$/.exec(url.searchParams.get('range') ?? '7d');
        if (!r || Number(r[1]) < 1 || Number(r[1]) > 365) return json(res, 400, { error: 'range must look like 7d (1d to 365d)' });
        return json(res, 200, { ...store.stats.summary(Number(r[1])), retentionDays: retentionDays(), dailyTokenCap: dailyCap(), capReached: capReached() });
      }
      if (path === '/api/stats' && req.method === 'DELETE') { const removed = store.stats.clear(); audit('stats_cleared', req, who, `${removed} rows`); return json(res, 200, { removed }); }
      if (path === '/api/stats/settings' && req.method === 'PUT') {
        const { retentionDays: d } = await readBody(req);
        if (!Number.isInteger(d) || d < 1 || d > 3650) return json(res, 400, { error: 'retentionDays must be a whole number from 1 to 3650' });
        store.setSetting('statsRetentionDays', String(d)); pruneStats(); audit('stats_retention_changed', req, who, `${d} days`);
        return json(res, 200, { retentionDays: retentionDays() });
      }
      if (req.method === 'GET' && path === '/api/auto/moves') {
        const num = (k: string) => Number(url.searchParams.get(k)) || undefined;
        return json(res, 200, { moves: store.listAutoMoves(num('limit') ?? 30, num('after') ?? 0, me) });
      }
      if (req.method === 'GET' && path === '/api/auto/titles') {
        const num = (k: string) => Number(url.searchParams.get(k)) || undefined;
        return json(res, 200, { titles: store.listTitleChanges(num('limit') ?? 30, num('after') ?? 0, me) });
      }
      const ut = path.match(/^\/api\/auto\/titles\/(\d+)\/undo$/);
      if (ut && req.method === 'POST') {
        const r = store.undoTitleChange(Number(ut[1]), me);
        return r.ok ? json(res, 200, { change: r.change, thread: store.getThread(r.change.threadId, me) }) : json(res, r.status, { error: r.error });
      }
      if (req.method === 'POST' && path === '/api/manage/suggest-title') {
        if (!manager) return json(res, 503, { error: 'the Wrangler is not configured' });
        const { threadId } = await readBody(req);
        const th = typeof threadId === 'string' ? store.getThread(threadId, me) : undefined;
        if (!th) return json(res, 404, { error: 'unknown thread' });
        try {
          const r = await manager.suggestTitle({ title: th.title, turns: store.history(th.id).slice(0, 4) }, { threadId: th.id }); // a suggestion only: the user applies it
          return json(res, 200, { title: r.title });
        } catch (err) { return json(res, 502, { error: redact(String((err as Error).message)) }); }
      }
      const um = path.match(/^\/api\/auto\/moves\/(\d+)\/undo$/);
      if (um && req.method === 'POST') {
        const r = store.undoAutoMove(Number(um[1]), me);
        return r.ok ? json(res, 200, { move: r.move, thread: store.getThread(r.move.threadId, me) }) : json(res, r.status, { error: r.error });
      }
      if (path === '/api/settings' && req.method === 'GET') return json(res, 200, { manager: managerView() });
      if (path === '/api/settings' && req.method === 'PUT') {
        const body = await readBody(req);
        const prev = savedManager();
        const kept = { autoOrganize: prev?.autoOrganize, autoTitle: prev?.autoTitle, autoThreshold: prev?.autoThreshold }; // the preferences survive a Settings save or reset
        if ('auto' in body && !('manager' in body)) { // the preferences on their own (the Organize view): the connection settings are not touched
          const p = body.auto && typeof body.auto === 'object' ? checkAutoPrefs(body.auto as Record<string, unknown>) : 'auto preferences are required';
          if (typeof p === 'string') return json(res, 400, { error: p });
          store.setSetting('manager', JSON.stringify({ ...(prev ?? {}), ...p }));
          audit('settings_changed', req, who, 'Wrangler automatic housekeeping preferences');
        } else if (body.manager === null) { secrets.delete('manager.apiKey'); audit('secret_cleared', req, who, 'Wrangler apiKey'); audit('settings_changed', req, who, 'Wrangler connection reset'); store.setSetting('manager', Object.values(kept).some((v) => v !== undefined) ? JSON.stringify(kept) : null); } // back to the config file's connection values
        else {
          const m = checkManagerInput(body.manager);
          if (typeof m === 'string') return json(res, 400, { error: m });
          if (m.baseUrl) { try { await assertUrlAllowed(m.baseUrl, { passUnresolved: true }); } catch (e) { return json(res, 400, { error: (e as Error).message }); } }
          const k = (body.manager as Record<string, unknown>).apiKey; // a key typed in the form: stored encrypted; absent = unchanged, null = remove
          // A stored key belongs to the server it was entered for: it never follows the address to another one.
          const was = effectiveManager()?.baseUrl;
          if (k !== null && !(typeof k === 'string' && k.trim()) && secrets.has('manager.apiKey') && m.baseUrl && was && !sameOrigin(was, m.baseUrl)) return json(res, 400, { error: 'the address changed: enter the key for the new server again, or remove the stored key' });
          if (typeof k === 'string' && k.trim()) { if (k.length > 4096) return json(res, 400, { error: 'the key is too long' }); secrets.set('manager.apiKey', k.trim()); audit('secret_set', req, who, 'Wrangler apiKey'); }
          else if (k === null) { secrets.delete('manager.apiKey'); audit('secret_cleared', req, who, 'Wrangler apiKey'); }
          store.setSetting('manager', JSON.stringify({ ...kept, ...m }));
          audit('settings_changed', req, who, 'Wrangler connection');
        }
        rebuildManager();
        auto.sync(); // switching it off stops the worker and drops a call in flight
        return json(res, 200, { manager: managerView() });
      }
      if (req.method === 'POST' && path === '/api/manage/test') {
        const body = await readBody(req);
        let m = manager;
        if (body.manager !== undefined) { // test the form as typed, before it is saved
          const c = checkManagerInput({ ...body.manager, enabled: true });
          if (typeof c === 'string') return json(res, 400, { error: c });
          const saved = effectiveManager()?.baseUrl;
          const typed = typeof body.manager.apiKey === 'string' && body.manager.apiKey.trim() ? body.manager.apiKey.trim() : saved && sameOrigin(saved, c.baseUrl!) ? secrets.tryGet('manager.apiKey') : undefined; // the stored key only for the server it was saved for
          m = makeManager({ ...c, baseUrl: c.baseUrl!, model: c.model!, enabled: true, timeoutMs: 15_000, ...(typed ? { apiKey: typed } : {}) });
        }
        if (!m) return json(res, 503, { error: 'the Wrangler is not configured' });
        const t0 = Date.now();
        try {
          const r = await m.ping();
          return json(res, 200, { ok: true, ms: Date.now() - t0, model: r.model, ...(r.emptyReply ? { note: 'The model answered with reasoning only, which is fine for a connection test.' } : {}) });
        } catch (err) {
          return json(res, 200, { ok: false, ms: Date.now() - t0, error: redact(String((err as Error).message ?? err)).slice(0, 200) });
        }
      }
      // Project proposals (0.7.3): the manager groups unsorted chats into new projects; nothing is created until the user accepts.
      if (path === '/api/manage/proposals' && req.method === 'GET') return json(res, 200, { proposals: store.listProposals(MIN_PROPOSAL_MEMBERS, me) });
      if (path === '/api/manage/proposals' && req.method === 'POST') {
        if (!manager) return json(res, 503, { error: 'the Wrangler is not configured' });
        if (proposing || jobs.running() || auto.busy) return json(res, 409, { error: 'the Wrangler is busy, try again in a moment' });
        const cand = store.proposalCandidates(40, me);
        if (cand.length < MIN_PROPOSAL_MEMBERS) return json(res, 200, { proposals: store.listProposals(MIN_PROPOSAL_MEMBERS, me), note: `Only ${cand.length} chat${cand.length === 1 ? ' has' : 's have'} no project: at least ${MIN_PROPOSAL_MEMBERS} are needed.` });
        proposing = true;
        try {
          const found = await manager.proposeProjects({
            chats: cand.map((c) => ({ id: c.id, title: c.title, turns: store.history(c.id).slice(0, 2) })),
            existing: store.listProjects(me).map((p) => p.name),
            dismissed: store.dismissedProposalNames(me),
          });
          const thr = autoSettings().threshold; // members below the confidence threshold are left out, so a thin cluster is not offered
          const kept = found
            .map((p) => ({ name: p.name, description: p.description, members: p.members.filter((m) => m.confidence >= thr).map((m) => ({ threadId: m.id, confidence: m.confidence })) }))
            .filter((p) => p.members.length >= MIN_PROPOSAL_MEMBERS);
          return json(res, 200, { proposals: store.storeProposals(kept, me) });
        } catch (err) { return json(res, 502, { error: String((err as Error).message) }); }
        finally { proposing = false; }
      }
      const pp = path.match(/^\/api\/manage\/proposals\/([\w-]+)\/(accept|dismiss|undo)$/);
      if (pp && req.method === 'POST') {
        if (pp[2] === 'dismiss') return store.dismissProposal(pp[1]!, me) ? json(res, 200, { ok: true }) : json(res, 404, { error: 'unknown or already decided proposal' });
        if (pp[2] === 'undo') { const r = store.undoProposal(pp[1]!, me); return r.ok ? json(res, 200, { ok: true }) : json(res, r.status, { error: r.error }); }
        const body = await readBody(req);
        if (body.name !== undefined && (typeof body.name !== 'string' || !body.name.trim() || body.name.length > 60)) return json(res, 400, { error: 'name must be 1 to 60 characters' });
        const r = store.acceptProposal(pp[1]!, body.name, MIN_PROPOSAL_MEMBERS, me);
        return r ? json(res, 200, { project: r.project, moves: r.moves }) : json(res, 409, { error: 'this proposal is gone or fewer than three of its chats are still unsorted' });
      }
      const jb = path.match(/^\/api\/manage\/jobs(?:\/([\w-]+)(?:\/(cancel|retry))?)?$/);
      if (jb) {
        if (!manager) return json(res, 503, { error: 'the Wrangler is not configured' });
        if (!jb[1] && req.method === 'POST') {
          const { type } = await readBody(req);
          if (type !== 'organize') return json(res, 400, { error: 'unknown job type' });
          const live = jobs.running();
          if (live) return json(res, 409, { error: 'a job is already running', ...(jobs.get(live.id, me) ? { job: live } : {}) }); // one job at a time across users; another user's job is not shown
          if (auto.busy) return json(res, 409, { error: 'automatic sorting is working right now, try again in a moment' });
          if (!store.listProjects(me).length) return json(res, 400, { error: 'create a project first: there is nothing to sort chats into' });
          return json(res, 202, { job: jobs.startOrganize(store, manager, effectiveManager()?.ratePerMin, me) });
        }
        const job = jb[1] ? jobs.get(jb[1], me) : undefined;
        if (!job) return json(res, 404, { error: 'unknown job' });
        if (jb[2] === 'cancel' && req.method === 'POST') return json(res, 202, { job: jobs.cancel(job.id) });
        if (jb[2] === 'retry' && req.method === 'POST') {
          if (jobs.running() || auto.busy) return json(res, 409, { error: 'the Wrangler is busy, try again in a moment' });
          const j = jobs.retryFailed(job.id, store, manager, effectiveManager()?.ratePerMin);
          return j ? json(res, 202, { job: j }) : json(res, 409, { error: 'nothing failed to retry' });
        }
        if (!jb[2] && req.method === 'GET') return json(res, 200, { job });
      }
      if (req.method === 'POST' && path === '/api/manage/suggest-project') {
        if (!manager) return json(res, 503, { error: 'the Wrangler is not configured' });
        const { threadId } = await readBody(req);
        const th = typeof threadId === 'string' ? store.getThread(threadId, me) : undefined;
        if (!th) return json(res, 404, { error: 'unknown thread' });
        const projects = store.listProjects(me).map((p) => ({ id: p.id, name: p.name }));
        if (!projects.length) return json(res, 200, { project: null, confidence: 0, reason: 'there are no projects yet' });
        try {
          const s = await manager.suggestProject({ title: th.title, turns: store.history(th.id).slice(0, 4), projects }, { threadId: th.id });
          return json(res, 200, { project: projects.find((p) => p.id === s.projectId) ?? null, confidence: s.confidence, reason: s.reason });
        } catch (err) { return json(res, 502, { error: String((err as Error).message) }); }
      }
      if (req.method === 'GET' && path === '/api/search') {
        if (!store.searchEnabled) return json(res, 501, { error: 'search is not available: this SQLite build has no FTS5' });
        const q = url.searchParams.get('q') ?? '';
        if (!q.trim()) return json(res, 400, { error: 'q is required' });
        const num = (k: string) => Number(url.searchParams.get(k)) || undefined;
        const hits = store.search(q, {
          agent: url.searchParams.get('agent') || undefined,
          project: url.searchParams.get('project') || undefined,
          after: num('after'),
          limit: num('limit'),
          owner: me,
        });
        return json(res, 200, { q, hits });
      }
      if (req.method === 'GET' && path === '/api/connector-types') return json(res, 200, {
        apiVersion: CONNECTOR_API_VERSION,
        types: [
          ...Object.keys(BUILTIN_CAPABILITIES).map((id) => ({ id, name: CONNECTOR_INFO[id]?.label ?? id, builtin: true, setup: !!builtinSetup(id), capabilities: BUILTIN_CAPABILITIES[id], ...(BUILTIN_SCHEMAS[id] ? { config: BUILTIN_SCHEMAS[id] } : {}), ...(BUILTIN_CHAT_SCHEMAS[id] ? { chatConfig: BUILTIN_CHAT_SCHEMAS[id] } : {}) })),
          ...Object.values(loadedManifests).map((m) => ({ id: m.id, name: m.name, version: m.version, builtin: false, ...(pluginSetup(pluginDirs[m.id]!) ? { setup: true } : {}), capabilities: m.capabilities, ...(m.config ? { config: m.config } : {}), ...(m.chatConfig ? { chatConfig: m.chatConfig } : {}) })),
        ],
        failures: connectorFailures.map((f) => ({ id: f.id, dir: f.dir.split(/[\\/]/).slice(-1)[0], error: f.error })), // the folder name, not the path
      });
      const how = path.match(/^\/api\/connector-types\/([\w-]+)\/setup$/); // "How to set this up" (src/connectors/setup.ts)
      if (req.method === 'GET' && how) {
        const id = how[1]!, m = Object.hasOwn(loadedManifests, id) ? loadedManifests[id] : undefined, text = m ? pluginSetup(pluginDirs[id]!) : builtinSetup(id);
        if (!text) return json(res, 404, { error: 'this connector has no setup help' });
        return json(res, 200, { id, name: m?.name ?? CONNECTOR_INFO[id]?.label ?? id, markdown: withHubNotes(text, m ? m.config : BUILTIN_SCHEMAS[id]) });
      }
      if (req.method === 'GET' && path === '/api/runners') { // the managed runners and their state, from the runner manager (Settings shows them on the agent cards)
        if (!runnerMgr) return json(res, 200, { managed: false, runners: [] });
        try { return json(res, 200, { managed: true, runners: (await runnerMgr.list()).map((r) => ({ agentId: r.agentId, preset: r.preset, image: r.image, state: r.state })) }); }
        catch (e) { return json(res, 200, { managed: true, runners: [], error: redact(String((e as Error).message)).slice(0, 200) }); }
      }
      if (req.method === 'GET' && path === '/api/connectors') return json(res, 200, cfg.agents.map((a) => ({ ...describeAgent(agentOptions(a), loadedManifests), ...lifecycleView(a.id) }))); // the options in force: the config file's, the page's edits over them, a stored credential counted as set (describeAgent only ever reports that, never the value)
      const chk = path.match(/^\/api\/connectors\/([\w-]+)\/check$/);
      if (req.method === 'GET' && chk) {
        const agent = cfg.agents.find((a) => a.id === chk[1]);
        if (!agent) return json(res, 404, { error: 'unknown agent' });
        if (!canUse(agent.id)) return notAllowed();
        const eff = agentOptions(agent), runner = usesManagedRunner(agent) ? managedUrls.get(agent.id) : undefined; // the options in force: an agent added on the page has none in the config file
        const result = await checkAgent(runner ? { ...eff, options: { ...eff.options, runnerUrl: runner } } : eff);
        const was = reachSeen.get(agent.id), now = !!(result as { ok?: boolean }).ok; reachSeen.set(agent.id, now);
        if (was !== undefined && was !== now) { try { store.stats.recordActivity(now ? 'agent_recovered' : 'agent_unreachable', agent.id, null, now ? '' : String((result as { error?: string }).error ?? '').replace(/https?:\/\/\S+/g, 'url').slice(0, 80)); } catch { /* bookkeeping only */ } }
        return json(res, 200, result);
      }

      if (req.method === 'POST' && path === '/api/runs') {
        const { agentId, threadId: given, message, projectId, chatOptions } = await readBody(req);
        if (typeof agentId === 'string' && cfg.agents.some((a) => a.id === agentId) && !canUse(agentId)) return notAllowed();
        if (typeof agentId === 'string' && !cfg.agents.some((a) => a.id === agentId) && typeof given === 'string' && store.getThread(given, me)?.agentId === agentId) {
          return json(res, 409, { error: 'the agent of this chat was removed', code: 'AGENT_UNAVAILABLE' });
        }
        if (typeof agentId === 'string' && !connectors.has(agentId) && cfg.agents.some((a) => a.id === agentId)) { // a known agent that is off or broken
          const st = status.get(agentId), name = cfg.agents.find((a) => a.id === agentId)!.name ?? agentId;
          return json(res, 409, { error: st?.state === 'error' ? `${name} is not available: ${st.error}` : `${name} is switched off`, code: 'AGENT_UNAVAILABLE' });
        }
        if (!connectors.has(agentId) || typeof message !== 'string' || !message.trim()) {
          return json(res, 400, { error: 'agentId and message are required' });
        }
        let threadId: string = given;
        if (threadId && chatOptions !== undefined) return json(res, 400, { error: 'chatOptions is for a new chat; change an existing one with PUT /api/threads/:id/options' });
        if (threadId) {
          const t = store.getThread(threadId, me);
          if (!t || t.agentId !== agentId) return json(res, 404, { error: 'unknown thread' });
          closeOrphanRun(threadId);
          if (active.has(threadId) && await runIsStale(threadId)) { dbg(`chat ${threadId}: send found a stale run (the agent is idle): closing it`); await resetRun(threadId, 'reset'); }
          // From here to the reply nothing awaits: a reply that is running, or messages already waiting, put this one at the end of the queue.
          if (active.has(threadId) || draining.has(threadId) || store.queue(threadId).length) {
            const q = store.enqueue(threadId, randomUUID(), message, Date.now());
            emit({ type: 'MESSAGE_QUEUED', message: q, seq: store.nextSeq(threadId), threadId, runId: queueRunId(threadId), ts: Date.now() });
            dbg(`chat ${threadId}: a reply is running: message ${q.id} queued`);
            drainQueue(threadId); // nothing running (the queue was left after a restart, or the agent was off): start it now
            return json(res, 202, { threadId, queued: q });
          }
        } else {
          if (projectId != null && (typeof projectId !== 'string' || !store.getProject(projectId, me))) {
            return json(res, 400, { error: 'unknown project' });
          }
          const first = chatOptions === undefined ? undefined : await checkChatOptions(cfg.agents.find((a) => a.id === agentId)!, chatOptions);
          if (first && !first.ok) return json(res, first.code, { error: first.error });
          if (!connectors.has(agentId)) return json(res, 409, { error: 'the agent was switched off', code: 'AGENT_UNAVAILABLE' }); // while its choices were read
          threadId = randomUUID();
          store.createThread(threadId, agentId, message, projectId ?? null, me);
          if (first) store.setChatOptions(threadId, Object.fromEntries(Object.entries(first.options).filter(([, v]) => v !== null)));
          try { store.stats.recordActivity('chat_created', agentId, threadId); } catch { /* bookkeeping only */ }
        }
        const runId = startRun(threadId, agentId, message);
        return json(res, 202, { threadId, runId });
      }

      // Resume a paused queue, or Send now: stop the running reply and send a queued message at once (the next one, or `id`).
      const qa = path.match(/^\/api\/threads\/([\w-]+)\/queue\/(resume|send-now)$/);
      if (qa && req.method === 'POST') {
        const threadId = qa[1]!, t = store.getThread(threadId, me);
        if (!t) return json(res, 404, { error: 'unknown thread' });
        if (!canUse(t.agentId)) return notAllowed();
        if (qa[2] === 'resume') {
          if (store.resumeQueue(threadId)) queueChanged(threadId);
          drainQueue(threadId);
          return json(res, 200, { queue: store.queue(threadId) });
        }
        const { id } = await readBody(req);
        if (id !== undefined && typeof id !== 'string') return json(res, 400, { error: 'id must be a string' });
        if (!connectors.has(t.agentId)) return json(res, 409, { error: 'the agent is off' });
        holdQueue.add(threadId); // the run being stopped must not hand the chat to the next queued message first
        let runId: string;
        try {
          if (active.has(threadId)) {
            await stopRun(threadId);
            for (let i = 0; i < 100 && active.has(threadId); i++) await new Promise((r) => setTimeout(r, 100));
            if (active.has(threadId)) return json(res, 409, { error: 'the run did not stop in time' });
            for (let i = 0; i < 10 && (await agentState(threadId)) === 'working'; i++) await new Promise((r) => setTimeout(r, 500)); // give the agent a moment to let go
          }
          const next = id ? store.queue(threadId).find((q) => q.id === id) : store.queue(threadId)[0];
          if (!next || !store.unqueue(threadId, next.id)) return json(res, 404, { error: 'that message is no longer queued (it may have been sent)' });
          dbg(`chat ${threadId}: send now: queued message ${next.id}`);
          queueChanged(threadId);
          runId = startRun(threadId, t.agentId, next.text);
        } finally { holdQueue.delete(threadId); drainQueue(threadId); }
        return json(res, 202, { threadId, runId });
      }

      // The chat's message queue: read it, change a queued message, or take one out before it is sent.
      const qm = path.match(/^\/api\/threads\/([\w-]+)\/queue(?:\/([\w-]+))?$/);
      if (qm) {
        const threadId = qm[1]!, qid = qm[2], t = store.getThread(threadId, me);
        if (!t) return json(res, 404, { error: 'unknown thread' });
        if (!qid && req.method === 'GET') { const paused = store.queuePaused(threadId); return json(res, 200, { queue: store.queue(threadId), ...(paused ? { paused } : {}) }); }
        if (qid && (req.method === 'PATCH' || req.method === 'DELETE')) {
          if (!canUse(t.agentId)) return notAllowed();
          if (req.method === 'PATCH') {
            const { text } = await readBody(req);
            if (typeof text !== 'string' || !text.trim()) return json(res, 400, { error: 'text is required' });
            if (!store.editQueued(threadId, qid, text)) return json(res, 404, { error: 'that message is no longer queued (it may have been sent)' });
          } else if (!store.unqueue(threadId, qid)) return json(res, 404, { error: 'that message is no longer queued (it may have been sent)' });
          queueChanged(threadId);
          return json(res, 200, { queue: store.queue(threadId) });
        }
        return json(res, 405, { error: 'method not allowed' });
      }

      const m = path.match(/^\/api\/threads\/([\w-]+)\/(events|cancel|nudge|reset|state)$/);
      if (m) {
        const threadId = m[1]!;
        if (!store.getThread(threadId, me)) return json(res, 404, { error: 'unknown thread' });
        if (m[2] === 'cancel' && req.method === 'POST') {
          if (store.pauseQueue(threadId, 'stopped', Date.now())) queueChanged(threadId); // Stop just stops: queued messages wait for Resume
          await stopRun(threadId);
          closeOrphanRun(threadId, 'cancelled'); // a Stop on a chat the log shows as running, with nothing running, also closes it
          return json(res, 202, { ok: true });
        }
        if (m[2] === 'reset' && req.method === 'POST') { // hub side only: the agent is not told to stop
          const closed = await resetRun(threadId, 'reset');
          audit('run_reset', req, who, `chat ${threadId}`);
          return json(res, 200, { ok: true, closed });
        }
        if (m[2] === 'state' && req.method === 'GET') { // re-derived from the agent every time the page asks (opening a chat, after a sync)
          let staleClosed = false;
          const orphan = closeOrphanRun(threadId);
          const agent = await agentState(threadId);
          if (await runIsStale(threadId)) { dbg(`chat ${threadId}: the hub has a run open but the agent is idle: closing it`); staleClosed = await resetRun(threadId, 'reset'); }
          return json(res, 200, { hubRun: active.has(threadId), agent, closed: orphan || staleClosed });
        }
        if (m[2] === 'nudge' && req.method === 'POST') {
          if (!active.has(threadId)) return json(res, 409, { error: 'nothing is running on this thread' });
          const agentId = store.getThread(threadId)!.agentId;
          if (!canUse(agentId)) return notAllowed();
          const c = connectors.get(agentId);
          if (!c) return json(res, 409, { error: 'the agent of this chat is switched off', code: 'AGENT_UNAVAILABLE' });
          if (c.nudge) {
            try {
              await c.nudge(threadId);
            } catch (err) {
              return json(res, 502, { error: `nudge failed: ${String((err as Error).message ?? err)}` });
            }
            emit({ type: 'ACTIVITY', activity: 'Nudged', seq: store.nextSeq(threadId), threadId, runId: activeRun.get(threadId)!, ts: Date.now() });
            return json(res, 202, { ok: true, mode: 'native' });
          }
          // No native nudge: end this run and ask the agent to carry on in a new one. Queued messages wait behind it.
          holdQueue.add(threadId);
          let runId: string;
          try {
            await stopRun(threadId);
            for (let i = 0; i < 100 && active.has(threadId); i++) await new Promise((r) => setTimeout(r, 100));
            if (active.has(threadId)) return json(res, 409, { error: 'the run did not stop in time' });
            runId = startRun(threadId, agentId, 'Please continue where you left off.');
          } finally { holdQueue.delete(threadId); drainQueue(threadId); }
          return json(res, 202, { ok: true, mode: 'resend', runId });
        }
        if (m[2] === 'events' && req.method === 'GET') {
          closeOrphanRun(threadId); // a log that ends in an open run with nothing behind it is closed before it is replayed
          const after = Number(req.headers['last-event-id'] ?? url.searchParams.get('after') ?? 0) || 0;
          if (streams >= maxStreams) { res.writeHead(503, { 'content-type': 'application/json', 'retry-after': '5' }); return res.end(JSON.stringify({ error: 'too many open streams' })); }
          streams++;
          res.writeHead(200, {
            'content-type': 'text/event-stream',
            'cache-control': 'no-cache, no-transform',
            connection: 'keep-alive',
            'x-accel-buffering': 'no',
          });
          let last = after;
          const send = (e: AnyStoredEvent) => {
            if (e.seq <= last) return;
            last = resumeSeq(e); // a joined replay event resumes after the last delta it holds
            res.write(`id: ${last}\ndata: ${JSON.stringify(e)}\n\n`);
          };
          const onEvent = (e: AnyStoredEvent) => send(e);
          bus.on(threadId, onEvent); // subscribe first, then replay: no gap, de-duped by seq
          for (const e of mergeDeltas(store.events(threadId, after))) send(e); // replay joins per-token deltas; live events stay as they come
          const beat = setInterval(() => res.write(': hb\n\n'), 15_000);
          req.on('close', () => {
            streams--;
            clearInterval(beat);
            bus.off(threadId, onEvent);
          });
          return;
        }
      }
      json(res, 404, { error: 'not found' });
    } catch (err) {
      if (err instanceof BodyTooLarge) { if (!res.headersSent) { res.setHeader('connection', 'close'); json(res, 413, { error: `the request body is larger than ${maxBody} bytes` }); } return; }
      if (err instanceof SyntaxError) return json(res, 400, { error: 'the request body is not valid JSON' });
      json(res, 500, { error: redact(String((err as Error).message ?? err)) });
    }
  });
  server.on('close', () => { clearInterval(runnerRetry); clearInterval(runnerBeat); auto.stop(); clearInterval(pruneTimer); clearInterval(updTimer); clearTimeout(updFirst); for (const c of connectors.values()) c.close?.(); });
  return { server, store };
}

// CLI entry: node src/server/index.ts [config.json]
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  for (const w of deprecatedEnvWarnings()) console.warn(`[tropilla] ${w}`);
  const cfg = loadConfig(process.argv[2]);
  const { server } = await createHub(cfg);
  server.listen(cfg.port, cfg.host, () => console.log(`${PRODUCT_NAME.toLowerCase()} listening on ${cfg.host}:${cfg.port} (${cfg.agents.length} agents)`));
}
