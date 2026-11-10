// SPDX-License-Identifier: Apache-2.0
import { secret } from '../core/config.ts';
import type { AgentConfig, AgentTranscript, Connector, ConnectorFactory } from '../core/connector.ts';
import type { HubEventBody } from '../core/events.ts';
import { makeOpenaiCompat, type NamedEventHandler } from './openai-compat.ts';
import { rowsToTurns, type TimedTurn } from './transcript-util.ts';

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

/**
 * Turns the transcript body of GET /api/sessions/{id}/messages into turns. The docs do not give the exact body, so this accepts a bare
 * array or an object holding it (`messages`, `data`, `items`); the row rules are in `rowsToTurns`.
 */
export function hermesTurns(body: unknown): TimedTurn[] {
  const o = body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : undefined;
  return rowsToTurns(Array.isArray(body) ? body : o ? (o.messages ?? o.data ?? o.items) : undefined);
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
