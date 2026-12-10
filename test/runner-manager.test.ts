// SPDX-License-Identifier: Apache-2.0
// Card 27 (docs/RUNNER-MANAGER-DESIGN.md): one runner per command-line agent, started and stopped by the runner manager.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { HubConfig } from '../src/core/config.ts';
import { loadConfig } from '../src/core/config.ts';
import type { AgentConfig, Connector, ConnectorFactory } from '../src/core/connector.ts';
import type { DockerApi } from '../src/runner-manager/docker.ts';
import { parseImageList } from '../src/runner-manager/images.ts';
import { createManager, pullQuery } from '../src/runner-manager/manager.ts';
import { configFromEnv, createManagerServer } from '../src/runner-manager/server.ts';
import { clampLimits, containerName, nameOf, runnerSpec, volumeName } from '../src/runner-manager/template.ts';
import { createHub } from '../src/server/index.ts';
import type { RunnerManagerClient } from '../src/server/runner-manager-client.ts';
import { Store } from '../src/server/store.ts';

const DIGEST = `sha256:${'a'.repeat(64)}`;
const IMG = `example/tropilla-runner@${DIGEST}`;
const IMG2 = `example/other-runner@sha256:${'b'.repeat(64)}`;
const MAX = { memoryBytes: 2 * 1024 ** 3, nanoCpus: 2e9, pids: 512 };

/** An in-memory Docker Engine API: containers, volumes and pulled images, and a log of the calls. */
function fakeDocker() {
  const containers = new Map<string, any>(), volumes = new Set<string>(), images = new Set<string>(), calls: string[] = [];
  const api: DockerApi = async (method, path, body) => {
    calls.push(`${method} ${path.split('?')[0]}`);
    const u = new URL(path, 'http://d');
    let m: RegExpMatchArray | null;
    if (method === 'GET' && (m = u.pathname.match(/^\/containers\/([^/]+)\/json$/))) { const c = containers.get(m[1]!); return c ? { status: 200, body: c } : { status: 404, body: { message: 'no such container' } }; }
    if (method === 'DELETE' && (m = u.pathname.match(/^\/containers\/([^/]+)$/))) return containers.delete(m[1]!) ? { status: 204, body: null } : { status: 404, body: { message: 'no such container' } };
    if (method === 'GET' && (m = u.pathname.match(/^\/images\/(.+)\/json$/))) return images.has(decodeURIComponent(m[1]!)) ? { status: 200, body: {} } : { status: 404, body: { message: 'no such image' } };
    if (method === 'POST' && u.pathname === '/images/create') { images.add(`${u.searchParams.get('fromImage')}@${u.searchParams.get('tag')}`); return { status: 200, body: '{"status":"Downloaded"}' }; }
    if (method === 'POST' && u.pathname === '/volumes/create') { volumes.add((body as any).Name); return { status: 201, body: {} }; }
    if (method === 'DELETE' && (m = u.pathname.match(/^\/volumes\/([^/]+)$/))) return volumes.delete(m[1]!) ? { status: 204, body: null } : { status: 404, body: {} };
    if (method === 'POST' && u.pathname === '/containers/create') {
      const b = body as any, name = u.searchParams.get('name')!;
      containers.set(name, { Name: `/${name}`, Config: { Image: b.Image, Labels: b.Labels, Env: b.Env }, HostConfig: b.HostConfig, State: { Running: false } });
      return { status: 201, body: { Id: name } };
    }
    if (method === 'POST' && (m = u.pathname.match(/^\/containers\/([^/]+)\/start$/))) { const c = containers.get(m[1]!); if (!c) return { status: 404, body: {} }; c.State.Running = true; return { status: 204, body: null }; }
    if (method === 'GET' && u.pathname === '/containers/json') {
      return { status: 200, body: [...containers.values()].map((c) => ({ Names: [c.Name], Image: c.Config.Image, Labels: c.Config.Labels, State: c.State.Running ? 'running' : 'exited' })) };
    }
    return { status: 500, body: { message: `fake docker: ${method} ${path}` } };
  };
  return { api, containers, volumes, images, calls };
}

