// SPDX-License-Identifier: Apache-2.0
import type { HubEventBody } from '../core/events.ts';

/**
 * Turns the JSON event lines a command-line agent prints (as relayed by the runner) into hub events. One parser per preset, each written
 * against a real capture (fixtures/cli-*.jsonl, recorded 2026-11-11 from Codex 0.167.1, Qwen Code 0.27.2 and OpenCode 1.19.5; the formats
 * are the CLIs' own and can change with their versions, which is what the fixtures and docs/RUNNER.md are for).
 *
 * Anything a parser does not understand is dropped quietly, except lines that are not JSON at all, which go out as RAW so nothing the agent
 * said is lost.
 */
export type Usage = { prompt_tokens: number; completion_tokens: number; input_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number };

export interface Parser {
  feed(line: string): HubEventBody[];
  /** Closes whatever is still open (text, a tool call), so a stopped or failed run leaves a whole record. */
  end(): HubEventBody[];
  /** The CLI's own session id, once it has said it. */
  sessionId?: string;
  usage?: Usage;
  /** The prompt size of the run's latest model call (the context fill), when the CLI reports usage per call. */
  context?: number;
  /** The run failed: the words to show. */
  error?: string;
  /** The parser has seen enough to know the run cannot succeed (the connector cancels it). */
  fatal?: boolean;
}

export const PRESET_IDS = ['codex', 'qwen-code', 'opencode', 'claude-code'];

const str = (v: unknown): string => (typeof v === 'string' ? v : v == null ? '' : JSON.stringify(v));
const cut = (s: string, n = 6000) => (s.length > n ? s.slice(0, n) + ' [cut]' : s);

