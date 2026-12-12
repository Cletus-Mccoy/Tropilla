// SPDX-License-Identifier: Apache-2.0
import type { Capability, ConnectorManifest } from '../core/connector-api.ts';
import type { AgentConfig } from '../core/connector.ts';
import { guardedFetch } from '../core/netguard.ts';

/** What each built-in connector type can show. Out-of-tree connectors get a generic entry. */
export const CONNECTOR_INFO: Record<string, { label: string; streams: string[]; note?: string }> = {
  'openai-compat': {
    label: 'OpenAI-compatible chat completions',
    streams: ['text', 'reasoning (if the server sends it)', 'tool calls (if the server sends them)', 'usage'],
  },
  hermes: {
    label: 'Hermes API server',
    streams: ['text', 'reasoning', 'tool progress', 'usage'],
    note: 'With session: true Hermes keeps its own memory per chat and the hub reads back what was typed elsewhere.',
  },
  openclaw: {
    label: 'OpenClaw gateway (WebSocket)',
    streams: ['text', 'tool calls and results', 'usage if the gateway sends it'],
    note: 'Without a WebSocket url it falls back to the OpenAI-compatible route (final text only). With one, what was typed in OpenClaw itself is read back into the chat.',
  },
  claude: {
    label: 'Claude (Anthropic API)',
    streams: ['text', 'thinking (if turned on)', 'web search (if turned on)', 'exact usage'],
    note: 'Uses your own Anthropic API key. The hub resends the conversation every turn. Tools that run commands or edit files are not part of this connector.',
  },
  cli: {
    label: 'Command-line agent (Codex, Qwen Code, OpenCode) through the runner',
    streams: ['text', 'tool calls and their output', 'reasoning (if the agent sends it)', 'usage'],
    note: 'Runs in the separate Tropilla runner sidecar (docs/RUNNER.md), never in the hub. Works with any model behind your OpenAI-compatible gateway; commands run inside the runner container.',
  },
  demo: {
    label: 'Built-in demo agent',
    streams: ['text', 'reasoning', 'tool calls', 'tables and code'],
    note: 'Canned answers, no external service. Say table, code, tool or long.',
  },
  'agent-zero': {
    label: 'Agent Zero web API',
    streams: ['text', 'reasoning', 'terminal and tool calls', 'status headlines'],
    note: 'Agent Zero keeps its own memory per chat.',
  },
};

/** What each built-in connector declares (the manifest of a connector that ships inside the hub). */
export const BUILTIN_CAPABILITIES: Record<string, Capability[]> = {
  'openai-compat': ['stream', 'reasoning', 'tools', 'usage', 'history-hub'],
  hermes: ['stream', 'reasoning', 'tools', 'usage', 'sessions', 'readback', 'subagents'],
  'agent-zero': ['stream', 'reasoning', 'tools', 'stop', 'nudge', 'sessions', 'readback', 'history-agent', 'subagents'],
  openclaw: ['stream', 'tools', 'usage', 'stop', 'sessions', 'readback', 'subagents'],
  claude: ['stream', 'reasoning', 'tools', 'usage', 'history-hub'],
  cli: ['stream', 'reasoning', 'tools', 'stop', 'usage', 'history-hub'],
  demo: ['stream', 'reasoning', 'tools', 'stop', 'nudge', 'history-hub'],
};

/** What a capability list means in the words of the Connectors card. */
export function streamsOf(caps: Capability[]): string[] {
  const s: string[] = [];
  if (caps.includes('stream')) s.push('text'); else s.push('the answer at the end');
  if (caps.includes('reasoning')) s.push('reasoning');
  if (caps.includes('tools')) s.push('tool calls');
  if (caps.includes('usage')) s.push('usage');
  return s;
}

const SECRET_KEY = /(key|token|secret|password|passwd|user(name)?|auth|cookie|bearer)/i;

/** Strip credentials and query strings from a URL so it is safe to show. */
export function safeUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  try {
    const u = new URL(value);
    return `${u.protocol}//${u.host}${u.pathname.replace(/\/$/, '')}`;
  } catch {
    return undefined;
  }
}

/** Settings that are safe to display. Anything that could be a credential is reported as set/unset only. */
export function describeAgent(a: AgentConfig, loaded: Record<string, ConnectorManifest> = {}) {
  const m = loaded[a.type];
  const info = CONNECTOR_INFO[a.type] ?? (m ? { label: `${m.name} (${m.version})`, streams: streamsOf(m.capabilities) } : { label: a.type, streams: ['whatever this connector emits'] });
  const capabilities = BUILTIN_CAPABILITIES[a.type] ?? m?.capabilities ?? [];
  const settings: Record<string, string | number | boolean> = {};
  const credentials: Record<string, boolean> = {};
  for (const [k, v] of Object.entries(a.options ?? {})) {
    if (SECRET_KEY.test(k)) credentials[k.replace(/Env$/, '')] = typeof v === 'string' && v.length > 0;
    else if (/url$/i.test(k)) {
      const s = safeUrl(v);
      if (s) settings[k] = s;
    } else if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') settings[k] = v;
  }
  return {
    id: a.id,
    name: a.name ?? a.id,
    type: a.type,
    label: info.label,
    streams: info.streams,
    capabilities,
    builtin: a.type in BUILTIN_CAPABILITIES,
    note: info.note,
    history: a.history ?? 'full',
    settings,
    credentials,
  };
}

/** Reachability only: any HTTP answer (even 401 or 404) means the host and port are up. */
export async function checkAgent(a: AgentConfig): Promise<{ ok: boolean; status?: number; ms: number; error?: string }> {
  // A WebSocket connector (OpenClaw with options.url) has no baseUrl: check its gateway address over plain HTTP, where any answer
  // (even 426 Upgrade Required or 404) means the gateway is up. This is independent of the gateway's own model credentials.
  const target = safeUrl(a.options?.baseUrl ?? (a.type === 'claude' ? 'https://api.anthropic.com' : undefined))
    ?? (a.type === 'openclaw' ? safeUrl(a.options?.url)?.replace(/^ws(s?):/, 'http$1:') : undefined)
    ?? (a.type === 'cli' && safeUrl(a.options?.runnerUrl) ? `${safeUrl(a.options?.runnerUrl)}/healthz` : undefined); // the runner's own health address
  const started = Date.now();
  if (a.type === 'demo') return { ok: true, ms: 0 }; // runs inside the hub
  if (!target) return { ok: false, ms: 0, error: a.type === 'openclaw' ? 'no url or baseUrl configured' : a.type === 'cli' ? 'no runnerUrl configured' : 'no baseUrl configured' };
  try {
    const res = await guardedFetch(target, { method: 'GET', signal: AbortSignal.timeout(4000) });
    await res.body?.cancel();
    return { ok: true, status: res.status, ms: Date.now() - started };
  } catch (err) {
    return { ok: false, ms: Date.now() - started, error: String((err as Error).message ?? err).slice(0, 120) };
  }
}