function manager(o: { now?: () => number; images?: Record<string, string>; probe?: (u: string) => Promise<void> } = {}) {
  const d = fakeDocker();
  const m = createManager({ docker: d.api, images: o.images ?? { codex: IMG, 'claude-code': IMG }, maxLimits: MAX, network: 'tropilla-runners', instance: 'test', allowedBaseUrls: ['http://gw:4000/'], maxConcurrent: 2, probe: o.probe ?? (async () => {}), orphanGraceMs: 1000, now: o.now });
  return { d, m };
}

test('the container template: hardening is always there and nothing in a request reaches image, mounts, flags or command', () => {
  const s = runnerSpec({ agentId: 'Codex_1', preset: 'codex', image: IMG, token: 't'.repeat(43), limits: MAX, network: 'tropilla-runners', instance: 'x', allowedBaseUrls: ['http://gw:4000/'], maxConcurrent: 2 });
  assert.equal(s.Image, IMG);
  assert.equal(s.HostConfig.ReadonlyRootfs, true);
  assert.deepEqual(s.HostConfig.CapDrop, ['ALL']);
  assert.deepEqual(s.HostConfig.SecurityOpt, ['no-new-privileges:true']);
  assert.equal(s.HostConfig.Privileged, false);
  assert.deepEqual(s.HostConfig.Mounts, [{ Type: 'volume', Source: volumeName('Codex_1'), Target: '/workspaces' }], 'one named volume, never a host path');
  assert.equal('Binds' in s.HostConfig, false);
  assert.equal('Cmd' in s || 'Entrypoint' in s, false, 'the image\'s own command');
  assert.ok(s.Env.includes('RUNNER_PRESETS=codex'), 'one preset per runner');
  assert.match(containerName('Codex_1'), /^tropilla-runner-codex-1-[0-9a-f]{8}$/);
  assert.notEqual(nameOf('a_b'), nameOf('a-b'), 'ids that differ only in _ and - get different names');
  assert.notEqual(nameOf('A'), nameOf('a'), 'and ids that differ only in case');
});

test('limits only go down, never past the deployer\'s maximum', () => {
  assert.deepEqual(clampLimits(MAX, { memory: '64g', cpus: 16, pids: 100_000 }), MAX);
  assert.deepEqual(clampLimits(MAX, { memory: '512m', cpus: 0.5, pids: 64 }), { memoryBytes: 512 * 1024 ** 2, nanoCpus: 5e8, pids: 64 });
  assert.deepEqual(clampLimits(MAX, { memory: '1k', cpus: 0, pids: 1 }), MAX, 'values too small to run are ignored');
  assert.deepEqual(clampLimits(MAX, undefined), MAX);
});

test('image list: pinned by digest only, valid preset names', () => {
  assert.deepEqual(parseImageList(JSON.stringify({ codex: IMG, $comment: 'x' }), 't'), { codex: IMG });
  assert.throws(() => parseImageList(JSON.stringify({ codex: 'example/tropilla-runner:latest' }), 't'), /pinned by digest/);
  assert.throws(() => parseImageList(JSON.stringify({ 'Bad Preset': IMG }), 't'), /invalid preset/);
  assert.throws(() => parseImageList('[1]', 't'), /object/);
  assert.deepEqual(parseImageList(JSON.stringify({ codex: `registry.local:5000/team/runner:v1@${DIGEST}` }), 't'), { codex: `registry.local:5000/team/runner:v1@${DIGEST}` });
  assert.equal(pullQuery(`registry.local:5000/team/runner:v1@${DIGEST}`), `fromImage=${encodeURIComponent('registry.local:5000/team/runner')}&tag=${encodeURIComponent(DIGEST)}`);
  const dir = mkdtempSync(join(tmpdir(), 'rm-')), f = join(dir, 'runner-images.json');
  writeFileSync(f, JSON.stringify({ codex: IMG, opencode: IMG }));
  const cfg = configFromEnv({ RUNNER_MANAGER_IMAGES: JSON.stringify({ opencode: IMG2 }) }, f);
  assert.deepEqual(cfg.images, { codex: IMG, opencode: IMG2 }, 'the deployer\'s list adds to the release\'s and wins for a preset both name');
  assert.deepEqual(configFromEnv({}, join(dir, 'missing.json')).images, {}, 'no release list in a source checkout');
});

