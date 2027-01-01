// SPDX-License-Identifier: Apache-2.0
import { appendFileSync } from 'node:fs';
import { basename } from 'node:path';
import { secret } from '../core/config.ts';
import type { AgentConfig, AgentTranscript, Connector, ConnectorFactory, RunInput, SubAgentTranscript } from '../core/connector.ts';
import type { HubEventBody } from '../core/events.ts';
import { assertUrlAllowed } from '../core/netguard.ts';
import { safeUrlText, scrub } from '../core/redact.ts';
import { makeOpenaiCompat } from './openai-compat.ts';
import { loadOrCreateIdentity, signDevice, type DeviceIdentity } from './openclaw-device.ts';
import { contentText, rowsToEvents, rowsToTurns } from './transcript-util.ts';

/**
 * OpenClaw over its Gateway WebSocket (docs/SYNC.md, "OpenClaw (0.8.3)"): chat with live tool events, and read-back of what was typed in
 * OpenClaw itself. Frames are `{type:"req",id,method,params}`, `{type:"res",id,ok,payload|error}` and `{type:"event",event,payload,seq?}`.
 * Without `url` the agent falls back to the OpenAI-compatible route (`baseUrl`), which streams only the final text and has no read-back.
 *
 * options: url (ws://host:port), token | tokenEnv or password | passwordEnv (the gateway's shared secret), agentId?, sessionPrefix ("hub-"),
 * maxSeconds (900: a run that sends nothing for this long is ended; a long run that keeps working is not), heartbeatSeconds (20: a run's connection silent this long is checked, and reconnected when it does not answer within
 * heartbeatTimeoutMs, 10000; a dropped connection is reopened with backoff up to reconnectMaxMs, 10000, and the run picks up where it was), finalGraceMs (8000: a run whose lifecycle ended but sent no final chat event is closed with its terminal reply after this long), device (default true: send a device identity so the gateway can pair this hub), deviceKeyFile?, clientId/clientMode ("cli"/"cli"),
 * deviceModule? (path to a module that signs the device payload instead of the built-in one), traceFile? and caps? (diagnostics, below)
 *
 * Diagnostics, off by default: `traceFile` (a file name; it is written in the data directory) appends every gateway event this hub receives
 * as one JSON line with its arrival time, before any mapping, so what the gateway really sends can be checked (for example whether it shares
 * reasoning). Fields named like a token, password, secret or signature are blanked, the shared secret is scrubbed from every string, and the
 * handshake is not recorded; the file still holds prompts and output, so treat it like a raw capture and delete it after use. `caps` replaces
 * the capabilities asked for in the handshake (default ["tool-events", "chat-only-assistant-text"]).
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
type ClientOpts = { url: string; caps?: string[]; /** Diagnostics: receives every event frame as it arrives (traceFile). */ trace?: (frame: { event: string; payload: unknown }) => void; token?: string; password?: string; deviceModule?: string; timeoutMs?: number; clientId?: string; clientMode?: string; /** A device identity: signs the challenge so the gateway can pair this hub and grant it scopes. */ device?: DeviceIdentity };

/** The gateway validates client.id and client.mode against enums; a live capture accepted the pair "cli" / "cli" (the documented "gateway-client" / "backend" was not the first to pass). `options.clientId` / `options.clientMode` override them. */
export const DEFAULT_CLIENT_ID = 'cli';
export const DEFAULT_CLIENT_MODE = 'cli';

export class GatewayClient {
  private ws: WebSocket | undefined;
  private connecting: Promise<void> | undefined;
  private pending = new Map<string, Pending>();
  private listeners = new Set<(event: string, payload: any) => void>();
  private drops = new Set<() => void>();
  private n = 0;
  /** When the gateway last sent anything (a silent socket behind a flaky proxy may be dead without ever closing). */
  lastFrameAt = 0;
  /** Sessions already subscribed on this connection (a subscription is per connection). */
  readonly subscribed = new Set<string>();
  /** The canonical key the gateway returned for a subscribed session. */
  readonly canonical = new Map<string, string>();
  private o: ClientOpts;

  /** True once a handshake succeeded: a gateway that answered before and cannot be reached now is down, not misconfigured. */
  everConnected = false;

  constructor(o: ClientOpts) { this.o = o; }

  on(fn: (event: string, payload: any) => void): () => void { this.listeners.add(fn); return () => this.listeners.delete(fn); }

  /** Called when the open connection is lost (closed by the other side or a proxy, or `reset`). */
  onDrop(fn: () => void): () => void { this.drops.add(fn); return () => this.drops.delete(fn); }

  /** Give up on the current connection (it stopped answering): pending requests fail, drop listeners hear of it, the next call reconnects. */
  reset(): void {
    const ws = this.ws; if (!ws) return;
    this.ws = undefined;
    try { ws.close(); } catch { /* already closed */ }
    this.lost(new GatewayError('CLOSED', 'the OpenClaw gateway connection stopped answering'));
  }

