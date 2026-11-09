import { randomUUID, timingSafeEqual } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { builtinConnectors } from '../connectors/index.ts';
import { isLoopback, loadConfig, type HubConfig } from '../core/config.ts';
import type { Connector, ConnectorFactory } from '../core/connector.ts';
import type { AnyStoredEvent, HubEventBody } from '../core/events.ts';
import { makeManager } from '../core/manager.ts';
import { checkAgent, describeAgent } from './describe.ts';
import { Store } from './store.ts';

const WEB_DIR = join(dirname(fileURLToPath(import.meta.url)), '../../web');

export async function createHub(cfg: HubConfig, opts: { token?: string; store?: Store } = {}): Promise<{ server: Server; store: Store }> {
  const token = opts.token ?? (cfg.tokenEnv ? process.env[cfg.tokenEnv] : undefined);
  if (!token && !isLoopback(cfg.host)) {
    throw new Error(`refusing to bind ${cfg.host} without auth: set tokenEnv in the config (or bind to 127.0.0.1)`);
  }

  const factories: Record<string, ConnectorFactory> = { ...builtinConnectors };
  for (const spec of (cfg as HubConfig & { plugins?: string[] }).plugins ?? []) {
    const mod = await import(spec);
    Object.assign(factories, mod.connectors);
  }
  const manager = cfg.manager ? makeManager(cfg.manager) : undefined;
  const connectors = new Map<string, Connector>();
  for (const a of cfg.agents) {
    const make = factories[a.type];
    if (!make) throw new Error(`agent ${a.id}: unknown connector type "${a.type}"`);
    connectors.set(a.id, make(a));
  }

  const store = opts.store ?? new Store(cfg.dataDir);
  const bus = new EventEmitter();
  bus.setMaxListeners(0);
  const active = new Map<string, AbortController>(); // threadId -> running run
  const activeRun = new Map<string, string>(); // threadId -> runId of that run

  const authorized = (req: IncomingMessage): boolean => {
    if (!token) return true;
    const given = (req.headers.authorization ?? '').replace(/^Bearer /, '') || new URL(req.url!, 'http://x').searchParams.get('token') || '';
    const a = Buffer.from(given);
    const b = Buffer.from(token);
    return a.length === b.length && timingSafeEqual(a, b);
  };

  const emit = (e: AnyStoredEvent) => {
    store.append(e);
    bus.emit(e.threadId, e);
  };

  async function runAgent(threadId: string, runId: string, agentId: string, message: string) {
    const agent = cfg.agents.find((a) => a.id === agentId)!;
    const ac = new AbortController();
    active.set(threadId, ac);
    activeRun.set(threadId, runId);
    const push = (body: HubEventBody) =>
      emit({ ...body, seq: store.nextSeq(threadId), threadId, runId, ts: Date.now() } as AnyStoredEvent);
    const history = agent.history === 'none' ? [] : store.history(threadId).slice(0, -1); // exclude the message just stored
    push({ type: 'RUN_STARTED' });
    try {
      for await (const ev of connectors.get(agentId)!.run({ threadId, runId, message, history, signal: ac.signal })) push(ev);
      push({ type: 'RUN_FINISHED' });
    } catch (err) {
      push({ type: 'RUN_ERROR', message: ac.signal.aborted ? 'cancelled' : String((err as Error).message ?? err) });
    } finally {
      active.delete(threadId);
      activeRun.delete(threadId);
    }
  }

  /** Abort the request, then tell the agent itself to stop (best effort: some keep working after a disconnect). */
  async function stopRun(threadId: string) {
    active.get(threadId)?.abort();
    const agentId = store.getThread(threadId)?.agentId;
    await (agentId ? connectors.get(agentId)?.stop?.(threadId) : undefined)?.catch?.(() => undefined);
  }

  const json = (res: ServerResponse, code: number, body: unknown) => {
    res.writeHead(code, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  const readBody = async (req: IncomingMessage) => {
    let s = '';
    for await (const c of req) {
      s += c;
      if (s.length > 1_000_000) throw new Error('body too large');
    }
    return s ? JSON.parse(s) : {};
  };

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url!, 'http://x');
      const path = url.pathname;

      if (path === '/healthz') return json(res, 200, { ok: true });
      if (path === '/' || path === '/index.html') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        return res.end(readFileSync(join(WEB_DIR, 'index.html')));
      }
      if (path === '/favicon.svg' || path === '/favicon.ico') {
        res.writeHead(200, { 'content-type': 'image/svg+xml', 'cache-control': 'public, max-age=86400' });
        return res.end(readFileSync(join(WEB_DIR, 'favicon.svg')));
      }
      if (!authorized(req)) return json(res, 401, { error: 'unauthorized' });

      if (req.method === 'GET' && path === '/api/agents') {
        return json(res, 200, cfg.agents.map((a) => ({ id: a.id, name: a.name ?? a.id, type: a.type })));
      }
      if (req.method === 'GET' && path === '/api/threads') return json(res, 200, store.listThreads().map((t) => ({ ...t, running: active.has(t.id) })));
      if (req.method === 'GET' && path === '/api/projects') return json(res, 200, store.listProjects());
      if (req.method === 'POST' && path === '/api/projects') {
        const { name } = await readBody(req);
        if (typeof name !== 'string' || !name.trim()) return json(res, 400, { error: 'name is required' });
        return json(res, 201, store.createProject(randomUUID(), name));
      }
      const pj = path.match(/^\/api\/projects\/([\w-]+)$/);
      if (pj) {
        if (!store.getProject(pj[1]!)) return json(res, 404, { error: 'unknown project' });
        if (req.method === 'PATCH') {
          const { name } = await readBody(req);
          if (typeof name !== 'string' || !name.trim()) return json(res, 400, { error: 'name is required' });
          store.renameProject(pj[1]!, name);
          return json(res, 200, store.getProject(pj[1]!));
        }
        if (req.method === 'DELETE') {
          store.deleteProject(pj[1]!);
          return json(res, 200, { ok: true });
        }
      }
      const tp = path.match(/^\/api\/threads\/([\w-]+)$/);
      if (tp && req.method === 'PATCH') {
        if (!store.getThread(tp[1]!)) return json(res, 404, { error: 'unknown thread' });
        const { projectId } = await readBody(req);
        if (projectId !== null && (typeof projectId !== 'string' || !store.getProject(projectId))) {
          return json(res, 400, { error: 'projectId must be an existing project id or null' });
        }
        store.setThreadProject(tp[1]!, projectId);
        return json(res, 200, store.getThread(tp[1]!));
      }
      if (req.method === 'POST' && path === '/api/manage/suggest-project') {
        if (!manager) return json(res, 503, { error: 'the management LLM is not configured' });
        const { threadId } = await readBody(req);
        const th = typeof threadId === 'string' ? store.getThread(threadId) : undefined;
        if (!th) return json(res, 404, { error: 'unknown thread' });
        const projects = store.listProjects().map((p) => ({ id: p.id, name: p.name }));
        if (!projects.length) return json(res, 200, { project: null, confidence: 0, reason: 'there are no projects yet' });
        try {
          const s = await manager.suggestProject({ title: th.title, turns: store.history(th.id).slice(0, 4), projects });
          return json(res, 200, { project: projects.find((p) => p.id === s.projectId) ?? null, confidence: s.confidence, reason: s.reason });
        } catch (err) { return json(res, 502, { error: String((err as Error).message) }); }
      }
      if (req.method === 'GET' && path === '/api/search') {
        if (!store.searchEnabled) return json(res, 501, { error: 'search is not available: this SQLite build has no FTS5' });
        const q = url.searchParams.get('q') ?? '';
        if (!q.trim()) return json(res, 400, { error: 'q is required' });
        const num = (k: string) => Number(url.searchParams.get(k)) || undefined;
        const hits = store.search(q, {
          agent: url.searchParams.get('agent') || undefined,
          project: url.searchParams.get('project') || undefined,
          after: num('after'),
          limit: num('limit'),
        });
        return json(res, 200, { q, hits });
      }
      if (req.method === 'GET' && path === '/api/connectors') return json(res, 200, cfg.agents.map(describeAgent));
      const chk = path.match(/^\/api\/connectors\/([\w-]+)\/check$/);
      if (req.method === 'GET' && chk) {
        const agent = cfg.agents.find((a) => a.id === chk[1]);
        if (!agent) return json(res, 404, { error: 'unknown agent' });
        return json(res, 200, await checkAgent(agent));
      }

      if (req.method === 'POST' && path === '/api/runs') {
        const { agentId, threadId: given, message, projectId } = await readBody(req);
        if (!connectors.has(agentId) || typeof message !== 'string' || !message.trim()) {
          return json(res, 400, { error: 'agentId and message are required' });
        }
        let threadId: string = given;
        if (threadId) {
          const t = store.getThread(threadId);
          if (!t || t.agentId !== agentId) return json(res, 404, { error: 'unknown thread' });
          if (active.has(threadId)) return json(res, 409, { error: 'a run is already active on this thread' });
        } else {
          if (projectId != null && (typeof projectId !== 'string' || !store.getProject(projectId))) {
            return json(res, 400, { error: 'unknown project' });
          }
          threadId = randomUUID();
          store.createThread(threadId, agentId, message, projectId ?? null);
        }
        const runId = randomUUID();
        emit({ type: 'USER_MESSAGE', text: message, seq: store.nextSeq(threadId), threadId, runId, ts: Date.now() });
        void runAgent(threadId, runId, agentId, message); // detached: survives client disconnects
        return json(res, 202, { threadId, runId });
      }

      const m = path.match(/^\/api\/threads\/([\w-]+)\/(events|cancel|nudge)$/);
      if (m) {
        const threadId = m[1]!;
        if (!store.getThread(threadId)) return json(res, 404, { error: 'unknown thread' });
        if (m[2] === 'cancel' && req.method === 'POST') {
          await stopRun(threadId);
          return json(res, 202, { ok: true });
        }
        if (m[2] === 'nudge' && req.method === 'POST') {
          if (!active.has(threadId)) return json(res, 409, { error: 'nothing is running on this thread' });
          const agentId = store.getThread(threadId)!.agentId;
          const c = connectors.get(agentId)!;
          if (c.nudge) {
            try {
              await c.nudge(threadId);
            } catch (err) {
              return json(res, 502, { error: `nudge failed: ${String((err as Error).message ?? err)}` });
            }
            emit({ type: 'ACTIVITY', activity: 'Nudged', seq: store.nextSeq(threadId), threadId, runId: activeRun.get(threadId)!, ts: Date.now() });
            return json(res, 202, { ok: true, mode: 'native' });
          }
          // No native nudge: end this run and ask the agent to carry on in a new one.
          await stopRun(threadId);
          for (let i = 0; i < 100 && active.has(threadId); i++) await new Promise((r) => setTimeout(r, 100));
          if (active.has(threadId)) return json(res, 409, { error: 'the run did not stop in time' });
          const message = 'Please continue where you left off.';
          const runId = randomUUID();
          emit({ type: 'USER_MESSAGE', text: message, seq: store.nextSeq(threadId), threadId, runId, ts: Date.now() });
          void runAgent(threadId, runId, agentId, message);
          return json(res, 202, { ok: true, mode: 'resend', runId });
        }
        if (m[2] === 'events' && req.method === 'GET') {
          const after = Number(req.headers['last-event-id'] ?? url.searchParams.get('after') ?? 0) || 0;
          res.writeHead(200, {
            'content-type': 'text/event-stream',
            'cache-control': 'no-cache, no-transform',
            connection: 'keep-alive',
            'x-accel-buffering': 'no',
          });
          let last = after;
          const send = (e: AnyStoredEvent) => {
            if (e.seq <= last) return;
            last = e.seq;
            res.write(`id: ${e.seq}\ndata: ${JSON.stringify(e)}\n\n`);
          };
          const onEvent = (e: AnyStoredEvent) => send(e);
          bus.on(threadId, onEvent); // subscribe first, then replay: no gap, de-duped by seq
          for (const e of store.events(threadId, after)) send(e);
          const beat = setInterval(() => res.write(': hb\n\n'), 15_000);
          req.on('close', () => {
            clearInterval(beat);
            bus.off(threadId, onEvent);
          });
          return;
        }
      }
      json(res, 404, { error: 'not found' });
    } catch (err) {
      json(res, 500, { error: String((err as Error).message ?? err) });
    }
  });
  return { server, store };
}

// CLI entry: node src/server/index.ts [config.json]
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const cfg = loadConfig(process.argv[2]);
  const { server } = await createHub(cfg);
  server.listen(cfg.port, cfg.host, () => console.log(`remuda listening on ${cfg.host}:${cfg.port} (${cfg.agents.length} agents)`));
}