test('ensure creates a runner once (token returned once), keeps it after that, and refuses presets not on the list', async () => {
  const { d, m } = manager();
  const first = await m.ensure('codex1', { preset: 'codex' });
  assert.equal(first.created, true);
  assert.ok(first.token && first.token.length >= 40, 'a fresh random token');
  assert.match(first.url, /^http:\/\/tropilla-runner-codex1-[0-9a-f]{8}:8790$/);
  const c = d.containers.get(containerName('codex1'));
  assert.ok(c.Config.Env.includes(`RUNNER_TOKEN=${first.token}`));
  assert.ok(c.Config.Env.includes('RUNNER_ALLOWED_BASE_URLS=http://gw:4000/'));
  assert.ok(d.volumes.has(volumeName('codex1')));
  assert.equal(d.images.size, 1, 'the image is pulled when missing');
  const again = await m.ensure('codex1', { preset: 'codex' });
  assert.deepEqual([again.created, again.token], [false, undefined], 'a healthy runner is kept, and its token is not sent again');
  assert.equal(d.calls.filter((x) => x === 'POST /containers/create').length, 1);
  const fresh = await m.ensure('codex1', { preset: 'codex', fresh: true });
  assert.ok(fresh.created && fresh.token && fresh.token !== first.token, 'fresh: a new runner with a new token (the hub lost its token)');
  await assert.rejects(m.ensure('codex1', { preset: 'opencode' }), /not on this manager's image list/);
  await assert.rejects(m.ensure('bad id!', { preset: 'codex' }), /invalid agent id/);
});

test('a change of preset or limits recreates the runner; a stopped one is started again', async () => {
  const { d, m } = manager({ images: { codex: IMG, opencode: IMG2 } });
  await m.ensure('a1', { preset: 'codex' });
  const r = await m.ensure('a1', { preset: 'opencode' });
  assert.ok(r.created && r.token);
  assert.equal(d.containers.get(containerName('a1')).Config.Image, IMG2);
  const l = await m.ensure('a1', { preset: 'opencode', limits: { memory: '512m' } });
  assert.ok(l.created, 'lower limits: a new container');
  d.containers.get(containerName('a1')).State.Running = false;
  const s = await m.ensure('a1', { preset: 'opencode', limits: { memory: '512m' } });
  assert.equal(s.created, false);
  assert.equal(d.containers.get(containerName('a1')).State.Running, true);
});

test('remove: switching off keeps the workspace, removing the agent deletes it; a container the manager does not own is left alone', async () => {
  const { d, m } = manager();
  await m.ensure('a1', { preset: 'codex' });
  await m.remove('a1', false);
  assert.equal(d.containers.has(containerName('a1')), false);
  assert.equal(d.volumes.has(volumeName('a1')), true, 'switched off: the workspace stays');
  await m.ensure('a1', { preset: 'codex' });
  await m.remove('a1', true);
  assert.equal(d.volumes.has(volumeName('a1')), false, 'removed: the workspace goes too');
  await m.remove('never-there', true); // nothing to remove is not an error
  d.containers.set(containerName('x1'), { Config: { Image: IMG, Labels: { 'tropilla.manager': 'someone-else' } }, HostConfig: {}, State: { Running: true } });
  await assert.rejects(m.ensure('x1', { preset: 'codex' }), /does not own/);
  await assert.rejects(m.remove('x1', false), /does not own/);
  assert.ok(d.containers.has(containerName('x1')));
});

test('a runner that does not come up is removed again and the reason reported', async () => {
  const { d, m } = manager({ probe: async () => { throw new Error('no answer'); } });
  await assert.rejects(m.ensure('a1', { preset: 'codex' }), /did not come up: no answer/);
  assert.equal(d.containers.has(containerName('a1')), false);
});

test('manager restart: runners no hub asked for within the grace period are removed, the asked-for ones stay', async () => {
  let t = 0;
  const { d, m } = manager({ now: () => t });
  await m.ensure('keep', { preset: 'codex' });
  d.containers.set(containerName('orphan'), { Name: `/${containerName('orphan')}`, Config: { Image: IMG, Labels: { 'tropilla.manager': 'test', 'tropilla.agent': 'orphan', 'tropilla.preset': 'codex' } }, HostConfig: {}, State: { Running: true } });
  d.containers.set('other', { Name: '/other', Config: { Image: 'x', Labels: {} }, HostConfig: {}, State: { Running: true } });
  assert.deepEqual(await m.sweep(), [], 'nothing before the grace period ends');
  t = 2000;
  assert.deepEqual(await m.sweep(), ['orphan']);
  assert.ok(d.containers.has(containerName('keep')) && d.containers.has('other'), 'the ensured runner and containers it does not own stay');
});

test('the manager\'s HTTP API needs its token, except /healthz', async () => {
  const d = fakeDocker();
  const { server } = createManagerServer({ token: 'm'.repeat(24), host: '127.0.0.1', port: 0, dockerHost: 'tcp://unused:2375', network: 'n', instance: 'test', images: { codex: IMG }, allowedBaseUrls: [], maxLimits: MAX, maxConcurrent: 2, orphanGraceMs: 1000 }, { docker: d.api, probe: async () => {} });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    assert.equal((await fetch(`${base}/healthz`)).status, 200);
    assert.equal((await fetch(`${base}/v1/runners`)).status, 401);
    assert.equal((await fetch(`${base}/v1/runners`, { headers: { authorization: 'Bearer wrong' } })).status, 401);
    const h = { authorization: `Bearer ${'m'.repeat(24)}`, 'content-type': 'application/json' };
    const put = await fetch(`${base}/v1/runners/a1`, { method: 'PUT', headers: h, body: JSON.stringify({ preset: 'codex', image: 'evil/image:latest' }) });
    assert.equal(put.status, 201);
    const j = await put.json() as any;
    assert.ok(j.token && j.url);
    assert.equal(d.containers.get(containerName('a1')).Config.Image, IMG, 'an image in the request is ignored');
    assert.equal((await fetch(`${base}/v1/runners/a1`, { method: 'PUT', headers: h, body: JSON.stringify({ preset: 'codex' }) })).status, 200);
    const list = await (await fetch(`${base}/v1/runners`, { headers: h })).json() as any;
    assert.deepEqual(list.runners.map((r: any) => [r.agentId, r.preset, r.state]), [['a1', 'codex', 'running']]);
    assert.equal((await fetch(`${base}/v1/runners/a1?volume=1`, { method: 'DELETE', headers: h })).status, 200);
    assert.equal(d.volumes.size, 0);
  } finally { server.closeAllConnections(); server.close(); }
});

