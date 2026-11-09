import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { ChatTurn } from '../core/connector.ts';
import type { AnyStoredEvent } from '../core/events.ts';
import { sectionsToText, unwrapHeading } from '../core/unwrap.ts';

export type ThreadRow = { id: string; agentId: string; title: string; createdAt: number; projectId: string | null; lastSeq: number };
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
  '(SELECT COALESCE(MAX(seq), 0) FROM events WHERE events.thread_id = threads.id) AS lastSeq';

/** SQLite event log. The log is the source of truth; history is derived from it. */
export class Store {
  private db: DatabaseSync;
  /** False when this SQLite build has no FTS5: chats keep working, search answers 501. */
  readonly searchEnabled: boolean;
  private pending = new Map<string, Map<string, Pending>>(); // threadId -> (message or tool call ref -> text so far)

  constructor(dataDir: string) {
    if (dataDir !== ':memory:') mkdirSync(dataDir, { recursive: true });
    this.db = new DatabaseSync(dataDir === ':memory:' ? ':memory:' : join(dataDir, 'hub.db'));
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
    `);
    // Existing databases predate projects: add the column once.
    const cols = this.db.prepare('PRAGMA table_info(threads)').all() as { name: string }[];
    if (!cols.some((c) => c.name === 'project_id')) this.db.exec('ALTER TABLE threads ADD COLUMN project_id TEXT');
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
    const text = (p.name ? `${p.name} ` : '') + p.text;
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
    this.db.prepare('UPDATE threads SET project_id=NULL WHERE project_id=?').run(id);
    this.db.prepare('DELETE FROM projects WHERE id=?').run(id);
  }

  setThreadProject(threadId: string, projectId: string | null): void {
    this.db.prepare('UPDATE threads SET project_id=? WHERE id=?').run(projectId, threadId);
  }

  createThread(id: string, agentId: string, title: string, projectId: string | null = null): ThreadRow {
    const createdAt = Date.now();
    this.db
      .prepare('INSERT INTO threads (id, agent_id, title, created_at, project_id) VALUES (?,?,?,?,?)')
      .run(id, agentId, title.slice(0, 80), createdAt, projectId);
    return { id, agentId, title: title.slice(0, 80), createdAt, projectId, lastSeq: 0 };
  }

  getThread(id: string): ThreadRow | undefined {
    const r = this.db.prepare(`SELECT ${THREAD_COLS} FROM threads WHERE id=?`).get(id);
    return r as ThreadRow | undefined;
  }

  listThreads(): ThreadRow[] {
    return this.db
      .prepare(`SELECT ${THREAD_COLS} FROM threads ORDER BY created_at DESC LIMIT 500`)
      .all() as ThreadRow[];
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

  events(threadId: string, after = 0): AnyStoredEvent[] {
    const rows = this.db.prepare('SELECT json FROM events WHERE thread_id=? AND seq>? ORDER BY seq').all(threadId, after) as { json: string }[];
    return rows.map((r) => JSON.parse(r.json));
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
