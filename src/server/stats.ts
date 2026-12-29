// SPDX-License-Identifier: Apache-2.0
import type { DatabaseSync } from 'node:sqlite';
import type { ManagerCall } from '../core/manager.ts';

/**
 * Generation stats and management LLM usage, numbers only: no prompt, answer or chat text is ever stored here.
 * Two small tables (`message_stats`, one row per agent run; `manager_usage`, one row per management LLM call) plus a counter of
 * what the user decided in Organize. Rows older than the retention (default 90 days) are pruned; Clear removes everything.
 */
export type RunStats = {
  runId: string; threadId: string; agentId: string; ts: number; model: string | null;
  durationMs: number; ttftMs: number | null; outChars: number;
  promptTokens: number | null; completionTokens: number | null;
  /** True when the token counts are the hub's own estimate (characters / 4), not reported by the agent. */
  estimated: boolean; toolCalls: number; status: 'ok' | 'error' | 'cancelled';
};

export const DEFAULT_RETENTION_DAYS = 90;
const DAY = 86_400_000;

export type ActivityKind = 'run_ok' | 'run_failed' | 'run_cancelled' | 'chat_created' | 'chat_moved' | 'agent_unreachable' | 'agent_recovered';
export type Activity = { id: number; ts: number; kind: ActivityKind; agentId: string | null; threadId: string | null; title: string | null; detail: string };

