// SPDX-License-Identifier: Apache-2.0
/**
 * Runs the README quick start for real and chats with the demo agent.
 *
 *   node scripts/quickstart-check.ts
 *
 * With Docker Compose available it copies the three templates (docker-compose.example.yml, config.example.json, .env.example) the way
 * the README says, generates a token, runs `docker compose up -d --build`, and checks the page, the health endpoint, the token gate,
 * the agent list and a run with the demo agent. Without Docker it starts the server with Node and runs the same checks, and says so;
 * REQUIRE_DOCKER=1 turns that fallback into a failure (CI on a runner that must have Docker).
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const token = randomBytes(24).toString('hex');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const log = (s: string) => console.log(`quickstart: ${s}`);
const run = (cmd: string, args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {}) => execFileSync(cmd, args, { stdio: 'inherit', cwd: opts.cwd ?? root, env: opts.env ?? process.env });
const has = (cmd: string, args: string[]) => { try { execFileSync(cmd, args, { stdio: 'ignore' }); return true; } catch { return false; } };

const freePort = () => new Promise<number>((resolve, reject) => {
  const s = createServer();
  s.listen(0, '127.0.0.1', () => { const p = (s.address() as { port: number }).port; s.close(() => resolve(p)); });
  s.on('error', reject);
});

async function checks(base: string) {
  const get = (path: string, auth = true) => fetch(base + path, { headers: auth ? { authorization: `Bearer ${token}` } : {} });
  let up = false;
  for (let i = 0; i < 120 && !up; i++) { try { up = (await fetch(`${base}/healthz`)).ok; } catch { /* not listening yet */ } if (!up) await sleep(500); }
  if (!up) throw new Error('the server did not become healthy within 60 s');
  log('healthy');
  const page = await get('/', false);
  if (!page.ok || !(await page.text()).includes('<title>')) throw new Error('the page is not served');
  if ((await get('/api/agents', false)).status !== 401) throw new Error('the API answered without a token');
  log('the page is served and the API is closed without the token');
  const agents = (await (await get('/api/agents')).json()) as { id: string; type: string }[];
  if (!agents.some((a) => a.id === 'demo' && a.type === 'demo')) throw new Error(`the demo agent is missing: ${JSON.stringify(agents)}`);
  const r = await fetch(`${base}/api/runs`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ agentId: 'demo', message: 'hello from the quick start check' }) });
  if (r.status !== 202) throw new Error(`starting a run answered ${r.status}`);
  const { threadId } = (await r.json()) as { threadId: string };
  // The events endpoint is a stream that stays open: read it until the run has finished (or 20 s have passed), then stop reading.
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 20_000);
  let text = '';
  try {
    const ev = await fetch(`${base}/api/threads/${threadId}/events`, { headers: { authorization: `Bearer ${token}` }, signal: ac.signal });
    const reader = ev.body!.getReader();
    const dec = new TextDecoder();
    while (!/RUN_FINISHED/.test(text)) { const { done, value } = await reader.read(); if (done) break; text += dec.decode(value, { stream: true }); }
  } catch { /* aborted: judged below from what was read */ } finally { clearTimeout(timer); ac.abort(); }
  let answer = '';
  for (const line of text.split('\n')) {
    if (!line.startsWith('data:')) continue;
    try { const e = JSON.parse(line.slice(5)) as { type?: string; delta?: string }; if (e.type === 'TEXT_MESSAGE_CONTENT') answer += e.delta ?? ''; } catch { /* a partial line at the end */ }
  }
  if (!/RUN_FINISHED/.test(text) || !answer.includes('built-in demo agent')) throw new Error(`the demo agent did not answer (got: ${answer.slice(0, 80) || 'nothing'})`);
  log('the demo agent answered');
}

