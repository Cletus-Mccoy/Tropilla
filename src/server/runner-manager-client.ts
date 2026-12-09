// SPDX-License-Identifier: Apache-2.0
/** The hub's side of the runner manager (docs/RUNNER-MANAGER-DESIGN.md): ask for an agent's runner, drop it, list them. */

export type RunnerManagerConfig = {
  /** The manager, for example http://runner-manager:8791. */
  url: string;
  /** The environment variable holding the manager's token (default RUNNER_MANAGER_TOKEN). */
  tokenEnv?: string;
};

export type RunnerManagerClient = {
  ensure(agentId: string, preset: string, fresh: boolean): Promise<{ url: string; token?: string }>;
  remove(agentId: string, volume: boolean): Promise<void>;
  list(): Promise<Array<{ agentId: string; preset: string; image: string; state: string }>>;
};

export function runnerManagerClient(cfg: RunnerManagerConfig, env: NodeJS.ProcessEnv = process.env, timeoutMs = 90_000): RunnerManagerClient {
  const base = cfg.url.replace(/\/$/, '');
  const token = env[cfg.tokenEnv || 'RUNNER_MANAGER_TOKEN'] || '';
  const call = async (method: string, path: string, body?: unknown) => {
    if (!token) throw new Error(`the runner manager token is not set (${cfg.tokenEnv || 'RUNNER_MANAGER_TOKEN'})`);
    let r: Response;
    try {
      // The manager is the deployer's own service (an address from the config file, not from a user), so this is a plain fetch.
      r = await fetch(`${base}${path}`, { method, signal: AbortSignal.timeout(timeoutMs), headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    } catch (e) { throw new Error(`could not reach the runner manager: ${(e as Error).message}`); }
    const text = await r.text();
    let j: any = {}; try { j = text ? JSON.parse(text) : {}; } catch { /* not JSON */ }
    if (r.status === 401) throw new Error('the runner manager refused the token (401)');
    if (!r.ok) throw new Error(`the runner manager refused (${r.status})${j?.error ? `: ${String(j.error).slice(0, 200)}` : ''}`);
    return j;
  };
  return {
    async ensure(agentId, preset, fresh) {
      const j = await call('PUT', `/v1/runners/${encodeURIComponent(agentId)}`, { preset, ...(fresh ? { fresh: true } : {}) });
      if (typeof j.url !== 'string' || !/^https?:\/\//.test(j.url)) throw new Error('the runner manager gave no runner address');
      return { url: j.url, ...(typeof j.token === 'string' && j.token ? { token: j.token } : {}) };
    },
    async remove(agentId, volume) { await call('DELETE', `/v1/runners/${encodeURIComponent(agentId)}${volume ? '?volume=1' : ''}`); },
    async list() { const j = await call('GET', '/v1/runners'); return Array.isArray(j.runners) ? j.runners : []; },
  };
}
