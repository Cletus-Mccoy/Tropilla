// SPDX-License-Identifier: Apache-2.0
import { secret } from '../core/config.ts';
import type { AgentConfig, AgentState, AgentTranscript, Connector, ConnectorFactory, RunInput, SubAgent, SubAgentEvent, SubAgentTranscript } from '../core/connector.ts';
import type { HubEventBody } from '../core/events.ts';
import { sectionsToText, unwrapHeading } from '../core/unwrap.ts';
import { A0Error, A0Session } from './agent-zero-session.ts';
import { toMs } from './transcript-util.ts';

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

/**
 * The child contexts of a thread, from a poll response's `contexts` list (Agent Zero v2.12 and later run every subordinate and parallel
 * worker in a context of its own, docs/SUBAGENTS-RESEARCH.md): those whose `parent_context_id` is the thread. Oldest first.
 */
export function a0Children(contexts: unknown, threadId: string): SubAgent[] {
  const out: SubAgent[] = [];
  for (const c of Array.isArray(contexts) ? contexts : []) {
    if (!c || typeof c !== 'object' || (c as { parent_context_id?: unknown }).parent_context_id !== threadId) continue;
    const x = c as Record<string, unknown>;
    if (typeof x.id !== 'string' || !x.id) continue;
    const label = [x.parent_context_label, x.name].find((v) => typeof v === 'string' && v.trim()) as string | undefined;
    const startedAt = toMs(x.created_at);
    out.push({ id: x.id, ...(label ? { label: label.slice(0, 200) } : {}), ...(typeof x.running === 'boolean' ? { running: x.running } : {}), ...(startedAt ? { startedAt } : {}) });
  }
  return out.sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0));
}

const ownRunning = (p: { contexts?: unknown }, context: string): boolean | undefined => {
  const own = (Array.isArray(p.contexts) ? p.contexts : []).find((c) => c && typeof c === 'object' && c.id === context) as { running?: unknown } | undefined;
  return typeof own?.running === 'boolean' ? own.running : undefined;
};
/** Agent Zero itself says that this context's task is alive. Not the progress line: that one stays active after a crash. */
const a0TaskAlive = (p: { contexts?: unknown }, context: string): boolean => ownRunning(p, context) === true;

/**
 * Whether Agent Zero is working in a context, from a poll answer; undefined when the answer does not say. The context's own entry in
 * `contexts` tells whether its task is alive (`running`). `log_progress_active` is the fallback for a version without it: it goes false at
 * "Waiting for input", but stays true when a task was killed or crashed. A paused task counts as running here.
 */
export function a0Running(p: { contexts?: unknown; log_progress_active?: unknown }, context: string): boolean | undefined {
  const own = ownRunning(p, context);
  if (own !== undefined) return own;
  return typeof p.log_progress_active === 'boolean' ? p.log_progress_active : undefined;
}

/** A child context's whole log as transcript events: its user items (the task it was given) and everything the run mapper shows. */
export function a0ChildEvents(logs: LogItem[], childId: string): SubAgentEvent[] {
  const mapper = new A0LogMapper(`sub-${childId}`);
  const out: SubAgentEvent[] = [];
  for (const it of [...logs].sort((a, b) => a.no - b.no)) {
    if (it.type === 'user' && (it.content ?? '').trim()) out.push({ type: 'USER_MESSAGE', text: it.content! });
    out.push(...mapper.push([it]));
  }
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

/** Agent Zero's connector plugin route that reports a context's prompt size and the chat model's window (card 41). */
export const TOKEN_STATUS = 'plugins/_a0_connector/v1/token_status';

/**
 * The usage fields of a token_status answer: `token_count` is the prompt of A0's latest model call (its ctx_window data; between runs or after
 * a restart the plugin estimates it from the history instead) and `context_window` the chat model's configured context length. Undefined when
 * the answer has neither.
 */
export function tokenStatusUsage(j: unknown): { context_tokens?: number; context_window?: number } | undefined {
  if (!j || typeof j !== 'object') return undefined;
  const r = j as { token_count?: unknown; context_window?: unknown };
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.round(v) : undefined);
  const used = n(r.token_count), max = n(r.context_window);
  return used || max ? { ...(used ? { context_tokens: used } : {}), ...(max ? { context_window: max } : {}) } : undefined;
}

