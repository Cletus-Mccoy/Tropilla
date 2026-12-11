// SPDX-License-Identifier: Apache-2.0
import { secret } from '../core/config.ts';
import type { AgentConfig, AgentState, AgentTranscript, Connector, ConnectorFactory, RunInput } from '../core/connector.ts';
import type { HubEventBody } from '../core/events.ts';
import { sectionsToText, unwrapHeading } from '../core/unwrap.ts';
import { A0Error, A0Session } from './agent-zero-session.ts';

type LogItem = {
  no: number;
  type: string;
  heading?: string;
  content?: string;
  kvps?: Record<string, unknown> | null;
};

type ItemState = {
  content: string;
  reasoning: string;
  heading: string;
  open: boolean;
  tool: boolean;
  argsSent: boolean;
  toolEnded: boolean;
};
const IDLE_POLLS = 3; // consecutive idle polls before a run that never saw A0's finish marker is closed
const TOOL_TYPES = new Set(['code_exe', 'tool', 'mcp', 'browser', 'subagent']);

/**
 * Turns successive /api/poll log snapshots into hub events. Log items are updated in place
 * (content and kvps grow), so the mapper remembers what it already emitted per item number.
 * Mapping, from a real capture (fixtures/agent-zero-poll.jsonl):
 *   agent    kvps.reasoning -> REASONING_CONTENT deltas; heading (headline) -> ACTIVITY on change
 *   code_exe terminal command: TOOL_CALL_START/ARGS(kvps.code), TOOL_CALL_RESULT(output), END
 *   tool/mcp/browser/subagent: TOOL_CALL_* with heading as name
 *   response -> TEXT_MESSAGE_*; kvps.finished marks the end of the run
 *   util (memory housekeeping), user: not shown. error/warning -> ACTIVITY. Others -> RAW.
 */
export class A0LogMapper {
  finished = false;
  private seen = new Map<number, ItemState>();
  private runId: string;

  constructor(runId: string) {
    this.runId = runId;
  }

  /** End tool calls that started before item `no` (A0 runs one tool at a time). */
  private endTools(before: number, out: HubEventBody[]): void {
    for (const [no, st] of this.seen) {
      if (no < before && st.tool && !st.toolEnded) {
        st.toolEnded = true;
        out.push({ type: 'TOOL_CALL_END', toolCallId: `${this.runId}-${no}` });
      }
    }
  }

  push(items: LogItem[]): HubEventBody[] {
    const out: HubEventBody[] = [];
    for (const it of items) {
      const isTool = TOOL_TYPES.has(it.type);
      if (!isTool && it.type !== 'user') this.endTools(it.no, out);
      const st = this.seen.get(it.no) ?? { content: '', reasoning: '', heading: '', open: false, tool: false, argsSent: false, toolEnded: false };
      this.seen.set(it.no, st);
      const content = it.content ?? '';
      const heading = (it.heading ?? '').replace(/^icon:\/\/\w+\s*/, '');
      const kv = it.kvps ?? {};
      const id = `${this.runId}-${it.no}`;

      switch (it.type) {
        case 'user':
        case 'util':
          break;
        case 'agent': {
          const reasoning = typeof kv.reasoning === 'string' ? kv.reasoning : '';
          if (reasoning.length > st.reasoning.length && reasoning.startsWith(st.reasoning)) {
            out.push({ type: 'REASONING_CONTENT', messageId: id, delta: reasoning.slice(st.reasoning.length) });
            st.reasoning = reasoning;
          }
          const head = heading.replace(/^A0:\s*/, '').replace(/\s*\|+\s*$/, '');
          if (head && head !== st.heading && !/^(Calling LLM|Reasoning|Thinking)/.test(head)) {
            out.push({ type: 'ACTIVITY', activity: head });
            st.heading = head;
          }
          break;
        }
        case 'response': {
          // A0 streams the answer as partial JSON, so mid-stream text can end in an unfinished escape
          // (like "\\u20") that later turns into a real character. Hold such a tail back until it completes.
          const target = kv.finished ? content : content.replace(/\\(u[0-9a-fA-F]{0,3})?$/, '');
          if (target !== st.content) {
            if (!st.open) {
              st.open = true;
              out.push({ type: 'TEXT_MESSAGE_START', messageId: id, role: 'assistant' });
            }
            if (target.startsWith(st.content)) {
              if (target.length > st.content.length) out.push({ type: 'TEXT_MESSAGE_CONTENT', messageId: id, delta: target.slice(st.content.length) });
            } else {
              // The source revised text we already sent: replace instead of appending a wrong tail.
              out.push({ type: 'TEXT_MESSAGE_SNAPSHOT', messageId: id, text: target });
            }
            st.content = target;
          }
          if (kv.finished) {
            if (st.open) out.push({ type: 'TEXT_MESSAGE_END', messageId: id });
            st.open = false;
            this.finished = true;
          }
          break;
        }
        case 'code_exe':
        case 'tool':
        case 'mcp':
        case 'browser':
        case 'subagent': {
          if (!st.tool) {
            st.tool = true;
            const name = it.type === 'code_exe' ? 'terminal' : heading || it.type;
            out.push({ type: 'TOOL_CALL_START', toolCallId: id, name });
          }
          const code = typeof kv.code === 'string' ? kv.code : '';
          if (code && !st.argsSent) {
            st.argsSent = true;
            out.push({ type: 'TOOL_CALL_ARGS', toolCallId: id, delta: code });
          }
          if (content && content !== st.content) {
            st.content = content;
            // Results often arrive as {"heading","content"} JSON (also mid-stream): show the readable text.
            const secs = unwrapHeading(content);
            const name = it.type === 'code_exe' ? 'terminal' : heading || it.type;
            out.push({ type: 'TOOL_CALL_RESULT', toolCallId: id, content: secs ? sectionsToText(secs, name) : content });
          }
          break;
        }
        case 'error':
        case 'warning':
          if (content !== st.content) {
            st.content = content;
            out.push({ type: 'ACTIVITY', activity: `${it.type}: ${(heading || content).slice(0, 200)}` });
          }
          break;
        default:
          if (content !== st.content) {
            st.content = content;
            out.push({ type: 'RAW', source: `agent-zero:${it.type}`, data: { heading, content: content.slice(0, 500) } });
          }
      }
    }
    return out;
  }

}

