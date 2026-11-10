// SPDX-License-Identifier: Apache-2.0
import type { ChatTurn } from '../core/connector.ts';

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
