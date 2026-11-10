// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { guardedFetch } from '../core/netguard.ts';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');

/** The running version (package.json) and the build id baked into the image (build.json, written by the Dockerfile from a build argument). */
export function runningVersion(): { version: string; commit: string | null; date: string | null } {
  const read = (f: string) => { try { return JSON.parse(readFileSync(join(ROOT, f), 'utf8')) as Record<string, unknown>; } catch { return {}; } };
  const pkg = read('package.json'), b = read('build.json');
  const s = (v: unknown) => (typeof v === 'string' && v && v !== 'unknown' ? v : null);
  return { version: String(pkg.version ?? '0.0.0'), commit: s(b.commit) ?? s(process.env.TROPILLA_BUILD_COMMIT), date: s(b.date) };
}

export type Semver = { major: number; minor: number; patch: number; pre: string };
export function parseSemver(v: unknown): Semver | undefined {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$/.exec(String(v ?? '').trim());
  return m ? { major: +m[1]!, minor: +m[2]!, patch: +m[3]!, pre: m[4] ?? '' } : undefined;
}
/** > 0 when a is newer than b (a version without a pre-release tag is newer than the same one with it). */
export function compareSemver(a: Semver, b: Semver): number {
  for (const k of ['major', 'minor', 'patch'] as const) if (a[k] !== b[k]) return a[k] - b[k];
  if (a.pre === b.pre) return 0;
  if (!a.pre) return 1; if (!b.pre) return -1;
  return a.pre < b.pre ? -1 : 1;
}

export type UpdateState = { checkedAt: number; latest?: string; url?: string; prerelease?: boolean };

/**
 * An opt-out check for a newer release (docs/OPERATIONS.md, "Updates"): one plain GET of a public URL, at most once in 24 hours, with a
 * timeout, no query string, no cookies, no identity (no user or instance id: the request is the same for everybody), the answer cached in
 * the settings table, and a silent failure. It never downloads or installs anything. The source is a GitHub Releases "latest" answer
 * (`tag_name`, `html_url`, `prerelease`) or a small JSON document `{ "version": "1.2.3", "url": "..." }`.
 */
export const DEFAULT_UPDATE_URL = 'https://api.github.com/repos/cletus-mccoy/tropilla/releases/latest';
const DAY = 86_400_000;

export class UpdateChecker {
  private o: { current: string; url: string; envOff: boolean; configOn: boolean; get: (k: string) => string | undefined; set: (k: string, v: string | null) => void; now: () => number; fetchFn: typeof fetch; timeoutMs: number };
  constructor(o: Partial<UpdateChecker['o']> & { current: string; get: UpdateChecker['o']['get']; set: UpdateChecker['o']['set'] }) {
    this.o = { url: DEFAULT_UPDATE_URL, envOff: false, configOn: true, now: Date.now, fetchFn: guardedFetch as typeof fetch, timeoutMs: 8000, ...o };
  }
  /** Off by the environment (TROPILLA_UPDATE_CHECK=off, air-gapped mode) or by the config always; otherwise the saved setting, on by default. */
  get locked(): boolean { return this.o.envOff || !this.o.configOn; }
  get enabled(): boolean { return !this.locked && this.o.get('updateCheckEnabled') !== 'off'; }
  setEnabled(on: boolean) { this.o.set('updateCheckEnabled', on ? null : 'off'); }
  state(): UpdateState | undefined { try { const s = this.o.get('updateCheck'); return s ? (JSON.parse(s) as UpdateState) : undefined; } catch { return undefined; } }

  /** What the page shows: nothing unless a newer, relevant version is cached. */
  view() {
    const cur = parseSemver(this.o.current), st = this.state(), latest = parseSemver(st?.latest);
    const newer = !!(this.enabled && cur && latest && (!latest.pre || cur.pre) && compareSemver(latest, cur) > 0);
    return { enabled: this.enabled, locked: this.locked, current: this.o.current, ...(newer ? { latest: st!.latest, url: st!.url ?? null } : {}), newer, checkedAt: st?.checkedAt ?? null };
  }

  /** Check now unless a check already happened in the last 24 h. Never throws. */
  async check(force = false): Promise<void> {
    if (!this.enabled) return;
    const st = this.state();
    if (!force && st && this.o.now() - st.checkedAt < DAY) return;
    try {
      const res = await this.o.fetchFn(this.o.url, { redirect: 'follow', signal: AbortSignal.timeout(this.o.timeoutMs), headers: { accept: 'application/json' } });
      if (!res.ok) return this.stamp(st); // a failure is silent; the next try is tomorrow
      const j = (await res.json()) as { tag_name?: string; version?: string; html_url?: string; url?: string; prerelease?: boolean };
      const version = j.tag_name ?? j.version; const v = parseSemver(version);
      if (!v) return this.stamp(st);
      this.o.set('updateCheck', JSON.stringify({ checkedAt: this.o.now(), latest: `${v.major}.${v.minor}.${v.patch}${v.pre ? '-' + v.pre : ''}`, url: typeof (j.html_url ?? j.url) === 'string' ? (j.html_url ?? j.url) : undefined, prerelease: !!j.prerelease || !!v.pre } satisfies UpdateState));
    } catch { this.stamp(st); }
  }
  private stamp(prev?: UpdateState) { this.o.set('updateCheck', JSON.stringify({ ...prev, checkedAt: this.o.now() })); }
}
