// SPDX-License-Identifier: Apache-2.0
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Secrets at rest: AES-256-GCM with a master key that never enters the database.
 * Envelope: `v1.<key id>.<iv>.<ciphertext>.<tag>` (base64url). The secret's name is bound in as additional data, so a ciphertext
 * copied under another name does not decrypt. The key id is a short hash of the key: it tells a wrong key from a damaged value.
 */
export class SecretError extends Error { code: 'NO_KEY' | 'BAD_KEY' | 'BAD_VALUE'; constructor(code: 'NO_KEY' | 'BAD_KEY' | 'BAD_VALUE', message: string) { super(message); this.code = code; } }

const b64 = (b: Buffer) => b.toString('base64url');
const KEY_ENV = 'TROPILLA_SECRET_KEY', FILE_ENV = 'TROPILLA_SECRET_KEY_FILE';

export function parseKey(raw: string): Buffer {
  const s = raw.trim();
  const k = /^[0-9a-f]{64}$/i.test(s) ? Buffer.from(s, 'hex') : Buffer.from(s, 'base64');
  if (k.length !== 32) throw new SecretError('BAD_KEY', 'the secret key must be 32 random bytes as base64 or 64 hex characters (openssl rand -base64 32)');
  return k;
}
export const keyId = (key: Buffer) => createHash('sha256').update('tropilla-key-id').update(key).digest('hex').slice(0, 8);
export const newKey = () => randomBytes(32).toString('base64');

/** Where the master key comes from: the environment, a key file named in the environment, or a generated file next to the data (mode 600). */
export function loadKey(dataDir: string, env: NodeJS.ProcessEnv = process.env): { key: Buffer; source: 'env' | 'file' | 'generated' | 'ephemeral' } {
  if (env[KEY_ENV]) return { key: parseKey(env[KEY_ENV]!), source: 'env' };
  if (env[FILE_ENV]) return { key: parseKey(readFileSync(env[FILE_ENV]!, 'utf8')), source: 'file' };
  if (dataDir === ':memory:') return { key: randomBytes(32), source: 'ephemeral' }; // an in-memory database (tests): nothing to persist
  const path = join(dataDir, 'secret.key');
  if (existsSync(path)) return { key: parseKey(readFileSync(path, 'utf8')), source: 'generated' };
  writeFileSync(path, `${newKey()}\n`, { mode: 0o600 });
  try { chmodSync(path, 0o600); } catch { /* best effort on filesystems without modes */ }
  return { key: parseKey(readFileSync(path, 'utf8')), source: 'generated' };
}

export function seal(key: Buffer, name: string, value: string): string {
  const iv = randomBytes(12), c = createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(Buffer.from(name));
  const ct = Buffer.concat([c.update(value, 'utf8'), c.final()]);
  return ['v1', keyId(key), b64(iv), b64(ct), b64(c.getAuthTag())].join('.');
}

export function open(key: Buffer, name: string, envelope: string): string {
  const [v, kid, iv, ct, tag] = envelope.split('.');
  if (v !== 'v1' || !kid || !iv || !ct || !tag) throw new SecretError('BAD_VALUE', `secret "${name}" is not a readable envelope`);
  if (kid !== keyId(key)) throw new SecretError('BAD_KEY', `secret "${name}" was sealed with a different key (${kid}); set the key it was written with, or re-enter the value`);
  try {
    const d = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url'));
    d.setAAD(Buffer.from(name)); d.setAuthTag(Buffer.from(tag, 'base64url'));
    return Buffer.concat([d.update(Buffer.from(ct, 'base64url')), d.final()]).toString('utf8');
  } catch { throw new SecretError('BAD_VALUE', `secret "${name}" failed its integrity check`); }
}

/** A masked hint that identifies a value without revealing it: the last four characters of a long one. */
export const hintOf = (value: string) => (value.length >= 12 ? `…${value.slice(-4)}` : '…');

/** Values that must never appear in an error message or a log line. */
const live = new Set<string>();
export const trackSecret = (v: string | undefined) => { if (v && v.length >= 6) live.add(v); };
export const untrackSecret = (v: string | undefined) => { if (v) live.delete(v); };
export function redact(text: string): string {
  let out = text;
  for (const v of live) if (out.includes(v)) out = out.split(v).join('[redacted]');
  return out.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/g, '$1 [redacted]').replace(/\bsk-[A-Za-z0-9_-]{16,}/g, '[redacted]');
}

type Row = { name: string; envelope: string; hint: string; updated_at: number };
export interface SecretRows {
  getSecretRow(name: string): Row | undefined;
  listSecretRows(): Row[];
  putSecretRow(name: string, envelope: string, hint: string): void;
  deleteSecretRow(name: string): void;
}

export class SecretStore {
  readonly source: 'env' | 'file' | 'generated' | 'ephemeral';
  private key: Buffer;
  private rows: SecretRows;
  constructor(rows: SecretRows, dataDir: string, env: NodeJS.ProcessEnv = process.env) {
    this.rows = rows;
    const k = loadKey(dataDir, env); this.key = k.key; this.source = k.source;
    for (const r of rows.listSecretRows()) { try { trackSecret(open(this.key, r.name, r.envelope)); } catch { /* reported when read */ } }
  }
  get keyId() { return keyId(this.key); }
  set(name: string, value: string): void { trackSecret(value); this.rows.putSecretRow(name, seal(this.key, name, value), hintOf(value)); }
  get(name: string): string | undefined {
    const r = this.rows.getSecretRow(name); if (!r) return undefined;
    const v = open(this.key, name, r.envelope); trackSecret(v); return v;
  }
  /** The value, or undefined when it is missing or unreadable (a wrong key is reported by `status`, not thrown into a request). */
  tryGet(name: string): string | undefined { try { return this.get(name); } catch { return undefined; } }
  has(name: string): boolean { return !!this.rows.getSecretRow(name); }
  hint(name: string): string | undefined { return this.rows.getSecretRow(name)?.hint; }
  delete(name: string): void { const v = this.tryGet(name); untrackSecret(v); this.rows.deleteSecretRow(name); }
  names(): string[] { return this.rows.listSecretRows().map((r) => r.name); }
  /** Names whose value cannot be read with the current key. */
  unreadable(): string[] { return this.rows.listSecretRows().filter((r) => { try { open(this.key, r.name, r.envelope); return false; } catch { return true; } }).map((r) => r.name); }
  /** Re-seal every value under a new key. All values are read first, so a failure changes nothing. */
  rotate(newRaw: string): { count: number; keyId: string } {
    const next = parseKey(newRaw);
    const plain = this.rows.listSecretRows().map((r) => [r.name, open(this.key, r.name, r.envelope), r.hint] as const);
    for (const [n, v, h] of plain) this.rows.putSecretRow(n, seal(next, n, v), h);
    this.key = next;
    return { count: plain.length, keyId: keyId(next) };
  }
}