  private lost(e: Error) { this.dropAll(e); for (const f of this.drops) f(); }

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
      let opened = false; ws.onopen = () => { opened = true; };
      // A socket that opened and then broke before the handshake finished reached the gateway (it restarts, or a proxy dropped it): that is
      // a lost connection, worth waiting for, not an unreachable address.
      ws.onerror = () => fail(opened ? new GatewayError('CLOSED', 'the OpenClaw gateway closed the connection during the handshake')
        : new GatewayError('UNREACHABLE', `could not reach the OpenClaw gateway at ${safeUrlText(this.o.url)}: check the URL and that it is running`));
      ws.onclose = () => { // a socket already replaced (reset, or a newer connection) must not fail the requests of the current one
        if (this.ws !== ws) return;
        this.ws = undefined; this.lost(new GatewayError('CLOSED', 'the OpenClaw gateway connection closed'));
      };
      ws.onmessage = async (m) => {
        if (this.ws === ws) this.lastFrameAt = Date.now();
        let f: any; try { f = JSON.parse(String(m.data)); } catch { return; }
        if (f.type === 'event' && f.event === 'connect.challenge') {
          try {
            const p = f.payload ?? {};
            const params: Record<string, unknown> = {
              minProtocol: 4, maxProtocol: 4, role: 'operator', scopes: ['operator.read', 'operator.write'], caps: this.o.caps ?? ['tool-events', 'chat-only-assistant-text'],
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
          if (f.ok) { this.everConnected = true; resolve(); return; }
          const e = f.error ?? {};
          fail(new GatewayError(String(e.code ?? 'ERROR'), this.clean(explain(e))));
          return;
        }
        if (f.type === 'res') { const p = this.pending.get(f.id); if (p) { this.pending.delete(f.id); clearTimeout(p.timer); f.ok ? p.resolve(f.payload) : p.reject(new GatewayError(String(f.error?.code ?? 'ERROR'), this.clean(explain(f.error ?? {})), f.error?.details)); } return; }
        if (f.type === 'event') { if (this.o.trace) try { this.o.trace({ event: String(f.event), payload: f.payload }); } catch { /* diagnostics never break a run */ } for (const l of this.listeners) l(String(f.event), f.payload); }
      };
    }
  }

  /** Text that may be shown: the gateway's shared secret and password are blanked out of anything the gateway sent back. */
  clean(text: string): string { return scrub(text, [this.o.token, this.o.password]); }

  private dropAll(e: Error) { for (const [id, p] of this.pending) { clearTimeout(p.timer); p.reject(e); this.pending.delete(id); } this.subscribed.clear(); }

