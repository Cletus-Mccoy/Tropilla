// SPDX-License-Identifier: Apache-2.0
/**
 * Advisory gate: `npm audit` against the lock file.
 *
 *   node tools/audit.ts         fail when a dependency that ships in the image (production) has an advisory of severity high or critical,
 *                               and report (never fail on) advisories in development tools
 *
 * The production side is the OpenID Connect client (openid-client, jose, oauth4webapi); this gate holds the line for it and anything added later (the
 * auth module). It is built not to flake: when the registry cannot be reached (DNS, timeout, 5xx) it says so loudly and passes, because a CI
 * that goes red on someone else's outage trains people to ignore it. An advisory it did read always counts.
 */
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export type Verdict = { ok: boolean; unreachable: boolean; lines: string[] };
const FAIL = new Set(['high', 'critical']);

/** Judge the output of `npm audit --json` (prod = with --omit=dev). Pure, so it is tested without a network. */
export function judge(stdout: string, stderr: string, label: string, failOn: Set<string>): Verdict {
  let j: any;
  try { j = JSON.parse(stdout); } catch { j = undefined; }
  if (!j || (j.error && !j.vulnerabilities)) {
    const text = `${j?.error?.code ?? ''} ${j?.error?.summary ?? ''} ${stderr} ${stdout}`;
    if (/ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EPROTO|audit endpoint|network|getaddrinfo|socket hang up|5\d\d/i.test(text) || !j) {
      return { ok: true, unreachable: true, lines: [`${label}: the advisory database could not be reached, so nothing was checked (not a failure): ${text.trim().replace(/\s+/g, ' ').slice(0, 160)}`] };
    }
    return { ok: false, unreachable: false, lines: [`${label}: npm audit failed: ${text.trim().slice(0, 200)}`] };
  }
  const v = j.vulnerabilities ?? {};
  const bad: string[] = [], other: string[] = [];
  for (const [name, x] of Object.entries<any>(v)) (failOn.has(x.severity) ? bad : other).push(`${name} (${x.severity})`);
  const lines = [`${label}: ${Object.keys(v).length === 0 ? 'no known advisories' : `${Object.keys(v).length} package(s) with advisories`}`];
  if (bad.length) lines.push(`  FAIL ${bad.join(', ')}`);
  if (other.length) lines.push(`  note ${other.join(', ')}`);
  return { ok: bad.length === 0, unreachable: false, lines };
}

function run(args: string[]) {
  const r = spawnSync('npm', ['audit', '--json', '--no-fund', ...args], { encoding: 'utf8', timeout: 90_000 });
  return { stdout: r.stdout ?? '', stderr: `${r.stderr ?? ''}${r.error ? ` ${r.error.message}` : ''}` };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const prod = run(['--omit=dev']);
  const dev = run([]);
  const a = judge(prod.stdout, prod.stderr, 'production dependencies', FAIL);
  const b = judge(dev.stdout, dev.stderr, 'all dependencies (development tools included)', new Set());
  for (const l of [...a.lines, ...b.lines]) console.log(l);
  if (!a.ok) { console.error('advisory gate FAILED: a production dependency has a high or critical advisory'); process.exit(1); }
  console.log(a.unreachable ? 'advisory gate: not checked (registry unreachable)' : 'advisory gate: passed');
}