/** Shared bookkeeping: message ids, open text, open tool calls. */
class Base {
  runId: string;
  sessionId?: string;
  usage?: Usage;
  context?: number;
  error?: string;
  fatal?: boolean;
  private n = 0;
  protected openText = new Map<string, string>(); // key -> message id
  protected openTools = new Set<string>();
  protected source: string;
  constructor(runId: string, source: string) { this.runId = runId; this.source = source; }
  protected id(kind: string) { return `${this.runId}-${kind}${this.n++}`; }
  protected addUsage(prompt: number, completion: number, cacheRead = 0, cacheWrite = 0, input = 0) {
    const u = this.usage ?? { prompt_tokens: 0, completion_tokens: 0, input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
    u.prompt_tokens += prompt; u.completion_tokens += completion;
    u.input_tokens = (u.input_tokens ?? 0) + input; u.cache_read_input_tokens = (u.cache_read_input_tokens ?? 0) + cacheRead; u.cache_creation_input_tokens = (u.cache_creation_input_tokens ?? 0) + cacheWrite;
    this.usage = u;
  }
  /** The latest model call's prompt (input plus cache reads and writes): the context fill. Kept apart from the totals above. */
  protected setContext(prompt: number) { if (prompt > 0) this.context = prompt; }
  /** A whole message at once (the CLI does not stream it). */
  protected whole(raw: string): HubEventBody[] {
    const text = raw.replace(/^\s*\n/, ''); // the model's leading blank lines are noise, and a whitespace-only message is not a message
    if (!text.trim()) return [];
    const id = this.id('m');
    return [{ type: 'TEXT_MESSAGE_START', messageId: id, role: 'assistant' }, { type: 'TEXT_MESSAGE_CONTENT', messageId: id, delta: text }, { type: 'TEXT_MESSAGE_END', messageId: id }];
  }
  protected toolStart(id: string, name: string, args?: unknown): HubEventBody[] {
    if (this.openTools.has(id)) return [];
    this.openTools.add(id);
    const out: HubEventBody[] = [{ type: 'TOOL_CALL_START', toolCallId: id, name }];
    if (args !== undefined) out.push({ type: 'TOOL_CALL_ARGS', toolCallId: id, delta: typeof args === 'string' ? args : JSON.stringify(args) });
    return out;
  }
  protected toolEnd(id: string): HubEventBody[] { if (!this.openTools.delete(id)) return []; return [{ type: 'TOOL_CALL_END', toolCallId: id }]; }
  protected closeAll(): HubEventBody[] {
    const out: HubEventBody[] = [];
    for (const [, mid] of this.openText) out.push({ type: 'TEXT_MESSAGE_END', messageId: mid });
    this.openText.clear();
    for (const t of [...this.openTools]) out.push(...this.toolEnd(t));
    return out;
  }
  protected raw(line: string): HubEventBody[] { return [{ type: 'RAW', source: this.source, data: cut(line, 2000) }]; }
}

// ---- Codex: `codex exec --json` ------------------------------------------------------------------------------------------------
// thread.started, turn.started, item.started / item.updated / item.completed (agent_message, reasoning, command_execution, file_change,
// mcp_tool_call, web_search, todo_list, error), turn.completed (usage), turn.failed, and a top-level error.
class CodexParser extends Base implements Parser {
  private reconnects = 0;
  private lastError?: string;
  private completed = false;
  constructor(runId: string) { super(runId, 'cli:codex'); }
  feed(line: string): HubEventBody[] {
    let d: any; try { d = JSON.parse(line); } catch { return this.raw(line); }
    switch (d?.type) {
      case 'thread.started': this.sessionId = str(d.thread_id) || this.sessionId; return [];
      case 'turn.started': return [];
      case 'turn.completed': {
        this.completed = true;
        const u = d.usage ?? {};
        const input = Number(u.input_tokens ?? 0), cached = Number(u.cached_input_tokens ?? 0), out = Number(u.output_tokens ?? 0);
        this.addUsage(input, out, cached, Number(u.cache_write_input_tokens ?? 0), Math.max(0, input - cached)); // Codex counts cached tokens inside input_tokens
        return [];
      }
      case 'turn.failed': this.error = str(d.error?.message ?? d.message) || 'the turn failed'; return [];
      case 'error': {
        const m = str(d.message);
        if (/^Reconnecting/i.test(m)) {
          this.reconnects++;
          if (this.reconnects >= 4) { this.error = 'the model gateway is not answering (the agent keeps retrying the connection): check that the gateway address in this agent\'s settings is reachable from the runner'; this.fatal = true; }
          return this.reconnects === 1 ? [{ type: 'ACTIVITY', activity: 'The model gateway is not answering; the agent is retrying.' }] : [];
        }
        this.lastError = m; return [{ type: 'ACTIVITY', activity: cut(m, 400) }];
      }
      case 'item.started': case 'item.updated': case 'item.completed': return this.item(d.type, d.item ?? {});
      default: return [];
    }
  }
  private item(kind: string, it: any): HubEventBody[] {
    const id = str(it.id) || this.id('i'); const done = kind === 'item.completed';
    switch (it.type) {
      case 'agent_message': return done ? this.whole(str(it.text)) : [];
      case 'reasoning': return done && str(it.text) ? [{ type: 'REASONING_CONTENT', messageId: this.id('r'), delta: str(it.text) }] : [];
      case 'command_execution': {
        const out = this.toolStart(id, 'shell', { command: str(it.command) });
        if (!done) return out;
        const code = it.exit_code;
        return [...out, ...this.toolEnd(id), { type: 'TOOL_CALL_RESULT', toolCallId: id, content: cut(`${str(it.aggregated_output)}${code != null && code !== 0 ? `\n[exit ${code}]` : ''}`) }];
      }
      case 'file_change': {
        if (!done) return [];
        const changes = Array.isArray(it.changes) ? it.changes.map((c: any) => ({ path: str(c?.path), kind: str(c?.kind) })) : [];
        return [...this.toolStart(id, 'file_change', { changes }), ...this.toolEnd(id), { type: 'TOOL_CALL_RESULT', toolCallId: id, content: it.status === 'failed' ? 'failed' : changes.map((c: any) => `${c.kind} ${c.path}`).join('\n') || 'ok' }];
      }
      case 'mcp_tool_call': {
        const out = this.toolStart(id, `${str(it.server)}.${str(it.tool)}`, it.arguments ?? {});
        if (!done) return out;
        return [...out, ...this.toolEnd(id), { type: 'TOOL_CALL_RESULT', toolCallId: id, content: cut(it.error ? `error: ${str(it.error?.message ?? it.error)}` : str(it.result?.content ?? it.result ?? '')) }];
      }
      case 'web_search': return done ? [...this.toolStart(id, 'web_search', { query: str(it.query) }), ...this.toolEnd(id)] : [];
      case 'todo_list': return [{ type: 'ACTIVITY', activity: 'plan', detail: Array.isArray(it.items) ? it.items.map((x: any) => `${x?.completed ? '[x]' : '[ ]'} ${str(x?.text)}`) : undefined }];
      case 'error': return done ? [{ type: 'ACTIVITY', activity: cut(str(it.message), 400) }] : []; // a notice from the agent (for example "model metadata not found"), not a failure
      default: return [];
    }
  }
  end(): HubEventBody[] {
    if (!this.error && !this.completed && this.lastError) this.error = this.lastError;
    return this.closeAll();
  }
}

// ---- Qwen Code: `qwen --output-format stream-json --include-partial-messages` ----------------------------------------------------
// The Claude Code event shape: system/init, stream_event (message_start, content_block_start/delta/stop, message_stop), assistant (the whole
// message again), user (tool results) and a final result with usage. Streamed messages are taken from the stream events; an assistant
// message that was never streamed (an error text, a short answer) is taken whole.
class QwenParser extends Base implements Parser {
  private streamed = new Set<string>();
  private streamedBlocks = 0; // content blocks streamed and not yet matched by their whole `assistant` message (one follows each block, with an id of its own)
  private cur?: string; // the message id of the stream in progress
  private blocks = new Map<number, { kind: 'text' | 'tool' | 'thinking'; id: string; started?: boolean }>();
  constructor(runId: string, name = 'cli:qwen-code') { super(runId, name); }
  feed(line: string): HubEventBody[] {
    let d: any; try { d = JSON.parse(line); } catch { return this.raw(line); }
    if (typeof d?.session_id === 'string') this.sessionId = d.session_id;
    switch (d?.type) {
      case 'stream_event': return this.stream(d.event ?? {});
      case 'assistant': {
        const m = d.message ?? {};
        // Every model call's whole message carries that call's usage (the final result adds them up): the latest is the context fill.
        if (m.usage) this.setContext(Number(m.usage.input_tokens ?? 0) + Number(m.usage.cache_read_input_tokens ?? 0) + Number(m.usage.cache_creation_input_tokens ?? 0));
        // The whole message again: Qwen Code sends one `assistant` event after every streamed content block, and only the first has the id that
        // message_start carried. A block that was streamed is matched by count, never by id.
        if (this.streamed.has(str(m.id)) || this.streamedBlocks > 0) { this.streamedBlocks = Math.max(0, this.streamedBlocks - Math.max(1, Array.isArray(m.content) ? m.content.length : 1)); return []; }
        const out: HubEventBody[] = [];
        for (const b of Array.isArray(m.content) ? m.content : []) {
          if (b?.type === 'text' && str(b.text) && !/^\[API Error:/.test(str(b.text))) out.push(...this.whole(str(b.text)));
          else if (b?.type === 'tool_use') out.push(...this.toolStart(str(b.id), str(b.name), b.input ?? {}), ...this.toolEnd(str(b.id)));
        }
        return out;
      }
      case 'user': {
        const out: HubEventBody[] = [];
        for (const b of Array.isArray(d.message?.content) ? d.message.content : []) {
          if (b?.type !== 'tool_result') continue;
          const c = Array.isArray(b.content) ? b.content.map((x: any) => str(x?.text ?? x)).join('\n') : str(b.content);
          out.push({ type: 'TOOL_CALL_RESULT', toolCallId: str(b.tool_use_id), content: cut(`${b.is_error ? 'error: ' : ''}${c}`) });
        }
        return out;
      }
      case 'result': {
        const u = d.usage ?? {};
        const cached = Number(u.cache_read_input_tokens ?? 0), input = Number(u.input_tokens ?? 0);
        if (input || u.output_tokens) this.addUsage(input + cached, Number(u.output_tokens ?? 0), cached, 0, input);
        if (d.is_error) this.error = str(d.error?.message ?? d.result) || 'the agent reported an error';
        return [];
      }
      default: return [];
    }
  }
  /** Streamed text: the message opens at the first non-blank text, without the model's leading blank lines. */
  private textChunk(blk: { id: string; started?: boolean }, key: string, text: string): HubEventBody[] {
    if (!blk.started) {
      const t = text.replace(/^\s+/, '');
      if (!t) return [];
      blk.started = true; this.openText.set(key, blk.id);
      return [{ type: 'TEXT_MESSAGE_START', messageId: blk.id, role: 'assistant' }, { type: 'TEXT_MESSAGE_CONTENT', messageId: blk.id, delta: t }];
    }
    return text ? [{ type: 'TEXT_MESSAGE_CONTENT', messageId: blk.id, delta: text }] : [];
  }
  private stream(e: any): HubEventBody[] {
    switch (e?.type) {
      case 'message_start': this.cur = str(e.message?.id); if (this.cur) this.streamed.add(this.cur); this.blocks.clear(); return [];
      case 'content_block_start': {
        const b = e.content_block ?? {}; const idx = Number(e.index);
        if (b.type === 'text') { // the message starts at its first non-blank text (a blank block is not a message)
          const id = this.id('m'); const blk = { kind: 'text' as const, id, started: false }; this.blocks.set(idx, blk);
          return this.textChunk(blk, String(idx), str(b.text));
        }
        if (b.type === 'tool_use') { this.blocks.set(idx, { kind: 'tool', id: str(b.id) }); return this.toolStart(str(b.id), str(b.name)); }
        if (b.type === 'thinking') { this.blocks.set(idx, { kind: 'thinking', id: this.id('r') }); return []; }
        return [];
      }
      case 'content_block_delta': {
        const blk = this.blocks.get(Number(e.index)); const dl = e.delta ?? {};
        if (!blk) return [];
        if (dl.type === 'text_delta' && blk.kind === 'text') return this.textChunk(blk, String(e.index), str(dl.text));
        if (dl.type === 'thinking_delta' && blk.kind === 'thinking') return [{ type: 'REASONING_CONTENT', messageId: blk.id, delta: str(dl.thinking) }];
        if (dl.type === 'input_json_delta' && blk.kind === 'tool' && str(dl.partial_json)) return [{ type: 'TOOL_CALL_ARGS', toolCallId: blk.id, delta: str(dl.partial_json) }];
        return [];
      }
      case 'content_block_stop': {
        const idx = Number(e.index); const blk = this.blocks.get(idx);
        if (!blk) return [];
        this.streamedBlocks++;
        if (blk.kind === 'text') { this.openText.delete(String(idx)); return blk.started ? [{ type: 'TEXT_MESSAGE_END', messageId: blk.id }] : []; }
        if (blk.kind === 'tool') return this.toolEnd(blk.id);
        return [];
      }
      default: return [];
    }
  }
  end(): HubEventBody[] { return this.closeAll(); }
}

// ---- Claude Code: `claude -p --output-format stream-json --include-partial-messages` ----------------------------------------------
// The format Qwen Code copied. Differences that matter here: the assistant message repeated after a block keeps the streamed id, and
// usage counts cache writes apart from the input.
class ClaudeCliParser extends QwenParser {
  constructor(runId: string) { super(runId, 'cli:claude-code'); }
  feed(line: string): HubEventBody[] {
    let d: any; try { d = JSON.parse(line); } catch { return super.feed(line); }
    if (d?.type !== 'result') return super.feed(line);
    if (typeof d.session_id === 'string') this.sessionId = d.session_id;
    const u = d.usage ?? {};
    const input = Number(u.input_tokens ?? 0), cr = Number(u.cache_read_input_tokens ?? 0), cw = Number(u.cache_creation_input_tokens ?? 0);
    if (input || u.output_tokens) this.addUsage(input + cr + cw, Number(u.output_tokens ?? 0), cr, cw, input);
    if (d.is_error) this.error = str(d.error?.message ?? d.result) || 'the agent reported an error';
    return [];
  }
}

// ---- OpenCode: `opencode run --format json` -------------------------------------------------------------------------------------
// One JSON object per line with the session id on every line: step_start, text (the whole text of a part, not token by token), reasoning,
// tool_use (a tool part, already with its input and, once finished, its output), step_finish (tokens), error.
class OpenCodeParser extends Base implements Parser {
  private seenTools = new Set<string>();
  constructor(runId: string) { super(runId, 'cli:opencode'); }
  feed(line: string): HubEventBody[] {
    let d: any; try { d = JSON.parse(line); } catch { return this.raw(line); }
    if (typeof d?.sessionID === 'string') this.sessionId = d.sessionID;
    const p = d?.part ?? {};
    switch (d?.type) {
      case 'text': return this.whole(str(p.text));
      case 'reasoning': return str(p.text) ? [{ type: 'REASONING_CONTENT', messageId: this.id('r'), delta: str(p.text) }] : [];
      case 'tool_use': {
        const id = str(p.callID) || str(p.id); const st = p.state ?? {};
        const out = this.seenTools.has(id) ? [] : (this.seenTools.add(id), this.toolStart(id, str(p.tool), st.input ?? {}));
        if (st.status === 'completed') return [...out, ...this.toolEnd(id), { type: 'TOOL_CALL_RESULT', toolCallId: id, content: cut(str(st.output)) }];
        if (st.status === 'error') return [...out, ...this.toolEnd(id), { type: 'TOOL_CALL_RESULT', toolCallId: id, content: cut(`error: ${str(st.error)}`) }];
        return out;
      }
      case 'step_finish': {
        const t = p.tokens ?? {};
        const input = Number(t.input ?? 0), cr = Number(t.cache?.read ?? 0), cw = Number(t.cache?.write ?? 0);
        if (input || t.output) this.addUsage(input + cr + cw, Number(t.output ?? 0), cr, cw, input);
        this.setContext(input + cr + cw); // one step is one model call
        return [];
      }
      case 'error': this.error = str(d.error?.data?.message ?? d.error?.message ?? d.message ?? d.error) || 'the agent reported an error'; return [];
      default: return [];
    }
  }
  end(): HubEventBody[] { return this.closeAll(); }
}

export function createParser(preset: string, runId: string): Parser {
  if (preset === 'codex') return new CodexParser(runId);
  if (preset === 'qwen-code') return new QwenParser(runId);
  if (preset === 'claude-code') return new ClaudeCliParser(runId);
  if (preset === 'opencode') return new OpenCodeParser(runId);
  throw new Error(`unknown preset ${JSON.stringify(preset.slice(0, 40))}`);
}
