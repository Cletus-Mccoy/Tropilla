// SPDX-License-Identifier: Apache-2.0
/**
 * The runner manager's work, independent of HTTP: ensure, remove, list and clean up runner containers (docs/RUNNER-MANAGER-DESIGN.md).
 * Docker and the runner health probe are passed in, so the tests drive it with fakes.
 */
import { randomBytes } from 'node:crypto';
import { dockerError, type DockerApi } from './docker.ts';
import { AGENT_ID_RE, PRESET_RE, clampLimits, containerName, runnerSpec, runnerUrl, volumeName, type Limits } from './template.ts';

export class ManagerError extends Error { status: number; constructor(status: number, message: string) { super(message); this.status = status; } }

export type ManagerOptions = {
  docker: DockerApi;
  /** preset -> image pinned by digest. */
  images: Record<string, string>;
  maxLimits: Limits;
  network: string;
  instance: string;
  allowedBaseUrls: string[];
  maxConcurrent: number;
  /** Resolves once the runner answers /healthz, rejects when it does not in time. */
  probe: (url: string) => Promise<void>;
  /** Owned containers no hub has ensured this long after the manager started are removed (ms). */
  orphanGraceMs: number;
  now?: () => number;
};

export type RunnerView = { agentId: string; preset: string; image: string; state: string; name: string };

/** repository[:tag]@sha256:<digest> -> the fromImage and tag query of an image pull. */
export function pullQuery(ref: string): string {
  const at = ref.indexOf('@');
  let repo = ref.slice(0, at);
  const slash = repo.lastIndexOf('/'), colon = repo.lastIndexOf(':');
  if (colon > slash) repo = repo.slice(0, colon);
  return `fromImage=${encodeURIComponent(repo)}&tag=${encodeURIComponent(ref.slice(at + 1))}`;
}

