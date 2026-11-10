// SPDX-License-Identifier: Apache-2.0
import { secret } from '../core/config.ts';
import type { AgentConfig, AgentTranscript, Connector, ConnectorFactory, RunInput } from '../core/connector.ts';
import type { HubEventBody } from '../core/events.ts';
import { assertUrlAllowed } from '../core/netguard.ts';
import { makeOpenaiCompat } from './openai-compat.ts';
import { loadOrCreateIdentity, signDevice, type DeviceIdentity } from './openclaw-device.ts';
import { contentText, rowsToTurns } from './transcript-util.ts';

/**
 * OpenClaw over its Gateway WebSocket (docs/SYNC.md, "OpenClaw (0.8.3)"): chat with live tool events, and read-back of what was typed in
 * OpenClaw itself. Frames are `{type:"req",id,method,params}`, `{type:"res",id,ok,payload|error}` and `{type:"event",event,payload,seq?}`.
 * Without `url` the agent falls back to the OpenAI-compatible route (`baseUrl`), which streams only the final text and has no read-back.
 *
 * options: url (ws://host:port), token | tokenEnv or password | passwordEnv (the gateway's shared secret), agentId?, sessionPrefix ("hub-"),
 * maxSeconds (900), device (default true: send a device identity so the gateway can pair this hub), deviceKeyFile?, clientId/clientMode ("cli"/"cli"),
 * deviceModule? (path to a module that signs the device payload instead of the built-in one)
 *
 * Device pairing: new devices are rejected with PAIRING_REQUIRED until an operator approves them (`openclaw devices approve <id>`). The
 * signature scheme is not in the public docs (it points at the OpenClaw source), so it is not guessed here: a module named by
 * `deviceModule` receives the challenge and returns `{id, publicKey, signature, signedAt, nonce}`. A gateway that accepts the shared secret
 * on its own (for example on loopback) needs no module.
 */
export class GatewayError extends Error {
  readonly code: string;
  readonly details?: unknown;
  constructor(code: string, message: string, details?: unknown) { super(message); this.name = 'GatewayError'; this.code = code; this.details = details; }
}

type Pending = { resolve: (v: any) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> };
type ClientOpts = { url: string; token?: string; password?: string; deviceModule?: string; timeoutMs?: number; clientId?: string; clientMode?: string; /** A device identity: signs the challenge so the gateway can pair this hub and grant it scopes. */ device?: DeviceIdentity };

/** The gateway validates client.id and client.mode against enums; a live capture accepted the pair "cli" / "cli" (the documented "gateway-client" / "backend" was not the first to pass). `options.clientId` / `options.clientMode` override them. */
export const DEFAULT_CLIENT_ID = 'cli';
export const DEFAULT_CLIENT_MODE = 'cli';

export class GatewayClient {
  private ws: WebSocket | undefined;
  private connecting: Promise<void> | undefined;
  private pending = new Map<string, Pending>();
  private listeners = new Set<(event: string, payload: any) => void>();
  private n = 0;
  /** Sessions already subscribed on this connection (a subscription is per connection). */
  readonly subscribed = new Set<string>();
  private o: ClientOpts;

  constructor(o: ClientOpts) { this.o = o; }

  on(fn: (event: string, payload: any) => void): () => void { this.listeners.add(fn); return () => this.listeners.delete(fn); }

  /** Open the socket and complete the handshake (once; later calls reuse the connection, and a dropped one is reopened). */
  ready(signal?: AbortSignal): Promise<void> {
    if (this.ws && this.ws.readyState === WebSocket.OPEN && !this.connecting) return Promise.resolve();
    this.connecting ??= this.open(signal).finally(() => { this.connecting = undefined; });
    return this.connecting;
  }