// ---- the hub with a fake manager ----

function fakeClient(o: { fail?: string } = {}) {
  const state: { fail?: string; gone?: boolean; delayMs?: number; removeDelayMs?: number } = { fail: o.fail };
  const log: string[] = [];
  let n = 0;
  const client: RunnerManagerClient = {
    async ensure(agentId, preset, fresh) { log.push(`ensure ${agentId} ${preset}${fresh ? ' fresh' : ''}`); if (state.fail) throw new Error(state.fail); if (state.delayMs) await new Promise((r) => setTimeout(r, state.delayMs)); const recreated = fresh || state.gone; state.gone = false; return { url: `http://tropilla-runner-${agentId}:8790`, ...(recreated ? { token: `tok-${agentId}-${++n}-${'x'.repeat(16)}` } : {}) }; },
    async remove(agentId, volume) { log.push(`remove ${agentId}${volume ? ' volume' : ''}`); if (state.removeDelayMs) await new Promise((r) => setTimeout(r, state.removeDelayMs)); },
    async list() { return [{ agentId: 'c1', preset: 'codex', image: IMG, state: 'running' }]; },
  };
  return { client, log, state };
}

/** A stand-in for the cli connector that records the options it was built with. */
function recordingCli() {
  const built: AgentConfig[] = [];
  const factory: ConnectorFactory = (a: AgentConfig): Connector => { built.push(a); return { async *run() { /* never run here */ } }; };
  return { built, load: async () => factory };
}

