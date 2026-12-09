// SPDX-License-Identifier: Apache-2.0
/**
 * The Tropilla runner manager: starts and stops one runner container per command-line agent for the hub, so the hub never gets Docker
 * (docs/RUNNER-MANAGER-DESIGN.md, docs/RUNNER.md "Managed runners"). It ships in the hub image: `node src/runner-manager/server.ts`.
 *
 * API (JSON over HTTP, `Authorization: Bearer <RUNNER_MANAGER_TOKEN>` on everything except /healthz):
 *   PUT    /v1/runners/:agentId {preset, limits?, fresh?} -> {url, token?}  create or keep the agent's runner (token only when it is new)
 *   DELETE /v1/runners/:agentId[?volume=1]                  stop and remove it; with volume=1 its workspace too
 *   GET    /v1/runners                                      the runners this manager owns
 *   GET    /healthz                                         "ok"
 *
 * Environment:
 *   RUNNER_MANAGER_TOKEN (16+ characters, required), RUNNER_MANAGER_HOST (0.0.0.0), RUNNER_MANAGER_PORT (8791),
 *   DOCKER_HOST (tcp://docker-proxy:2375; unix:///var/run/docker.sock also works, but a socket proxy is the point),
 *   RUNNER_MANAGER_NETWORK (tropilla-runners), RUNNER_MANAGER_INSTANCE (default),
 *   RUNNER_MANAGER_IMAGES ({"<preset>": "<repository>@sha256:<digest>"}, added to the release's runner-images.json),
 *   RUNNER_ALLOWED_BASE_URLS (the model gateways runs may use, passed to every runner),
 *   RUNNER_MANAGER_MAX_MEMORY (2g), RUNNER_MANAGER_MAX_CPUS (2), RUNNER_MANAGER_MAX_PIDS (512), RUNNER_MAX_CONCURRENT (2),
 *   RUNNER_MANAGER_ORPHAN_GRACE_SECONDS (600).
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dockerClient, type DockerApi } from './docker.ts';
import { mergeImageLists, parseImageList } from './images.ts';
import { createManager, ManagerError } from './manager.ts';
import { parseBytes, type Limits } from './template.ts';

export type ManagerServerConfig = {
  token: string;
  host: string;
  port: number;
  dockerHost: string;
  network: string;
  instance: string;
  images: Record<string, string>;
  allowedBaseUrls: string[];
  maxLimits: Limits;
  maxConcurrent: number;
  orphanGraceMs: number;
};

const num = (v: string | undefined, d: number) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : d; };

/** The release's list, next to src/ in the image (written by the release workflow); none in a source checkout. */
const RELEASE_MANIFEST = fileURLToPath(new URL('../../runner-images.json', import.meta.url));

export function configFromEnv(env: NodeJS.ProcessEnv = process.env, manifestPath = RELEASE_MANIFEST): ManagerServerConfig {
  const release = existsSync(manifestPath) ? parseImageList(readFileSync(manifestPath, 'utf8'), 'runner-images.json') : {};
  const extra = env.RUNNER_MANAGER_IMAGES ? parseImageList(env.RUNNER_MANAGER_IMAGES, 'RUNNER_MANAGER_IMAGES') : {};
  const network = env.RUNNER_MANAGER_NETWORK || 'tropilla-runners';
  const instance = env.RUNNER_MANAGER_INSTANCE || 'default';
  if (!/^[\w][\w.-]{0,63}$/.test(network)) throw new Error('RUNNER_MANAGER_NETWORK: letters, digits, . - and _');
  if (!/^[\w][\w.-]{0,63}$/.test(instance)) throw new Error('RUNNER_MANAGER_INSTANCE: letters, digits, . - and _');
  return {
    token: env.RUNNER_MANAGER_TOKEN || '',
    host: env.RUNNER_MANAGER_HOST || '0.0.0.0',
    port: num(env.RUNNER_MANAGER_PORT, 8791),
    dockerHost: env.DOCKER_HOST || 'tcp://docker-proxy:2375',
    network, instance,
    images: mergeImageLists(release, extra),
    allowedBaseUrls: (env.RUNNER_ALLOWED_BASE_URLS || '').split(',').map((s) => s.trim()).filter(Boolean),
    maxLimits: {
      memoryBytes: parseBytes(env.RUNNER_MANAGER_MAX_MEMORY) ?? 2 * 1024 ** 3,
      nanoCpus: Math.round(num(env.RUNNER_MANAGER_MAX_CPUS, 2) * 1e9),
      pids: Math.floor(num(env.RUNNER_MANAGER_MAX_PIDS, 512)),
    },
    maxConcurrent: Math.floor(num(env.RUNNER_MAX_CONCURRENT, 2)),
    orphanGraceMs: num(env.RUNNER_MANAGER_ORPHAN_GRACE_SECONDS, 600) * 1000,
  };
}

