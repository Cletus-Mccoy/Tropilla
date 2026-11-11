// SPDX-License-Identifier: Apache-2.0
/**
 * The agent settings form, as data. The Settings page draws one control per field of a connector's config schema (the built-ins' in
 * src/connectors/schemas.ts, an out-of-tree connector's in its connector.json); this module decides what a field shows and whether a saved
 * value is acceptable. Pure: no file, no network, no secret store, so it is tested alone.
 *
 * Two rules shape it. A credential (`x-secret`) is write-only: the form learns whether it is set, from where, and a masked hint, never the value,
 * and a credential never travels in `options`. A non-secret option can be edited from the page; the edit is saved as an overlay on top of
 * config.json (which the hub never rewrites) and `null` removes it, so the file's value or the default applies again.
 */
import { assertUrlAllowed } from './netguard.ts';
import { safeUrlText } from './redact.ts';
import type { ConfigField, ConfigSchema } from './connector-api.ts';

export type SecretState = { set: boolean; source: 'stored' | 'env' | 'config' | 'none'; hint: string | null; envName?: string };

export type FieldView = {
  name: string;
  type: ConfigField['type'];
  label: string;
  help?: string;
  enum?: (string | number)[];
  default?: unknown;
  required: boolean;
  secret: boolean;
  /** `user`: each user will set it themselves once there are accounts; until then the one user sets it here. */
  scope: 'agent' | 'user';
} & (
  | { secret: false; value: unknown; source: 'saved' | 'config' | 'default' | 'none'; /** The URL carries a user, password or query string: the value shown has them removed, and a save replaces the whole address. */ maskedUrl?: boolean }
  | ({ secret: true } & SecretState)
);

const isUrlField = (name: string) => /url$/i.test(name);

/** The names of the credential fields of a schema (empty without a schema). */
export const secretNames = (schema?: ConfigSchema): string[] => Object.entries(schema?.properties ?? {}).filter(([, f]) => f['x-secret']).map(([k]) => k);

/** What the form shows for each field of the schema. `config` is the agent's options from config.json, `saved` the overlay from the page. */
export function describeFields(schema: ConfigSchema, config: Record<string, unknown>, saved: Record<string, unknown>, secretState: (field: string) => SecretState): FieldView[] {
  const required = new Set(schema.required ?? []);
  return Object.entries(schema.properties).map(([name, f]): FieldView => {
    const base = { name, type: f.type, label: f['x-label'] ?? name, ...(f['x-help'] ? { help: f['x-help'] } : {}), ...(f.enum ? { enum: f.enum } : {}), ...(f.default !== undefined ? { default: f.default } : {}), required: required.has(name), scope: f['x-scope'] ?? 'agent' } as const;
    if (f['x-secret']) return { ...base, secret: true, ...secretState(name) };
    const source = name in saved ? 'saved' : name in config ? 'config' : f.default !== undefined ? 'default' : 'none';
    let value = source === 'saved' ? saved[name] : source === 'config' ? config[name] : f.default ?? null;
    let masked = false;
    if (typeof value === 'string' && isUrlField(name)) { try { const u = new URL(value); masked = !!(u.username || u.password || u.search || u.hash); if (masked) value = safeUrlText(value); } catch { /* not a URL: shown as typed */ } }
    return { ...base, secret: false, value: value ?? null, source, ...(masked ? { maskedUrl: true } : {}) };
  });
}

/** Option names present in config.json that the schema does not list (shown by name only: their values may carry credentials). */
export const otherOptions = (schema: ConfigSchema, config: Record<string, unknown>): string[] => {
  const known = new Set<string>();
  for (const k of Object.keys(schema.properties)) { known.add(k); if (schema.properties[k]!['x-secret']) known.add(`${k}Env`); }
  return Object.keys(config).filter((k) => !known.has(k)).sort();
};

const MAX_TEXT = 2000, MAX_ITEMS = 50;

/** Check one value for one field. Returns the cleaned value, or an error in words a person can act on. `null` is a reset and always fine. */
export async function checkValue(name: string, f: ConfigField, v: unknown): Promise<{ ok: true; value: unknown } | { ok: false; error: string }> {
  const label = f['x-label'] ?? name;
  if (v === null) return { ok: true, value: null };
  if (f['x-secret']) return { ok: false, error: `${label} is a credential: it is set on its own and never travels with the other settings` };
  switch (f.type) {
    case 'string': {
      if (typeof v !== 'string') return { ok: false, error: `${label} must be text` };
      const s = v.trim();
      if (s.length > MAX_TEXT) return { ok: false, error: `${label} is too long (at most ${MAX_TEXT} characters)` };
      if (f.enum && s && !f.enum.includes(s)) return { ok: false, error: `${label} must be one of ${f.enum.join(', ')}` };
      if (s && isUrlField(name)) {
        try { await assertUrlAllowed(s, { protocols: ['http:', 'https:', 'ws:', 'wss:'] }); } catch (e) { return { ok: false, error: `${label}: ${(e as Error).message}` }; }
      }
      return { ok: true, value: s };
    }
    case 'number': {
      if (typeof v !== 'number' || !Number.isFinite(v)) return { ok: false, error: `${label} must be a number` };
      if (f.enum && !f.enum.includes(v)) return { ok: false, error: `${label} must be one of ${f.enum.join(', ')}` };
      if (v < 0 || v > 1e9) return { ok: false, error: `${label} must be between 0 and 1000000000` };
      return { ok: true, value: v };
    }
    case 'boolean': return typeof v === 'boolean' ? { ok: true, value: v } : { ok: false, error: `${label} must be on or off` };
    case 'array': {
      if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) return { ok: false, error: `${label} must be a list of text values` };
      if (v.length > MAX_ITEMS || v.some((x) => (x as string).length > 500)) return { ok: false, error: `${label} has too many or too long entries` };
      return { ok: true, value: v.map((x) => (x as string).trim()).filter(Boolean) };
    }
    default: return { ok: false, error: `${label} has a type this form cannot edit` };
  }
}

/** Fields that must have a value once a change is applied, and have none (no saved or configured value, no default, and for a credential, nothing set). */
export function missingRequired(schema: ConfigSchema, effective: Record<string, unknown>, secretSet: (field: string) => boolean): string[] {
  const out: string[] = [];
  for (const r of schema.required ?? []) {
    const f = schema.properties[r]!;
    const has = f['x-secret'] ? secretSet(r) : (effective[r] !== undefined && effective[r] !== '') || f.default !== undefined;
    if (!has) out.push(f['x-label'] ?? r);
  }
  return out;
}