async function hub(agents: HubConfig['agents'], client: RunnerManagerClient, loaders: Record<string, () => Promise<ConnectorFactory>>, o: { store?: Store; managed?: boolean; retryMs?: number; beatMs?: number } = {}) {
  const store = o.store ?? new Store(':memory:');
  const { server } = await createHub({ host: '127.0.0.1', port: 0, dataDir: ':memory:', allowedHosts: [], agents, ...(o.managed ? { agentsDeclared: false } : {}) } as HubConfig, { store, loaders, runnerManager: client, updateDelayMs: 3_600_000, ...(o.retryMs ? { runnerRetryMs: o.retryMs } : {}), ...(o.beatMs ? { runnerHeartbeatMs: o.beatMs } : {}) });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const call = async (method: string, path: string, body?: unknown) => {
    const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: r.status, j: await r.json().catch(() => ({})) as any };
  };
  const agent = async (id: string) => (await call('GET', '/api/agents')).j.find((a: any) => a.id === id);
  return { store, call, agent, close: () => { server.closeAllConnections(); server.close(); } };
}

const cliAgent = (id: string, extra: Record<string, unknown> = {}): AgentConfig => ({ id, type: 'cli', options: { preset: 'codex', model: 'chat', gatewayUrl: 'http://127.0.0.1:4000/v1', ...extra } });

test('hub: a command-line agent gets its own runner when on, loses it when off, and keeps its token across a restart', async (t) => {
  const store = new Store(':memory:');
  const prevKey = process.env.TROPILLA_SECRET_KEY;
  process.env.TROPILLA_SECRET_KEY = 'ab'.repeat(32); // one key for both hubs, as a real restart has (an in-memory hub otherwise generates its own)
  t.after(() => { if (prevKey === undefined) delete process.env.TROPILLA_SECRET_KEY; else process.env.TROPILLA_SECRET_KEY = prevKey; });
  const { client, log } = fakeClient(), cli = recordingCli();
  let h = await hub([cliAgent('c1')], client, { cli: cli.load }, { store });
  try {
    assert.deepEqual(log, ['ensure c1 codex fresh'], 'no token stored yet: a new runner');
    assert.equal(cli.built.at(-1)!.options.runnerUrl, 'http://tropilla-runner-c1:8790');
    assert.match(String(cli.built.at(-1)!.options.runnerToken), /^tok-c1-1-/);
    const v = await h.agent('c1');
    assert.equal(v.state, 'on');
    assert.equal(v.runner, 'managed');
    await h.call('PUT', '/api/agents/c1/enabled', { enabled: false });
    assert.equal(log.at(-1), 'remove c1', 'switched off: the runner goes, the workspace stays');
    await h.call('PUT', '/api/agents/c1/enabled', { enabled: true });
    assert.equal(log.at(-1), 'ensure c1 codex', 'switched on again with the stored token');
  } finally { h.close(); }
  log.length = 0;
  h = await hub([cliAgent('c1')], client, { cli: cli.load }, { store });
  try {
    assert.deepEqual(log, ['ensure c1 codex'], 'a hub restart asks again, which keeps a healthy runner');
    assert.match(String(cli.built.at(-1)!.options.runnerToken), /^tok-c1-1-/, 'the stored token is used');
  } finally { h.close(); }
});

test('hub heartbeat: agents that are on are asked for again (a restarted manager keeps their runners); a runner that is gone comes back with a new token', async () => {
  const { client, log, state } = fakeClient(), cli = recordingCli();
  const h = await hub([cliAgent('c1'), { ...cliAgent('off1'), enabled: false }], client, { cli: cli.load }, { beatMs: 20 });
  try {
    const waitFor = async (ok: () => boolean) => { for (let i = 0; i < 100 && !ok(); i++) await new Promise((r) => setTimeout(r, 10)); assert.ok(ok()); };
    await waitFor(() => log.filter((l) => l === 'ensure c1 codex').length >= 2);
    assert.ok(!log.some((l) => l.startsWith('ensure off1')), 'an agent that is off is not asked for');
    const first = String(cli.built.at(-1)!.options.runnerToken);
    state.gone = true; // the next ensure finds no runner and creates one with a new token
    await waitFor(() => String(cli.built.at(-1)!.options.runnerToken) !== first);
    assert.match(String(cli.built.at(-1)!.options.runnerToken), /^tok-c1-2-/, 'the connector is rebuilt with the new runner token');
    assert.equal((await h.agent('c1')).state, 'on');
  } finally { h.close(); }
});