/**
 * The conversation in an Agent Zero log, as turns: each user item starts a user turn, and the finished `response` items after it (up
 * to the next user item) are that turn's answer. Responses before the first user item are A0's greeting in a new context: they are
 * not part of the conversation and are left out.
 */
export function a0Turns(logs: (LogItem & { timestamp?: number })[]): AgentTranscript['turns'] {
  const out: AgentTranscript['turns'] = [];
  let answer: { text: string; ts?: number } | undefined, started = false;
  const flush = () => { if (answer && answer.text.trim()) out.push({ role: 'assistant', text: answer.text, ...(answer.ts ? { ts: answer.ts } : {}) }); answer = undefined; };
  const ms = (t: unknown) => (typeof t === 'number' && Number.isFinite(t) ? Math.round(t * 1000) : undefined);
  for (const it of [...logs].sort((a, b) => a.no - b.no)) {
    if (it.type === 'user') {
      flush(); started = true;
      const ts = ms(it.timestamp);
      out.push({ role: 'user', text: it.content ?? '', ...(ts ? { ts } : {}) });
    } else if (it.type === 'response' && started && it.kvps?.finished) {
      const ts = answer?.ts ?? ms(it.timestamp); // an answer is dated by its first part
      answer = { text: (answer?.text ?? '') + (it.content ?? ''), ...(ts ? { ts } : {}) };
    }
  }
  flush();
  return out;
}

export function countUserItems(logs: LogItem[]): number {
  return logs.filter((l) => l.type === 'user').length;
}

/**
 * The items that belong to the current run: everything after the user item for the message just
 * sent, i.e. the (usersBefore + 1)-th user item. Empty until A0 has logged that message, so
 * earlier turns and the greeting A0 adds to a new context are never mistaken for the answer.
 */
export function itemsAfterNewUserMessage(logs: LogItem[], usersBefore: number): LogItem[] {
  const users = logs.filter((l) => l.type === 'user');
  const mine = users[usersBefore];
  if (!mine) return [];
  return logs.filter((l) => l.no > mine.no);
}

/**
 * Agent Zero over its web API (message_async + poll). Uses the hub thread id as the A0 context,
 * so A0 keeps its own memory per thread: set `history: "none"` on the agent.
 *
 * options: baseUrl, username | usernameEnv, password | passwordEnv, pollMs (700), maxSeconds (900: the longest SILENCE, a run is
 * ended only when A0's log shows nothing new for this long, so a long task that keeps working is not cut off), idleSeconds (3: A0 idle
 * this long without a finish marker closes the run), notTakenSeconds (8)
 * per chat: `preset`, one of A0's model presets (its `_model_config` plugin), set on the context before the message is sent.
 */
