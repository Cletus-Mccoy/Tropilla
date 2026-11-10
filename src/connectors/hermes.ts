// SPDX-License-Identifier: Apache-2.0
import { secret } from '../core/config.ts';
import type { AgentConfig, AgentTranscript, ChatTurn, Connector, ConnectorFactory } from '../core/connector.ts';
import type { HubEventBody } from '../core/events.ts';
import { makeOpenaiCompat, type NamedEventHandler } from './openai-compat.ts';

/**
 * Hermes Agent API server (:8642). Same OpenAI-compatible stream, plus a named SSE event
 * `hermes.tool.progress` ({tool, label?, toolCallId, status: running|completed}) seen in a
 * real capture (fixtures/hermes-tool-progress.jsonl). Reasoning arrives as reasoning_content.
 *
 * options: baseUrl (http://host:8642/v1), model ("hermes-agent"), apiKey | apiKeyEnv, session? (see below)
 *
 * Agent-held session (`session: true`, docs/SYNC.md): the hub thread id is the Hermes session id (`X-Hermes-Session-Id`, which the API
 * server never remaps), only the new message is sent, and `transcript()` reads `GET /api/sessions/{id}/messages` back so messages typed
 * elsewhere appear in the hub chat. Without it the connector is hub-sent: the hub resends its history, nothing to read back.
 */
export const hermesProgress: NamedEventHandler = (msg) => {
  if (msg.event !== 'hermes.tool.progress') return undefined;
  let p: { tool?: string; label?: string; toolCallId?: string; status?: string };
  try {
    p = JSON.parse(msg.data);
  } catch {
    return undefined;
  }
  if (!p.toolCallId) return undefined;
  const out: HubEventBody[] = [];
  if (p.status === 'running') {
    out.push({ type: 'TOOL_CALL_START', toolCallId: p.toolCallId, name: p.tool ?? 'tool' });
    if (p.label) out.push({ type: 'TOOL_CALL_ARGS', toolCallId: p.toolCallId, delta: p.label });
  } else if (p.status === 'completed') {
    out.push({ type: 'TOOL_CALL_END', toolCallId: p.toolCallId });
  } else {
    return undefined;
  }
  return out;
};

/** Text of one message `content`: a string, or an array of parts (`{type:'text', text}` / `{type:'output_text', text}` / plain strings). */
function contentText(c: unknown): string {
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.map((p) => (typeof p === 'string' ? p : p && typeof p === 'object' && typeof (p as { text?: unknown }).text === 'string' && /text$/.test(String((p as { type?: unknown }).type ?? 'text')) ? (p as { text: string }).text : '')).join('');
  return '';
}

/** A timestamp in seconds, milliseconds or ISO form, as milliseconds. */
function toMs(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v)) return v > 1e12 ? Math.round(v) : Math.round(v * 1000);
  if (typeof v === 'string' && v) { const n = Date.parse(v); if (Number.isFinite(n)) return n; const f = Number(v); if (Number.isFinite(f)) return toMs(f); }
  return undefined;
}

/**
 * Turns the transcript body of GET /api/sessions/{id}/messages into turns. The docs do not give the exact body, so this accepts a bare
 * array or an object holding it (`messages`, `data`, `items`), role `user` and `assistant` only, text content only; tool results, system
 * prompts and assistant messages that are only tool calls are skipped, and consecutive assistant messages (text around tool calls)
 * join into one turn, which is how the hub stores a run's text.
 */
export function hermesTurns(body: unknown): (ChatTurn & { ts?: number })[] {
  const list = Array.isArray(body) ? body : body && typeof body === 'object' ? ((body as Record<string, unknown>).messages ?? (body as Record<string, unknown>).data ?? (body as Record<string, unknown>).items) : undefined;
  const turns: (ChatTurn & { ts?: number })[] = [];
  for (const m of Array.isArray(list) ? list : []) {
    if (!m || typeof m !== 'object') continue;
    const r = m as Record<string, unknown>, role = r.role;
    if (role !== 'user' && role !== 'assistant') continue;
    const text = contentText(r.content);
    if (!text.trim()) continue;
    const ts = toMs(r.timestamp ?? r.created_at ?? r.createdAt ?? r.ts);
    const prev = turns.at(-1);
    if (role === 'assistant' && prev?.role === 'assistant') prev.text += text;
    else turns.push({ role, text, ...(ts ? { ts } : {}) });
  }
  return turns;
}

export const hermes: ConnectorFactory = (agent: AgentConfig): Connector => {
  const o = agent.options;
  if (o.session !== true) return makeOpenaiCompat(agent, hermesProgress);
  const root = String(o.baseUrl ?? '').replace(/\/$/, '').replace(/\/v1$/, '');
  const apiKey = secret(o, 'apiKey');
  const get = (threadId: string, signal?: AbortSignal) =>
    fetch(`${root}/api/sessions/${encodeURIComponent(threadId)}/messages`, { signal, headers: apiKey ? { authorization: `Bearer ${apiKey}` } : {} });
  const known = new Set<string>(); // chats whose Hermes session is known to exist
  const base = makeOpenaiCompat(agent, hermesProgress, {
    header: 'X-Hermes-Session-Id',
    // A chat that already has hub history but no Hermes session yet (it was hub-sent before): its history goes along once, on this turn.
    needsSeed: async (threadId, signal) => {
      if (known.has(threadId)) return false;
      try { const missing = (await get(threadId, signal)).status === 404; known.add(threadId); return missing; } catch { return false; } // once per chat, then the session exists
    },
  });
  return {
    ...base,
    async transcript(threadId: string, signal?: AbortSignal): Promise<AgentTranscript> {
      const res = await get(threadId, signal);
      if (res.status === 404 || res.status === 410) return { exists: false, turns: [] }; // deleted (the id is retired) or never created
      if (res.status === 409) return { exists: true, turns: [], unavailable: 'this Hermes session belongs to another surface (CLI, messaging), which the API server does not let this hub read' };
      if (!res.ok) throw new Error(`hermes sessions: ${res.status} ${(await res.text()).slice(0, 160)}`);
      return { exists: true, turns: hermesTurns(await res.json()) };
    },
  };
};
