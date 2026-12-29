// SPDX-License-Identifier: Apache-2.0
import type { DatabaseSync } from 'node:sqlite';

/**
 * The audit log: who did what, when, for the security-relevant actions (docs/AUTH.md, docs/OPERATIONS.md).
 *
 * Short facts only. `detail` is a field name or a setting name, never a value, a secret, a token or message text. `actor` says how the
 * request was authenticated (`token`, `session`, `api-token`, `open` when the hub has no token) and `user` which account acted (card 52:
 * the user's id, empty for an anonymous failure or the hub itself), `ip` is the client address the
 * login limiter uses. Repeated failures from one client inside a minute are folded into one row with a count, so a password-guessing run
 * cannot flood the table. Rows older than the retention (default 365 days) are pruned. There is deliberately no Clear: the log is not
 * deleted by "Clear stats" and nothing in the API removes it.
 */
export type AuditKind =
  | 'login_ok' | 'login_failed' | 'login_locked' | 'auth_failed' | 'rate_limited' | 'logout'
  | 'token_created' | 'token_revoked'
  | 'secret_set' | 'secret_cleared'
  | 'settings_changed' | 'agent_settings_changed' | 'agent_enabled_changed' | 'agent_added' | 'agent_removed' | 'agent_prefs_changed' | 'stats_cleared' | 'stats_retention_changed' | 'update_check_changed'
  | 'run_reset' | 'thread_deleted'
  | 'user_created' | 'user_changed' | 'invite_created' | 'invite_revoked' | 'identity_linked' | 'identity_unlinked';

export const AUDIT_KINDS: readonly AuditKind[] = [
  'login_ok', 'login_failed', 'login_locked', 'auth_failed', 'rate_limited', 'logout', 'token_created', 'token_revoked', 'secret_set', 'secret_cleared',
  'settings_changed', 'agent_settings_changed', 'agent_enabled_changed', 'agent_added', 'agent_removed', 'agent_prefs_changed', 'stats_cleared', 'stats_retention_changed', 'update_check_changed', 'run_reset', 'thread_deleted',
  'user_created', 'user_changed', 'invite_created', 'invite_revoked', 'identity_linked', 'identity_unlinked',
];
/** The groups the viewer filters by. */
export const AUDIT_GROUPS: Record<string, readonly AuditKind[]> = {
  access: ['login_ok', 'login_failed', 'login_locked', 'auth_failed', 'rate_limited', 'logout', 'invite_created', 'invite_revoked', 'identity_linked', 'identity_unlinked'],
  tokens: ['token_created', 'token_revoked'],
  secrets: ['secret_set', 'secret_cleared'],
  changes: ['settings_changed', 'agent_settings_changed', 'agent_enabled_changed', 'agent_added', 'agent_removed', 'agent_prefs_changed', 'stats_cleared', 'stats_retention_changed', 'update_check_changed', 'run_reset', 'thread_deleted', 'user_created', 'user_changed'],
};
const FOLD: readonly AuditKind[] = ['login_failed', 'login_locked', 'auth_failed', 'rate_limited'];
export const AUDIT_MAX_ROWS = 20_000;
const DAY = 86_400_000, FOLD_MS = 60_000;

export type AuditEntry = { id: number; ts: number; kind: AuditKind; actor: string; user: string; ip: string; detail: string; count: number };