  async request(method: string, params: Record<string, unknown>, signal?: AbortSignal, timeoutMs?: number): Promise<any> {
    await this.ready(signal);
    const id = `r${++this.n}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new GatewayError('TIMEOUT', `${method} timed out`)); }, timeoutMs ?? this.o.timeoutMs ?? 30_000);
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

/** Connection trouble, worth reconnecting for; anything else (refused, pairing, a bad request) is reported as it is. */
const RETRY = new Set(['CLOSED', 'TIMEOUT', 'UNREACHABLE']);
/** Refusals that waiting does not fix. While reconnecting, any other gateway answer is taken as temporary: a gateway that is restarting
 *  answers the handshake with "gateway starting; retry shortly" (seen live on 0.13.4) before it accepts connections again. */
const PERMANENT = new Set(['PAIRING_REQUIRED', 'UNAUTHORIZED', 'FORBIDDEN', 'MISSING_SCOPE', 'INVALID_REQUEST']);
const reconnectable = (e: unknown) => !(e instanceof GatewayError && PERMANENT.has(e.code));
/** The gateway is down, restarting or busy: a gateway answer, not a refusal (and not a blocked URL, which waiting does not fix). */
const gatewayDown = (e: unknown) => e instanceof GatewayError && !PERMANENT.has(e.code);
const pause = (ms: number, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
  if (signal.aborted) return reject(new Error('cancelled'));
  const t = setTimeout(resolve, ms);
  signal.addEventListener('abort', () => { clearTimeout(t); reject(new Error('cancelled')); }, { once: true });
});

/** A traced frame with anything secret-looking blanked: keys named like a token, password, secret or signature, and the shared secret in any string. */
export function redactFrame(v: unknown, clean: (s: string) => string, depth = 0): unknown {
  if (typeof v === 'string') return clean(v);
  if (Array.isArray(v)) return depth > 12 ? '[…]' : v.map((x) => redactFrame(x, clean, depth + 1));
  if (v && typeof v === 'object') {
    if (depth > 12) return '{…}';
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, /token|password|secret|signature|apikey|api_key|authorization|cookie/i.test(k) ? '[redacted]' : redactFrame(x, clean, depth + 1)]));
  }
  return v;
}

/** The text a `chat` event's `message` snapshot carries. */
const messageText = (m: any): string => (m && typeof m === 'object' ? contentText(m.content ?? m.text) : typeof m === 'string' ? m : '');

/**
 * The gateway tags events with the CANONICAL session key (`agent:<agentId>:<key>`, a live capture: sent as `hub-<thread>`, events came back as
 * `agent:main:hub-<thread>`), so a plain comparison drops every event and the run never ends. A payload belongs to the session when its key is
 * ours, the canonical one the gateway returned, or ends with `:<our key>`. A payload without any key is let through (the runId filter follows).
 */
export function sameSession(payload: any, key: string, canonical?: string): boolean {
  const sk = payload?.sessionKey ?? payload?.key ?? payload?.session?.key;
  if (typeof sk !== 'string') return true;
  return sk === key || sk === canonical || sk.endsWith(`:${key}`);
}

const RUN_STEPS: Record<string, string> = { preparing_workspace: 'Preparing workspace…', preparing_context: 'Preparing context…', starting_model: 'Starting the model…' };
const stepLabel = (phase: string) => { const s = phase.replace(/[_-]+/g, ' ').trim().slice(0, 80); return s ? s[0]!.toUpperCase() + s.slice(1) + '…' : 'Working…'; };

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
    } else if (/^(update|progress|partial)/.test(phase)) return []; // partial output: the result event carries the whole output
    else if (phase === 'input_delta') return []; // seen live 2026-12-09: the model still writing the call's arguments ({diff: {added, removed}}); the start event carries them
    else if (/^(result|end|ended|done|completed|finish|error|failed)/.test(phase)) {
      const res = d.result ?? d.output ?? d.error ?? d.partialResult;
      if (res !== undefined) out.push({ type: 'TOOL_CALL_RESULT', toolCallId: id, content: typeof res === 'string' ? res : contentText(res?.content) || JSON.stringify(res) });
      out.push({ type: 'TOOL_CALL_END', toolCallId: id });
    } else return [{ type: 'RAW', source: 'openclaw:agent:tool', data: d }];
    return out;
  }
  if (stream === 'usage') {
    if (d.usageReport?.state === 'unavailable' && !d.usage) return []; // the gateway reports no numbers (outputTokens 0): do not store a zero, the hub estimates
    const u = d.usage ?? d; const num = (...k: string[]) => k.map((x) => u?.[x]).find((v) => typeof v === 'number');
    const prompt = num('prompt_tokens', 'inputTokens', 'input'), completion = num('completion_tokens', 'outputTokens', 'output');
    return prompt !== undefined || completion !== undefined ? [{ type: 'CUSTOM', name: 'usage', value: { prompt_tokens: prompt ?? 0, completion_tokens: completion ?? 0 } }] : [{ type: 'RAW', source: 'openclaw:agent:usage', data: d }];
  }
  if (stream === 'plan' && typeof d.text === 'string') return [{ type: 'ACTIVITY', activity: d.text.slice(0, 200) }];
  if (stream === 'plan' && d.phase === 'update') return []; // seen live: an update without text says nothing new
  // Context compaction (seen live): {phase: "start", itemId}, then {phase: "end", itemId, completed, outcome?, willRetry?}. The start is a
  // status line (it can take a while); a finished compaction says nothing new; one that did not complete is worth a line.
  if (stream === 'compaction' && d.phase === 'start') return [{ type: 'ACTIVITY', activity: 'Compacting the conversation…' }];
  if (stream === 'compaction' && d.phase === 'end') return d.completed === false ? [{ type: 'ACTIVITY', activity: `Compaction did not complete${d.willRetry ? ', retrying' : ''}`, detail: d }] : [];
  // Thinking (seen live with a thinking level set): {text: all so far, delta: the new part, itemId: one per thought}, then
  // {phase: "persisted", itemId, messageId} once the thought is stored. One reasoning block per thought; the marker says nothing new.
  if (stream === 'thinking') {
    if (typeof d.delta === 'string') return d.delta ? [{ type: 'REASONING_CONTENT', messageId: `${p.runId ?? 'run'}-r-${d.itemId ?? ''}`, delta: d.delta }] : [];
    if (d.phase === 'persisted') return [];
  }
  // The gateway's own progress steps become the status line, only when it sends one (seen live: preparing_workspace, preparing_context,
  // starting_model, then a lifecycle `model` phase per model turn, `finishing` at the end). A model turn is often the longest silence of a run.
  if (stream === 'run_status' && typeof d.phase === 'string' && d.phase) return [{ type: 'ACTIVITY', activity: RUN_STEPS[d.phase] ?? stepLabel(d.phase) }];
  if (stream === 'lifecycle' && d.phase === 'model' && d.model) return [{ type: 'ACTIVITY', activity: 'Model is working…' }];
  if (stream === 'lifecycle' && d.phase === 'finishing') return [{ type: 'ACTIVITY', activity: 'Finishing…' }];
  // A notice from the gateway, such as {reason: "seq gap", expected: 3, received: 4} (seen live): its event stream skipped one.
  if (stream === 'error' && typeof d.reason === 'string') {
    const gap = typeof d.expected === 'number' && typeof d.received === 'number' ? ` (expected event ${d.expected}, got ${d.received})` : '';
    return [{ type: 'ACTIVITY', activity: `OpenClaw: ${d.reason.slice(0, 120)}${gap}`, detail: d }];
  }
  // The rest of lifecycle (start, end), item and command_output repeat what the tool and chat events already say.
  if (stream === 'lifecycle' || stream === 'run' || stream === 'run_status' || stream === 'items' || stream === 'item' || stream === 'command_output' || stream === 'approvals') return [];
  return [{ type: 'RAW', source: `openclaw:agent:${stream || 'unknown'}`, data: d }];
}

/**
 * The gateway attaches a snapshot of the session row to some agent events (seen live on tool events, as `session` and at the top level):
 * `contextTokens` is the model's context window and `totalTokens` the tokens the session's context holds (fresh when `totalTokensFresh`),
 * the numbers OpenClaw's own status line shows. A snapshot taken mid-run may still hold the previous turn's count. Returns the usage fields
 * for the hub's context meter, or undefined when the event carries no snapshot.
 */
export function sessionContext(p: any): { context_tokens?: number; context_window?: number } | undefined {
  const s = p?.session && typeof p.session === 'object' ? p.session : p;
  if (!s || typeof s !== 'object') return undefined;
  const max = typeof s.contextTokens === 'number' && s.contextTokens > 0 ? s.contextTokens : undefined;
  const used = typeof s.totalTokens === 'number' && s.totalTokens > 0 && s.totalTokensFresh !== false ? s.totalTokens : undefined;
  return max || used ? { ...(used ? { context_tokens: used } : {}), ...(max ? { context_window: max } : {}) } : undefined;
}

/**
 * Card 47: OpenClaw's `sessions_yield` ends the parent's turn while its sub-agents work; their completion starts a new run on the parent
 * session later (seen live: `announce:requester-settle:...:yield-1`), which the hub picks up by sync. Watches a run's tool calls and, when
 * a yield follows one or more `sessions_spawn` receipts, returns one `CUSTOM` event `waiting` ({for: "subagent", children: [{key, label}]})
 * so the page can show that the chat is waiting, not done. Nothing is sent to the agent.
 */
export function spawnWatch(): { see(ev: HubEventBody): HubEventBody | undefined } {
  const names = new Map<string, string>(); const children: { key: string; label?: string }[] = []; let told = false;
  const parse = (s: string): any => { try { const v = JSON.parse(s); return v && typeof v === 'object' ? v : undefined; } catch { return undefined; } };
  return {
    see(ev) {
      if (ev.type === 'TOOL_CALL_START') { names.set(ev.toolCallId, ev.name); return undefined; }
      if (ev.type !== 'TOOL_CALL_RESULT' || told) return undefined;
      const name = names.get(ev.toolCallId), r = parse(ev.content);
      if (name === 'sessions_spawn' && typeof r?.childSessionKey === 'string' && r.status !== 'error' && r.status !== 'rejected') children.push({ key: r.childSessionKey, ...(typeof r.label === 'string' ? { label: r.label.slice(0, 120) } : {}) });
      if (name === 'sessions_yield' && r?.status === 'yielded' && children.length) { told = true; return { type: 'CUSTOM', name: 'waiting', value: { for: 'subagent', children } }; }
      return undefined;
    },
  };
}

/**
 * Whether the message sent as `runId` waits behind an earlier run of its session, from a `chat.history` answer (fields from the gateway source,
 * 2026.12): its entry in `pendingInputs` is marked `queued`, or another run of the session is in progress.
 */
export function waitsBehind(h: any, runId: string): boolean {
  const list = (x: unknown): any[] => (Array.isArray(x) ? x : []);
  if (list(h?.pendingInputs?.items).some((i) => i?.runId === runId && i.queued === true)) return true;
  return [h?.inFlightRun?.runId, ...list(h?.sessionInfo?.activeRunIds)].some((id) => typeof id === 'string' && id !== runId);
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
  // Diagnostics (traceFile): every event frame, redacted, one JSON line each, in the data directory only (a bare file name, no paths).
  const traceTo = typeof o.traceFile === 'string' && o.traceFile ? `${process.env.TROPILLA_DATA_DIR ?? './data'}/${basename(o.traceFile)}` : undefined;
  const caps = Array.isArray(o.caps) ? o.caps.map(String) : typeof o.caps === 'string' && o.caps.trim() ? o.caps.split(',').map((c) => c.trim()).filter(Boolean) : undefined; // a list, or comma-separated (the settings form)
  let clean = (s: string) => s;
  const trace = traceTo ? (f: { event: string; payload: unknown }) => { if (f.event !== 'connect.challenge') appendFileSync(traceTo, JSON.stringify({ at: new Date().toISOString(), event: f.event, payload: redactFrame(f.payload, clean) }) + '\n', { mode: 0o600 }); } : undefined;
  const client = new GatewayClient({ ...(device ? { device } : {}), ...(trace ? { trace } : {}), ...(caps ? { caps } : {}), url, token: secret(o, 'token'), password: secret(o, 'password'), ...(typeof o.clientId === 'string' ? { clientId: o.clientId } : {}), ...(typeof o.clientMode === 'string' ? { clientMode: o.clientMode } : {}), ...(typeof o.deviceModule === 'string' ? { deviceModule: o.deviceModule } : {}) });
  clean = (s) => client.clean(s);
  const prefix = typeof o.sessionPrefix === 'string' ? o.sessionPrefix : 'hub-';
  const agentId = typeof o.agentId === 'string' ? { agentId: o.agentId } : {};
  const maxMs = Number(o.maxSeconds ?? 900) * 1000;
  const graceMs = Number(o.finalGraceMs ?? 8000); // how long a run whose lifecycle ended may wait for the final chat event
  const beatMs = Number(o.heartbeatSeconds ?? 20) * 1000; // a run's connection silent this long is checked (0: never)
  const askMs = Math.min(5000, beatMs || 5000); // a sent message without an event of its own run for this long: ask once whether it waits behind another run
  const beatTimeoutMs = Number(o.heartbeatTimeoutMs ?? 10_000);
  const reconnectMaxMs = Number(o.reconnectMaxMs ?? 10_000); // the longest wait between two reconnect attempts
  const keyOf = (threadId: string) => `${prefix}${threadId}`;
  /** Stops pressed while the gateway could not be reached, per session: sent once it is back (card 17). A new run sends it first. */
  const pendingAbort = new Map<string, AbortController>();
  const sendAbort = (sessionKey: string, signal?: AbortSignal) => client.request('chat.abort', { sessionKey, ...agentId }, signal);

  /** Make sure the session exists and this connection is subscribed to it (best effort: a gateway that creates sessions on first send needs neither). */
  async function ensureSession(sessionKey: string, signal?: AbortSignal): Promise<string | undefined> {
    let canonical: string | undefined;
    try {
      const r = await client.request('sessions.resolve', { key: sessionKey, allowMissing: true, ...agentId }, signal);
      if (r?.ok === false) await client.request('sessions.create', { key: sessionKey, ...agentId }, signal);
    } catch (e) { if ((e as Error).message === 'cancelled') throw e; }
    if (!client.subscribed.has(sessionKey)) {
      try { const r = await client.request('sessions.messages.subscribe', { key: sessionKey, ...agentId }, signal); client.subscribed.add(sessionKey); if (typeof r?.key === 'string') canonical = r.key; client.canonical.set(sessionKey, canonical ?? sessionKey); } catch { /* chat events still reach the sender */ }
    }
    return canonical ?? client.canonical.get(sessionKey);
  }

  return {
    async *run(input: RunInput): AsyncGenerator<HubEventBody> {
      const sessionKey = keyOf(input.threadId);
      let heard = Date.now(); // the run's last sign of life: its time limit counts silence, not total length
      let canonical: string | undefined;
      const queue: { event: string; payload: any }[] = []; let wake: (() => void) | undefined; let runId: string | undefined;
      let dropped = false, lastBeat = Date.now(), waiting = false;
      const off = client.on((event, payload) => {
        if (!sameSession(payload, sessionKey, canonical)) return;
        if (payload?.runId && runId && payload.runId !== runId) return;
        queue.push({ event, payload }); wake?.();
      });
      const offDrop = client.onDrop(() => { dropped = true; wake?.(); });
      // Text comes in segments: a turn with tool calls streams some text, then a `replace` delta (empty: the segment is over; with text: a new
      // segment starts), then more text after the tools. Each segment is its own message, so text and tool calls stay in order.
      let seg = 0, open = false, streamed = '', last = '', shown = '';
      const mid = () => (seg <= 1 ? `${input.runId}-m` : `${input.runId}-m${seg}`);
      function* begin(text: string): Generator<HubEventBody> { seg++; open = true; streamed = text; yield { type: 'TEXT_MESSAGE_START', messageId: mid(), role: 'assistant' }; if (text) yield { type: 'TEXT_MESSAGE_CONTENT', messageId: mid(), delta: text }; }
      function* close(): Generator<HubEventBody> { if (open) { open = false; last = streamed; shown += streamed; yield { type: 'TEXT_MESSAGE_END', messageId: mid() }; } }
      let endedAt = 0, terminal = '', ctxSeen = '';
      const spawns = spawnWatch();
      /**
       * The part of a whole reply (final event, terminal reply, history) not shown yet. The gateway's final text joins every segment of the turn
       * (seen live: four segments split by tool calls came back as one 1775-character message), so it is compared with all of them, not
       * only the last; whitespace between segments may differ.
       */
      const unseen = (full: string): string => {
        const want = shown.replace(/\s+/g, '');
        if (!want) return full;
        if (want.endsWith(full.replace(/\s+/g, ''))) return ''; // only the last segment(s) again
        let i = 0, n = 0;
        while (i < full.length && n < want.length) { if (!/\s/.test(full[i]!)) { if (full[i] !== want[n]) return full; n++; } i++; }
        return n === want.length ? full.slice(i).replace(/^\s+/, '') : full;
      };

      const checkTime = () => {
        if (input.signal.aborted) throw new Error('cancelled');
        if (Date.now() - heard > maxMs) throw new Error(`openclaw run timed out: the agent sent nothing for ${Math.round(maxMs / 1000)} s${waiting ? '; the message was waiting behind an earlier run in this chat' : ''}`);
      };
      /** Reopen a lost connection (a flaky proxy in between): retried with backoff until the run's time limit or Stop. */
      async function reconnect(): Promise<void> {
        for (let i = 0; ; i++) {
          checkTime();
          dropped = false;
          try { await client.ready(input.signal); canonical = await ensureSession(sessionKey, input.signal); lastBeat = Date.now(); return; }
          catch (e) { if (input.signal.aborted) throw new Error('cancelled'); if (!reconnectable(e)) throw e; }
          await pause(Math.min(reconnectMaxMs, 500 * 2 ** i), input.signal);
        }
      }
      /**
       * After a reconnect, whatever the gateway sent in between is gone. `chat.history` says whether the run is still in flight (its events
       * reach the new connection, and its final event carries the whole text) or ended while we were away: then its reply is read from the
       * history and the run ends now, instead of waiting for a final event that will never come. Returns true when the run is over.
       */
      async function* catchUp(): AsyncGenerator<HubEventBody, boolean> {
        let h: any;
        try { h = await client.request('chat.history', { sessionKey, ...agentId }, input.signal); } catch (e) { if (input.signal.aborted) throw new Error('cancelled'); return false; }
        // Without a run in progress a 2026.12 gateway leaves `inFlightRun` out and says `sessionInfo.hasActiveRun: false`.
        if (!h || typeof h !== 'object' || !('inFlightRun' in h || h.sessionInfo?.hasActiveRun === false)) return false; // the gateway does not say: keep waiting (the time limit still holds)
        const inflight = h.inFlightRun;
        if (inflight && (!runId || !inflight.runId || inflight.runId === runId)) return false; // still running
        const turns = rowsToTurns(h.messages, (row) => (row.__openclaw as { kind?: string } | undefined)?.kind === 'reset');
        const u = turns.map((t) => t.role).lastIndexOf('user');
        if (u < 0 || turns[u]!.text.replace(/\s+/g, '') !== input.message.replace(/\s+/g, '')) return false; // our message is not the last one: not ours to close
        let reply = turns.slice(u + 1).filter((t) => t.role === 'assistant').map((t) => t.text).join('');
        if (!reply) return false;
        if (reply.startsWith(shown)) reply = reply.slice(shown.length); // segments already shown in full stay as they are
        if (open && reply.length >= streamed.length && reply !== streamed) yield { type: 'TEXT_MESSAGE_SNAPSHOT', messageId: mid(), text: reply };
        else if (!open && reply) yield* begin(reply);
        yield* close();
        return true;
      }
      /**
       * Context fill once the run is over (cards 40 and 41): the session snapshot rides only on some agent events, and a new session's
       * first run carries none (seen live on 2026.12: no tool event of the first run had one), so the meter stayed empty until the second
       * reply. `sessions.describe` returns the session row with the same fields; asked once, briefly, quiet on any failure.
       */
      async function* sessionFill(): AsyncGenerator<HubEventBody> {
        try {
          const r = await client.request('sessions.describe', { key: canonical ?? sessionKey, ...agentId }, input.signal, 3000);
          const ctx = sessionContext(r?.session && typeof r.session === 'object' ? r.session : r), key = ctx ? JSON.stringify(ctx) : '';
          if (ctx && key !== ctxSeen) { ctxSeen = key; yield { type: 'CUSTOM', name: 'usage', value: ctx }; }
        } catch (e) { if (input.signal.aborted) throw new Error('cancelled'); }
      }
      try {
        // A gateway that is down, restarting or busy at run start is waited for like a lost connection mid-run: with backoff, until the
        // time limit (silence) or Stop (card 17). A refusal (pairing, scopes) or a blocked URL still fails at once.
        try { await client.ready(input.signal); canonical = await ensureSession(sessionKey, input.signal); } catch (e) {
          if (input.signal.aborted) throw new Error('cancelled');
          // Never reached at all since the hub started: most likely a wrong address, which waiting does not fix, so it fails at once. A
          // gateway that answers (starting, a dropped handshake) is there, and one that was reached before is down for now: both are waited for.
          if (!gatewayDown(e) || (!client.everConnected && (e as GatewayError).code === 'UNREACHABLE')) throw e;
          yield { type: 'ACTIVITY', activity: `OpenClaw is not reachable (${(e as Error).message}); trying again until it is back or you press Stop…` };
          await reconnect();
          yield { type: 'ACTIVITY', activity: 'Connected to OpenClaw' };
        }
        const stale = pendingAbort.get(sessionKey);
        if (stale) { // a Stop pressed while the gateway was down: the stopped run may still be going there, and this message would wait behind it
          stale.abort(); pendingAbort.delete(sessionKey);
          try { await sendAbort(sessionKey, input.signal); yield { type: 'ACTIVITY', activity: 'Sent the earlier Stop to OpenClaw first' }; } catch (e) { if (input.signal.aborted) throw new Error('cancelled'); }
        }
        const send = () => client.request('chat.send', { sessionKey, message: input.message, idempotencyKey: input.runId, ...agentId }, input.signal);
        let sent: any;
        for (;;) {
          try { sent = await send(); break; } catch (e) {
            // The connection went while sending: reconnect and send again. The run id is the idempotency key, so the gateway runs it once.
            if (input.signal.aborted || !(e instanceof GatewayError) || !RETRY.has(e.code)) throw e;
            client.reset(); yield { type: 'ACTIVITY', activity: 'Connection to OpenClaw lost, reconnecting…' };
            await reconnect();
          }
        }
        runId = sent?.runId;
        let askAt = runId ? Date.now() + askMs : 0; // 0: our run has shown itself, or we asked
        for (;;) {
          checkTime();
          const next = queue.shift();
          if (!next) {
            // The run's lifecycle ended but no final chat event came: finish with the terminal reply instead of hanging until the time limit.
            if (endedAt && Date.now() - endedAt > graceMs) {
              if (open && terminal && terminal !== streamed && terminal.length >= streamed.length) yield { type: 'TEXT_MESSAGE_SNAPSHOT', messageId: mid(), text: terminal };
              else if (!open && terminal && terminal !== last && unseen(terminal)) yield* begin(unseen(terminal));
              yield* close(); yield* sessionFill(); return;
            }
            if (dropped) {
              yield { type: 'ACTIVITY', activity: 'Connection to OpenClaw lost, reconnecting…' };
              await reconnect();
              yield { type: 'ACTIVITY', activity: 'Reconnected to OpenClaw' };
              if (yield* catchUp()) { yield* sessionFill(); return; }
              continue;
            }
            if (askAt && Date.now() >= askAt) {
              askAt = 0;
              try { waiting = waitsBehind(await client.request('chat.history', { sessionKey, limit: 1, ...agentId }, input.signal, 3000), runId!); } catch (e) { if (input.signal.aborted) throw new Error('cancelled'); }
              if (waiting && !queue.length) yield { type: 'ACTIVITY', activity: 'OpenClaw is still busy with an earlier run in this chat; your message waits for it' };
              continue;
            }
            // Heartbeat: a socket that has been silent for a while is asked something cheap. No answer means it is dead without having
            // closed (a proxy dropped it): give it up, which reconnects above. The traffic also keeps an idle-timeout proxy from closing it.
            if (beatMs > 0 && Date.now() - Math.max(client.lastFrameAt, lastBeat) > beatMs) {
              lastBeat = Date.now();
              try { await client.request('sessions.resolve', { key: sessionKey, allowMissing: true, ...agentId }, input.signal, beatTimeoutMs); }
              catch (e) { if (input.signal.aborted) throw new Error('cancelled'); if (e instanceof GatewayError && RETRY.has(e.code)) client.reset(); }
              continue;
            }
            await new Promise<void>((r) => { wake = r; setTimeout(r, 250); }); continue;
          }
          const { event, payload: p } = next;
          // An earlier run in the same chat may still be sending: its events that came in before we knew our run's id are not ours, and an
          // event without a run id says nothing about our run, so it does not hold off the silence limit (card 39).
          if (runId && p?.runId && p.runId !== runId) continue;
          if (!runId || p?.runId) { heard = Date.now(); askAt = 0; waiting = false; }
          if (event === 'agent') {
            if (p?.stream === 'lifecycle' && p.data?.phase === 'end') { endedAt = Date.now(); if (typeof p.data.terminalReply?.text === 'string') terminal = p.data.terminalReply.text; }
            const ctx = sessionContext(p), key = ctx ? JSON.stringify(ctx) : ''; // a changed snapshot only: it rides on many events
            if (ctx && key !== ctxSeen) { ctxSeen = key; yield { type: 'CUSTOM', name: 'usage', value: ctx }; }
            for (const ev of mapAgentEvent(p)) { yield ev; const w = spawns.see(ev); if (w) yield w; }
            continue;
          }
          if (event !== 'chat') continue;
          if (p.state === 'delta') {
            const add = typeof p.deltaText === 'string' ? p.deltaText : '';
            if (p.replace) { yield* close(); if (add) yield* begin(add); continue; }
            if (!open) { const text = messageText(p.message) || add; if (text) yield* begin(text); continue; }
            if (!add) continue;
            streamed += add; yield { type: 'TEXT_MESSAGE_CONTENT', messageId: mid(), delta: add };
          } else if (p.state === 'final') {
            const full = messageText(p.message);
            if (open && full && full !== streamed && full.length >= streamed.length) yield { type: 'TEXT_MESSAGE_SNAPSHOT', messageId: mid(), text: full }; // the authoritative final text
            else if (!open && full && full !== last && unseen(full)) yield* begin(unseen(full)); // no deltas at all, or text not shown yet
            yield* close(); yield* sessionFill();
            return;
          } else if (p.state === 'aborted') throw new Error('cancelled');
          else if (p.state === 'error') throw new Error(client.clean(String(p.errorMessage ?? p.error ?? 'the OpenClaw gateway reported an error')));
        }
      } finally { off(); offDrop(); }
    },
    close() { for (const ac of pendingAbort.values()) ac.abort(); pendingAbort.clear(); client.close(); },
    async stop(threadId: string) {
      const sessionKey = keyOf(threadId);
      pendingAbort.get(sessionKey)?.abort(); pendingAbort.delete(sessionKey);
      try { await sendAbort(sessionKey); } catch (e) {
        if (!gatewayDown(e)) throw e;
        // The gateway is down: the run keeps going inside OpenClaw. Send the abort once it is back, for as long as a run may stay silent.
        const ac = new AbortController(); pendingAbort.set(sessionKey, ac);
        void (async () => {
          const until = Date.now() + maxMs;
          for (let i = 0; !ac.signal.aborted && Date.now() < until; i++) {
            try { await pause(Math.min(reconnectMaxMs, 500 * 2 ** i), ac.signal); await sendAbort(sessionKey, ac.signal); break; }
            catch (err) { if (ac.signal.aborted || !gatewayDown(err)) break; }
          }
          if (pendingAbort.get(sessionKey) === ac) pendingAbort.delete(sessionKey);
        })();
      }
    },
    // A sub-agent's own session (card 35): the key comes from the sessions_spawn receipt the hub stored; the hub checks that the key is in
    // this thread's stored tool results before asking. chat.history only reads: nothing is sent to the child.
    async subagentTranscript(threadId: string, childKey: string, signal?: AbortSignal): Promise<SubAgentTranscript> {
      if (childKey === keyOf(threadId)) return { exists: false, events: [] }; // the chat's own session is not a sub-agent
      const scope = childKey.startsWith('agent:') ? {} : agentId; // a canonical key already names its agent
      try {
        let rows: unknown[] = []; let cursor: string | undefined; let running: boolean | undefined;
        for (let page = 0; page < 5; page++) {
          const h = await client.request('chat.history', { sessionKey: childKey, ...scope, ...(cursor ? { cursor } : {}) }, signal);
          if (h?.kind === 'reset') return { exists: false, events: [] };
          if (page === 0 && h && typeof h === 'object' && 'inFlightRun' in h) running = !!h.inFlightRun;
          rows = [...(Array.isArray(h?.messages) ? h.messages : []), ...rows];
          cursor = typeof h?.olderCursor === 'string' ? h.olderCursor : undefined;
          if (!cursor) break;
        }
        return { exists: true, ...(running !== undefined ? { running } : {}), events: rowsToEvents(rows, `sub-${childKey}`) };
      } catch (e) {
        if (e instanceof GatewayError && (e.code === 'FORBIDDEN' || e.code === 'MISSING_SCOPE')) return { exists: true, events: [], unavailable: e.message };
        if (e instanceof GatewayError && /not.?found|unknown session|no such session/i.test(`${e.code} ${e.message}`)) return { exists: false, events: [] };
        throw e;
      }
    },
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
