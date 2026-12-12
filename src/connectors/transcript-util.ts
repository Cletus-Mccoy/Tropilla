// SPDX-License-Identifier: Apache-2.0
import type { ChatTurn, SubAgentEvent } from '../core/connector.ts';

/** Text of one message `content`: a string, or an array of parts (`{type:'text', text}` / `{type:'output_text', text}` / plain strings). */
export function contentText(c: unknown): string {
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.map((p) => (typeof p === 'string' ? p : p && typeof p === 'object' && typeof (p as { text?: unknown }).text === 'string' && /text$/.test(String((p as { type?: unknown }).type ?? 'text')) ? (p as { text: string }).text : '')).join('');
  return '';
}

/** A timestamp in seconds, milliseconds or ISO form, as milliseconds. */
export function toMs(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v)) return v > 1e12 ? Math.round(v) : Math.round(v * 1000);
  if (typeof v === 'string' && v) { const n = Date.parse(v); if (Number.isFinite(n)) return n; const f = Number(v); if (Number.isFinite(f)) return toMs(f); }
  return undefined;
}

export type TimedTurn = ChatTurn & { ts?: number };

/**
 * Message rows as turns: role `user` and `assistant` with text only (tool results, system prompts and tool-call-only messages are skipped),
 * consecutive assistant messages join into one turn (text around tool calls), times from `timestamp`, `created_at`, `createdAt` or `ts`.
 * `isReset` marks a row that starts the conversation over: what came before it is dropped.
 */
export function rowsToTurns(list: unknown, isReset: (row: Record<string, unknown>) => boolean = () => false): TimedTurn[] {
  const turns: TimedTurn[] = [];
  for (const m of Array.isArray(list) ? list : []) {
    if (!m || typeof m !== 'object') continue;
    const r = m as Record<string, unknown>;
    if (isReset(r)) { turns.length = 0; continue; }
    const role = r.role;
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

const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const argText = (v: unknown): string => (v === undefined || v === null ? '' : typeof v === 'string' ? v : JSON.stringify(v));
/** Tool output as text: a string, an array of parts, or anything else as JSON. */
const resultText = (v: unknown): string => (typeof v === 'string' ? v : Array.isArray(v) ? contentText(v) || JSON.stringify(v) : v === undefined || v === null ? '' : JSON.stringify(v));

/**
 * A sub-agent's message rows as canonical events, for the transcript modal (card 35). Reads the two row shapes the agents store:
 * OpenAI style (Hermes: `content` text, `reasoning`, `tool_calls: [{id, function: {name, arguments}}]`, then `role: "tool"` rows with
 * `tool_call_id`) and content parts (OpenClaw: `text`, `thinking`, `toolCall {id, name, arguments}` parts, then `role: "toolResult"` rows
 * with `toolCallId`; Anthropic-style `tool_use` and `tool_result` parts too). User rows become the child's user turns, system rows are
 * skipped, any other row goes out as RAW so nothing is silently lost.
 */
export function rowsToEvents(list: unknown, prefix: string): SubAgentEvent[] {
  const out: SubAgentEvent[] = [];
  const started = new Set<string>();
  let n = 0;
  const text = (t: string) => { if (!t.trim()) return; const id = `${prefix}-m${n++}`; out.push({ type: 'TEXT_MESSAGE_START', messageId: id, role: 'assistant' }, { type: 'TEXT_MESSAGE_CONTENT', messageId: id, delta: t }, { type: 'TEXT_MESSAGE_END', messageId: id }); };
  const think = (t: string) => { if (t.trim()) out.push({ type: 'REASONING_CONTENT', messageId: `${prefix}-r${n++}`, delta: t }); };
  const call = (id: string | undefined, name: string, args: unknown) => {
    const tid = id ?? `${prefix}-t${n++}`;
    started.add(tid);
    out.push({ type: 'TOOL_CALL_START', toolCallId: tid, name });
    const a = argText(args); if (a) out.push({ type: 'TOOL_CALL_ARGS', toolCallId: tid, delta: a });
  };
  const result = (id: string | undefined, name: string | undefined, content: unknown) => {
    const tid = id ?? `${prefix}-t${n++}`;
    if (!started.has(tid)) { started.add(tid); out.push({ type: 'TOOL_CALL_START', toolCallId: tid, name: name ?? 'tool' }); }
    const c = resultText(content); if (c) out.push({ type: 'TOOL_CALL_RESULT', toolCallId: tid, content: c });
    out.push({ type: 'TOOL_CALL_END', toolCallId: tid });
  };
  for (const m of Array.isArray(list) ? list : []) {
    if (!m || typeof m !== 'object') continue;
    const r = m as Record<string, unknown>;
    const role = str(r.role) ?? '';
    const parts = Array.isArray(r.content) ? (r.content as unknown[]) : undefined;
    if (role === 'system' || role === 'developer') continue;
    if (role === 'user') {
      const t = contentText(r.content); if (t.trim()) out.push({ type: 'USER_MESSAGE', text: t });
      for (const p of parts ?? []) { const q = p as Record<string, unknown>; if (q?.type === 'tool_result') result(str(q.tool_use_id), undefined, q.content); }
      continue;
    }
    if (role === 'assistant') {
      think(str(r.reasoning) ?? str(r.reasoning_content) ?? '');
      if (parts) {
        for (const p of parts) {
          if (typeof p === 'string') { text(p); continue; }
          const q = (p ?? {}) as Record<string, unknown>, ty = str(q.type) ?? '';
          if (/text$/.test(ty) && typeof q.text === 'string') text(q.text);
          else if (ty === 'thinking' || ty === 'reasoning') think(str(q.thinking) ?? str(q.text) ?? '');
          else if (ty === 'toolCall' || ty === 'tool_use' || ty === 'function_call') call(str(q.id) ?? str(q.call_id), str(q.name) ?? 'tool', q.arguments ?? q.input ?? q.args);
          else if (ty !== 'redacted_thinking') out.push({ type: 'RAW', source: 'subagent:part', data: { type: ty } });
        }
      } else text(contentText(r.content));
      for (const tc of Array.isArray(r.tool_calls) ? (r.tool_calls as Record<string, unknown>[]) : []) {
        const f = (tc?.function ?? {}) as Record<string, unknown>;
        call(str(tc?.id), str(f.name) ?? str(tc?.name) ?? 'tool', f.arguments ?? tc?.arguments);
      }
      continue;
    }
    if (role === 'tool' || role === 'toolResult' || role === 'function') {
      result(str(r.tool_call_id) ?? str(r.toolCallId), str(r.tool_name) ?? str(r.toolName) ?? str(r.name), r.content);
      continue;
    }
    out.push({ type: 'RAW', source: 'subagent:row', data: { role, text: contentText(r.content).slice(0, 500) } });
  }
  return out;
}