export class Audit {
  private db: DatabaseSync;
  readonly maxRows: number;
  constructor(db: DatabaseSync, maxRows = AUDIT_MAX_ROWS) {
    this.db = db; this.maxRows = maxRows;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS audit_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, kind TEXT NOT NULL, actor TEXT NOT NULL DEFAULT '', ip TEXT NOT NULL DEFAULT '',
        detail TEXT NOT NULL DEFAULT '', count INTEGER NOT NULL DEFAULT 1);
      CREATE INDEX IF NOT EXISTS audit_log_ts ON audit_log (ts);
      CREATE INDEX IF NOT EXISTS audit_log_kind ON audit_log (kind, ts);
    `);
    // The acting user (card 52). Rows written before accounts existed stay empty: the single token was the only actor then.
    if (!(this.db.prepare('PRAGMA table_info(audit_log)').all() as { name: string }[]).some((c) => c.name === 'user_id')) this.db.exec("ALTER TABLE audit_log ADD COLUMN user_id TEXT NOT NULL DEFAULT ''");
  }

  /** Never throws: a failed write must not break the action it describes. */
  record(kind: AuditKind, o: { actor?: string; user?: string; ip?: string; detail?: string } = {}, now = Date.now()): void {
    try {
      const actor = (o.actor ?? '').slice(0, 80), user = (o.user ?? '').slice(0, 80), ip = (o.ip ?? '').slice(0, 64), detail = (o.detail ?? '').replace(/[\r\n]+/g, ' ').slice(0, 160);
      if (FOLD.includes(kind)) {
        const r = this.db.prepare('UPDATE audit_log SET count = count + 1, ts = ? WHERE id = (SELECT id FROM audit_log WHERE kind = ? AND ip = ? AND actor = ? AND ts > ? ORDER BY id DESC LIMIT 1)')
          .run(now, kind, ip, actor, now - FOLD_MS);
        if (Number(r.changes) > 0) return;
      }
      const added = this.db.prepare('INSERT INTO audit_log (ts, kind, actor, user_id, ip, detail) VALUES (?,?,?,?,?,?)').run(now, kind, actor, user, ip, detail);
      // A ceiling on rows, so failed requests cannot fill the disk: the oldest failure rows go first, then the oldest of any kind.
      const id = Number(added.lastInsertRowid);
      if (id % 500 === 0 && this.count() > this.maxRows) {
        this.db.prepare(`DELETE FROM audit_log WHERE id IN (SELECT id FROM audit_log ORDER BY (kind IN (${FOLD.map(() => '?').join(',')})) DESC, id ASC LIMIT ?)`).run(...FOLD, this.count() - this.maxRows);
      }
    } catch { /* bookkeeping only */ }
  }

  /** Newest first. `before` is the id of the last entry already shown; `group` is one of AUDIT_GROUPS, `kind` one kind. */
  list(o: { group?: string; kind?: string; before?: number; limit?: number } = {}): AuditEntry[] {
    const limit = Math.min(200, Math.max(1, o.limit ?? 50));
    const kinds = o.kind && (AUDIT_KINDS as readonly string[]).includes(o.kind) ? [o.kind] : o.group && AUDIT_GROUPS[o.group] ? [...AUDIT_GROUPS[o.group]!] : [];
    const where = [o.before ? 'id < ?' : '', kinds.length ? `kind IN (${kinds.map(() => '?').join(',')})` : ''].filter(Boolean);
    const args: (string | number)[] = [...(o.before ? [o.before] : []), ...kinds, limit];
    const rows = this.db.prepare(`SELECT id, ts, kind, actor, user_id, ip, detail, count FROM audit_log ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT ?`).all(...args) as Record<string, unknown>[];
    return rows.map((r) => ({ id: Number(r.id), ts: Number(r.ts), kind: r.kind as AuditKind, actor: String(r.actor), user: String(r.user_id ?? ''), ip: String(r.ip), detail: String(r.detail), count: Number(r.count) }));
  }

  count(): number { return Number((this.db.prepare('SELECT COUNT(*) AS n FROM audit_log').get() as { n: number }).n); }

  prune(days: number, now = Date.now()): number {
    return Number(this.db.prepare('DELETE FROM audit_log WHERE ts < ?').run(now - days * DAY).changes);
  }
}

export const AUDIT_DEFAULT_DAYS = 365;
/** The retention from TROPILLA_AUDIT_DAYS (30 to 3650), else the default. */
export function auditRetentionDays(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.TROPILLA_AUDIT_DAYS);
  return Number.isInteger(n) && n >= 30 && n <= 3650 ? n : AUDIT_DEFAULT_DAYS;
}
