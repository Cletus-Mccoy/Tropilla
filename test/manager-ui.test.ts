// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { HubConfig } from '../src/core/config.ts';
import type { AnyStoredEvent } from '../src/core/events.ts';
import { createHub } from '../src/server/index.ts';
import { Store } from '../src/server/store.ts';

/** A fake OpenAI-compatible endpoint. `reply` decides each answer; `delay` slows it down for cancel tests. */
async function fakeLlm(reply: (body: any, n: number) => string | { status: number }, delay = 0) {
  const seen: { auth?: string; body: any }[] = [];
  const server: Server = createServer(async (req, res) => {
    let s = ''; for await (const c of req) s += c;
    const body = JSON.parse(s);
    seen.push({ auth: req.headers.authorization, body });
    if (delay) await new Promise((r) => setTimeout(r, delay));
    const out = reply(body, seen.length);
    if (typeof out !== 'string') { res.writeHead(out.status); return res.end('nope'); }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ model: 'fake-small', choices: [{ message: { role: 'assistant', content: out } }] }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { seen, baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`, close: () => { server.closeAllConnections(); server.close(); } };
}

type Opts = { manager?: HubConfig['manager']; store?: Store; chats?: number; projects?: boolean };
async function hub(o: Opts = {}) {
  const store = o.store ?? new Store(':memory:');
  if (o.projects !== false && !store.listProjects().length) { store.createProject('p-back', 'Backups'); store.createProject('p-net', 'Networking'); }
  let n = 0;
  for (let i = 0; i < (o.chats ?? 0); i++) {
    const id = `t${i}`;
    if (store.getThread(id)) continue;
    store.createThread(id, 'a', `Chat number ${i}`);
    store.append({ type: 'USER_MESSAGE', text: `question ${i}`, seq: store.nextSeq(id), threadId: id, runId: 'r', ts: ++n } as AnyStoredEvent);
  }
  const cfg: HubConfig = { host: '127.0.0.1', port: 0, dataDir: ':memory:', allowedHosts: [], agents: [], manager: o.manager };
  const { server } = await createHub(cfg, { store });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const call = async (method: string, path: string, body?: unknown) => {
    const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, json: (await r.json()) as any };
  };
  return { call, store, close: () => { server.closeAllConnections(); server.close(); } };
}

const goodAnswer = (id = 'p-back') => JSON.stringify({ projectId: id, confidence: 0.9, reason: 'fits' });
const until = async (f: () => Promise<boolean>, ms = 5000) => { const t0 = Date.now(); while (!(await f())) { if (Date.now() - t0 > ms) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 15)); } };

test('settings: nothing configured by default, and the key is only ever a name', async () => {
  const h = await hub();
  try {
    const g = await h.call('GET', '/api/settings');
    assert.equal(g.status, 200);
    assert.equal(g.json.manager.enabled, false);
    assert.equal(g.json.manager.ready, false);
    assert.equal(g.json.manager.source, 'none');
    assert.equal(g.json.manager.maxChars, 400);
  } finally { h.close(); }
});

test('settings: PUT validates, saves, takes effect at once, and reports whether the env var is set', async () => {
  process.env.TROPILLA_MANAGER_KEY = 'sekret-777';
  const llm = await fakeLlm(() => 'ok');
  const h = await hub();
  try {
    const bad = async (m: unknown, re: RegExp) => { const r = await h.call('PUT', '/api/settings', { manager: m }); assert.equal(r.status, 400); assert.match(r.json.error, re); };
    await bad({ enabled: true, baseUrl: '', model: 'm' }, /required/);
    await bad({ enabled: true, baseUrl: 'ftp://x', model: 'm' }, /http/);
    await bad({ enabled: true, baseUrl: 'not a url', model: 'm' }, /valid URL/);
    await bad({ enabled: false, apiKeyEnv: 'sk-live-abc123' }, /NAME of an environment variable/);
    await bad({ enabled: false, apiKeyEnv: 'x'.repeat(65) }, /NAME/);
    await bad({ enabled: false, apiKeyEnv: 'TROPILLA_TOKEN' }, /must be one of/);
    await bad({ enabled: false, maxChars: 10 }, /maxChars/);
    await bad({ enabled: false, maxChars: 1.5 }, /maxChars/);
    assert.equal((await h.call('POST', '/api/manage/jobs', { type: 'organize' })).status, 503, 'still off after rejected saves');

    const ok = await h.call('PUT', '/api/settings', { manager: { enabled: true, baseUrl: llm.baseUrl, model: 'small', apiKeyEnv: 'TROPILLA_MANAGER_KEY', maxChars: 250 } });
    assert.equal(ok.status, 200);
    const { auto: _stats, ...view } = ok.json.manager; // the worker's counters are checked in auto-organize.test.ts
    assert.deepEqual(view, { enabled: true, baseUrl: llm.baseUrl, model: 'small', apiKeyEnv: 'TROPILLA_MANAGER_KEY', maxChars: 250, keySet: true, keyHint: null, keySource: 'env', ready: true, source: 'saved', autoOrganize: false, autoTitle: false, autoThreshold: 90, dailyTokenCap: 0, capReached: false, tokensToday: 0 });
    assert.ok(!JSON.stringify(ok.json).includes('sekret-777'), 'the key never leaves the hub');
    delete process.env.TROPILLA_MANAGER_KEY;
    const unset = await h.call('PUT', '/api/settings', { manager: { enabled: true, baseUrl: llm.baseUrl, model: 'small', apiKeyEnv: 'TROPILLA_MANAGER_KEY' } });
    assert.equal(unset.json.manager.keySet, false);
    const reset = await h.call('PUT', '/api/settings', { manager: null });
    assert.equal(reset.json.manager.source, 'none');
    assert.equal(reset.json.manager.ready, false);
  } finally { h.close(); llm.close(); delete process.env.TROPILLA_MANAGER_KEY; }
});

test('settings are saved in the store (so they survive a restart) and override the config file', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tropilla-ui-'));
  try {
    const store = new Store(dir);
    const h = await hub({ store, manager: { enabled: false, baseUrl: 'http://file.example/v1', model: 'from-file' } });
    assert.equal((await h.call('GET', '/api/settings')).json.manager.source, 'config');
    await h.call('PUT', '/api/settings', { manager: { enabled: true, baseUrl: 'http://saved.example/v1', model: 'from-ui' } });
    h.close();
    const h2 = await hub({ store: new Store(dir), manager: { enabled: false, baseUrl: 'http://file.example/v1', model: 'from-file' } });
    try {
      const m = (await h2.call('GET', '/api/settings')).json.manager;
      assert.equal(m.model, 'from-ui');
      assert.equal(m.enabled, true);
      assert.equal(m.source, 'saved');
      assert.equal(m.ready, true);
    } finally { h2.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('test connection: reports ok with latency and model, or the error; can test the form before it is saved', async () => {
  process.env.TROPILLA_MANAGER_KEY = 'sekret-888';
  const llm = await fakeLlm((b) => (b.model === 'broken' ? { status: 500 } : 'ok'));
  const h = await hub();
  try {
    assert.equal((await h.call('POST', '/api/manage/test', {})).status, 503, 'nothing to test yet');
    const draft = await h.call('POST', '/api/manage/test', { manager: { baseUrl: llm.baseUrl, model: 'small', apiKeyEnv: 'TROPILLA_MANAGER_KEY' } });
    assert.equal(draft.status, 200);
    assert.equal(draft.json.ok, true);
    assert.equal(draft.json.model, 'fake-small');
    assert.equal(typeof draft.json.ms, 'number');
    assert.equal(llm.seen[0]!.auth, 'Bearer sekret-888');
    assert.equal(llm.seen[0]!.body.tools, undefined);
    assert.equal(llm.seen[0]!.body.max_tokens, 256, 'room for a reasoning model to think and still answer');
    const failed = await h.call('POST', '/api/manage/test', { manager: { baseUrl: llm.baseUrl, model: 'broken' } });
    assert.equal(failed.status, 200);
    assert.equal(failed.json.ok, false);
    assert.match(failed.json.error, /500/);
    assert.equal((await h.call('POST', '/api/manage/test', { manager: { baseUrl: 'nope', model: 'm' } })).status, 400);
    assert.equal((await h.call('GET', '/api/settings')).json.manager.source, 'none', 'testing a draft saves nothing');
    await h.call('PUT', '/api/settings', { manager: { enabled: true, baseUrl: llm.baseUrl, model: 'small' } });
    assert.equal((await h.call('POST', '/api/manage/test', {})).json.ok, true, 'with no draft it tests the saved settings');
  } finally { h.close(); llm.close(); delete process.env.TROPILLA_MANAGER_KEY; }
});

test('organize job: runs in the background, reports progress and results, and never applies anything', async () => {
  const llm = await fakeLlm((b, n) => (n === 2 ? { status: 502 } : n === 3 ? JSON.stringify({ projectId: null, confidence: 0.2, reason: 'nothing fits' }) : goodAnswer()));
  const h = await hub({ chats: 4, manager: { enabled: true, baseUrl: llm.baseUrl, model: 'small', retries: 0, ratePerMin: 60_000 } });
  try {
    h.store.setThreadProject('t3', 'p-net'); // already filed: must be skipped
    assert.equal((await h.call('GET', '/api/manage/jobs/latest')).status, 404, 'no job yet');
    const start = await h.call('POST', '/api/manage/jobs', { type: 'organize' });
    assert.equal(start.status, 202);
    assert.equal(start.json.job.total, 3, 'only chats without a project');
    assert.equal(start.json.job.status === 'running' || start.json.job.status === 'done', true);
    const id = start.json.job.id;
    await until(async () => (await h.call('GET', `/api/manage/jobs/${id}`)).json.job.status === 'done');
    const job = (await h.call('GET', '/api/manage/jobs/latest')).json.job;
    assert.equal(job.id, id, '"latest" finds the job again after the modal was closed');
    assert.equal(job.done, 3);
    assert.equal(job.failed, 1);
    assert.equal(job.results.length, 3);
    const byThread = Object.fromEntries(job.results.map((r: any) => [r.threadId, r]));
    assert.deepEqual(Object.keys(byThread).sort(), ['t0', 't1', 't2'], 'the filed chat is not in the job');
    assert.ok(job.results.some((r: any) => r.project?.id === 'p-back' && r.project.name === 'Backups' && r.confidence === 0.9));
    assert.ok(job.results.some((r: any) => r.project === null && r.reason === 'nothing fits'));
    assert.ok(job.results.some((r: any) => r.error && /502/.test(r.error)));
    for (const t of ['t0', 't1', 't2']) assert.equal(h.store.getThread(t)!.projectId, null, 'suggestions are never applied by the hub');
    assert.equal(llm.seen.length, 3);
    assert.ok(llm.seen.every((s) => s.body.tools === undefined));
  } finally { h.close(); llm.close(); }
});

test('organize job: one at a time, needs projects, can be cancelled, and is off without a manager', async () => {
  const llm = await fakeLlm(() => goodAnswer(), 60);
  const h = await hub({ chats: 6, manager: { enabled: true, baseUrl: llm.baseUrl, model: 'small', ratePerMin: 60_000 } });
  try {
    const start = await h.call('POST', '/api/manage/jobs', { type: 'organize' });
    assert.equal(start.status, 202);
    const id = start.json.job.id;
    const again = await h.call('POST', '/api/manage/jobs', { type: 'organize' });
    assert.equal(again.status, 409, 'a second job is refused while one runs');
    assert.equal(again.json.job.id, id);
    await until(async () => (await h.call('GET', `/api/manage/jobs/${id}`)).json.job.done >= 1);
    const c = await h.call('POST', `/api/manage/jobs/${id}/cancel`);
    assert.equal(c.status, 202);
    await until(async () => (await h.call('GET', `/api/manage/jobs/${id}`)).json.job.status === 'cancelled');
    const j = (await h.call('GET', `/api/manage/jobs/${id}`)).json.job;
    assert.ok(j.done >= 1 && j.done < 6, `stopped part-way (${j.done} of 6)`);
    assert.equal(j.failed, 0, 'cancelling is not a failure');
    assert.equal((await h.call('POST', '/api/manage/jobs', { type: 'organize' })).status, 202, 'a new job can start after cancelling');
    assert.equal((await h.call('GET', '/api/manage/jobs/nope')).status, 404);
    assert.equal((await h.call('POST', '/api/manage/jobs/nope/cancel')).status, 404);
  } finally { h.close(); llm.close(); }

  const noProjects = await hub({ chats: 2, projects: false, manager: { enabled: true, baseUrl: 'http://127.0.0.1:9/v1', model: 'm' } });
  try {
    const r = await noProjects.call('POST', '/api/manage/jobs', { type: 'organize' });
    assert.equal(r.status, 400);
    assert.match(r.json.error, /project/);
    assert.equal((await noProjects.call('POST', '/api/manage/jobs', { type: 'other' })).status, 400);
  } finally { noProjects.close(); }

  const off = await hub({ chats: 2 });
  try {
    assert.equal((await off.call('POST', '/api/manage/jobs', { type: 'organize' })).status, 503);
    assert.equal((await off.call('GET', '/api/manage/jobs/latest')).status, 503);
  } finally { off.close(); }
});

test('moving a chat to a project (what the chat header does) works and can be undone', async () => {
  const h = await hub({ chats: 1 });
  try {
    const moved = await h.call('PATCH', '/api/threads/t0', { projectId: 'p-net' });
    assert.equal(moved.status, 200);
    assert.equal(moved.json.projectId, 'p-net');
    const back = await h.call('PATCH', '/api/threads/t0', { projectId: null });
    assert.equal(back.json.projectId, null);
    assert.equal((await h.call('PATCH', '/api/threads/t0', { projectId: 'p-gone' })).status, 400);
  } finally { h.close(); }
});
