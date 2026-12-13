// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Stats } from './stats.ts';
import { Audit } from './audit.ts';
import type { AgentConfig, ChatTurn } from '../core/connector.ts';
import type { AnyStoredEvent } from '../core/events.ts';
import { sectionsToText, unwrapHeading } from '../core/unwrap.ts';

/** Who put a chat in its project: the user (also for "no project" they chose), or the auto-organizer. Null = nobody yet. */
export type ProjectSource = 'user' | 'auto' | null;
export type ThreadRow = {
  id: string; agentId: string; title: string; createdAt: number; projectId: string | null; lastSeq: number;
  /** Time of the last event (0 for a chat without any). */
  lastAt: number;
  projectSource: ProjectSource;
  /** The user dismissed or undid an automatic sort: never auto-sort this chat again. */
  autoDismissed: boolean;
  /** Who named the chat: the user, the auto-titler, or nobody (the first words of the first message). */
  titleSource: 'user' | 'auto' | 'default';
};
export type TitleChange = { id: number; ts: number; threadId: string; oldTitle: string; newTitle: string; undoneAt: number | null };
export type AutoMove = {
  id: number; ts: number; threadId: string; title: string; projectId: string; projectName: string; confidence: number; reason: string;
  /** Set once the user undid the move. */
  undoneAt: number | null;
};
export type AutoCandidate = { id: string; title: string; lastSeq: number; lastAt: number };
export type Proposal = {
  id: string; ts: number; name: string; description: string;
  /** Member chats with the model's confidence; `title` is filled when listing. */
  members: { threadId: string; confidence: number; title?: string }[];
  status: 'open' | 'accepted' | 'dismissed'; projectId: string | null; undoneAt: number | null;
};
export type ProjectRow = { id: string; name: string; createdAt: number; /** Chats in the project; only set by listProjects. */ chats?: number };
export type SearchHit = {
  threadId: string; title: string; agentId: string; projectId: string | null;
  kind: 'user' | 'assistant' | 'tool'; seq: number; ts: number;
  /** HTML-safe: everything is escaped except the <mark> tags around the matches. */
  snippet: string;
};
export type SearchOpts = { agent?: string; project?: string; after?: number; limit?: number };

const MARK_OPEN = '\u0001';
const MARK_CLOSE = '\u0002';
const escapeHtml = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

/** A message being assembled from events; it is written to the search index when it is complete. */
type Pending = { kind: 'user' | 'assistant' | 'tool'; seq: number; ts: number; text: string; name?: string };

const THREAD_COLS =
  'id, agent_id AS agentId, title, created_at AS createdAt, project_id AS projectId, ' +
  '(SELECT COALESCE(MAX(seq), 0) FROM events WHERE events.thread_id = threads.id) AS lastSeq, ' +
  '(SELECT COALESCE(MAX(ts), 0) FROM events WHERE events.thread_id = threads.id) AS lastAt, ' +
  "project_source AS projectSource, auto_dismissed AS autoDismissed, COALESCE(title_source, 'default') AS titleSource";

const toThread = (r: unknown): ThreadRow => ({ ...(r as ThreadRow), autoDismissed: !!(r as { autoDismissed: number }).autoDismissed });

/** SQLite event log. The log is the source of truth; history is derived from it. */
export class Store {
  private db: DatabaseSync;
  /** False when this SQLite build has no FTS5: chats keep working, search answers 501. */
  readonly searchEnabled: boolean;
  /** Generation stats and management LLM usage (numbers only). */
  readonly stats: Stats;
  readonly audit: Audit;
  private pending = new Map<string, Map<string, Pending>>(); // threadId -> (message or tool call ref -> text so far)

