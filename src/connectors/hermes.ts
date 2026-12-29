// SPDX-License-Identifier: Apache-2.0
import { secret } from '../core/config.ts';
import { guardedFetch } from '../core/netguard.ts';
import type { AgentConfig, AgentTranscript, Connector, ConnectorFactory, RunInput, SubAgent, SubAgentTranscript } from '../core/connector.ts';
import type { HubEventBody } from '../core/events.ts';
import { makeOpenaiCompat, type NamedEventHandler, type PickModel } from './openai-compat.ts';
import { rowsToEvents, rowsToTurns, toMs, type TimedTurn } from './transcript-util.ts';

/**
 * Hermes Agent API server (:8642). Same OpenAI-compatible stream, plus a named SSE event
 * `hermes.tool.progress` ({tool, label?, toolCallId, status: running|completed}, optionally context_used/context_max on running) seen in a
 * real capture (fixtures/hermes-tool-progress.jsonl). Reasoning arrives as reasoning_content.
 *
 * options: baseUrl (http://host:8642/v1), model ("hermes-agent"), apiKey | apiKeyEnv, session? (see below)
 *
 * Model per chat: Hermes honours a request's `model` only when it is one of its `model_routes` aliases, and silently answers on its default
 * otherwise. `GET /v1/models` lists the aliases (entries with a `parent`), so that list is the choice, and a choice Hermes no longer lists is
 * reported instead of sent. The stream itself does not say which model answered. The list is kept for `routesCacheSeconds` (60; 0 asks
 * every time), so a chat with a choice does not cost one more request per message.
 *
 * Agent-held session (`session: true`, docs/SYNC.md): the hub thread id is the Hermes session id (`X-Hermes-Session-Id`, which the API
 * server never remaps), only the new message is sent, and `transcript()` reads `GET /api/sessions/{id}/messages` back so messages typed
 * elsewhere appear in the hub chat. Without it the connector is hub-sent: the hub resends its history, nothing to read back.
 *
 * Sub-agents (card 35, session mode only): Hermes stores each `delegate_task` child as a session with `source: "subagent"` and
 * `parent_session_id` set to the parent agent's session id, which in session mode is the hub thread id. `GET /api/sessions` hides
 * children unless `include_children=true`; the child's transcript is `GET /api/sessions/{child}/messages`, the read used for the chat.
 * The chat completions stream itself never names the child (docs/SUBAGENTS-RESEARCH.md), so a hub-sent Hermes agent has no sub-agents.
 */
export const hermesProgress: NamedEventHandler = (msg) => {
  if (msg.event !== 'hermes.tool.progress') return undefined;
  let p: { tool?: string; label?: string; toolCallId?: string; status?: string; context_used?: unknown; context_max?: unknown };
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
    // A Hermes that reports its context fill on tool events (the fields of the usage block, taken after the model call that chose this
    // tool) moves the meter while the run is still going; the usage block at the end still has the last word.
    const ctx = hermesContext(p);
    if (ctx) out.push({ type: 'CUSTOM', name: 'usage', value: ctx });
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

/** The sub-agent sessions of one parent in a `GET /api/sessions` page (`data: [{id, parent_session_id, source, title, preview, started_at, ended_at}]`). */
export function hermesChildren(body: unknown, parentId: string): SubAgent[] {
  const rows = body && typeof body === 'object' && Array.isArray((body as { data?: unknown }).data) ? (body as { data: unknown[] }).data : Array.isArray(body) ? body : [];
  const out: SubAgent[] = [];
  for (const r of rows) {
    if (!r || typeof r !== 'object') continue;
    const x = r as Record<string, unknown>;
    if (x.parent_session_id !== parentId || typeof x.id !== 'string' || !x.id) continue;
    if (x.source !== undefined && x.source !== 'subagent') continue; // a compression continuation or a fork also has a parent, but is no sub-agent
    const label = [x.title, x.preview].find((v) => typeof v === 'string' && v.trim()) as string | undefined;
    const startedAt = toMs(x.started_at);
    out.push({ id: x.id, ...(label ? { label: label.slice(0, 200) } : {}), ...('ended_at' in x ? { running: x.ended_at === null || x.ended_at === undefined } : {}), ...(startedAt ? { startedAt } : {}) });
  }
  return out;
}

/** The rows of a transcript page, and the paging the API reports (`pagination: {limit, offset, order, returned}`, seen in a live capture). */
function pageOf(body: unknown): { rows: unknown[]; returned: number; desc: boolean } {
  const o = body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : undefined;
  const rows = Array.isArray(body) ? body : Array.isArray(o?.data) ? o!.data : Array.isArray(o?.messages) ? o!.messages : Array.isArray(o?.items) ? o!.items : [];
  const pg = (o?.pagination ?? {}) as { returned?: unknown; order?: unknown };
  return { rows: rows as unknown[], returned: typeof pg.returned === 'number' ? pg.returned : rows.length, desc: pg.order === 'desc' };
}

/** The run's error when Hermes closed a turn that its own restart interrupted. */
export const HERMES_INTERRUPTED = 'Hermes was restarted mid-reply; the reply is cut short';

/**
 * Hermes closes a turn that its own restart interrupted as if it were finished: `finish_reason` and `[DONE]` arrive (so the stream check in
 * openai-compat passes), with a usage report of all zeros. Seen on a live hub (0.13.5): 33 s of reasoning and a line of text, then usage
 * `{prompt_tokens: 0, completion_tokens: 0}` and a clean end. A real model call always counts prompt tokens (a finished turn in
 * fixtures/hermes-tool-progress.jsonl reports 89576), so a turn whose final usage is zero was cut short, wherever the restart landed
 * (reasoning, a tool call, the answer, or before the first token: then the reply is simply empty). Hermes only:
 * other OpenAI-compatible servers may report zeros for real.
 */
/**
 * The context fill from Hermes' usage block, once Hermes reports it (card 41). Proposed upstream, not merged yet: `context_used` and
 * `context_max` (with context_percent, context_source, context_estimated), or `last_prompt_tokens`. Hermes' `prompt_tokens` adds up every
 * model call of its own tool loop, so it is never used for this. Returns the usage fields for the hub's context meter, or undefined.
 */
export function hermesContext(u: unknown): { context_tokens?: number; context_window?: number } | undefined {
  if (!u || typeof u !== 'object') return undefined;
  const r = u as Record<string, unknown>;
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.round(v) : undefined);
  const used = n(r.context_used) ?? n(r.last_prompt_tokens), max = n(r.context_max);
  return used ? { context_tokens: used, ...(max ? { context_window: max } : {}) } : undefined;
}