/** Wait for the runner's /healthz (it takes a moment after the container starts). */
export async function probeHealth(url: string, timeoutMs = 30_000): Promise<void> {
  const until = Date.now() + timeoutMs;
  let last = '';
  while (Date.now() < until) {
    try { const r = await fetch(`${url}/healthz`, { signal: AbortSignal.timeout(2000) }); if (r.ok) return; last = `HTTP ${r.status}`; }
    catch (e) { last = (e as Error).message; }
    await new Promise((res) => setTimeout(res, 500));
  }
  throw new Error(`no answer from ${url}/healthz in ${Math.round(timeoutMs / 1000)}s (${last})`);
}

const json = (res: ServerResponse, status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };

async function readBody(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = []; let n = 0;
  for await (const c of req as AsyncIterable<Buffer>) { n += c.length; if (n > 16_384) throw new ManagerError(413, 'request too large'); chunks.push(c); }
  if (!n) return {};
  try { const j = JSON.parse(Buffer.concat(chunks).toString('utf8')); return j && typeof j === 'object' && !Array.isArray(j) ? j : {}; }
  catch { throw new ManagerError(400, 'invalid JSON'); }
}

export function createManagerServer(cfg: ManagerServerConfig, deps: { docker?: DockerApi; probe?: (url: string) => Promise<void>; now?: () => number } = {}) {
  const mgr = createManager({
    docker: deps.docker ?? dockerClient(cfg.dockerHost), images: cfg.images, maxLimits: cfg.maxLimits, network: cfg.network, instance: cfg.instance,
    allowedBaseUrls: cfg.allowedBaseUrls, maxConcurrent: cfg.maxConcurrent, probe: deps.probe ?? ((u) => probeHealth(u)), orphanGraceMs: cfg.orphanGraceMs, now: deps.now,
  });
  const expected = Buffer.from(`Bearer ${cfg.token}`);
  const authorized = (req: IncomingMessage) => { const got = Buffer.from(String(req.headers.authorization ?? '')); return !!cfg.token && got.length === expected.length && timingSafeEqual(got, expected); };

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://manager');
      if (req.method === 'GET' && url.pathname === '/healthz') { res.writeHead(200, { 'content-type': 'text/plain' }); return res.end('ok'); }
      if (!authorized(req)) return json(res, 401, { error: 'unauthorized' });
      if (req.method === 'GET' && url.pathname === '/v1/runners') return json(res, 200, { runners: await mgr.list() });
      const m = url.pathname.match(/^\/v1\/runners\/([^/]+)$/);
      if (m) {
        const agentId = decodeURIComponent(m[1]!);
        if (req.method === 'PUT') { const b = await readBody(req); const r = await mgr.ensure(agentId, b); return json(res, r.created ? 201 : 200, { url: r.url, ...(r.token ? { token: r.token } : {}) }); }
        if (req.method === 'DELETE') { await mgr.remove(agentId, url.searchParams.get('volume') === '1'); return json(res, 200, { ok: true }); }
      }
      return json(res, 404, { error: 'not found' });
    } catch (e) {
      if (e instanceof ManagerError) return json(res, e.status, { error: e.message });
      console.error('runner-manager:', (e as Error).message);
      return json(res, 502, { error: `Docker is not reachable: ${(e as Error).message}`.slice(0, 300) });
    }
  });
  let timer: NodeJS.Timeout | undefined;
  const sweepEvery = (ms: number) => { timer = setInterval(() => { mgr.sweep().then((ids) => { for (const id of ids) console.log(`runner-manager: removed the runner of ${id}, which no hub asked for`); }).catch((e) => console.warn('runner-manager: clean-up failed:', (e as Error).message)); }, ms); timer.unref(); };
  server.on('close', () => clearInterval(timer));
  return { server, manager: mgr, sweepEvery };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const cfg = configFromEnv();
  if (!cfg.token || cfg.token.length < 16) { console.error('runner-manager: set RUNNER_MANAGER_TOKEN (at least 16 characters); refusing to start without it'); process.exit(1); }
  if (!Object.keys(cfg.images).length) console.warn('runner-manager: no runner images: this is not a release image and RUNNER_MANAGER_IMAGES is empty, so every request will be refused');
  if (!cfg.allowedBaseUrls.length) console.warn('runner-manager: RUNNER_ALLOWED_BASE_URLS is empty: the runners will let a run use any model gateway');
  const { server, sweepEvery } = createManagerServer(cfg);
  sweepEvery(60_000);
  server.listen(cfg.port, cfg.host, () => console.log(`runner-manager listening on ${cfg.host}:${cfg.port}, network ${cfg.network}, presets: ${Object.keys(cfg.images).join(', ') || 'none'}`));
}