export function createManager(o: ManagerOptions) {
  const now = o.now ?? Date.now;
  const started = now();
  const ensured = new Map<string, number>(); // agent id -> when a hub last asked for it
  const busy = new Map<string, Promise<unknown>>(); // one change at a time per agent

  const serial = <T>(agentId: string, fn: () => Promise<T>): Promise<T> => {
    const prev = busy.get(agentId) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(fn);
    busy.set(agentId, next);
    next.finally(() => { if (busy.get(agentId) === next) busy.delete(agentId); }).catch(() => undefined);
    return next;
  };

  const checkId = (agentId: string) => { if (!AGENT_ID_RE.test(agentId)) throw new ManagerError(400, 'invalid agent id'); };

  async function inspect(agentId: string): Promise<any | undefined> {
    const r = await o.docker('GET', `/containers/${containerName(agentId)}/json`);
    if (r.status === 404) return undefined;
    if (r.status !== 200) throw new ManagerError(502, `Docker: ${dockerError(r)}`);
    return r.body;
  }

  async function removeContainer(agentId: string) {
    const r = await o.docker('DELETE', `/containers/${containerName(agentId)}?force=true`);
    if (r.status !== 204 && r.status !== 404 && r.status !== 200) throw new ManagerError(502, `Docker could not remove the runner: ${dockerError(r)}`);
  }

  async function pullIfMissing(image: string) {
    const r = await o.docker('GET', `/images/${encodeURIComponent(image)}/json`);
    if (r.status === 200) return;
    const p = await o.docker('POST', `/images/create?${pullQuery(image)}`);
    const text = typeof p.body === 'string' ? p.body : JSON.stringify(p.body ?? '');
    if (p.status !== 200 || /"error"\s*:/.test(text)) throw new ManagerError(502, `Docker could not pull ${image}: ${dockerError(p)}`);
  }

  /** The container is ours and matches what would be created now. */
  const matches = (c: any, preset: string, image: string, limits: Limits) =>
    c?.Config?.Labels?.['tropilla.manager'] === o.instance && c.Config.Labels['tropilla.preset'] === preset && c.Config.Image === image
    && c.HostConfig?.Memory === limits.memoryBytes && c.HostConfig?.NanoCpus === limits.nanoCpus && c.HostConfig?.PidsLimit === limits.pids;

  /** Create or keep the agent's runner. A new runner gets a new token, returned once; `fresh` forces a new one (the hub lost its token). */
  async function ensure(agentId: string, req: { preset?: unknown; limits?: unknown; fresh?: unknown }): Promise<{ url: string; token?: string; created: boolean }> {
    checkId(agentId);
    const preset = typeof req.preset === 'string' ? req.preset : '';
    if (!PRESET_RE.test(preset) || !Object.hasOwn(o.images, preset)) throw new ManagerError(400, `preset ${JSON.stringify(preset.slice(0, 40))} is not on this manager's image list`);
    const image = o.images[preset]!;
    const limits = clampLimits(o.maxLimits, req.limits && typeof req.limits === 'object' ? req.limits as any : undefined);
    return serial(agentId, async () => {
      ensured.set(agentId, now());
      const c = await inspect(agentId);
      if (c && c.Config?.Labels?.['tropilla.manager'] !== o.instance) throw new ManagerError(409, `a container named ${containerName(agentId)} exists that this manager does not own`);
      if (c && req.fresh !== true && matches(c, preset, image, limits)) {
        if (!c.State?.Running) { const s = await o.docker('POST', `/containers/${containerName(agentId)}/start`); if (s.status !== 204 && s.status !== 304) throw new ManagerError(502, `Docker could not start the runner: ${dockerError(s)}`); await o.probe(runnerUrl(agentId)); }
        return { url: runnerUrl(agentId), created: false };
      }
      if (c) await removeContainer(agentId);
      await pullIfMissing(image);
      const v = await o.docker('POST', '/volumes/create', { Name: volumeName(agentId), Labels: { 'tropilla.manager': o.instance, 'tropilla.agent': agentId } });
      if (v.status !== 201 && v.status !== 200) throw new ManagerError(502, `Docker could not create the workspace volume: ${dockerError(v)}`);
      const token = randomBytes(32).toString('base64url');
      const spec = runnerSpec({ agentId, preset, image, token, limits, network: o.network, instance: o.instance, allowedBaseUrls: o.allowedBaseUrls, maxConcurrent: o.maxConcurrent });
      const cr = await o.docker('POST', `/containers/create?name=${containerName(agentId)}`, spec);
      if (cr.status !== 201) throw new ManagerError(502, `Docker could not create the runner: ${dockerError(cr)}`);
      const s = await o.docker('POST', `/containers/${containerName(agentId)}/start`);
      if (s.status !== 204 && s.status !== 304) { await removeContainer(agentId).catch(() => undefined); throw new ManagerError(502, `Docker could not start the runner: ${dockerError(s)}`); }
      try { await o.probe(runnerUrl(agentId)); }
      catch (e) { await removeContainer(agentId).catch(() => undefined); throw new ManagerError(504, `the runner did not come up: ${(e as Error).message}`); }
      return { url: runnerUrl(agentId), token, created: true };
    });
  }

  /** Stop and remove the agent's runner; with `volume`, its workspace as well (the agent was removed). */
  async function remove(agentId: string, volume: boolean): Promise<void> {
    checkId(agentId);
    return serial(agentId, async () => {
      ensured.delete(agentId);
      const c = await inspect(agentId);
      if (c && c.Config?.Labels?.['tropilla.manager'] !== o.instance) throw new ManagerError(409, `a container named ${containerName(agentId)} exists that this manager does not own`);
      if (c) await removeContainer(agentId);
      if (volume) {
        const r = await o.docker('DELETE', `/volumes/${volumeName(agentId)}`);
        if (r.status !== 204 && r.status !== 404) throw new ManagerError(502, `Docker could not remove the workspace volume: ${dockerError(r)}`);
      }
    });
  }

  async function list(): Promise<RunnerView[]> {
    const filters = encodeURIComponent(JSON.stringify({ label: [`tropilla.manager=${o.instance}`] }));
    const r = await o.docker('GET', `/containers/json?all=true&filters=${filters}`);
    if (r.status !== 200 || !Array.isArray(r.body)) throw new ManagerError(502, `Docker: ${dockerError(r)}`);
    return r.body.filter((c: any) => c?.Labels?.['tropilla.manager'] === o.instance).map((c: any) => ({
      agentId: String(c.Labels['tropilla.agent'] ?? ''), preset: String(c.Labels['tropilla.preset'] ?? ''), image: String(c.Image ?? ''),
      state: String(c.State ?? 'unknown'), name: String(c.Names?.[0] ?? '').replace(/^\//, ''),
    }));
  }

  /** Remove the runners no hub has asked for since the manager started, once the grace period is over. Volumes stay. */
  async function sweep(): Promise<string[]> {
    if (now() - started < o.orphanGraceMs) return [];
    const removed: string[] = [];
    for (const r of await list()) {
      if (!AGENT_ID_RE.test(r.agentId) || ensured.has(r.agentId)) continue;
      await serial(r.agentId, async () => { if (!ensured.has(r.agentId)) { await removeContainer(r.agentId); removed.push(r.agentId); } });
    }
    return removed;
  }

  return { ensure, remove, list, sweep };
}
