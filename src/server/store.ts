import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { ChatTurn } from '../core/connector.ts';
import type { AnyStoredEvent } from '../core/events.ts';

export type ThreadRow = { id: string; agentId: string; title: string; createdAt: number; projectId: string | null; lastSeq: number };
export type ProjectRow = { id: string; name: string; createdAt: number };

const THREAD_COLS =
  'id, agent_id AS agentId, title, created_at AS createdAt, project_id AS projectId, ' +
  '(SELECT COALESCE(MAX(seq), 0) FROM events WHERE events.thread_id = threads.id) AS lastSeq';

/** SQLite event log. The log is the source of truth; history is derived from it. */
export class Store {
  private db: DatabaseSync;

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
    `);
    // Existing databases predate projects: add the column once.
    const cols = this.db.prepare('PRAGMA table_info(threads)').all() as { name: string }[];
    if (!cols.some((c) => c.name === 'project_id')) this.db.exec('ALTER TABLE threads ADD COLUMN project_id TEXT');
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
    return this.db.prepare('SELECT id, name, created_at AS createdAt FROM projects ORDER BY name COLLATE NOCASE').all() as ProjectRow[];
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