async function withDocker() {
  const port = await freePort();
  const project = `tropilla-qs-${process.pid}`;
  const made: string[] = [];
  const put = (from: string, to: string) => { if (existsSync(join(root, to))) throw new Error(`${to} already exists: remove it first (it is git-ignored, so the check will not overwrite it)`); copyFileSync(join(root, from), join(root, to)); made.push(to); };
  try {
    put('docker-compose.example.yml', 'docker-compose.yml'); put('config.example.json', 'config.json'); put('.env.example', '.env');
    writeFileSync(join(root, '.env'), readFileSync(join(root, '.env'), 'utf8').replace(/^TROPILLA_TOKEN=.*$/m, `TROPILLA_TOKEN=${token}`));
    writeFileSync(join(root, 'docker-compose.yml'), readFileSync(join(root, 'docker-compose.yml'), 'utf8').replace('127.0.0.1:8787:8787', `127.0.0.1:${port}:8787`)); // a free port, so a running copy is not disturbed
    log('docker compose up -d --build');
    run('docker', ['compose', '-p', project, 'up', '-d', '--build']);
    await checks(`http://127.0.0.1:${port}`);
    // The compose file's health check must turn the container healthy, so `docker compose ps` and restart policies can rely on it.
    const id = execFileSync('docker', ['compose', '-p', project, 'ps', '-q', 'hub'], { encoding: 'utf8' }).trim();
    let health = '';
    for (let i = 0; i < 60 && health !== 'healthy'; i++) { health = execFileSync('docker', ['inspect', '--format', '{{.State.Health.Status}}', id], { encoding: 'utf8' }).trim(); if (health !== 'healthy') await sleep(1000); }
    if (health !== 'healthy') throw new Error(`the container health check says "${health}", not "healthy"`);
    log('the compose health check reports healthy');
    // The README's one-line `docker run`: the image alone, no mounted config, must start too.
    const image = execFileSync('docker', ['inspect', '--format', '{{.Image}}', id], { encoding: 'utf8' }).trim();
    const bare = `${project}-bare`;
    try {
      execFileSync('docker', ['run', '-d', '--name', bare, '-e', 'TROPILLA_TOKEN', image], { stdio: 'ignore', env: { ...process.env, TROPILLA_TOKEN: token } });
      let state = '';
      for (let i = 0; i < 60 && state !== 'healthy' && !state.startsWith('exited'); i++) {
        state = execFileSync('docker', ['inspect', '--format', '{{if .State.Running}}{{.State.Health.Status}}{{else}}exited{{end}}', bare], { encoding: 'utf8' }).trim();
        if (state !== 'healthy') await sleep(1000);
      }
      if (state !== 'healthy') throw new Error(`the image started without a config says "${state}", not "healthy"`);
      log('the image starts without a config');
    } finally { try { execFileSync('docker', ['rm', '-f', bare], { stdio: 'ignore' }); } catch { /* best effort */ } }
  } finally {
    try { run('docker', ['compose', '-p', project, 'down', '-v', '--rmi', 'local']); } catch { /* best effort */ }
    for (const f of made) rmSync(join(root, f), { force: true });
  }
}

async function withNode() {
  const port = await freePort();
  const dir = mkdtempSync(join(tmpdir(), 'tropilla-qs-'));
  let child: ChildProcess | undefined;
  try {
    log('Docker Compose is not available: running the same checks against `node src/server/index.ts`');
    child = spawn(process.execPath, ['src/server/index.ts'], { cwd: root, stdio: 'inherit', env: { ...process.env, TROPILLA_TOKEN: token, TROPILLA_HOST: '127.0.0.1', TROPILLA_PORT: String(port), TROPILLA_DATA_DIR: dir, TROPILLA_CONFIG: '' } });
    await checks(`http://127.0.0.1:${port}`);
  } finally { child?.kill(); rmSync(dir, { recursive: true, force: true }); }
}

try {
  const compose = has('docker', ['compose', 'version']) && has('docker', ['info']);
  if (compose) await withDocker();
  else if (process.env.REQUIRE_DOCKER === '1') throw new Error('REQUIRE_DOCKER=1 but Docker Compose is not available');
  else await withNode();
  log('ok');
} catch (e) {
  console.error(`quickstart: FAILED: ${(e as Error).message}`);
  process.exit(1);
}
