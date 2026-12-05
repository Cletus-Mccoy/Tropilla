// SPDX-License-Identifier: Apache-2.0
/**
 * The Tropilla runner: a small sidecar that starts command-line coding agents (Codex, Qwen Code, OpenCode) for the hub, so the hub itself
 * never spawns anything (docs/RUNNER.md, docs/CONNECTORS-DESIGN.md section 8). Zero dependencies, off unless you start it.
 *
 * API (JSON over HTTP, `Authorization: Bearer <RUNNER_TOKEN>` on everything except /healthz):
 *   GET  /healthz                 -> "ok"
 *   GET  /v1/info                 -> version, the enabled presets and the limits
 *   POST /v1/runs                 -> starts one run and streams NDJSON frames until it ends:
 *        {"t":"start","runId":"..."} {"t":"out","line":"..."} {"t":"err","line":"..."} {"t":"exit","code":0,"signal":null,"reason":"done"}
 *   POST /v1/runs/:id/cancel      -> kills the run's whole process group
 * Closing the response connection (the hub aborting) cancels the run too.
 *
 * The caller never sends a command: it names a preset and gives a prompt, a model and a gateway. The runner builds the argument list itself
 * (no shell), writes the CLI's config into a private per-run home, and starts it with a minimal environment.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { join } from 'node:path';
import { EXCLUSIVE_PRESETS, PRESETS, type RunParams } from './presets.ts';

/** Is `url` at or below the allowed base: the same scheme, host and port, and a path inside the allowed one. A string prefix is not enough. */
export function underBaseUrl(url: string, allowed: string): boolean {
  try {
    const u = new URL(url), a = new URL(allowed);
    if (u.username || u.password || u.origin !== a.origin) return false;
    const base = a.pathname.endsWith('/') ? a.pathname : `${a.pathname}/`;
    return `${u.pathname}/`.startsWith(base);
  } catch { return false; }
}

export const RUNNER_VERSION = '1';

export type RunnerConfig = {
  token: string;
  host: string;
  port: number;
  workspaces: string;
  tmp: string;
  maxConcurrent: number;
  maxSeconds: number;
  /** A run that prints nothing for this long is stopped (a CLI waiting on an unreachable gateway is silent). */
  idleSeconds: number;
  maxOutputBytes: number;
  maxLineBytes: number;
  presets: string[];
  /** If set, a run's gateway URL must start with one of these prefixes (the model endpoint the agent may talk to). */
  allowedBaseUrls: string[];
  /** The command used for a preset, by preset id (tests point this at a fake CLI). */
  commands: Record<string, string>;
};

const num = (v: string | undefined, d: number) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : d; };

/** An agent with a credential of its own never shares a container with agents that run commands: they could read it. */
function exclusive(presets: string[]): string[] {
  const alone = presets.find((id) => EXCLUSIVE_PRESETS.includes(id));
  if (alone && presets.length > 1) throw new Error(`RUNNER_PRESETS: ${alone} needs a runner of its own, set RUNNER_PRESETS=${alone}`);
  return presets;
}

export function configFromEnv(env: NodeJS.ProcessEnv = process.env): RunnerConfig {
  const token = env.RUNNER_TOKEN || '';
  return {
    token,
    host: env.RUNNER_HOST || '0.0.0.0',
    port: num(env.RUNNER_PORT, 8790),
    workspaces: env.RUNNER_WORKSPACES || '/workspaces',
    tmp: env.RUNNER_TMP || '/tmp/runner',
    maxConcurrent: num(env.RUNNER_MAX_CONCURRENT, 2),
    maxSeconds: num(env.RUNNER_MAX_SECONDS, 900),
    idleSeconds: num(env.RUNNER_IDLE_SECONDS, 180),
    maxOutputBytes: num(env.RUNNER_MAX_OUTPUT_BYTES, 8 * 1024 * 1024),
    maxLineBytes: num(env.RUNNER_MAX_LINE_BYTES, 256 * 1024),
    presets: exclusive((env.RUNNER_PRESETS || Object.keys(PRESETS).filter((id) => !EXCLUSIVE_PRESETS.includes(id)).join(',')).split(',').map((s) => s.trim()).filter((s) => s in PRESETS)),
    allowedBaseUrls: (env.RUNNER_ALLOWED_BASE_URLS || '').split(',').map((s) => s.trim()).filter(Boolean),
    commands: Object.fromEntries(Object.keys(PRESETS).map((id) => [id, env[`RUNNER_CMD_${id.toUpperCase().replace(/-/g, '_')}`] || PRESETS[id]!.command])),
  };
}

/** A path segment that can only name one directory below its parent. */
export function safeSegment(s: unknown, fallback: string): string {
  const v = typeof s === 'string' && s ? s : fallback;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(v) || v.includes('..')) throw new HttpError(400, `invalid workspace name: ${JSON.stringify(String(v).slice(0, 40))}`);
  return v;
}

