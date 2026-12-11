// SPDX-License-Identifier: Apache-2.0
// Agent Zero web API session: form login (cookie), CSRF token, JSON calls.
// Kept separate from the connector so tools/capture-a0.ts can reuse it.

import { guardedFetch } from '../core/netguard.ts';
import { scrub } from '../core/redact.ts';

export type A0Options = { baseUrl: string; username: string; password: string };

/** An answer Agent Zero refused, with its HTTP status so a caller can tell "unknown chat" from "not allowed". */
export class A0Error extends Error {
  readonly status: number;
  constructor(message: string, status: number) { super(message); this.status = status; }
}

export class A0Session {
  private cookies = new Map<string, string>();
  private csrf = '';
  private o: A0Options;

  constructor(o: A0Options) {
    this.o = o;
  }

  /** Text that may be shown: the login, the session cookies and the CSRF token (which an upstream error can echo back) are blanked out. */
  private clean(text: string): string {
    return scrub(text, [this.o.username, this.o.password, this.csrf, ...this.cookies.values()]);
  }

  private cookieHeader(): string {
    return [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
  }

  private store(res: Response): void {
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(';');
      const i = pair!.indexOf('=');
      if (i > 0) this.cookies.set(pair!.slice(0, i).trim(), pair!.slice(i + 1).trim());
    }
  }

  async login(signal?: AbortSignal): Promise<void> {
    this.cookies.clear();
    const body = new URLSearchParams({ username: this.o.username, password: this.o.password, next: '/' });
    const res = await guardedFetch(`${this.o.baseUrl}/login?next=/`, {
      method: 'POST',
      redirect: 'manual',
      signal,
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body,
    });
    this.store(res);
    if (res.status !== 302 || this.cookies.size === 0) throw new Error(`agent-zero login failed (${res.status})`);
    const t = await guardedFetch(`${this.o.baseUrl}/api/csrf_token`, { signal, headers: { cookie: this.cookieHeader() } });
    this.store(t);
    const j = (await t.json()) as { ok?: boolean; token?: string };
    if (!j.token) throw new Error('agent-zero csrf token missing');
    this.csrf = j.token;
  }

  /** POST JSON to /api/<name>; logs in lazily and once more if the session expired. */
  async call(name: string, payload: unknown, signal?: AbortSignal): Promise<any> {
    if (!this.csrf) await this.login(signal);
    for (let attempt = 0; attempt < 2; attempt++) {
      const res = await guardedFetch(`${this.o.baseUrl}/api/${name}`, {
        method: 'POST',
        redirect: 'manual',
        signal,
        headers: { 'content-type': 'application/json', cookie: this.cookieHeader(), 'x-csrf-token': this.csrf },
        body: JSON.stringify(payload),
      });
      if (res.status === 403 && attempt) throw new A0Error(this.clean(`agent-zero ${name}: 403 ${(await res.text()).slice(0, 200)}`), 403); // a fresh login changed nothing: it is a refusal
      if (res.status === 302 || res.status === 401 || res.status === 403) {
        await this.login(signal);
        continue;
      }
      if (!res.ok) throw new A0Error(this.clean(`agent-zero ${name}: ${res.status} ${(await res.text()).slice(0, 200)}`), res.status);
      return res.json();
    }
    throw new Error(`agent-zero ${name}: session could not be re-established`);
  }
}