test('hub: a runner of your own (runnerUrl or runner manual) never touches the manager; an unreachable manager is the error state', async () => {
  const { client, log } = fakeClient(), cli = recordingCli();
  const h = await hub([cliAgent('own', { runnerUrl: 'http://my-runner:8790', runnerToken: 'r'.repeat(20) }), cliAgent('man', { runner: 'manual' })], client, { cli: cli.load });
  try {
    assert.deepEqual(log, []);
    assert.equal((await h.agent('own')).runner, undefined);
  } finally { h.close(); }
  const bad = fakeClient({ fail: 'could not reach the runner manager: connection refused' });
  const h2 = await hub([cliAgent('c1')], bad.client, { cli: cli.load });
  try {
    const v = await h2.agent('c1');
    assert.equal(v.state, 'error');
    assert.match(v.error, /could not reach the runner manager/);
  } finally { h2.close(); }
});

test('hub (managed mode): removing an agent removes its runner, its workspace and its stored token', async () => {
  const { client, log } = fakeClient(), cli = recordingCli();
  const store = new Store(':memory:');
  const h = await hub([], client, { cli: cli.load }, { store, managed: true });
  try {
    assert.equal((await h.call('POST', '/api/agents', { id: 'c2', type: 'cli' })).status, 201);
    const put = await h.call('PUT', '/api/agents/c2/settings', { options: { preset: 'codex', model: 'chat', gatewayUrl: 'http://127.0.0.1:4000/v1' } });
    assert.equal(put.status, 200, JSON.stringify(put.j));
    assert.ok(log.includes('ensure c2 codex fresh'), `log: ${log.join(' | ')}`);
    assert.equal((await h.agent('c2')).state, 'on');
    assert.equal((await h.call('DELETE', '/api/agents/c2')).status, 200);
    assert.equal(log.at(-1), 'remove c2 volume');
    assert.equal(store.getSecretRow('agent.c2.runnerToken'), undefined);
  } finally { h.close(); }
});

test('hub heartbeat (managed mode): uses the preset saved in Settings, so an agent added there keeps its runner and is not recreated each beat', async () => {
  const { client, log } = fakeClient(), cli = recordingCli();
  const h = await hub([], client, { cli: cli.load }, { managed: true, beatMs: 20 });
  try {
    assert.equal((await h.call('POST', '/api/agents', { id: 'c3', type: 'cli' })).status, 201);
    assert.equal((await h.call('PUT', '/api/agents/c3/settings', { options: { preset: 'codex', model: 'chat', gatewayUrl: 'http://127.0.0.1:4000/v1' } })).status, 200);
    const waitFor = async (ok: () => boolean) => { for (let i = 0; i < 100 && !ok(); i++) await new Promise((r) => setTimeout(r, 10)); assert.ok(ok(), `log: ${log.join(' | ')}`); };
    await waitFor(() => log.filter((l) => l === 'ensure c3 codex').length >= 2);
    assert.equal(log.filter((l) => l.startsWith('ensure c3') && !l.startsWith('ensure c3 codex')).length, 0, 'every ask uses the saved preset');
  } finally { h.close(); }
});

test('hub heartbeat (managed mode): an agent removed while a heartbeat ask is in flight keeps no runner, token or connector', async () => {
  const { client, log, state } = fakeClient(), cli = recordingCli();
  const store = new Store(':memory:');
  const h = await hub([], client, { cli: cli.load }, { store, managed: true, beatMs: 20 });
  try {
    assert.equal((await h.call('POST', '/api/agents', { id: 'c4', type: 'cli' })).status, 201);
    assert.equal((await h.call('PUT', '/api/agents/c4/settings', { options: { preset: 'codex', model: 'chat', gatewayUrl: 'http://127.0.0.1:4000/v1' } })).status, 200);
    const builds = cli.built.length;
    state.gone = true; state.delayMs = 80; state.removeDelayMs = 150; // the next heartbeat ask finds no runner and answers late, with a new token, while the removal still waits on the manager
    const waitFor = async (ok: () => boolean) => { for (let i = 0; i < 100 && !ok(); i++) await new Promise((r) => setTimeout(r, 10)); assert.ok(ok(), `log: ${log.join(' | ')}`); };
    const asks = log.length;
    await waitFor(() => log.length > asks); // a heartbeat ask is now waiting on the manager
    assert.equal((await h.call('DELETE', '/api/agents/c4')).status, 200);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(log.at(-1), 'remove c4 volume', `the late answer is undone: ${log.join(' | ')}`);
    assert.equal(cli.built.length, builds, 'no connector is built for the removed agent');
    assert.equal(store.getSecretRow('agent.c4.runnerToken'), undefined, 'no runner token is kept for it');
    assert.equal(await h.agent('c4'), undefined);
  } finally { h.close(); }
});

