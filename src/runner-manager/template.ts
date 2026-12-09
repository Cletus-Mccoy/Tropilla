// SPDX-License-Identifier: Apache-2.0
/**
 * The one container template the runner manager uses (docs/RUNNER-MANAGER-DESIGN.md). Every runner container is built here, from fixed
 * values and the deployer's settings: a request names an agent, a preset and (optionally) lower limits, never an image, a mount, a flag,
 * an environment variable or a command.
 */
import { createHash } from 'node:crypto';

/** The agent ids the manager accepts: the hub's own rule for ids added from the page. */
export const AGENT_ID_RE = /^[A-Za-z0-9][\w-]{0,39}$/;
/** Preset names: lower-case letters, digits and dashes (a third-party runner image may bring presets of its own). */
export const PRESET_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
/** The port the runner listens on inside its container (src/runner/server.ts). */
export const RUNNER_PORT = 8790;

export type Limits = { memoryBytes: number; nanoCpus: number; pids: number };

/** A DNS-safe, collision-free name part for an agent id: ids differing only in case or in _ versus - still get different names. */
export function nameOf(agentId: string): string {
  const slug = agentId.toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '') || 'agent';
  return `${slug.slice(0, 40)}-${createHash('sha256').update(agentId).digest('hex').slice(0, 8)}`;
}
export const containerName = (agentId: string) => `tropilla-runner-${nameOf(agentId)}`;
export const volumeName = (agentId: string) => `tropilla-ws-${nameOf(agentId)}`;
export const runnerUrl = (agentId: string) => `http://${containerName(agentId)}:${RUNNER_PORT}`;

/** Parse 512m, 2g, 1048576 (bytes) into bytes; undefined when it is not a size. */
export function parseBytes(v: unknown): number | undefined {
  if (typeof v === 'number') return Number.isFinite(v) && v > 0 ? Math.floor(v) : undefined;
  if (typeof v !== 'string') return undefined;
  const m = /^(\d+(?:\.\d+)?)\s*([kmg]?)b?$/i.exec(v.trim());
  if (!m) return undefined;
  const n = Number(m[1]) * ({ '': 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3 } as Record<string, number>)[m[2]!.toLowerCase()]!;
  return n > 0 ? Math.floor(n) : undefined;
}

/** The limits a runner gets: the deployer's maximum, or lower where the request asks for lower. A request can never raise one. */
export function clampLimits(max: Limits, req?: { memory?: unknown; cpus?: unknown; pids?: unknown }): Limits {
  const mem = parseBytes(req?.memory), cpus = Number(req?.cpus), pids = Number(req?.pids);
  return {
    memoryBytes: mem && mem >= 64 * 1024 ** 2 ? Math.min(mem, max.memoryBytes) : max.memoryBytes,
    nanoCpus: Number.isFinite(cpus) && cpus >= 0.1 ? Math.min(Math.round(cpus * 1e9), max.nanoCpus) : max.nanoCpus,
    pids: Number.isInteger(pids) && pids >= 32 ? Math.min(pids, max.pids) : max.pids,
  };
}

export type TemplateInput = {
  agentId: string;
  preset: string;
  /** The image from the allow-list, pinned by digest. */
  image: string;
  /** This runner's own RUNNER_TOKEN. */
  token: string;
  limits: Limits;
  /** The Docker network the hub, the manager and the runners share. */
  network: string;
  /** Marks the containers this manager owns (label tropilla.manager). */
  instance: string;
  /** The model gateways a run may use (the runner's RUNNER_ALLOWED_BASE_URLS). */
  allowedBaseUrls: string[];
  maxConcurrent: number;
};

/** The Docker Engine API body that creates one runner container. */
export function runnerSpec(i: TemplateInput) {
  return {
    Image: i.image,
    Env: [
      `RUNNER_TOKEN=${i.token}`,
      `RUNNER_PRESETS=${i.preset}`, // one preset per runner, so an agent with a credential of its own never shares a container
      `RUNNER_ALLOWED_BASE_URLS=${i.allowedBaseUrls.join(',')}`,
      `RUNNER_MAX_CONCURRENT=${i.maxConcurrent}`,
    ],
    Labels: { 'tropilla.manager': i.instance, 'tropilla.agent': i.agentId, 'tropilla.preset': i.preset },
    HostConfig: {
      ReadonlyRootfs: true,
      CapDrop: ['ALL'],
      SecurityOpt: ['no-new-privileges:true'],
      Privileged: false,
      Init: true,
      PidsLimit: i.limits.pids,
      Memory: i.limits.memoryBytes,
      MemorySwap: i.limits.memoryBytes, // no swap beyond the memory limit
      NanoCpus: i.limits.nanoCpus,
      Tmpfs: { '/tmp': '' },
      Mounts: [{ Type: 'volume', Source: volumeName(i.agentId), Target: '/workspaces' }], // the only writable storage; never a host path
      NetworkMode: i.network,
      RestartPolicy: { Name: 'unless-stopped' },
    },
  };
}
