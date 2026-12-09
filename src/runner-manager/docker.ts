// SPDX-License-Identifier: Apache-2.0
/**
 * A minimal Docker Engine API client: JSON over HTTP, to a socket proxy (tcp://docker-proxy:2375) or a Unix socket. Only the calls the
 * runner manager makes; no dependency.
 */
import { request } from 'node:http';

export type DockerReply = { status: number; body: any };
export type DockerApi = (method: string, path: string, body?: unknown) => Promise<DockerReply>;

const API = '/v1.41'; // Docker 20.10 and later

/** A client for DOCKER_HOST: tcp://host:port, http://host:port or unix:///path/to/docker.sock. */
export function dockerClient(dockerHost: string, timeoutMs = 120_000): DockerApi {
  let target: { socketPath: string } | { host: string; port: number };
  if (dockerHost.startsWith('unix://')) target = { socketPath: dockerHost.slice('unix://'.length) };
  else {
    const u = new URL(dockerHost.replace(/^tcp:/, 'http:'));
    if (u.protocol !== 'http:') throw new Error('DOCKER_HOST: use tcp://, http:// or unix://');
    target = { host: u.hostname, port: Number(u.port) || 2375 };
  }
  return (method, path, body) => new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const req = request({ ...target, method, path: API + path, timeout: timeoutMs, headers: { ...(data ? { 'content-type': 'application/json', 'content-length': data.length } : {}) } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let parsed: any = text;
        try { parsed = text ? JSON.parse(text) : null; } catch { /* a stream of JSON lines (an image pull) or plain text */ }
        resolve({ status: res.statusCode ?? 0, body: parsed });
      });
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('Docker did not answer in time')));
    req.on('error', reject);
    req.end(data);
  });
}

/** The error text of a Docker answer, for messages (Docker puts it in `message`). */
export const dockerError = (r: DockerReply): string => String((r.body && typeof r.body === 'object' && r.body.message) || (typeof r.body === 'string' ? r.body : '') || `HTTP ${r.status}`).slice(0, 300);