export function failInterrupted(run: (input: RunInput) => AsyncIterable<HubEventBody>): (input: RunInput) => AsyncGenerator<HubEventBody> {
  return async function* (input) {
    let zero = false; // the LAST usage report decides: a restart can land while reasoning, during a tool call, mid-answer or before any output
    for await (const ev of run(input)) {
      if (ev.type === 'CUSTOM' && ev.name === 'usage') {
        const u = ev.value as { prompt_tokens?: unknown; completion_tokens?: unknown } | null;
        zero = !!u && typeof u === 'object' && Number(u.prompt_tokens) === 0 && Number(u.completion_tokens) === 0;
        const ctx = hermesContext(u);
        if (ctx) { yield { ...ev, value: { ...(u as object), ...ctx } }; continue; }
      }
      yield ev;
    }
    if (zero && !input.signal.aborted) throw new Error(HERMES_INTERRUPTED);
  };
}

export const hermes: ConnectorFactory = (agent: AgentConfig): Connector => {
  const o = agent.options;
  const root = String(o.baseUrl ?? '').replace(/\/$/, '').replace(/\/v1$/, '');
  const apiKey = secret(o, 'apiKey');
  const own = String(o.model ?? agent.id);
  /**
   * The model routes of this Hermes: the names a request may ask for. Kept for a minute, so a chat with a choice does not cost one more
   * request per message; a route removed from Hermes is gone from the menu and the run-time check within that minute.
   */
  const routesTtlMs = Math.max(0, Number(o.routesCacheSeconds ?? 60)) * 1000; // option routesCacheSeconds, 60 by default
  let routesCache: { at: number; names: string[] } | undefined;
  async function routes(signal?: AbortSignal): Promise<string[]> {
    if (routesCache && Date.now() - routesCache.at < routesTtlMs) return routesCache.names;
    const names = await fetchRoutes(signal);
    routesCache = { at: Date.now(), names };
    return names;
  }
  async function fetchRoutes(signal?: AbortSignal): Promise<string[]> {
    const res = await guardedFetch(`${root}/v1/models`, { signal, headers: apiKey ? { authorization: `Bearer ${apiKey}` } : {} });
    if (!res.ok) { await res.body?.cancel(); throw new Error(`hermes models: ${res.status}`); }
    const body = (await res.json()) as { data?: { id?: unknown; parent?: unknown }[] };
    return (Array.isArray(body?.data) ? body.data : []).filter((m) => m && typeof m.id === 'string' && m.id && m.parent).map((m) => m.id as string);
  }
  const pickModel: PickModel = async (input) => {
    const want = input.chatOptions?.model;
    if (typeof want !== 'string' || !want) return { model: own };
    let offered: string[];
    try { offered = await routes(input.signal); } catch (e) { if (input.signal.aborted) throw e; return { model: own, note: `Hermes did not say which models it offers, so this reply uses its default instead of ${want}` }; }
    return offered.includes(want) ? { model: want, chosen: want } : { model: own, note: `Hermes does not offer ${want} (no such model route): this reply uses its default model` };
  };
  const chatChoices = async (field: string, signal?: AbortSignal) => (field === 'model' ? routes(signal) : undefined);
  if (o.session !== true) { const base = makeOpenaiCompat(agent, hermesProgress, undefined, pickModel); return { ...base, chatChoices, run: failInterrupted((i) => base.run(i)) }; }
  const pageSize = Math.max(1, Math.min(1000, Number(o.pageSize ?? 200)));
  const get = (threadId: string, signal?: AbortSignal, qs = '') =>
    guardedFetch(`${root}/api/sessions/${encodeURIComponent(threadId)}/messages${qs}`, { signal, headers: apiKey ? { authorization: `Bearer ${apiKey}` } : {} });

  /** Every message row of a session, oldest first, following limit/offset paging (up to 20 pages). Undefined when the session does not exist. */
  async function allRows(threadId: string, signal?: AbortSignal): Promise<{ status: number; rows: unknown[] }> {
    let rows: unknown[] = [], desc = false;
    for (let page = 0; page < 20; page++) {
      const res = await get(threadId, signal, `?limit=${pageSize}&offset=${rows.length}`);
      if (!res.ok) return { status: res.status, rows: [] };
      const p = pageOf(await res.json()); desc = p.desc; rows = rows.concat(p.rows);
      if (p.returned < pageSize || !p.rows.length) break;
    }
    return { status: 200, rows: desc ? rows.reverse() : rows };
  }
  const known = new Set<string>(); // chats whose Hermes session is known to exist
  const base = makeOpenaiCompat(agent, hermesProgress, {
    header: 'X-Hermes-Session-Id',
    // A chat that already has hub history but no Hermes session yet (it was hub-sent before): its history goes along once, on this turn.
    needsSeed: async (threadId, signal) => {
      if (known.has(threadId)) return false;
      try { const missing = (await get(threadId, signal)).status === 404; known.add(threadId); return missing; } catch { return false; } // once per chat, then the session exists
    },
  }, pickModel);
  return {
    ...base,
    chatChoices,
    // After a turn, Hermes' own record of the reply carries its exact token count (`token_count` on the assistant row): report it as usage,
    // so the generation stats are exact for Hermes. Only when the stream itself reported none: that report adds up every model call of the
    // turn, while the row counts the last one alone. A failure to read it never fails the run.
    async *run(input) {
      let counted = false;
      for await (const ev of failInterrupted((i) => base.run(i))(input)) { // ends before the token count below, which would read an older turn's row
        if (ev.type === 'CUSTOM' && ev.name === 'usage' && Number((ev.value as { completion_tokens?: unknown } | null)?.completion_tokens) > 0) counted = true;
        yield ev;
      }
      if (counted) return;

      try {
        const { rows } = await allRows(input.threadId, input.signal);
        const last = [...rows].reverse().find((r) => r && typeof r === 'object' && (r as { role?: unknown }).role === 'assistant' && typeof (r as { token_count?: unknown }).token_count === 'number') as { token_count: number } | undefined;
        if (last) yield { type: 'CUSTOM', name: 'usage', value: { completion_tokens: last.token_count } };
      } catch { /* stats only */ }
    },
    async subagents(threadId: string, signal?: AbortSignal): Promise<SubAgent[]> {
      let out: SubAgent[] = [];
      for (let page = 0, offset = 0; page < 10; page++) { // newest sessions first on the server; ten pages of 200 reach far back enough
        const res = await guardedFetch(`${root}/api/sessions?include_children=true&source=subagent&limit=200&offset=${offset}`, { signal, headers: apiKey ? { authorization: `Bearer ${apiKey}` } : {} });
        if (!res.ok) throw new Error(`hermes sessions: ${res.status}`);
        const body = (await res.json()) as { data?: unknown[]; has_more?: unknown };
        out = out.concat(hermesChildren(body, threadId));
        const n = Array.isArray(body?.data) ? body.data.length : 0;
        if (!n || body?.has_more !== true) break;
        offset += n;
      }
      return out.sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0));
    },
    async subagentTranscript(_threadId: string, childId: string, signal?: AbortSignal): Promise<SubAgentTranscript> {
      const { status, rows } = await allRows(childId, signal); // the hub has checked that the child is one of this thread's (subagents())
      if (status === 404 || status === 410) return { exists: false, events: [] };
      if (status === 409) return { exists: true, events: [], unavailable: 'Hermes does not let this hub read that session' };
      if (status !== 200) throw new Error(`hermes sessions: ${status}`);
      return { exists: true, events: rowsToEvents(rows, `sub-${childId}`) };
    },
    async transcript(threadId: string, signal?: AbortSignal): Promise<AgentTranscript> {
      const { status, rows } = await allRows(threadId, signal);
      if (status === 404 || status === 410) return { exists: false, turns: [] }; // deleted (the id is retired) or never created
      if (status === 409) return { exists: true, turns: [], unavailable: 'this Hermes session belongs to another surface (CLI, messaging), which the API server does not let this hub read' };
      if (status !== 200) throw new Error(`hermes sessions: ${status}`);
      return { exists: true, turns: hermesTurns(rows) };
    },
  };
};