/**
 * Agent Zero over its web API (message_async + poll). Uses the hub thread id as the A0 context,
 * so A0 keeps its own memory per thread: set `history: "none"` on the agent.
 *
 * options: baseUrl, username | usernameEnv, password | passwordEnv, pollMs (700), maxSeconds (900: the longest SILENCE, a run is
 * ended only when A0 shows nothing new for this long; while A0 reports its task as running it is never cut off), idleSeconds (3: A0 idle
 * this long without a finish marker closes the run), notTakenSeconds (8)
 *
 * Context fill (card 41): once a run has ended, one call to the connector plugin's token_status route (session login, like the rest) gives the
 * prompt size and the model's window for the chat's context meter. An Agent Zero without that plugin answers 404 and is not asked again
 * until the connector is rebuilt; any other failure is ignored. A run closed without the finish marker does not ask: when Agent Zero was
 * restarted in the turn it has no recorded prompt, and the plugin then counts the bare history without saying so (141 tokens in a real chat). `api/ctx_window_get` would also give the count, but it returns the whole
 * prompt text, so it is not used.
 *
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
  let noTokenStatus = false; // this Agent Zero has no connector plugin (the route answered 404 without the plugin's own error)
  /** The context fill after a run, as a usage event; quiet on any failure, at most a few seconds. */
  async function* contextFill(context: string, signal: AbortSignal): AsyncGenerator<HubEventBody> {
    if (noTokenStatus) return;
    try {
      const u = tokenStatusUsage(await session.call(TOKEN_STATUS, { context }, AbortSignal.any([signal, AbortSignal.timeout(3000)])));
      if (u) yield { type: 'CUSTOM', name: 'usage', value: u };
    } catch (e) {
      const m = String((e as Error)?.message ?? '');
      if (/: 404 /.test(m) && !/Context not found/.test(m)) noTokenStatus = true;
    }
  }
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
    // What A0 says right now; a paused chat counts as not working.
    async state(threadId: string, signal?: AbortSignal): Promise<AgentState> {
      const p = await session.call('poll', { context: threadId, log_from: 0 }, signal);
      const running = a0Running(p, threadId);
      return { working: running === undefined ? undefined : running && !p.paused, detail: typeof p.log_progress === 'string' ? p.log_progress.slice(0, 120) : undefined };
    },
    // Read-through sync: what Agent Zero itself has logged for this context. A context that was deleted or reset has no user items.
    async transcript(threadId: string, signal?: AbortSignal): Promise<AgentTranscript> {
      const p = await session.call('poll', { context: threadId, log_from: 0 }, signal);
      const turns = a0Turns(Array.isArray(p.logs) ? p.logs : []);
      return { exists: turns.some((t) => t.role === 'user'), turns };
    },
    // Sub-agents (card 35): the thread's child contexts from the poll's contexts list, and one child's log read with poll on its id.
    // Only a context whose parent is this thread is read, so this never asks for (or makes) a context that is not a child of the chat.
    async subagents(threadId: string, signal?: AbortSignal): Promise<SubAgent[]> {
      const p = await session.call('poll', { context: threadId, log_from: 0 }, signal);
      return a0Children(p.contexts, threadId);
    },
    async subagentTranscript(threadId: string, childId: string, signal?: AbortSignal): Promise<SubAgentTranscript> {
      const parent = await session.call('poll', { context: threadId, log_from: 0 }, signal);
      const child = a0Children(parent.contexts, threadId).find((c) => c.id === childId);
      if (!child) return { exists: false, events: [] };
      const p = await session.call('poll', { context: childId, log_from: 0 }, signal);
      const logs: LogItem[] = Array.isArray(p.logs) ? p.logs : [];
      const alive = a0Running(p, childId), running = alive === undefined ? child.running : alive && !p.paused;
      return { exists: true, ...(child.label ? { label: child.label } : {}), ...(running !== undefined ? { running } : {}), events: a0ChildEvents(logs, childId) };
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
      // maxSeconds counts silence, not run length (card 21): every change in A0's log or progress line is a sign of life, and so is A0's own
      // word that the task is alive (card 36): a long quiet step is not a hang, and Stop and Nudge stay available. A poll that
      // fails (a dropped connection, A0 busy restarting) is tried again until the silence limit, instead of ending a long task at once.
      let heard = started, seen = '', failed: unknown;
      // The run normally ends on A0's "finished" marker. When someone else finished or took over the turn (the owner typed into A0 itself),
      // that marker may never come: A0 is then idle while we still wait. A few idle polls in a row close the run.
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
        if (mark !== seen || a0TaskAlive(p, context)) { seen = mark; heard = Date.now(); }
        yield* mapper.push(itemsAfterNewUserMessage(logs, usersBefore));
        if (mapper.finished) break;
        if (a0Running(p, context) === false && !p.paused) { if (!idle++) idleSince = Date.now(); } else idle = 0;
        if (idle >= IDLE_POLLS && Date.now() - idleSince >= idleMs) {
          if (countUserItems(logs) > usersBefore) { yield { type: 'ACTIVITY', activity: 'Agent Zero is waiting for input: closing this run' }; return; } // no context fill: see the note above
          if (Date.now() - started > Math.max(notTakenMs, idleMs * 4)) throw new Error('Agent Zero is idle and shows no new message: it did not take the message');
        }
      }
      yield* contextFill(context, input.signal);
    },
  };
};