  private open(signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      const guard = assertUrlAllowed(this.o.url, { protocols: ['ws:', 'wss:', 'http:', 'https:'] }); // the same guard as every other outbound URL
      guard.catch((e) => reject(e));
      guard.then(() => this.openSocket(resolve, reject, signal), () => undefined);
    });
  }

  private openSocket(resolve: () => void, reject: (e: Error) => void, signal?: AbortSignal): void {
    {
      const ws = new WebSocket(this.o.url);
      this.ws = ws; this.subscribed.clear();
      const fail = (e: Error) => { try { ws.close(); } catch { /* already closed */ } reject(e); };
      const timeout = setTimeout(() => fail(new GatewayError('TIMEOUT', 'the OpenClaw gateway did not complete the handshake in time')), this.o.timeoutMs ?? 15_000);
      signal?.addEventListener('abort', () => fail(new Error('cancelled')), { once: true });
      ws.onerror = () => fail(new GatewayError('UNREACHABLE', `could not reach the OpenClaw gateway at ${this.o.url}: check the URL and that it is running`));
      ws.onclose = () => { this.dropAll(new GatewayError('CLOSED', 'the OpenClaw gateway connection closed')); };
      ws.onmessage = async (m) => {
        let f: any; try { f = JSON.parse(String(m.data)); } catch { return; }
        if (f.type === 'event' && f.event === 'connect.challenge') {
          try {
            const p = f.payload ?? {};
            const params: Record<string, unknown> = {
              minProtocol: 4, maxProtocol: 4, role: 'operator', scopes: ['operator.read', 'operator.write'], caps: ['tool-events', 'chat-only-assistant-text'],
              client: { id: this.o.clientId ?? DEFAULT_CLIENT_ID, version: '1', platform: process.platform, mode: this.o.clientMode ?? DEFAULT_CLIENT_MODE },
              auth: { ...(this.o.token ? { token: this.o.token } : {}), ...(this.o.password ? { password: this.o.password } : {}) },
            };
            if (this.o.device && !this.o.deviceModule) params.device = signDevice(this.o.device, { nonce: p.nonce, ts: p.ts }, params as never);
            if (this.o.deviceModule) {
              const mod = await import(this.o.deviceModule);
              params.device = await mod.default({ nonce: p.nonce, ts: p.ts }, params);
            }
            ws.send(JSON.stringify({ type: 'req', id: 'connect', method: 'connect', params }));
          } catch (e) { fail(e as Error); }
          return;
        }
        if (f.type === 'res' && f.id === 'connect') {
          clearTimeout(timeout);
          if (f.ok) { resolve(); return; }
          const e = f.error ?? {};
          fail(new GatewayError(String(e.code ?? 'ERROR'), explain(e)));
          return;
        }
        if (f.type === 'res') { const p = this.pending.get(f.id); if (p) { this.pending.delete(f.id); clearTimeout(p.timer); f.ok ? p.resolve(f.payload) : p.reject(new GatewayError(String(f.error?.code ?? 'ERROR'), explain(f.error ?? {}), f.error?.details)); } return; }
        if (f.type === 'event') for (const l of this.listeners) l(String(f.event), f.payload);
      };
    }
  }

  private dropAll(e: Error) { for (const [id, p] of this.pending) { clearTimeout(p.timer); p.reject(e); this.pending.delete(id); } this.subscribed.clear(); }

  async request(method: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<any> {
    await this.ready(signal);
    const id = `r${++this.n}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new GatewayError('TIMEOUT', `${method} timed out`)); }, this.o.timeoutMs ?? 30_000);
      this.pending.set(id, { resolve, reject, timer });
      signal?.addEventListener('abort', () => { this.pending.delete(id); clearTimeout(timer); reject(new Error('cancelled')); }, { once: true });
      this.ws!.send(JSON.stringify({ type: 'req', id, method, params }));
    });
  }

  close() { this.ws?.close(); }
}

/** An error from the gateway, in words that say what to do. */
function explain(e: { code?: string; message?: string; details?: { requestId?: string; recommendedNextStep?: string } }): string {
  if (e.code === 'PAIRING_REQUIRED') return `the OpenClaw gateway needs this device approved first${e.details?.requestId ? `: run "openclaw devices approve ${e.details.requestId}" on the gateway` : ''}${e.details?.recommendedNextStep ? ` (${e.details.recommendedNextStep})` : ''}, then try again`;
  if (e.code === 'INVALID_REQUEST' && /client\/(id|mode)/.test(e.message ?? '')) return `the OpenClaw gateway refused the client identity (${e.message}): set options.clientId and options.clientMode to values the gateway allows (tools/capture-openclaw.ts tries the candidates)`;
  if (e.code === 'MISSING_SCOPE' || e.code === 'FORBIDDEN') return `the OpenClaw gateway refused: ${e.message ?? 'missing scope'}. A shared token alone is accepted but granted no scopes: read access needs a paired device. The hub sends one (options.device is on by default): list it on the gateway with "openclaw devices list" and approve it with "openclaw devices approve <requestId>", then try again`;
  return `the OpenClaw gateway said: ${e.message ?? e.code ?? 'error'}`;
}

/** The text a `chat` event's `message` snapshot carries. */
const messageText = (m: any): string => (m && typeof m === 'object' ? contentText(m.content ?? m.text) : typeof m === 'string' ? m : '');

/** Maps one `agent` event (tool, usage, plan, lifecycle) to hub events. Shapes beyond the documented names are read defensively; anything else goes out as RAW. */
export function mapAgentEvent(p: any): HubEventBody[] {
  const d = p?.data ?? {}, stream = String(p?.stream ?? '');
  if (stream === 'assistant') return []; // the text comes from `chat` events (caps: chat-only-assistant-text)
  if (stream === 'tool') {
    const id = String(d.toolCallId ?? d.callId ?? d.id ?? `${p.runId ?? 'run'}-${d.name ?? d.toolName ?? 'tool'}`), name = String(d.name ?? d.toolName ?? d.tool ?? 'tool');
    const phase = String(d.phase ?? d.status ?? '');
    const out: HubEventBody[] = [];
    if (/^(start|started|running|begin)/.test(phase)) {
      out.push({ type: 'TOOL_CALL_START', toolCallId: id, name });
      if (d.args !== undefined) out.push({ type: 'TOOL_CALL_ARGS', toolCallId: id, delta: typeof d.args === 'string' ? d.args : JSON.stringify(d.args) });
    } else if (/^(result|end|ended|done|completed|finish|error|failed)/.test(phase)) {
      const res = d.result ?? d.output ?? d.error ?? d.partialResult;
      if (res !== undefined) out.push({ type: 'TOOL_CALL_RESULT', toolCallId: id, content: typeof res === 'string' ? res : contentText(res?.content) || JSON.stringify(res) });
      out.push({ type: 'TOOL_CALL_END', toolCallId: id });
    } else return [{ type: 'RAW', source: 'openclaw:agent:tool', data: d }];
    return out;
  }
  if (stream === 'usage') {
    const u = d.usage ?? d; const num = (...k: string[]) => k.map((x) => u?.[x]).find((v) => typeof v === 'number');
    const prompt = num('prompt_tokens', 'inputTokens', 'input'), completion = num('completion_tokens', 'outputTokens', 'output');
    return prompt !== undefined || completion !== undefined ? [{ type: 'CUSTOM', name: 'usage', value: { prompt_tokens: prompt ?? 0, completion_tokens: completion ?? 0 } }] : [{ type: 'RAW', source: 'openclaw:agent:usage', data: d }];
  }
  if (stream === 'plan' && typeof d.text === 'string') return [{ type: 'ACTIVITY', activity: d.text.slice(0, 200) }];
  if (stream === 'lifecycle' || stream === 'run' || stream === 'items' || stream === 'approvals') return [];
  return [{ type: 'RAW', source: `openclaw:agent:${stream || 'unknown'}`, data: d }];
}

export const openclaw: ConnectorFactory = (agent: AgentConfig): Connector => {
  const o = agent.options;
  const url = typeof o.url === 'string' ? o.url : '';
  if (!url) {
    if (typeof o.baseUrl === 'string' && o.baseUrl) return makeOpenaiCompat(agent); // the fallback: /v1/chat/completions, final text only, no read-back
    throw new Error(`agent ${agent.id}: set options.url (the gateway WebSocket) or options.baseUrl (the OpenAI-compatible fallback)`);
  }
  const keyFile = typeof o.deviceKeyFile === 'string' ? o.deviceKeyFile : `${process.env.TROPILLA_DATA_DIR ?? './data'}/openclaw-device-${agent.id}.json`;
  const device = o.device === false || typeof o.deviceModule === 'string' ? undefined : loadOrCreateIdentity(keyFile); // the key pair is made once, mode 600
  const client = new GatewayClient({ ...(device ? { device } : {}), url, token: secret(o, 'token'), password: secret(o, 'password'), ...(typeof o.clientId === 'string' ? { clientId: o.clientId } : {}), ...(typeof o.clientMode === 'string' ? { clientMode: o.clientMode } : {}), ...(typeof o.deviceModule === 'string' ? { deviceModule: o.deviceModule } : {}) });
  const prefix = typeof o.sessionPrefix === 'string' ? o.sessionPrefix : 'hub-';
  const agentId = typeof o.agentId === 'string' ? { agentId: o.agentId } : {};
  const maxMs = Number(o.maxSeconds ?? 900) * 1000;
  const keyOf = (threadId: string) => `${prefix}${threadId}`;

  /** Make sure the session exists and this connection is subscribed to it (best effort: a gateway that creates sessions on first send needs neither). */
  async function ensureSession(sessionKey: string, signal?: AbortSignal) {
    try {
      const r = await client.request('sessions.resolve', { key: sessionKey, allowMissing: true, ...agentId }, signal);
      if (r?.ok === false) await client.request('sessions.create', { key: sessionKey, ...agentId }, signal);
    } catch (e) { if ((e as Error).message === 'cancelled') throw e; }
    if (!client.subscribed.has(sessionKey)) {
      try { await client.request('sessions.messages.subscribe', { key: sessionKey, ...agentId }, signal); client.subscribed.add(sessionKey); } catch { /* chat events still reach the sender */ }
    }
  }

  return {
    async *run(input: RunInput): AsyncGenerator<HubEventBody> {
      const sessionKey = keyOf(input.threadId);
      await client.ready(input.signal);
      await ensureSession(sessionKey, input.signal);
      const queue: { event: string; payload: any }[] = []; let wake: (() => void) | undefined; let runId: string | undefined;
      const off = client.on((event, payload) => {
        const sk = payload?.sessionKey ?? payload?.key;
        if (sk !== undefined && sk !== sessionKey) return;
        if (payload?.runId && runId && payload.runId !== runId) return;
        queue.push({ event, payload }); wake?.();
      });
      const messageId = `${input.runId}-m`; let open = false, streamed = '';
      try {
        const sent = await client.request('chat.send', { sessionKey, message: input.message, idempotencyKey: input.runId, ...agentId }, input.signal);
        runId = sent?.runId;
        const started = Date.now();
        for (;;) {
          if (input.signal.aborted) throw new Error('cancelled');
          if (Date.now() - started > maxMs) throw new Error('openclaw run timed out');
          const next = queue.shift();
          if (!next) { await new Promise<void>((r) => { wake = r; setTimeout(r, 250); }); continue; }
          const { event, payload: p } = next;
          if (event === 'agent') { yield* mapAgentEvent(p); continue; }
          if (event !== 'chat') continue;
          if (p.state === 'delta') {
            const snapshot = !open ? messageText(p.message) : '';
            const add = typeof p.deltaText === 'string' ? p.deltaText : '';
            if (p.replace && add) { if (!open) { open = true; yield { type: 'TEXT_MESSAGE_START', messageId, role: 'assistant' }; } streamed = add; yield { type: 'TEXT_MESSAGE_SNAPSHOT', messageId, text: add }; continue; }
            const text = snapshot || add; if (!text) continue;
            if (!open) { open = true; yield { type: 'TEXT_MESSAGE_START', messageId, role: 'assistant' }; }
            streamed += text; yield { type: 'TEXT_MESSAGE_CONTENT', messageId, delta: text };
          } else if (p.state === 'final') {
            const full = messageText(p.message);
            if (!open && full) { open = true; yield { type: 'TEXT_MESSAGE_START', messageId, role: 'assistant' }; yield { type: 'TEXT_MESSAGE_CONTENT', messageId, delta: full }; }
            else if (open && full && full !== streamed && full.length >= streamed.length) yield { type: 'TEXT_MESSAGE_SNAPSHOT', messageId, text: full }; // the authoritative final text
            if (open) yield { type: 'TEXT_MESSAGE_END', messageId };
            return;
          } else if (p.state === 'aborted') throw new Error('cancelled');
          else if (p.state === 'error') throw new Error(String(p.errorMessage ?? p.error ?? 'the OpenClaw gateway reported an error'));
        }
      } finally { off(); }
    },
    close() { client.close(); },
    async stop(threadId: string) { await client.request('chat.abort', { sessionKey: keyOf(threadId), ...agentId }); },
    async transcript(threadId: string, signal?: AbortSignal): Promise<AgentTranscript> {
      const sessionKey = keyOf(threadId);
      try {
        const r = await client.request('sessions.resolve', { key: sessionKey, allowMissing: true, ...agentId }, signal);
        if (r?.ok === false) return { exists: false, turns: [] };
        let rows: unknown[] = []; let cursor: string | undefined;
        for (let page = 0; page < 5; page++) { // the newest page, then older ones while the gateway offers them
          const h = await client.request('chat.history', { sessionKey, ...agentId, ...(cursor ? { cursor } : {}) }, signal);
          if (h?.kind === 'reset') return { exists: false, turns: [] };
          rows = [...(Array.isArray(h?.messages) ? h.messages : []), ...rows];
          cursor = typeof h?.olderCursor === 'string' ? h.olderCursor : undefined;
          if (!cursor) break;
        }
        return { exists: true, turns: rowsToTurns(rows, (row) => (row.__openclaw as { kind?: string } | undefined)?.kind === 'reset') };
      } catch (e) {
        if (e instanceof GatewayError && (e.code === 'FORBIDDEN' || e.code === 'MISSING_SCOPE')) return { exists: true, turns: [], unavailable: e.message };
        throw e;
      }
    },
  };
};