export class Stats {
  private db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS message_stats (
        run_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, agent_id TEXT NOT NULL, ts INTEGER NOT NULL, model TEXT,
        duration_ms INTEGER NOT NULL, ttft_ms INTEGER, out_chars INTEGER NOT NULL, prompt_tokens INTEGER, completion_tokens INTEGER,
        estimated INTEGER NOT NULL DEFAULT 0, tool_calls INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS message_stats_thread ON message_stats (thread_id);
      CREATE INDEX IF NOT EXISTS message_stats_ts ON message_stats (ts);
      CREATE TABLE IF NOT EXISTS manager_usage (
        id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, purpose TEXT NOT NULL, model TEXT NOT NULL,
        prompt_tokens INTEGER NOT NULL, completion_tokens INTEGER NOT NULL, total_tokens INTEGER NOT NULL, latency_ms INTEGER NOT NULL,
        ok INTEGER NOT NULL, thread_id TEXT, estimated INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS manager_usage_ts ON manager_usage (ts);
      CREATE TABLE IF NOT EXISTS activity (
        id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, kind TEXT NOT NULL, agent_id TEXT, thread_id TEXT, detail TEXT NOT NULL DEFAULT '');
      CREATE INDEX IF NOT EXISTS activity_ts ON activity (ts);
      CREATE TABLE IF NOT EXISTS organize_outcomes (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, kind TEXT NOT NULL);
    `);
  }

  recordRun(s: RunStats): void {
    this.db.prepare(
      `INSERT OR REPLACE INTO message_stats (run_id, thread_id, agent_id, ts, model, duration_ms, ttft_ms, out_chars, prompt_tokens, completion_tokens, estimated, tool_calls, status)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(s.runId, s.threadId, s.agentId, s.ts, s.model, s.durationMs, s.ttftMs, s.outChars, s.promptTokens, s.completionTokens, s.estimated ? 1 : 0, s.toolCalls, s.status);
  }

  runsForThread(threadId: string): RunStats[] {
    return (this.db.prepare('SELECT * FROM message_stats WHERE thread_id=? ORDER BY ts').all(threadId) as Record<string, unknown>[]).map(toRun);
  }

  recordManagerCall(c: ManagerCall, now = Date.now()): void {
    this.db.prepare(
      'INSERT INTO manager_usage (ts, purpose, model, prompt_tokens, completion_tokens, total_tokens, latency_ms, ok, thread_id, estimated) VALUES (?,?,?,?,?,?,?,?,?,?)',
    ).run(now, c.purpose, c.model, c.promptTokens, c.completionTokens, c.totalTokens, c.latencyMs, c.ok ? 1 : 0, c.threadId ?? null, c.estimated ? 1 : 0);
  }

  recordOutcome(kind: 'approved' | 'rejected', now = Date.now()): void {
    this.db.prepare('INSERT INTO organize_outcomes (ts, kind) VALUES (?,?)').run(now, kind);
  }

  /** Management LLM tokens used since local midnight, for the daily cap. */
  managerTokensToday(now = Date.now()): number {
    const d = new Date(now); d.setHours(0, 0, 0, 0);
    return Number((this.db.prepare('SELECT COALESCE(SUM(total_tokens),0) AS n FROM manager_usage WHERE ts >= ?').get(d.getTime()) as { n: number }).n);
  }

  /** The totals of one chat: replies, time, tokens, and its slowest and fastest replies for the header popover. */
  threadTotals(threadId: string) {
    const r = this.db.prepare(
      `SELECT COUNT(*) AS runs, COALESCE(SUM(duration_ms),0) AS ms, COALESCE(SUM(COALESCE(prompt_tokens,0)),0) AS pt, COALESCE(SUM(COALESCE(completion_tokens,0)),0) AS ct,
              COALESCE(SUM(tool_calls),0) AS tools, COALESCE(MAX(estimated),0) AS est, COALESCE(SUM(out_chars),0) AS chars
       FROM message_stats WHERE thread_id=? AND status='ok'`,
    ).get(threadId) as { runs: number; ms: number; pt: number; ct: number; tools: number; est: number; chars: number };
    return { replies: Number(r.runs), durationMs: Number(r.ms), promptTokens: Number(r.pt), completionTokens: Number(r.ct), toolCalls: Number(r.tools), estimated: !!Number(r.est), outChars: Number(r.chars) };
  }

  /**
   * `tokens` is input plus output. Do not compare it between agents: an agent that reports usage counts its whole context again for every model
   * call of a turn, and one that reports nothing has only the estimate of its output. `outputTokens` means the same for all of them.
   * The Usage view: management LLM tokens (today, the range), calls and error rate; per-agent average speed; Organize outcomes.
   */
  summary(rangeDays: number, now = Date.now()) {
    const since = now - rangeDays * DAY;
    const d = new Date(now); d.setHours(0, 0, 0, 0);
    const mgr = (from: number) => this.db.prepare(
      'SELECT COALESCE(SUM(total_tokens),0) AS tokens, COALESCE(SUM(completion_tokens),0) AS out, COUNT(*) AS calls, COALESCE(SUM(CASE WHEN ok=0 THEN 1 ELSE 0 END),0) AS errors, COALESCE(MAX(estimated),0) AS est FROM manager_usage WHERE ts >= ?',
    ).get(from) as { tokens: number; out: number; calls: number; errors: number; est: number };
    const today = mgr(d.getTime()), range = mgr(since);
    const agents = (this.db.prepare(
      `SELECT agent_id AS agentId, COUNT(*) AS runs,
              SUM(CASE WHEN completion_tokens IS NOT NULL AND duration_ms > COALESCE(ttft_ms,0) THEN completion_tokens ELSE 0 END) AS tok,
              SUM(CASE WHEN completion_tokens IS NOT NULL AND duration_ms > COALESCE(ttft_ms,0) THEN duration_ms - COALESCE(ttft_ms,0) ELSE 0 END) AS genMs,
              COALESCE(MAX(estimated),0) AS est,
              COALESCE(SUM(COALESCE(prompt_tokens,0)+COALESCE(completion_tokens,0)),0) AS tk,
              COALESCE(SUM(completion_tokens),0) AS out
       FROM message_stats WHERE ts >= ? AND status='ok' GROUP BY agent_id ORDER BY runs DESC`,
    ).all(since) as { agentId: string; runs: number; tok: number; genMs: number; est: number; tk: number; out: number }[]).map((a) => ({
      agentId: a.agentId, runs: Number(a.runs), tokens: Number(a.tk), outputTokens: Number(a.out), tokPerSec: Number(a.genMs) > 0 ? Math.round((Number(a.tok) / Number(a.genMs)) * 10000) / 10 : null, estimated: !!Number(a.est),
    }));
    const moved = this.db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(CASE WHEN undone_at IS NOT NULL THEN 1 ELSE 0 END),0) AS undone FROM auto_moves WHERE ts >= ?').get(since) as { n: number; undone: number };
    const oc = this.db.prepare('SELECT kind, COUNT(*) AS n FROM organize_outcomes WHERE ts >= ? GROUP BY kind').all(since) as { kind: string; n: number }[];
    const count = (k: string) => Number(oc.find((x) => x.kind === k)?.n ?? 0);
    return {
      range: `${rangeDays}d`,
      manager: {
        tokensToday: Number(today.tokens), tokensRange: Number(range.tokens), outputTokensRange: Number(range.out), calls: Number(range.calls), errors: Number(range.errors),
        errorRate: range.calls ? Math.round((Number(range.errors) / Number(range.calls)) * 1000) / 10 : 0, estimated: !!Number(range.est),
      },
      agents,
      organize: { sorted: Number(moved.n), approved: count('approved'), rejected: count('rejected'), undone: Number(moved.undone) },
    };
  }