  constructor(dataDir: string) {
    if (dataDir !== ':memory:') mkdirSync(dataDir, { recursive: true, mode: 0o700 }); // a directory that exists keeps its mode
    this.db = new DatabaseSync(dataDir === ':memory:' ? ':memory:' : join(dataDir, 'hub.db'));
    // The chats are private: the database (and with it its journal files) is readable by the hub's user only.
    if (dataDir !== ':memory:') try { chmodSync(join(dataDir, 'hub.db'), 0o600); } catch { /* not ours to change (a mount without permissions) */ }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS threads (
        id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, title TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS events (
        thread_id TEXT NOT NULL, seq INTEGER NOT NULL, run_id TEXT NOT NULL,
        type TEXT NOT NULL, json TEXT NOT NULL, ts INTEGER NOT NULL,
        PRIMARY KEY (thread_id, seq));
      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS agents (id TEXT PRIMARY KEY, name TEXT, type TEXT NOT NULL, options TEXT NOT NULL, history TEXT, color TEXT, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS secrets (name TEXT PRIMARY KEY, envelope TEXT NOT NULL, hint TEXT NOT NULL, updated_at INTEGER NOT NULL);
    `);
    // Existing databases predate projects: add the column once.
    const cols = this.db.prepare('PRAGMA table_info(threads)').all() as { name: string }[];
    if (!cols.some((c) => c.name === 'project_id')) this.db.exec('ALTER TABLE threads ADD COLUMN project_id TEXT');
    // Auto-organize (0.6.7): who filed a chat, whether the user turned automatic sorting off for it, and the last state we asked about.
    if (!cols.some((c) => c.name === 'project_source')) this.db.exec('ALTER TABLE threads ADD COLUMN project_source TEXT');
    if (!cols.some((c) => c.name === 'auto_dismissed')) this.db.exec('ALTER TABLE threads ADD COLUMN auto_dismissed INTEGER NOT NULL DEFAULT 0');
    if (!cols.some((c) => c.name === 'auto_checked_seq')) this.db.exec('ALTER TABLE threads ADD COLUMN auto_checked_seq INTEGER');
    // Auto-title (0.6.8): who named a chat, the state last asked about, and an audit log of automatic renames.
    if (!cols.some((c) => c.name === 'title_source')) this.db.exec('ALTER TABLE threads ADD COLUMN title_source TEXT');
    if (!cols.some((c) => c.name === 'title_checked_seq')) this.db.exec('ALTER TABLE threads ADD COLUMN title_checked_seq INTEGER');
    // Per-chat options: the connector's chatConfig values set for this chat, as JSON (NULL: none).
    if (!cols.some((c) => c.name === 'chat_options')) this.db.exec('ALTER TABLE threads ADD COLUMN chat_options TEXT');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS title_changes (
        id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, thread_id TEXT NOT NULL, old_title TEXT NOT NULL, new_title TEXT NOT NULL, undone_at INTEGER);
    `);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS auto_moves (
        id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, thread_id TEXT NOT NULL, project_id TEXT NOT NULL,
        project_name TEXT NOT NULL, confidence REAL NOT NULL, reason TEXT NOT NULL, undone_at INTEGER);
    `);
    // Project proposals (0.7.3): clusters of unsorted chats the manager suggests as a new project. Names and ids only, never chat text.
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS proposals (
        id TEXT PRIMARY KEY, ts INTEGER NOT NULL, name TEXT NOT NULL, description TEXT NOT NULL, members TEXT NOT NULL,
        member_key TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open', project_id TEXT, move_ids TEXT, undone_at INTEGER);
    `);
    // Organize jobs (0.7.4): kept in the database so a restart can pick up where it stopped. Titles, ids and suggestions; no message text.
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY, started_at INTEGER NOT NULL, status TEXT NOT NULL, json TEXT NOT NULL, chats TEXT NOT NULL);
    `);
    // Read-through sync (0.7.6): each import is a batch (its events use run id `sync-<id>`), so it can be undone without touching the log.
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sync_batches (id INTEGER PRIMARY KEY AUTOINCREMENT, thread_id TEXT NOT NULL, ts INTEGER NOT NULL, count INTEGER NOT NULL, undone_at INTEGER);
      CREATE TABLE IF NOT EXISTS sync_ignored (thread_id TEXT NOT NULL, hash TEXT NOT NULL, PRIMARY KEY (thread_id, hash));
    `);
    // Auth stage 1 (0.9.0): browser sessions (only a hash of the session id is stored) and revocable API tokens (hash only, shown once).
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS auth_sessions (id_hash TEXT PRIMARY KEY, created_at INTEGER NOT NULL, last_seen INTEGER NOT NULL, expires_at INTEGER NOT NULL, ua TEXT);
      CREATE TABLE IF NOT EXISTS api_tokens (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, hash TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL, last_used INTEGER, revoked_at INTEGER);
    `);
    // API tokens grew an expiry, a read-only flag and a masked hint (the last four characters) in 0.9.6.
    const tcols = (this.db.prepare('PRAGMA table_info(api_tokens)').all() as { name: string }[]).map((c) => c.name);
    if (!tcols.includes('expires_at')) this.db.exec('ALTER TABLE api_tokens ADD COLUMN expires_at INTEGER');
    if (!tcols.includes('read_only')) this.db.exec('ALTER TABLE api_tokens ADD COLUMN read_only INTEGER NOT NULL DEFAULT 0');
    if (!tcols.includes('hint')) this.db.exec('ALTER TABLE api_tokens ADD COLUMN hint TEXT');
    this.stats = new Stats(this.db);
    this.audit = new Audit(this.db);
    this.searchEnabled = this.initSearch();
    if (this.searchEnabled) this.backfillSearch();
  }

  // ---- full-text search over the event log (SQLite FTS5, same file, nothing leaves the server) ----

  private initSearch(): boolean {
    try {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS search_docs (
          id INTEGER PRIMARY KEY, thread_id TEXT NOT NULL, ref TEXT NOT NULL, kind TEXT NOT NULL,
          seq INTEGER NOT NULL, ts INTEGER NOT NULL, text TEXT NOT NULL);
        CREATE UNIQUE INDEX IF NOT EXISTS search_docs_ref ON search_docs (thread_id, ref);
        CREATE TABLE IF NOT EXISTS search_state (thread_id TEXT PRIMARY KEY, indexed_seq INTEGER NOT NULL);
        CREATE VIRTUAL TABLE IF NOT EXISTS search_fts USING fts5(text, content='search_docs', content_rowid='id', tokenize='unicode61 remove_diacritics 2');
        CREATE TRIGGER IF NOT EXISTS search_ai AFTER INSERT ON search_docs BEGIN
          INSERT INTO search_fts(rowid, text) VALUES (new.id, new.text); END;
        CREATE TRIGGER IF NOT EXISTS search_ad AFTER DELETE ON search_docs BEGIN
          INSERT INTO search_fts(search_fts, rowid, text) VALUES ('delete', old.id, old.text); END;
        CREATE TRIGGER IF NOT EXISTS search_au AFTER UPDATE ON search_docs BEGIN
          INSERT INTO search_fts(search_fts, rowid, text) VALUES ('delete', old.id, old.text);
          INSERT INTO search_fts(rowid, text) VALUES (new.id, new.text); END;
      `);
      return true;
    } catch {
      return false;
    }
  }

  /** Chats stored before the index existed, or cut off by a crash mid-run, are indexed again from their log. */
  private backfillSearch(): void {
    const rows = this.db
      .prepare(
        `SELECT e.thread_id AS id FROM events e LEFT JOIN search_state s ON s.thread_id = e.thread_id
         GROUP BY e.thread_id HAVING MAX(e.seq) > COALESCE(MAX(s.indexed_seq), 0)`,
      )
      .all() as { id: string }[];
    for (const r of rows) this.reindexThread(r.id);
  }

  reindexThread(threadId: string): void {
    if (!this.searchEnabled) return;
    this.db.prepare('DELETE FROM search_docs WHERE thread_id=?').run(threadId);
    this.pending.delete(threadId);
    let last = 0;
    for (const e of this.events(threadId)) {
      this.indexEvent(e);
      last = e.seq;
    }
    this.flushPending(threadId, undefined, last);
  }

  private putDoc(threadId: string, ref: string, p: Pending): void {
    // What is searchable is what is read: an assistant text that is an Agent Zero heading/content wrapper is indexed unwrapped, whichever way the message was closed (it
    // may have been cut off by a stop or a failed run, with no TEXT_MESSAGE_END).
    const secs = p.kind === 'assistant' ? unwrapHeading(p.text) : null;
    const text = (p.name ? `${p.name} ` : '') + (secs ? sectionsToText(secs) : p.text);
    if (!text.trim()) return;
    this.db
      .prepare(
        `INSERT INTO search_docs (thread_id, ref, kind, seq, ts, text) VALUES (?,?,?,?,?,?)
         ON CONFLICT (thread_id, ref) DO UPDATE SET kind=excluded.kind, seq=excluded.seq, ts=excluded.ts, text=excluded.text`,
      )
      .run(threadId, ref, p.kind, p.seq, p.ts, text);
  }

  /** Write finished items to the index (one ref, or all of the thread's) and, at a safe point, mark how far it got. */
  private flushPending(threadId: string, ref: string | undefined, doneSeq?: number): void {
    const open = this.pending.get(threadId);
    if (open) {
      for (const [k, p] of [...open]) {
        if (ref !== undefined && k !== ref) continue;
        this.putDoc(threadId, k, p);
        open.delete(k);
      }
      if (!open.size) this.pending.delete(threadId);
    }
    if (doneSeq !== undefined) {
      this.db.prepare('INSERT INTO search_state (thread_id, indexed_seq) VALUES (?,?) ON CONFLICT (thread_id) DO UPDATE SET indexed_seq=excluded.indexed_seq').run(threadId, doneSeq);
    }
  }

  private indexEvent(e: AnyStoredEvent): void {
    const open = (this.pending.get(e.threadId) ?? this.pending.set(e.threadId, new Map()).get(e.threadId))!;
    switch (e.type) {
      case 'USER_MESSAGE':
        this.putDoc(e.threadId, `u:${e.seq}`, { kind: 'user', seq: e.seq, ts: e.ts, text: e.text });
        this.flushPending(e.threadId, undefined, e.seq);
        break;
      case 'TEXT_MESSAGE_START':
        if (!open.has(`m:${e.messageId}`)) open.set(`m:${e.messageId}`, { kind: 'assistant', seq: e.seq, ts: e.ts, text: '' });
        break;
      case 'TEXT_MESSAGE_CONTENT':
      case 'TEXT_MESSAGE_SNAPSHOT': {
        const p = open.get(`m:${e.messageId}`) ?? { kind: 'assistant' as const, seq: e.seq, ts: e.ts, text: '' };
        p.text = e.type === 'TEXT_MESSAGE_SNAPSHOT' ? e.text : p.text + e.delta;
        open.set(`m:${e.messageId}`, p);
        break;
      }
      case 'TEXT_MESSAGE_END': {
        const p = open.get(`m:${e.messageId}`);
        if (p) {
          const secs = unwrapHeading(p.text);
          if (secs) p.text = sectionsToText(secs);
        }
        this.flushPending(e.threadId, `m:${e.messageId}`);
        break;
      }
      case 'TOOL_CALL_START':
        open.set(`t:${e.toolCallId}`, { kind: 'tool', seq: e.seq, ts: e.ts, text: '', name: e.name });
        break;
      case 'TOOL_CALL_ARGS': {
        const p = open.get(`t:${e.toolCallId}`);
        if (p && p.text.length < 4000) p.text += e.delta;
        break;
      }
      case 'TOOL_CALL_END':
        this.flushPending(e.threadId, `t:${e.toolCallId}`);
        break;
      case 'RUN_FINISHED':
      case 'RUN_ERROR':
        this.flushPending(e.threadId, undefined, e.seq);
        break;
    }
  }

  /** Words become prefix terms ("back rest" finds "backup restore"); anything FTS5 would read as syntax is dropped. */
  private matchQuery(q: string): string | null {
    const words = q.match(/[\p{L}\p{N}_]+/gu)?.slice(0, 8);
    return words?.length ? words.map((w) => `"${w}"*`).join(' ') : null;
  }

  search(q: string, o: SearchOpts = {}): SearchHit[] {
    if (!this.searchEnabled) return [];
    const match = this.matchQuery(q);
    if (!match) return [];
    const where = ['search_fts MATCH ?'];
    const args: (string | number)[] = [match];
    if (o.agent) { where.push('t.agent_id = ?'); args.push(o.agent); }
    if (o.project) { where.push('t.project_id = ?'); args.push(o.project); }
    if (o.after) { where.push('d.ts > ?'); args.push(o.after); }
    args.push(Math.min(Math.max(o.limit ?? 30, 1), 100));
    const rows = this.db
      .prepare(
        `SELECT d.thread_id AS threadId, t.title AS title, t.agent_id AS agentId, t.project_id AS projectId,
                d.kind AS kind, d.seq AS seq, d.ts AS ts,
                snippet(search_fts, 0, '${MARK_OPEN}', '${MARK_CLOSE}', '…', 24) AS snippet
         FROM search_fts JOIN search_docs d ON d.id = search_fts.rowid JOIN threads t ON t.id = d.thread_id
         WHERE ${where.join(' AND ')} ORDER BY bm25(search_fts), d.ts DESC LIMIT ?`,
      )
      .all(...args) as SearchHit[];
    return rows.map((r) => ({ ...r, snippet: escapeHtml(r.snippet).replaceAll(MARK_OPEN, '<mark>').replaceAll(MARK_CLOSE, '</mark>') }));
  }

  /** Small non-secret hub settings (the management LLM block). Secrets are never stored here. */
  getSetting(key: string): string | undefined {
    return (this.db.prepare('SELECT value FROM settings WHERE key=?').get(key) as { value: string } | undefined)?.value;
  }

  setSetting(key: string, value: string | null): void {
    if (value === null) this.db.prepare('DELETE FROM settings WHERE key=?').run(key);
    else this.db.prepare('INSERT INTO settings (key, value) VALUES (?,?) ON CONFLICT (key) DO UPDATE SET value=excluded.value').run(key, value);
  }

  /** Agents added from the page (managed mode, docs/AGENT-LIFECYCLE-DESIGN.md). Options hold no secrets: those are in the secret store. */
  listAgents(): AgentConfig[] {
    const rows = this.db.prepare('SELECT id, name, type, options, history, color FROM agents ORDER BY created_at, id').all() as { id: string; name: string | null; type: string; options: string; history: string | null; color: string | null }[];
    return rows.map((r) => ({ id: r.id, type: r.type, options: (() => { try { return JSON.parse(r.options) as Record<string, unknown>; } catch { return {}; } })(), ...(r.name ? { name: r.name } : {}), ...(r.history === 'none' || r.history === 'full' ? { history: r.history } : {}), ...(r.color ? { color: r.color } : {}) }));
  }
  putAgent(a: AgentConfig, now = Date.now()): void {
    this.db.prepare('INSERT INTO agents (id, name, type, options, history, color, created_at) VALUES (?,?,?,?,?,?,?) ON CONFLICT (id) DO UPDATE SET name=excluded.name, type=excluded.type, options=excluded.options, history=excluded.history, color=excluded.color')
      .run(a.id, a.name ?? null, a.type, JSON.stringify(a.options ?? {}), a.history ?? null, a.color ?? null, now);
  }
  deleteAgent(id: string): boolean { return this.db.prepare('DELETE FROM agents WHERE id=?').run(id).changes > 0; }

  getSecretRow(name: string) { return this.db.prepare('SELECT name, envelope, hint, updated_at FROM secrets WHERE name=?').get(name) as { name: string; envelope: string; hint: string; updated_at: number } | undefined; }
  listSecretRows() { return this.db.prepare('SELECT name, envelope, hint, updated_at FROM secrets ORDER BY name').all() as { name: string; envelope: string; hint: string; updated_at: number }[]; }
  putSecretRow(name: string, envelope: string, hint: string): void {
    this.db.prepare('INSERT INTO secrets (name, envelope, hint, updated_at) VALUES (?,?,?,?) ON CONFLICT (name) DO UPDATE SET envelope=excluded.envelope, hint=excluded.hint, updated_at=excluded.updated_at').run(name, envelope, hint, Date.now());
  }
  deleteSecretRow(name: string): void { this.db.prepare('DELETE FROM secrets WHERE name=?').run(name); }

  createProject(id: string, name: string): ProjectRow {
    const createdAt = Date.now();
    const n = name.trim().slice(0, 60);
    this.db.prepare('INSERT INTO projects (id, name, created_at) VALUES (?,?,?)').run(id, n, createdAt);
    return { id, name: n, createdAt };
  }

  getProject(id: string): ProjectRow | undefined {
    return this.db.prepare('SELECT id, name, created_at AS createdAt FROM projects WHERE id=?').get(id) as ProjectRow | undefined;
  }

  listProjects(): ProjectRow[] {
    return this.db
      .prepare(
        'SELECT p.id, p.name, p.created_at AS createdAt, (SELECT COUNT(*) FROM threads t WHERE t.project_id = p.id) AS chats ' +
          'FROM projects p ORDER BY p.name COLLATE NOCASE',
      )
      .all() as ProjectRow[];
  }

  renameProject(id: string, name: string): void {
    this.db.prepare('UPDATE projects SET name=? WHERE id=?').run(name.trim().slice(0, 60), id);
  }

  /** Deleting a project never deletes chats: they go back to "no project". */
  deleteProject(id: string): void {
    // Chats the auto-organizer filed there become eligible again; chats the user put there keep their "user decided" mark.
    this.db.prepare("UPDATE threads SET project_id=NULL, project_source=CASE WHEN project_source='user' THEN 'user' ELSE NULL END WHERE project_id=?").run(id);
    this.db.prepare('DELETE FROM projects WHERE id=?').run(id);
  }

  /**
   * Delete a chat for good: the thread, its event log, its search index and every per-chat row (rename and auto-move logs, sync batches,
   * the activity timeline). Usage numbers (`message_stats`, `manager_usage`) are kept: they hold no text and keep the totals right.
   * One transaction, so a chat is never half deleted. Returns false for an unknown chat.
   */
  deleteThread(id: string): boolean {
    if (!this.getThread(id)) return false;
    this.db.exec('BEGIN');
    try {
      for (const t of ['events', 'title_changes', 'auto_moves', 'sync_batches', 'sync_ignored', 'activity']) this.db.prepare(`DELETE FROM ${t} WHERE thread_id=?`).run(id);
      if (this.searchEnabled) { this.db.prepare('DELETE FROM search_docs WHERE thread_id=?').run(id); this.db.prepare('DELETE FROM search_state WHERE thread_id=?').run(id); }
      this.db.prepare('DELETE FROM threads WHERE id=?').run(id);
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
    this.pending.delete(id);
    return true;
  }

  /** A move by the user (the default) also marks the chat as decided, so the auto-organizer leaves it alone, even when they ungroup it. */
  setThreadProject(threadId: string, projectId: string | null, source: ProjectSource = 'user'): void {
    this.db.prepare('UPDATE threads SET project_id=?, project_source=? WHERE id=?').run(projectId, source, threadId);
  }

  /** A rename. By hand (the default) it marks the title as the user's, which the auto-titler never overwrites. */
  setThreadTitle(threadId: string, title: string, source: 'user' | 'auto' | 'default' = 'user'): void {
    this.db.prepare('UPDATE threads SET title=?, title_source=? WHERE id=?').run(title.slice(0, 120), source, threadId);
  }

  /** Chats whose title the auto-titler may look at: not named by the user or by it, an assistant reply, quiet, and changed since last asked. */
  titleCandidates(settledBefore: number, limit = 10): AutoCandidate[] {
    return this.db
      .prepare(
        `SELECT * FROM (
           SELECT id, title,
             (SELECT COALESCE(MAX(seq), 0) FROM events e WHERE e.thread_id = threads.id) AS lastSeq,
             (SELECT COALESCE(MAX(ts), 0) FROM events e WHERE e.thread_id = threads.id) AS lastAt,
             title_checked_seq AS checked, created_at
           FROM threads
           WHERE (title_source IS NULL OR title_source = 'default')
             AND EXISTS (SELECT 1 FROM events e WHERE e.thread_id = threads.id AND e.type IN ('TEXT_MESSAGE_START', 'TEXT_MESSAGE_SNAPSHOT'))
         ) WHERE lastAt <= ? AND (checked IS NULL OR lastSeq > checked)
         ORDER BY created_at DESC LIMIT ?`,
      )
      .all(settledBefore, limit) as AutoCandidate[];
  }

  markTitleChecked(threadId: string, seq: number): void {
    this.db.prepare('UPDATE threads SET title_checked_seq=? WHERE id=?').run(seq, threadId);
  }

  /** Rename a chat on the auto-titler's say-so, and log the old title. Refuses a title the user set, or no change. */
  autoTitle(threadId: string, newTitle: string): TitleChange | undefined {
    const t = this.getThread(threadId);
    if (!t || t.titleSource === 'user' || t.titleSource === 'auto' || !newTitle.trim() || newTitle === t.title) return undefined;
    this.db.exec('BEGIN');
    try {
      const r = this.db.prepare("UPDATE threads SET title=?, title_source='auto' WHERE id=? AND (title_source IS NULL OR title_source='default')").run(newTitle.slice(0, 120), threadId);
      if (Number(r.changes) !== 1) { this.db.exec('ROLLBACK'); return undefined; }
      const ins = this.db.prepare('INSERT INTO title_changes (ts, thread_id, old_title, new_title) VALUES (?,?,?,?)').run(Date.now(), threadId, t.title, newTitle.slice(0, 120));
      this.db.exec('COMMIT');
      return this.getTitleChange(Number(ins.lastInsertRowid));
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  getTitleChange(id: number): TitleChange | undefined {
    return this.db.prepare('SELECT id, ts, thread_id AS threadId, old_title AS oldTitle, new_title AS newTitle, undone_at AS undoneAt FROM title_changes WHERE id=?').get(id) as TitleChange | undefined;
  }

  listTitleChanges(limit = 30, afterId = 0): TitleChange[] {
    return this.db
      .prepare('SELECT id, ts, thread_id AS threadId, old_title AS oldTitle, new_title AS newTitle, undone_at AS undoneAt FROM title_changes WHERE id > ? ORDER BY id DESC LIMIT ?')
      .all(afterId, Math.min(100, Math.max(1, limit))) as TitleChange[];
  }

  /** Restore the old title and mark it as the user's, so the auto-titler does not rename the chat again. */
  undoTitleChange(id: number): { ok: true; change: TitleChange } | { ok: false; status: 404 | 409; error: string } {
    const c = this.getTitleChange(id);
    if (!c) return { ok: false, status: 404, error: 'unknown automatic rename' };
    if (c.undoneAt) return { ok: false, status: 409, error: 'already undone' };
    const t = this.getThread(c.threadId);
    if (!t || t.title !== c.newTitle || t.titleSource !== 'auto') return { ok: false, status: 409, error: 'the chat was renamed since, so there is nothing to undo' };
    this.setThreadTitle(c.threadId, c.oldTitle, 'user');
    this.db.prepare('UPDATE title_changes SET undone_at=? WHERE id=?').run(Date.now(), id);
    return { ok: true, change: this.getTitleChange(id)! };
  }

  setAutoDismissed(threadId: string, dismissed: boolean): void {
    this.db.prepare('UPDATE threads SET auto_dismissed=? WHERE id=?').run(dismissed ? 1 : 0, threadId);
  }

  /**
   * Chats the auto-organizer may look at: no project, nobody decided for them, not dismissed, at least one assistant reply,
   * quiet since `settledBefore`, and changed since the last time they were checked.
   */
  autoCandidates(settledBefore: number, limit = 10): AutoCandidate[] {
    return this.db
      .prepare(
        `SELECT * FROM (
           SELECT id, title,
             (SELECT COALESCE(MAX(seq), 0) FROM events e WHERE e.thread_id = threads.id) AS lastSeq,
             (SELECT COALESCE(MAX(ts), 0) FROM events e WHERE e.thread_id = threads.id) AS lastAt,
             auto_checked_seq AS checked, created_at
           FROM threads
           WHERE project_id IS NULL AND project_source IS NULL AND auto_dismissed = 0
             AND EXISTS (SELECT 1 FROM events e WHERE e.thread_id = threads.id AND e.type IN ('TEXT_MESSAGE_START', 'TEXT_MESSAGE_SNAPSHOT'))
         ) WHERE lastAt <= ? AND (checked IS NULL OR lastSeq > checked)
         ORDER BY created_at DESC LIMIT ?`,
      )
      .all(settledBefore, limit) as AutoCandidate[];
  }

  /** Remember the state of the chat we asked about, so an unchanged chat is not asked about again (also after a restart). */
  markAutoChecked(threadId: string, seq: number): void {
    this.db.prepare('UPDATE threads SET auto_checked_seq=? WHERE id=?').run(seq, threadId);
  }

  /** File a chat into an existing project on the auto-organizer's say-so, and log it. Refuses anything the guards forbid. */
  autoMove(threadId: string, projectId: string, confidence: number, reason: string): AutoMove | undefined {
    const p = this.getProject(projectId);
    if (!p) return undefined;
    this.db.exec('BEGIN');
    try {
      const r = this.db
        .prepare("UPDATE threads SET project_id=?, project_source='auto' WHERE id=? AND project_id IS NULL AND project_source IS NULL AND auto_dismissed=0")
        .run(projectId, threadId);
      if (Number(r.changes) !== 1) { this.db.exec('ROLLBACK'); return undefined; }
      const ins = this.db
        .prepare('INSERT INTO auto_moves (ts, thread_id, project_id, project_name, confidence, reason) VALUES (?,?,?,?,?,?)')
        .run(Date.now(), threadId, projectId, p.name, confidence, reason.slice(0, 200));
      this.db.exec('COMMIT');
      try { this.stats.recordActivity('chat_moved', this.getThread(threadId)?.agentId ?? null, threadId, p.name); } catch { /* bookkeeping only */ }
      return this.getAutoMove(Number(ins.lastInsertRowid));
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  getAutoMove(id: number): AutoMove | undefined {
    return this.db
      .prepare(`SELECT m.id, m.ts, m.thread_id AS threadId, COALESCE((SELECT title FROM threads WHERE id = m.thread_id), '(deleted chat)') AS title,
                       m.project_id AS projectId, m.project_name AS projectName, m.confidence, m.reason, m.undone_at AS undoneAt
                FROM auto_moves m WHERE m.id=?`)
      .get(id) as AutoMove | undefined;
  }

  /** Recent automatic moves, newest first; `afterId` returns only newer ones (for the toast). */
  listAutoMoves(limit = 30, afterId = 0): AutoMove[] {
    return this.db
      .prepare(`SELECT m.id, m.ts, m.thread_id AS threadId, COALESCE((SELECT title FROM threads WHERE id = m.thread_id), '(deleted chat)') AS title,
                       m.project_id AS projectId, m.project_name AS projectName, m.confidence, m.reason, m.undone_at AS undoneAt
                FROM auto_moves m WHERE m.id > ? ORDER BY m.id DESC LIMIT ?`)
      .all(afterId, Math.min(100, Math.max(1, limit))) as AutoMove[];
  }

  /** Put the chat back to "no project", mark it dismissed so it is not sorted again, and mark the log entry. */
  undoAutoMove(id: number): { ok: true; move: AutoMove } | { ok: false; status: 404 | 409; error: string } {
    const m = this.getAutoMove(id);
    if (!m) return { ok: false, status: 404, error: 'unknown automatic move' };
    if (m.undoneAt) return { ok: false, status: 409, error: 'already undone' };
    const t = this.getThread(m.threadId);
    if (!t || t.projectId !== m.projectId || t.projectSource !== 'auto') return { ok: false, status: 409, error: 'the chat was moved since, so there is nothing to undo' };
    this.db.prepare('UPDATE threads SET project_id=NULL, project_source=NULL, auto_dismissed=1 WHERE id=?').run(m.threadId);
    this.db.prepare('UPDATE auto_moves SET undone_at=? WHERE id=?').run(Date.now(), id);
    return { ok: true, move: this.getAutoMove(id)! };
  }

  // ---- auth: sessions and API tokens ----

  createAuthSession(idHash: string, now: number, ttlMs: number, ua: string): void {
    this.db.prepare('DELETE FROM auth_sessions WHERE expires_at < ?').run(now);
    this.db.prepare('INSERT INTO auth_sessions (id_hash, created_at, last_seen, expires_at, ua) VALUES (?,?,?,?,?)').run(idHash, now, now, now + ttlMs, ua);
  }
  /** Is this session valid? Slides the expiry forward (at most once a day, to avoid a write per request). */
  touchAuthSession(idHash: string, now: number, ttlMs: number): boolean {
    const r = this.db.prepare('SELECT last_seen, expires_at FROM auth_sessions WHERE id_hash=?').get(idHash) as { last_seen: number; expires_at: number } | undefined;
    if (!r || r.expires_at < now) return false;
    if (now - r.last_seen > 86_400_000) this.db.prepare('UPDATE auth_sessions SET last_seen=?, expires_at=? WHERE id_hash=?').run(now, now + ttlMs, idHash);
    return true;
  }
  /** Every session signed out and every API token revoked (the access token changed). */
  revokeAllAccess(now: number): { sessions: number; apiTokens: number } {
    return {
      sessions: Number(this.db.prepare('DELETE FROM auth_sessions').run().changes),
      apiTokens: Number(this.db.prepare('UPDATE api_tokens SET revoked_at=? WHERE revoked_at IS NULL').run(now).changes),
    };
  }
  deleteAuthSession(idHash: string): void { this.db.prepare('DELETE FROM auth_sessions WHERE id_hash=?').run(idHash); }
  authSessionCount(): number { return Number((this.db.prepare('SELECT COUNT(*) AS n FROM auth_sessions').get() as { n: number }).n); }

  createApiToken(name: string, hash: string, now: number, o: { expiresAt?: number | null; readOnly?: boolean; hint?: string } = {}): number {
    return Number(this.db.prepare('INSERT INTO api_tokens (name, hash, created_at, expires_at, read_only, hint) VALUES (?,?,?,?,?,?)').run(name, hash, now, o.expiresAt ?? null, o.readOnly ? 1 : 0, o.hint ?? null).lastInsertRowid);
  }
  /** The token if it is live (not revoked, not expired): its id and whether it may only read. Records when it was last used, at most once a minute. */
  useApiToken(hash: string, now: number): { id: number; readOnly: boolean } | undefined {
    const r = this.db.prepare('SELECT id, read_only AS ro, last_used AS lu, expires_at AS exp FROM api_tokens WHERE hash=? AND revoked_at IS NULL').get(hash) as { id: number; ro: number; lu: number | null; exp: number | null } | undefined;
    if (!r || (r.exp !== null && r.exp <= now)) return undefined;
    if (r.lu === null || now - r.lu >= 60_000) this.db.prepare('UPDATE api_tokens SET last_used=? WHERE id=?').run(now, r.id);
    return { id: r.id, readOnly: !!r.ro };
  }
  /** What the Security tab lists: never the token and never its hash, only a masked hint. Revoked tokens are gone; expired ones stay, marked, until revoked. */
  listApiTokens(now = Date.now()): { id: number; name: string; hint: string | null; createdAt: number; lastUsed: number | null; expiresAt: number | null; readOnly: boolean; expired: boolean }[] {
    const rows = this.db.prepare('SELECT id, name, hint, created_at AS createdAt, last_used AS lastUsed, expires_at AS expiresAt, read_only AS ro FROM api_tokens WHERE revoked_at IS NULL ORDER BY id DESC').all() as { id: number; name: string; hint: string | null; createdAt: number; lastUsed: number | null; expiresAt: number | null; ro: number }[];
    return rows.map((r) => ({ id: r.id, name: r.name, hint: r.hint, createdAt: r.createdAt, lastUsed: r.lastUsed, expiresAt: r.expiresAt, readOnly: !!r.ro, expired: r.expiresAt !== null && r.expiresAt <= now }));
  }
  revokeApiToken(id: number, now: number): boolean {
    return Number(this.db.prepare('UPDATE api_tokens SET revoked_at=? WHERE id=? AND revoked_at IS NULL').run(now, id).changes) === 1;
  }

  // ---- organize jobs ----

  saveJob(job: { id: string; startedAt: number; status: string }, chats: { id: string; title: string }[]): void {
    this.db.prepare('INSERT INTO jobs (id, started_at, status, json, chats) VALUES (?,?,?,?,?) ON CONFLICT (id) DO UPDATE SET status=excluded.status, json=excluded.json, chats=excluded.chats')
      .run(job.id, job.startedAt, job.status, JSON.stringify(job), JSON.stringify(chats));
    this.db.prepare('DELETE FROM jobs WHERE id NOT IN (SELECT id FROM jobs ORDER BY started_at DESC LIMIT 5)').run();
  }

  loadJobs(): { job: unknown; chats: { id: string; title: string }[] }[] {
    return (this.db.prepare('SELECT json, chats FROM jobs ORDER BY started_at ASC').all() as { json: string; chats: string }[])
      .map((r) => ({ job: JSON.parse(r.json), chats: JSON.parse(r.chats) }));
  }

  // ---- project proposals ----

  /** Unsorted chats a proposal may draw on: no project, nobody decided for them, an assistant reply; newest first. */
  proposalCandidates(limit = 40): { id: string; title: string }[] {
    return this.db
      .prepare(
        `SELECT id, title FROM threads WHERE project_id IS NULL AND project_source IS NULL
           AND EXISTS (SELECT 1 FROM events e WHERE e.thread_id = threads.id AND e.type IN ('TEXT_MESSAGE_START', 'TEXT_MESSAGE_SNAPSHOT'))
         ORDER BY created_at DESC LIMIT ?`,
      )
      .all(limit) as { id: string; title: string }[];
  }

  private static memberKey(ids: string[]): string { return [...ids].sort().join(','); }

  /** Names of dismissed proposals, to feed back to the model. */
  dismissedProposalNames(): string[] {
    return (this.db.prepare("SELECT name FROM proposals WHERE status='dismissed' ORDER BY ts DESC LIMIT 20").all() as { name: string }[]).map((r) => r.name);
  }

  /** Replace the open proposals with a fresh set; one the user dismissed before (same members, or same name) is not stored again. */
  storeProposals(list: { name: string; description: string; members: { threadId: string; confidence: number }[] }[]): Proposal[] {
    this.db.prepare("DELETE FROM proposals WHERE status='open'").run();
    const dis = this.db.prepare("SELECT name, member_key FROM proposals WHERE status='dismissed'").all() as { name: string; member_key: string }[];
    const keys = new Set(dis.map((d) => d.member_key)), names = new Set(dis.map((d) => d.name.toLowerCase()));
    const ins = this.db.prepare('INSERT INTO proposals (id, ts, name, description, members, member_key) VALUES (?,?,?,?,?,?)');
    for (const p of list) {
      const key = Store.memberKey(p.members.map((m) => m.threadId));
      if (keys.has(key) || names.has(p.name.toLowerCase())) continue;
      ins.run(randomUUID(), Date.now(), p.name, p.description, JSON.stringify(p.members), key);
    }
    return this.listProposals();
  }

  private toProposal(r: { id: string; ts: number; name: string; description: string; members: string; status: Proposal['status']; project_id: string | null; undone_at: number | null }): Proposal {
    const members = (JSON.parse(r.members) as { threadId: string; confidence: number }[]).map((m) => ({ ...m, title: this.getThread(m.threadId)?.title }));
    return { id: r.id, ts: r.ts, name: r.name, description: r.description, members, status: r.status, projectId: r.project_id, undoneAt: r.undone_at };
  }

  /** Open proposals with only the members that are still unsorted; a proposal left with fewer than `minMembers` is hidden. */
  listProposals(minMembers = 3): Proposal[] {
    const rows = this.db.prepare("SELECT * FROM proposals WHERE status='open' ORDER BY ts DESC, name").all() as Parameters<Store['toProposal']>[0][];
    return rows.map((r) => this.toProposal(r)).map((p) => ({
      ...p, members: p.members.filter((m) => { const t = this.getThread(m.threadId); return t && !t.projectId && !t.projectSource; }),
    })).filter((p) => p.members.length >= minMembers);
  }

  getProposal(id: string): Proposal | undefined {
    const r = this.db.prepare('SELECT * FROM proposals WHERE id=?').get(id) as Parameters<Store['toProposal']>[0] | undefined;
    return r ? this.toProposal(r) : undefined;
  }

  dismissProposal(id: string): boolean {
    return Number(this.db.prepare("UPDATE proposals SET status='dismissed' WHERE id=? AND status='open'").run(id).changes) === 1;
  }

  /**
   * Create the project and file the members that are still unsorted, each logged like an automatic move (so the Auto-sorted list and
   * its Undo cover it). One transaction. Returns undefined when the proposal is not open or fewer than `minMembers` are left.
   */
  acceptProposal(id: string, name: string | undefined, minMembers = 3): { project: ProjectRow; moves: AutoMove[] } | undefined {
    const p = this.getProposal(id);
    if (!p || p.status !== 'open') return undefined;
    const live = this.listProposals(minMembers).find((x) => x.id === id);
    if (!live) return undefined;
    const pname = (name ?? p.name).trim().slice(0, 60) || p.name;
    this.db.exec('BEGIN');
    try {
      const project = this.createProject(randomUUID(), pname);
      const moveIds: number[] = [];
      for (const m of live.members) {
        const r = this.db.prepare("UPDATE threads SET project_id=?, project_source='auto' WHERE id=? AND project_id IS NULL AND project_source IS NULL").run(project.id, m.threadId);
        if (Number(r.changes) !== 1) continue;
        const ins = this.db.prepare('INSERT INTO auto_moves (ts, thread_id, project_id, project_name, confidence, reason) VALUES (?,?,?,?,?,?)')
          .run(Date.now(), m.threadId, project.id, project.name, m.confidence, 'accepted proposal');
        moveIds.push(Number(ins.lastInsertRowid));
      }
      this.db.prepare("UPDATE proposals SET status='accepted', project_id=?, move_ids=? WHERE id=?").run(project.id, JSON.stringify(moveIds), id);
      this.db.exec('COMMIT');
      return { project, moves: moveIds.map((i) => this.getAutoMove(i)!) };
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }

  /** Undo an accepted proposal: every move back to "no project" and the project removed if nothing else was put in it. */
  undoProposal(id: string): { ok: true } | { ok: false; status: 404 | 409; error: string } {
    const r = this.db.prepare('SELECT status, project_id, move_ids, undone_at FROM proposals WHERE id=?').get(id) as { status: string; project_id: string | null; move_ids: string | null; undone_at: number | null } | undefined;
    if (!r) return { ok: false, status: 404, error: 'unknown proposal' };
    if (r.status !== 'accepted' || r.undone_at) return { ok: false, status: 409, error: 'nothing to undo' };
    for (const mid of JSON.parse(r.move_ids ?? '[]') as number[]) this.undoAutoMove(mid);
    const rest = r.project_id ? Number((this.db.prepare('SELECT COUNT(*) AS n FROM threads WHERE project_id=?').get(r.project_id) as { n: number }).n) : 0;
    if (r.project_id && !rest) this.db.prepare('DELETE FROM projects WHERE id=?').run(r.project_id);
    this.db.prepare("UPDATE proposals SET status='dismissed', undone_at=? WHERE id=?").run(Date.now(), id);
    return { ok: true };
  }

  createThread(id: string, agentId: string, title: string, projectId: string | null = null): ThreadRow {
    const createdAt = Date.now();
    this.db
      .prepare('INSERT INTO threads (id, agent_id, title, created_at, project_id, project_source) VALUES (?,?,?,?,?,?)')
      .run(id, agentId, title.slice(0, 80), createdAt, projectId, projectId ? 'user' : null);
    return { id, agentId, title: title.slice(0, 80), createdAt, projectId, lastSeq: 0, lastAt: 0, projectSource: projectId ? 'user' : null, autoDismissed: false, titleSource: 'default' };
  }

  getThread(id: string): ThreadRow | undefined {
    const r = this.db.prepare(`SELECT ${THREAD_COLS} FROM threads WHERE id=?`).get(id);
    return r ? toThread(r) : undefined;
  }

  /** The options set for a chat; what they mean is the connector's business. */
  chatOptions(threadId: string): Record<string, unknown> {
    const r = this.db.prepare('SELECT chat_options AS o FROM threads WHERE id=?').get(threadId) as { o: string | null } | undefined;
    try { const j = JSON.parse(r?.o ?? '{}'); return j && typeof j === 'object' && !Array.isArray(j) ? j : {}; } catch { return {}; }
  }

  setChatOptions(threadId: string, options: Record<string, unknown>): void {
    this.db.prepare('UPDATE threads SET chat_options=? WHERE id=?').run(Object.keys(options).length ? JSON.stringify(options) : null, threadId);
  }

  /** Chats by latest activity (their newest event), newest first; a chat without events counts from its creation. */
  listThreads(): ThreadRow[] {
    return this.db
      .prepare(`SELECT ${THREAD_COLS} FROM threads ORDER BY MAX(lastAt, createdAt) DESC, createdAt DESC LIMIT 500`)
      .all()
      .map(toThread);
  }

  /** The newest run-level event of a chat: a RUN_STARTED with nothing after it is a run that never closed. */
  lastRunEvent(threadId: string): { type: string; runId: string } | undefined {
    const r = this.db.prepare("SELECT type, run_id FROM events WHERE thread_id=? AND type IN ('RUN_STARTED','RUN_FINISHED','RUN_ERROR') ORDER BY seq DESC LIMIT 1").get(threadId) as { type: string; run_id: string } | undefined;
    return r ? { type: r.type, runId: r.run_id } : undefined;
  }

  nextSeq(threadId: string): number {
    const r = this.db.prepare('SELECT COALESCE(MAX(seq),0)+1 AS n FROM events WHERE thread_id=?').get(threadId) as { n: number };
    return r.n;
  }

  append(e: AnyStoredEvent): void {
    this.db.prepare('INSERT INTO events VALUES (?,?,?,?,?,?)').run(e.threadId, e.seq, e.runId, e.type, JSON.stringify(e), e.ts);
    if (this.searchEnabled) {
      try {
        this.indexEvent(e);
      } catch {
        // search must never cost us an event; the next start re-indexes this chat from the log
      }
    }
  }

  /** The log of a chat, oldest first. Events of an undone sync import stay in the table (it is append-only) but are not returned. */
  events(threadId: string, after = 0): AnyStoredEvent[] {
    const rows = this.db.prepare('SELECT json FROM events WHERE thread_id=? AND seq>? ORDER BY seq').all(threadId, after) as { json: string }[];
    const undone = new Set((this.db.prepare('SELECT id FROM sync_batches WHERE thread_id=? AND undone_at IS NOT NULL').all(threadId) as { id: number }[]).map((b) => `sync-${b.id}`));
    const all = rows.map((r) => JSON.parse(r.json) as AnyStoredEvent);
    return undone.size ? all.filter((e) => !undone.has(e.runId)) : all;
  }

  /** Add the agent's turns that this chat lacks, as one batch of events marked `fromAgent`, with the agent's own timestamps when known. */
  importTurns(threadId: string, turns: { role: 'user' | 'assistant'; text: string; ts?: number }[]): { batch: number; count: number } {
    const now = Date.now();
    this.db.exec('BEGIN');
    try {
      const b = this.db.prepare('INSERT INTO sync_batches (thread_id, ts, count) VALUES (?,?,?)').run(threadId, now, turns.length);
      const batch = Number(b.lastInsertRowid), runId = `sync-${batch}`;
      let i = 0;
      for (const t of turns) {
        const ts = t.ts ?? now, id = `${runId}-${i++}`;
        const ev = (e: object) => this.append({ ...e, seq: this.nextSeq(threadId), threadId, runId, ts, fromAgent: true } as AnyStoredEvent);
        if (t.role === 'user') ev({ type: 'USER_MESSAGE', text: t.text });
        else { ev({ type: 'TEXT_MESSAGE_START', messageId: id, role: 'assistant' }); ev({ type: 'TEXT_MESSAGE_SNAPSHOT', messageId: id, text: t.text }); ev({ type: 'TEXT_MESSAGE_END', messageId: id }); }
      }
      this.db.exec('COMMIT');
      return { batch, count: turns.length };
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }

  syncIgnored(threadId: string): Set<string> {
    return new Set((this.db.prepare('SELECT hash FROM sync_ignored WHERE thread_id=?').all(threadId) as { hash: string }[]).map((r) => r.hash));
  }

  /** Undo an import: its events are hidden, and the turns are remembered so the next sync does not bring them back. */
  undoSync(threadId: string, batch: number, hashes: string[]): boolean {
    const r = this.db.prepare('UPDATE sync_batches SET undone_at=? WHERE id=? AND thread_id=? AND undone_at IS NULL').run(Date.now(), batch, threadId);
    if (Number(r.changes) !== 1) return false;
    for (const h of hashes) this.db.prepare('INSERT OR IGNORE INTO sync_ignored (thread_id, hash) VALUES (?,?)').run(threadId, h);
    return true;
  }

  /** The turns of one import batch, for undo. */
  batchTurns(threadId: string, batch: number): { role: string; text: string }[] {
    const rows = this.db.prepare('SELECT json FROM events WHERE thread_id=? AND run_id=? ORDER BY seq').all(threadId, `sync-${batch}`) as { json: string }[];
    const out: { role: string; text: string }[] = [];
    for (const r of rows) { const e = JSON.parse(r.json); if (e.type === 'USER_MESSAGE') out.push({ role: 'user', text: e.text }); else if (e.type === 'TEXT_MESSAGE_SNAPSHOT') out.push({ role: 'assistant', text: e.text }); }
    return out;
  }

  /** Conversation turns reconstructed from the log. */
  history(threadId: string): ChatTurn[] {
    const turns: ChatTurn[] = [];
    let msgs = new Map<string, string>(); // assistant messages of the current run, by id
    const flush = () => {
      const assistant = [...msgs.values()].join('');
      if (assistant) turns.push({ role: 'assistant', text: assistant });
      msgs = new Map();
    };
    for (const e of this.events(threadId)) {
      if (e.type === 'USER_MESSAGE') {
        flush();
        turns.push({ role: 'user', text: e.text });
      } else if (e.type === 'TEXT_MESSAGE_CONTENT') {
        msgs.set(e.messageId, (msgs.get(e.messageId) ?? '') + e.delta);
      } else if (e.type === 'TEXT_MESSAGE_SNAPSHOT') {
        msgs.set(e.messageId, e.text);
      } else if (e.type === 'RUN_FINISHED' || e.type === 'RUN_ERROR') {
        flush();
      }
    }
    flush();
    return turns;
  }
}