/** The most chats whose preset this hub remembers (review of PR 3: the map grew by one entry per chat). */
const APPLIED_MAX = 500;

export const agentZero: ConnectorFactory = (agent: AgentConfig): Connector => {
  const o = agent.options;
  const baseUrl = String(o.baseUrl ?? '').replace(/\/$/, '');
  const username = secret(o, 'username');
  const password = secret(o, 'password');
  if (!baseUrl || !username || !password) throw new Error(`agent ${agent.id}: baseUrl, username and password are required`);
  const pollMs = Number(o.pollMs ?? 700);
  const maxMs = Number(o.maxSeconds ?? 900) * 1000;
  const idleMs = Number(o.idleSeconds ?? 3) * 1000, notTakenMs = Number(o.notTakenSeconds ?? 8) * 1000;
  const session = new A0Session({ baseUrl, username, password });
  // thread id -> the preset this hub put on the context, only to notice a change made elsewhere. Bounded: the oldest chat is forgotten first,
  // which at worst skips one "changed in Agent Zero" note for it.
  const applied = new Map<string, string>();
  const remember = (context: string, preset: string) => {
    applied.delete(context); applied.set(context, preset);
    if (applied.size > APPLIED_MAX) applied.delete(applied.keys().next().value as string);
  };

  /**
   * Put the chat's model preset on its A0 context before a message goes out. Asks A0 what is in force first, so nothing is written when it
   * is right already. `null` means the chat went back to the default: an override that is still there is cleared. Without a choice A0 is
   * left alone, so a preset picked in A0's own page keeps working. `created` says that A0 did not know the chat and it was made here, so the
   * caller can remove it again when the message then fails (otherwise A0 keeps an empty chat).
   */
  async function applyPreset(context: string, want: unknown, signal: AbortSignal): Promise<{ note?: string; created: boolean }> {
    let created = false;
    const override = (payload: object) => session.call('plugins/_model_config/model_override', { context_id: context, ...payload }, signal);
    let now: { override?: unknown; allowed?: boolean; effective_preset?: string };
    try { now = await override({ action: 'get' }); } catch (e) {
      if (!(e instanceof A0Error) || e.status !== 404) throw e;
      await session.call('chat_create', { new_context: context }, signal); // A0 does not know this chat yet
      created = true;
      now = await override({ action: 'get' });
    }
    const before = applied.get(context);
    if (want === null) { applied.delete(context); if (now.override) await override({ action: 'clear' }); return { created }; }
    const preset = String(want);
    if (now.effective_preset !== preset) {
      try { await override({ action: 'set_preset', preset_name: preset }); } catch (e) {
        if (e instanceof A0Error && e.status === 403) throw new Error('Agent Zero does not allow a model preset per chat: turn that on in its model settings, or set this chat back to the default');
        if (e instanceof A0Error && e.status === 404) throw new Error(`Agent Zero has no model preset "${preset}" any more: pick another one for this chat`);
        throw e;
      }
    }
    remember(context, preset);
    return { created, note: before === preset && now.effective_preset !== preset ? `The model preset was changed to ${now.effective_preset} in Agent Zero: set back to ${preset}` : undefined };
  }

  return {
    async chatChoices(field: string, signal?: AbortSignal) {
      if (field !== 'preset') return undefined;
      const r = await session.call('plugins/_model_config/model_presets', { action: 'get' }, signal);
      const names = (Array.isArray(r?.presets) ? r.presets : []).map((p: { name?: unknown }) => p?.name).filter((n: unknown): n is string => typeof n === 'string' && !!n);
      return names.length > 1 ? names : []; // only the default preset: nothing to choose
    },
    // Aborting the request does not stop A0 (it works on server-side), and the abort also cancels the
    // in-flight poll, so this cannot live in run(): the hub calls it after aborting.
    async stop(threadId: string) {
      await session.call('pause', { paused: true, context: threadId });
    },
    // A0's own "nudge": breaks the agent out of its current step and lets it re-evaluate.
    async nudge(threadId: string) {
      await session.call('nudge', { ctxid: threadId, context: threadId });
    },
    // What A0 says right now: `active` is true while the agent loop runs and false at "Waiting for input".
    async state(threadId: string, signal?: AbortSignal): Promise<AgentState> {
      const p = await session.call('poll', { context: threadId, log_from: 0 }, signal);
      return { working: typeof p.active === 'boolean' ? p.active && !p.paused : undefined, detail: typeof p.log_progress === 'string' ? p.log_progress.slice(0, 120) : undefined };
    },
    // Read-through sync: what Agent Zero itself has logged for this context. A context that was deleted or reset has no user items.
    async transcript(threadId: string, signal?: AbortSignal): Promise<AgentTranscript> {
      const p = await session.call('poll', { context: threadId, log_from: 0 }, signal);
      const turns = a0Turns(Array.isArray(p.logs) ? p.logs : []);
      return { exists: turns.some((t) => t.role === 'user'), turns };
    },
    async *run(input: RunInput): AsyncGenerator<HubEventBody> {
      const context = input.threadId;
      // A previous Stop leaves the context paused, which would swallow this message.
      await session.call('pause', { paused: false, context }, input.signal).catch(() => undefined);
      // A0 puts a greeting into a new context (it can appear after this poll), so a log offset is not
      // enough: this run starts at the user item for OUR message (see itemsAfterNewUserMessage).
      const base = await session.call('poll', { context, log_from: 0 }, input.signal);
      const usersBefore = countUserItems(Array.isArray(base.logs) ? base.logs : []);
      const want = input.chatOptions?.preset;
      let created = false;
      if (want !== undefined) {
        const set = await applyPreset(context, want, input.signal);
        created = set.created;
        if (set.note) yield { type: 'ACTIVITY', activity: set.note };
        if (want !== null) yield { type: 'CUSTOM', name: 'model', value: String(want) };
      }
      try { await session.call('message_async', { text: input.message, context }, input.signal); } catch (e) {
        // The chat was made only to carry its preset: without the message it is an empty chat in A0, so take it away again.
        if (created) await session.call('chat_remove', { context }).catch(() => undefined);
        throw e;
      }

      const mapper = new A0LogMapper(input.runId);
      const started = Date.now();
      // maxSeconds counts silence, not run length (card 21): every change in A0's log or progress line is a sign of life. A poll that
      // fails (a dropped connection, A0 busy restarting) is tried again until the silence limit, instead of ending a long task at once.
      let heard = started, seen = '', failed: unknown;
      // The run normally ends on A0's "finished" marker. When someone else finished or took over the turn (the owner typed into A0 itself),
      // that marker may never come: A0 then reports `active: false` while we still wait. A few idle polls in a row close the run.
      let idle = 0, idleSince = 0;
      while (!mapper.finished) {
        if (input.signal.aborted) throw new Error('cancelled'); // the hub then calls stop()
        if (Date.now() - heard > maxMs) {
          const why = failed ? `; the last poll failed: ${failed instanceof Error ? failed.message : String(failed)}` : '';
          throw new Error(`agent-zero run timed out: nothing new from Agent Zero for ${Math.round(maxMs / 1000)} s${why}`);
        }
        await new Promise((r) => setTimeout(r, pollMs));
        let p;
        try { p = await session.call('poll', { context, log_from: 0 }, input.signal); failed = undefined; } catch (e) {
          if (input.signal.aborted) throw new Error('cancelled');
          failed = e; continue;
        }
        const logs: LogItem[] = Array.isArray(p.logs) ? p.logs : [];
        let size = 0; for (const it of logs) size += (it.content?.length ?? 0) + (it.kvps ? JSON.stringify(it.kvps).length : 0); // items grow in place
        const mark = `${logs.length}|${size}|${String(p.log_progress ?? '')}`;
        if (mark !== seen) { seen = mark; heard = Date.now(); }
        yield* mapper.push(itemsAfterNewUserMessage(logs, usersBefore));
        if (mapper.finished) break;
        if (p.active === false && !p.paused) { if (!idle++) idleSince = Date.now(); } else idle = 0;
        if (idle >= IDLE_POLLS && Date.now() - idleSince >= idleMs) {
          if (countUserItems(logs) > usersBefore) { yield { type: 'ACTIVITY', activity: 'Agent Zero is waiting for input: closing this run' }; return; }
          if (Date.now() - started > Math.max(notTakenMs, idleMs * 4)) throw new Error('Agent Zero is idle and shows no new message: it did not take the message');
        }
      }
    },
  };
};