  /** Per agent, for the home cards: replies and tokens since local midnight, and how its latest run ended. Numbers only. */
  overview(now = Date.now(), owner?: string): { agentId: string; repliesToday: number; tokens: number; outputTokens: number; estimated: boolean; lastStatus: string | null }[] {
    const d = new Date(now); d.setHours(0, 0, 0, 0);
    // With an owner: only the runs of that user's chats (card 52), so one user's home cards say nothing about another's use.
    const mine = owner === undefined ? '' : ' AND thread_id IN (SELECT id FROM threads WHERE owner_id = ?)', args = owner === undefined ? [] : [owner];
    const rows = this.db.prepare(
      `SELECT agent_id AS agentId, COUNT(*) AS runs,
              COALESCE(SUM(COALESCE(prompt_tokens,0)+COALESCE(completion_tokens,0)),0) AS tk, COALESCE(SUM(completion_tokens),0) AS out,
              COALESCE(MAX(estimated),0) AS est
       FROM message_stats WHERE ts >= ? AND status='ok'${mine} GROUP BY agent_id`,
    ).all(d.getTime(), ...args) as { agentId: string; runs: number; tk: number; out: number; est: number }[];
    const last = this.db.prepare(`SELECT agent_id AS agentId, status FROM message_stats m WHERE ts = (SELECT MAX(ts) FROM message_stats WHERE agent_id = m.agent_id${mine})${mine}`).all(...args, ...args) as { agentId: string; status: string }[];
    const ids = new Set([...rows.map((r) => r.agentId), ...last.map((l) => l.agentId)]);
    return [...ids].map((agentId) => {
      const r = rows.find((x) => x.agentId === agentId);
      return {
        agentId, repliesToday: Number(r?.runs ?? 0), estimated: !!Number(r?.est ?? 0),
        tokens: Number(r?.tk ?? 0), outputTokens: Number(r?.out ?? 0),
        lastStatus: last.find((l) => l.agentId === agentId)?.status ?? null,
      };
    });
  }

  /** One line of the activity timeline. `detail` is short facts (a duration, a project name), never message text. */
  recordActivity(kind: ActivityKind, agentId: string | null, threadId: string | null, detail = '', now = Date.now()): void {
    this.db.prepare('INSERT INTO activity (ts, kind, agent_id, thread_id, detail) VALUES (?,?,?,?,?)').run(now, kind, agentId, threadId, detail.slice(0, 120));
  }

  /** Newest first. `before` is the id of the last entry already shown. */
  activity(o: { agentId?: string; before?: number; limit?: number; /** Only this user's chats, plus the agent-level rows that belong to no chat (card 52). */ owner?: string } = {}): Activity[] {
    const limit = Math.min(200, Math.max(1, o.limit ?? 50));
    const rows = this.db.prepare(
      `SELECT a.id, a.ts, a.kind, a.agent_id AS agentId, a.thread_id AS threadId, a.detail, t.title AS title FROM activity a LEFT JOIN threads t ON t.id = a.thread_id
       WHERE (? IS NULL OR a.agent_id = ?) AND (? IS NULL OR a.id < ?) AND (? IS NULL OR a.thread_id IS NULL OR t.owner_id = ?) ORDER BY a.id DESC LIMIT ?`,
    ).all(o.agentId ?? null, o.agentId ?? null, o.before ?? null, o.before ?? null, o.owner ?? null, o.owner ?? null, limit) as Record<string, unknown>[];
    return rows.map((r) => ({ id: Number(r.id), ts: Number(r.ts), kind: r.kind as ActivityKind, agentId: r.agentId === null ? null : String(r.agentId), threadId: r.threadId === null ? null : String(r.threadId), title: r.title === null ? null : String(r.title), detail: String(r.detail) }));
  }

  /** Delete what is older than `days`. Returns the number of rows removed. */
  prune(days: number, now = Date.now()): number {
    const cut = now - days * DAY; let n = 0;
    for (const t of ['message_stats', 'manager_usage', 'organize_outcomes', 'activity']) n += Number(this.db.prepare(`DELETE FROM ${t} WHERE ts < ?`).run(cut).changes);
    return n;
  }

  clear(): number {
    let n = 0;
    for (const t of ['message_stats', 'manager_usage', 'organize_outcomes', 'activity']) n += Number(this.db.prepare(`DELETE FROM ${t}`).run().changes);
    return n;
  }
}

function toRun(r: Record<string, unknown>): RunStats {
  const nn = (v: unknown) => (v === null || v === undefined ? null : Number(v));
  return {
    runId: String(r.run_id), threadId: String(r.thread_id), agentId: String(r.agent_id), ts: Number(r.ts), model: r.model === null ? null : String(r.model),
    durationMs: Number(r.duration_ms), ttftMs: nn(r.ttft_ms), outChars: Number(r.out_chars), promptTokens: nn(r.prompt_tokens), completionTokens: nn(r.completion_tokens),
    estimated: !!Number(r.estimated), toolCalls: Number(r.tool_calls), status: r.status as RunStats['status'],
  };
}