test('config: runnerManager needs an http(s) url and a valid env name', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rmc-')), f = join(dir, 'c.json');
  writeFileSync(f, JSON.stringify({ runnerManager: { url: 'http://runner-manager:8791' } }));
  assert.equal(loadConfig(f, {}).runnerManager?.url, 'http://runner-manager:8791');
  writeFileSync(f, JSON.stringify({ runnerManager: { url: 'file:///x' } }));
  assert.throws(() => loadConfig(f, {}), /runnerManager needs url/);
  writeFileSync(f, JSON.stringify({ runnerManager: { url: 'http://m:8791', tokenEnv: 'bad name' } }));
  assert.throws(() => loadConfig(f, {}), /tokenEnv/);
});

test('hub: a managed agent that failed because the manager was not up yet comes up by itself once it is', async () => {
  const f = fakeClient({ fail: 'could not reach the runner manager: connection refused' }), cli = recordingCli();
  const h = await hub([cliAgent('c1')], f.client, { cli: cli.load }, { retryMs: 30 });
  try {
    assert.equal((await h.agent('c1')).state, 'error');
    f.state.fail = undefined;
    let st = '';
    for (let i = 0; i < 100 && st !== 'on'; i++) { await new Promise((r) => setTimeout(r, 20)); st = (await h.agent('c1')).state; }
    assert.equal(st, 'on');
  } finally { h.close(); }
});

test('hub: /api/runners shows the managed runners, and the settings form hides the runner address and token of a managed agent', async () => {
  const { client } = fakeClient(), cli = recordingCli();
  const h = await hub([cliAgent('c1'), cliAgent('own', { runnerUrl: 'http://my-runner:8790' })], client, { cli: cli.load });
  try {
    const r = await h.call('GET', '/api/runners');
    assert.deepEqual(r.j, { managed: true, runners: [{ agentId: 'c1', preset: 'codex', image: IMG, state: 'running' }] });
    assert.equal((await h.call('GET', '/api/agents/c1/settings')).j.runner, 'managed');
    assert.equal((await h.call('GET', '/api/agents/own/settings')).j.runner, undefined);
    const conns = (await h.call('GET', '/api/connectors')).j;
    assert.equal(conns.find((c: any) => c.id === 'c1').runner, 'managed');
  } finally { h.close(); }
  const h2 = await hub([cliAgent('x', { runner: 'manual' })], undefined as unknown as RunnerManagerClient, { cli: cli.load });
  try { assert.deepEqual((await h2.call('GET', '/api/runners')).j, { managed: false, runners: [] }); } finally { h2.close(); }
});

test('Settings: a managed agent shows its runner row (state and short image) instead of the runner address and token', () => {
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  const i = html.indexOf('async function renderConnectors('), f = html.slice(i, html.indexOf('\nasync function ', i + 10));
  assert.match(f, /c\.runner === 'managed'\) \? await api\('\/api\/runners'\)/, 'the runner list is read only when an agent uses a managed runner');
  assert.match(f, /\['runner', runnerText\(c\)\]/);
  assert.match(f, /k === 'runnerUrl' \|\| k === 'runnerToken'/);
  assert.match(html, /v\.runner === 'managed' && \(f\.name === 'runnerUrl' \|\| f\.name === 'runnerToken'\)/, 'the form hides the two fields');
  const re = new RegExp(/const m = \/(.+)\/\.exec\(rn\.image\)/.exec(f)![1]!);
  const short = (img: string) => { const m = re.exec(img)!; return `${m[1]!.split('/').slice(-1)[0]}@${m[2]}`; };
  assert.equal(short(`docker.io/example/tropilla-runner@${DIGEST}`), 'tropilla-runner@aaaaaaaaaaaa');
  assert.equal(short(`localhost:5055/team/runner:v1@${DIGEST}`), 'runner@aaaaaaaaaaaa');
});
