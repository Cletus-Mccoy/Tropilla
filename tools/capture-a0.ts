// SPDX-License-Identifier: Apache-2.0
// Spike tool for Agent Zero: sends one message and records every /api/poll response
// (JSONL, with arrival time) until the run looks finished. Credentials come from env vars
// and are never written out. Review the capture before sharing it.
//
//   A0_USER=... A0_PASS=... node tools/capture-a0.ts --url https://agentzero.example \
//        --prompt "..." --out captures/a0.jsonl [--max-seconds 180]
import { writeFileSync } from 'node:fs';
import { A0Session } from '../src/connectors/agent-zero-session.ts';

const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i]!.replace(/^--/, ''), process.argv[i + 1] ?? '');
const need = (k: string) => args.get(k) ?? (console.error(`missing --${k}`), process.exit(2));
const user = process.env.A0_USER;
const pass = process.env.A0_PASS;
if (!user || !pass) (console.error('set A0_USER and A0_PASS'), process.exit(2));

const s = new A0Session({ baseUrl: need('url').replace(/\/$/, ''), username: user!, password: pass! });
const context = crypto.randomUUID();
const t0 = Date.now();
const rows: string[] = [];
const sent = await s.call('message_async', { text: need('prompt'), context });
rows.push(JSON.stringify({ t: Date.now() - t0, sent }));

const maxMs = Number(args.get('max-seconds') ?? 180) * 1000;
let last = '';
let quietSince = Date.now();
while (Date.now() - t0 < maxMs) {
  await new Promise((r) => setTimeout(r, 700));
  const p = await s.call('poll', { context, log_from: 0 });
  const snap = JSON.stringify({ logs: p.logs, log_progress: p.log_progress, log_progress_active: p.log_progress_active, paused: p.paused });
  if (snap !== last) {
    last = snap;
    quietSince = Date.now();
    rows.push(JSON.stringify({ t: Date.now() - t0, poll: JSON.parse(snap) }));
  }
  const hasResponse = (p.logs ?? []).some((l: { type: string }) => l.type === 'response');
  if (hasResponse && !p.log_progress_active && Date.now() - quietSince > 3000) break;
}
writeFileSync(need('out'), rows.join('\n') + '\n');
console.log(`wrote ${rows.length} snapshots to ${need('out')}`);
