// SPDX-License-Identifier: Apache-2.0
// Shared by the runner and CLI connector tests: a fake command-line agent, and a runner started on a free port.
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRunner, type RunnerConfig } from '../src/runner/server.ts';

const FIXTURES = new URL('../fixtures/', import.meta.url).pathname;

/**
 * A fake agent: a Node script the runner starts instead of the real CLI. It is steered by the prompt (the last argument), because the
 * runner hands it nothing else:
 *   FIXTURE:<name>   print the lines of fixtures/<name>.jsonl, then exit 0
 *   ENV              print the environment it got as one JSON line
 *   ARGS             print its arguments as one JSON line
 *   LEAK             print the model key (TROPILLA_MODEL_KEY) on stdout and on stderr, then exit 1
 *   HANG             print one line, then wait forever (a stuck agent); it starts a child that also waits
 *   SILENT           print nothing and wait forever
 *   FLOOD            print a lot
 *   EXIT:<n>         exit with that code, saying "bad news" on stderr
 *   PWD              print the working directory and the HOME
 */
const SCRIPT = `#!/usr/bin/env node
const fs = require('node:fs'); const cp = require('node:child_process');
const args = process.argv.slice(2);
let prompt = args[args.length - 1] || ''; if (prompt.startsWith('--prompt=')) prompt = prompt.slice(9);
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
if (prompt.startsWith('FIXTURE:')) { for (const l of fs.readFileSync(${JSON.stringify(FIXTURES)} + prompt.slice(8) + '.jsonl', 'utf8').split('\\n')) if (l) process.stdout.write(l + '\\n'); }
else if (prompt === 'ENV') out({ env: process.env });
else if (prompt.startsWith('ARGS')) out({ args });
else if (prompt === 'LEAK') { process.stdout.write('key is ' + process.env.TROPILLA_MODEL_KEY + '\\n'); process.stderr.write('auth failed for ' + process.env.TROPILLA_MODEL_KEY + '\\n'); process.exit(1); }
else if (prompt === 'HANG') { const c = cp.spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' }); out({ child: c.pid }); setInterval(() => {}, 1000); }
else if (prompt === 'SILENT') { setInterval(() => {}, 1000); }
else if (prompt === 'FLOOD') { const big = 'x'.repeat(10000); for (let i = 0; i < 1000; i++) process.stdout.write(big + '\\n'); setInterval(() => {}, 1000); }
else if (prompt.startsWith('EXIT:')) { process.stderr.write('bad news\\n'); process.exit(Number(prompt.slice(5))); }
else if (prompt === 'PWD') out({ cwd: process.cwd(), home: process.env.HOME });
else out({ said: prompt });
`;

export function makeFakeCli() {
  const dir = mkdtempSync(join(tmpdir(), 'fakecli-'));
  const path = join(dir, 'fake-agent');
  writeFileSync(path, SCRIPT); chmodSync(path, 0o755);
  return { dir, path };
}

export const TOKEN = 'runner-token-0123456789abcdef';

export async function startRunner(over: Partial<RunnerConfig> = {}) {
  const fake = makeFakeCli();
  const root = mkdtempSync(join(tmpdir(), 'runner-'));
  const cfg: RunnerConfig = {
    token: TOKEN, host: '127.0.0.1', port: 0, workspaces: join(root, 'workspaces'), tmp: join(root, 'tmp'),
    maxConcurrent: 2, maxSeconds: 30, idleSeconds: 30, maxOutputBytes: 8 * 1024 * 1024, maxLineBytes: 256 * 1024,
    presets: ['codex', 'qwen-code', 'opencode'], allowedBaseUrls: [],
    commands: { codex: fake.path, 'qwen-code': fake.path, opencode: fake.path },
    ...over,
  };
  mkdirSync(cfg.workspaces, { recursive: true });
  const r = createRunner(cfg);
  await new Promise<void>((res) => r.server.listen(0, '127.0.0.1', res));
  const url = `http://127.0.0.1:${(r.server.address() as { port: number }).port}`;
  return { ...r, cfg, url, root, close: () => { r.close(); r.server.closeAllConnections(); } };
}

/** POST /v1/runs and read the NDJSON frames to the end. */
export async function runFrames(url: string, body: Record<string, unknown>, token = TOKEN): Promise<{ status: number; frames: any[]; json?: any }> {
  const res = await fetch(`${url}/v1/runs`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
  const text = await res.text();
  if ((res.headers.get('content-type') || '').includes('ndjson')) return { status: res.status, frames: text.split('\n').filter(Boolean).map((l) => JSON.parse(l)) };
  let json: any; try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: res.status, frames: [], json };
}

export const goodRun = (over: Record<string, unknown> = {}) => ({ preset: 'codex', prompt: 'hello', model: 'chat', baseUrl: 'http://gateway.test:4000/v1', apiKey: 'sk-test-key-0123456789', ...over });