class HttpError extends Error { status: number; constructor(status: number, message: string) { super(message); this.status = status; } }

const json = (res: ServerResponse, status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(body)); };

function authed(req: IncomingMessage, token: string): boolean {
  if (!token) return false;
  const h = String(req.headers.authorization || '');
  const given = Buffer.from(h.startsWith('Bearer ') ? h.slice(7) : '');
  const want = Buffer.from(token);
  return given.length === want.length && timingSafeEqual(given, want);
}

async function readBody(req: IncomingMessage, max = 1024 * 1024): Promise<any> {
  const chunks: Buffer[] = []; let n = 0;
  for await (const c of req) { n += (c as Buffer).length; if (n > max) throw new HttpError(413, 'request body too large'); chunks.push(c as Buffer); }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { throw new HttpError(400, 'body is not JSON'); }
}

/** Kills a run's whole process group (the CLI and everything it started). */
export function killGroup(child: ChildProcess, signal: NodeJS.Signals = 'SIGTERM') {
  if (!child.pid) return;
  try { process.kill(-child.pid, signal); } catch { try { child.kill(signal); } catch { /* already gone */ } }
}

type Active = { child: ChildProcess; cancel: (reason: string) => void };

export function createRunner(cfg: RunnerConfig) {
  const active = new Map<string, Active>();

  async function startRun(req: IncomingMessage, res: ServerResponse) {
    const b = await readBody(req);
    const presetId = String(b.preset || '');
    const preset = PRESETS[presetId];
    if (!preset || !cfg.presets.includes(presetId)) throw new HttpError(400, `unknown or disabled preset: ${JSON.stringify(presetId.slice(0, 40))}`);
    const prompt = typeof b.prompt === 'string' ? b.prompt : '';
    if (!prompt.trim()) throw new HttpError(400, 'prompt is empty');
    if (prompt.length > 200_000) throw new HttpError(413, 'prompt too large');
    const baseUrl = typeof b.baseUrl === 'string' ? b.baseUrl : '';
    if (!/^https?:\/\//.test(baseUrl)) throw new HttpError(400, 'baseUrl must be an http(s) URL');
    if (cfg.allowedBaseUrls.length && !cfg.allowedBaseUrls.some((p) => underBaseUrl(baseUrl, p))) throw new HttpError(403, 'baseUrl is not on the allow-list of this runner');
    const model = typeof b.model === 'string' ? b.model : '';
    if (!/^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/.test(model)) throw new HttpError(400, 'invalid model name');
    const apiKey = typeof b.apiKey === 'string' ? b.apiKey : '';
    const sessionId = typeof b.sessionId === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(b.sessionId) ? b.sessionId : undefined;
    if (typeof b.sessionId === 'string' && b.sessionId && !sessionId) throw new HttpError(400, 'invalid sessionId');
    if (active.size >= cfg.maxConcurrent) throw new HttpError(429, `too many runs at once (limit ${cfg.maxConcurrent})`);

    const user = safeSegment(b.workspace?.user, 'owner');
    const project = safeSegment(b.workspace?.project, 'default');
    const cwd = join(cfg.workspaces, user, project);
    mkdirSync(cwd, { recursive: true, mode: 0o700 });
    mkdirSync(cfg.tmp, { recursive: true, mode: 0o700 });
    const runId = randomUUID();
    const runDir = mkdtempSync(join(cfg.tmp, 'run-'));
    const tmpdir = join(runDir, 'tmp');
    mkdirSync(tmpdir, { recursive: true, mode: 0o700 });
    // The CLI's home (its config and its session store, which is what makes a chat resumable) lives in the volume, outside the working
    // directory, one per user, project and preset. The configuration is rewritten on every run; the key is never written to disk.
    const home = join(cfg.workspaces, '.state', user, project, presetId);
    mkdirSync(home, { recursive: true, mode: 0o700 });

    const params: RunParams = { prompt, model, baseUrl, apiKey, sessionId, home, cwd, extraOptions: typeof b.options === 'object' && b.options ? b.options : {} };
    const built = preset.build(params);
    for (const d of built.dirs ?? []) mkdirSync(join(home, d), { recursive: true, mode: 0o700 });
    for (const [rel, content] of Object.entries(built.files)) { // config files go below the CLI's home only
      const p = join(home, rel);
      if (!p.startsWith(home + '/')) throw new HttpError(500, 'preset wrote outside its home');
      mkdirSync(join(p, '..'), { recursive: true, mode: 0o700 });
      writeFileSync(p, content, { mode: 0o600 });
    }
    const secretVar = 'TROPILLA_MODEL_KEY';
    const env: Record<string, string> = { PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin', HOME: home, TMPDIR: tmpdir, LANG: 'C.UTF-8', TERM: 'dumb', NO_COLOR: '1', CI: '1', ...built.env, [secretVar]: apiKey };
    const secrets = [apiKey].filter((s) => s.length >= 6);
    const clean = (s: string) => secrets.reduce((acc, k) => acc.split(k).join('[secret]'), s);

    const cmd = cfg.commands[presetId]!;
    const child = spawn(cmd, built.args, { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let reason = 'done'; let finished = false; let bytes = 0;
    const cancel = (why: string) => { if (finished || reason !== 'done') return; reason = why; killGroup(child, 'SIGTERM'); setTimeout(() => { if (!finished) killGroup(child, 'SIGKILL'); }, 3000).unref(); };
    let idle: NodeJS.Timeout | undefined;
    const touch = () => { clearTimeout(idle); idle = setTimeout(() => cancel('idle'), cfg.idleSeconds * 1000); idle.unref(); };
    touch();
    active.set(runId, { child, cancel });

    res.writeHead(200, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store', 'x-accel-buffering': 'no' });
    const frame = (o: unknown) => { if (!res.writableEnded && !res.destroyed) res.write(JSON.stringify(o) + '\n'); };
    frame({ t: 'start', runId });
    res.on('close', () => cancel('cancelled')); // the hub dropped the connection
    const timer = setTimeout(() => cancel('timeout'), Math.min(cfg.maxSeconds, Math.max(5, Number(b.timeoutSec) || cfg.maxSeconds)) * 1000); timer.unref();

    const pipeLines = (stream: NodeJS.ReadableStream, t: 'out' | 'err') => {
      let buf = '';
      const flush = (line: string) => { if (line) frame({ t, line: clean(line.length > cfg.maxLineBytes ? line.slice(0, cfg.maxLineBytes) + ' [line cut]' : line) }); };
      stream.on('data', (c: Buffer) => {
        touch();
        bytes += c.length;
        if (bytes > cfg.maxOutputBytes) { cancel('output-limit'); return; }
        buf += c.toString('utf8');
        let i: number;
        while ((i = buf.indexOf('\n')) >= 0) { flush(buf.slice(0, i).replace(/\r$/, '')); buf = buf.slice(i + 1); }
        if (buf.length > cfg.maxLineBytes * 2) { flush(buf); buf = ''; }
      });
      stream.on('end', () => flush(buf));
    };
    pipeLines(child.stdout!, 'out'); pipeLines(child.stderr!, 'err');

    await new Promise<void>((resolve) => {
      child.on('error', (e) => { reason = 'spawn-failed'; frame({ t: 'err', line: `could not start ${presetId}: ${e.message}` }); });
      child.on('close', (code, signal) => {
        finished = true; clearTimeout(timer); clearTimeout(idle); active.delete(runId);
        killGroup(child, 'SIGKILL'); // anything the CLI left behind
        try { rmSync(runDir, { recursive: true, force: true }); } catch { /* best effort */ }
        frame({ t: 'exit', code, signal, reason });
        res.end(); resolve();
      });
    });
  }

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://x');
      if (req.method === 'GET' && url.pathname === '/healthz') { res.writeHead(200, { 'content-type': 'text/plain' }); return void res.end('ok'); }
      if (!authed(req, cfg.token)) return json(res, 401, { error: 'unauthorized' });
      if (req.method === 'GET' && url.pathname === '/v1/info') return json(res, 200, { runner: RUNNER_VERSION, presets: cfg.presets, limits: { maxConcurrent: cfg.maxConcurrent, maxSeconds: cfg.maxSeconds, idleSeconds: cfg.idleSeconds, maxOutputBytes: cfg.maxOutputBytes }, active: active.size });
      if (req.method === 'POST' && url.pathname === '/v1/runs') return await startRun(req, res);
      const m = /^\/v1\/runs\/([0-9a-f-]{36})\/cancel$/.exec(url.pathname);
      if (req.method === 'POST' && m) { const a = active.get(m[1]!); if (!a) return json(res, 404, { error: 'no such run' }); a.cancel('cancelled'); return json(res, 202, { ok: true }); }
      json(res, 404, { error: 'not found' });
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 500;
      if (res.headersSent) return void res.end();
      json(res, status, { error: e instanceof HttpError ? e.message : 'internal error' });
    }
  });
  return { server, active, close: () => { for (const a of active.values()) a.cancel('shutdown'); server.close(); } };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const cfg = configFromEnv();
  if (!cfg.token || cfg.token.length < 16) { console.error('runner: set RUNNER_TOKEN (at least 16 characters); refusing to start without it'); process.exit(1); }
  const { server, close } = createRunner(cfg);
  server.listen(cfg.port, cfg.host, () => console.log(`runner listening on ${cfg.host}:${cfg.port}, presets: ${cfg.presets.join(', ') || 'none'}`));
  for (const s of ['SIGTERM', 'SIGINT'] as const) process.on(s, () => { close(); setTimeout(() => process.exit(0), 3500).unref(); });
}
