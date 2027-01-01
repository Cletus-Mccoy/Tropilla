// SPDX-License-Identifier: Apache-2.0
import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { Socket } from 'node:net';
import { verifyDevice } from '../src/connectors/openclaw-device.ts';

/** A tiny RFC 6455 server (text frames, no fragmentation) and an OpenClaw-style gateway on top of it, for tests. */
function accept(key: string) { return createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64'); }
function frame(text: string): Buffer {
  const p = Buffer.from(text); const h = p.length < 126 ? Buffer.from([0x81, p.length]) : p.length < 65536 ? Buffer.from([0x81, 126, p.length >> 8, p.length & 255]) : (() => { const b = Buffer.alloc(10); b[0] = 0x81; b[1] = 127; b.writeBigUInt64BE(BigInt(p.length), 2); return b; })();
  return Buffer.concat([h, p]);
}
function* parse(buf: { b: Buffer }): Generator<{ op: number; text: string }> {
  for (;;) {
    const b = buf.b; if (b.length < 2) return;
    let len = b[1]! & 127, off = 2; if (len === 126) { if (b.length < 4) return; len = b.readUInt16BE(2); off = 4; } else if (len === 127) { if (b.length < 10) return; len = Number(b.readBigUInt64BE(2)); off = 10; }
    const masked = (b[1]! & 128) !== 0; if (b.length < off + (masked ? 4 : 0) + len) return;
    const mask = masked ? b.subarray(off, off + 4) : undefined; off += masked ? 4 : 0;
    const data = Buffer.from(b.subarray(off, off + len)); if (mask) for (let i = 0; i < data.length; i++) data[i]! ^= mask[i % 4]!;
    buf.b = b.subarray(off + len); yield { op: b[0]! & 15, text: data.toString() };
  }
}

export type Row = { role: string; content: unknown; timestamp?: unknown; __openclaw?: { kind?: string; id?: string } };
export type GatewayOpts = { /** Real device auth: a connect without a device is accepted with NO scopes; a device must be signed correctly and approved (its id in `approved`) to get them. */ pairing?: { approved: Set<string> }; clientIds?: string[]; clientModes?: string[]; token?: string; requirePairing?: boolean; scopes?: string[]; pageSize?: number; tools?: boolean; /** Events carry this before the session key, like the real gateway (`agent:main:` + key). */ canonicalPrefix?: string; /** Chat.send answers with these recorded frames (runId and sessionKey substituted) instead of the canned answer. */ replay?: { event: string; payload: any }[]; /** Events to skip when replaying (by index), for the lost-final case. */ replayStopBefore?: (row: { event: string; payload: any }) => boolean; /** Answers sessions.describe (the session row); without it the method is unknown, like an older gateway. */ describe?: (key: string) => object };

export async function fakeGateway(o: GatewayOpts = {}) {
  const sessions = new Map<string, Row[]>(); const seen: { method: string; params: any }[] = []; const connects: any[] = []; const sockets = new Set<Socket>();
  let aborted: string[] = []; let hold = false; let release: ((mode?: 'events' | 'silent') => void) | undefined;
  let heldRun: { ek: string; runId: string } | undefined; let starting = 0; const frozen = new Set<Socket>(); const inflight = new Map<string, string>(); let latest: ((event: string, payload: object) => void) | undefined;
  let earlier: string | undefined; let current = false; // `earlier`: a run started outside Tropilla; `current`: leave inFlightRun out, as 2026.12 does
  const running = (key: string) => {
    const own = inflight.get(key), run = earlier ?? own;
    return {
      ...(run ? { inFlightRun: { runId: run, text: '' } } : current ? {} : { inFlightRun: null }),
      sessionInfo: current ? { hasActiveRun: !!run } : {},
      ...(earlier && own ? { pendingInputs: { items: [{ id: 'i1', runId: own, state: 'queued', queued: true, acceptedAt: 1_800_000_010, message: {} }], total: 1 } } : {}),
    };
  };
  const server: Server = createServer();
  server.on('upgrade', (req, socket: Socket) => {
    sockets.add(socket); socket.on('close', () => sockets.delete(socket));
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept(String(req.headers['sec-websocket-key']))}\r\n\r\n`);
    const send = (x: object) => { if (!socket.destroyed && !frozen.has(socket)) socket.write(frame(JSON.stringify(x))); };
    const event = (event: string, payload: object) => send({ type: 'event', event, payload }); latest = event;
    send({ type: 'event', event: 'connect.challenge', payload: { nonce: 'n-1', ts: 1_800_000_000_000 } });
    const buf = { b: Buffer.alloc(0) }; let granted: string[] = o.scopes ?? ['operator.read', 'operator.write'];
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    async function handle(f: any) {
      const res = (payload: unknown) => send({ type: 'res', id: f.id, ok: true, payload });
      const err = (code: string, message: string, details?: object) => send({ type: 'res', id: f.id, ok: false, error: { code, message, ...(details ? { details } : {}) } });
      if (f.method === 'connect') {
        connects.push(f.params);
        if (o.clientIds && (!o.clientIds.includes(f.params.client?.id) || !o.clientModes?.includes(f.params.client?.mode))) { err('INVALID_REQUEST', 'invalid connect params: at /client/id: must be equal to one of the allowed values; at /client/mode: must be equal to one of the allowed values'); return socket.end(); }
        if (o.pairing) {
          const d = f.params.device;
          if (!d) granted = []; // a shared token alone: accepted, no scopes
          else {
            if (!verifyDevice(d, f.params)) return err('INVALID_REQUEST', 'device signature invalid');
            if (!o.pairing.approved.has(d.id)) return err('PAIRING_REQUIRED', 'pairing required', { requestId: 'req-' + d.id.slice(0, 6), recommendedNextStep: 'approve it on the gateway' });
            granted = f.params.scopes;
          }
          return res({ type: 'hello-ok', protocol: 4, auth: { role: 'operator', scopes: granted }, policy: { maxPayload: 1 << 20 } });
        }
        if (o.requirePairing) return err('PAIRING_REQUIRED', 'pairing required', { requestId: 'req-42', recommendedNextStep: 'approve it on the gateway' });
        if (starting > 0) { starting--; err('UNAVAILABLE', 'gateway starting; retry shortly'); return socket.end(); } // as a live gateway answers while it restarts
        if (o.token && f.params.auth?.token !== o.token) return err('UNAUTHORIZED', 'bad token');
        return res({ type: 'hello-ok', protocol: 4, auth: { role: 'operator', scopes: o.scopes ?? ['operator.read', 'operator.write'] }, policy: { maxPayload: 1 << 20 } });
      }
      seen.push({ method: f.method, params: f.params });
      const key = f.params?.sessionKey ?? f.params?.key;
      const need = (scope: string) => (!granted.includes(scope) ? (err('FORBIDDEN', `missing scope: ${scope}`, { requiredScopes: [scope] }), false) : true);
      switch (f.method) {
        case 'sessions.resolve': return res(sessions.has(key) ? { ok: true, key } : { ok: false });
        case 'sessions.create': sessions.set(key, []); return res({ key });
        case 'sessions.describe': return o.describe ? res(o.describe(key)) : err('METHOD_NOT_FOUND', f.method);
        case 'sessions.messages.subscribe': return res({ subscribed: true, key: (o.canonicalPrefix ?? '') + key });
        case 'chat.history': {
          if (!need('operator.read')) return;
          const rows = sessions.get(key) ?? []; const size = o.pageSize ?? 1000;
          const end = f.params.cursor ? Number(f.params.cursor) : rows.length, start = Math.max(0, end - size);
          return res({ kind: 'page', messages: rows.slice(start, end), ...(start > 0 ? { olderCursor: String(start) } : {}), ...running(key) });
        }
        case 'chat.abort': aborted.push(key); release?.(); return res({ runIds: [] });
        case 'chat.send': {
          if (!need('operator.write')) return;
          const rows = sessions.get(key) ?? []; sessions.set(key, rows);
          const runId = `run-${seen.length}`;
          if (earlier) event('chat', { sessionKey: (o.canonicalPrefix ?? '') + key, runId: earlier, state: 'delta', deltaText: 'text of the earlier run' }); // it is still streaming
          res({ runId, status: 'started' });
          rows.push({ role: 'user', content: f.params.message, timestamp: 1_800_000_010 });
          const ek = (o.canonicalPrefix ?? '') + key; const answer = `Gateway says: ${f.params.message}`;
          if (o.replay) {
            await sleep(10);
            for (const r of o.replay) { if (o.replayStopBefore?.(r)) return; event(r.event, { ...r.payload, sessionKey: ek, runId }); await sleep(1); }
            return;
          }
          if (hold) {
            inflight.set(key, runId); heldRun = { ek, runId };
            const mode = await new Promise<'events' | 'silent' | undefined>((r) => { release = r; }); inflight.delete(key);
            if (aborted.includes(key)) return event('chat', { sessionKey: key, runId, state: 'aborted' });
            if (mode === 'silent') { rows.push({ role: 'assistant', content: [{ type: 'text', text: answer }], timestamp: 1_800_000_012 }); return; } // finished while nobody was connected
            if (mode === 'events') { // the run carries on for whichever connection is open now
              const ev = latest!;
              ev('chat', { sessionKey: ek, runId, state: 'delta', message: { role: 'assistant', content: [{ type: 'text', text: answer.slice(0, 8) }] } });
              rows.push({ role: 'assistant', content: [{ type: 'text', text: answer }], timestamp: 1_800_000_012 });
              return ev('chat', { sessionKey: ek, runId, state: 'final', message: { role: 'assistant', content: [{ type: 'text', text: answer }] } });
            }
          }
          if (o.tools !== false) {
            event('agent', { sessionKey: ek, runId, seq: 1, stream: 'tool', data: { phase: 'start', toolCallId: 't1', name: 'exec', args: { cmd: 'date' } } });
            event('agent', { sessionKey: ek, runId, seq: 2, stream: 'tool', data: { phase: 'result', toolCallId: 't1', name: 'exec', result: 'Tue Nov 10' } });
            event('agent', { sessionKey: ek, runId, seq: 3, stream: 'usage', data: { usage: { inputTokens: 12, outputTokens: 9 } } });
          }
          await sleep(10);
          event('chat', { sessionKey: ek, runId, state: 'delta', message: { role: 'assistant', content: [{ type: 'text', text: answer.slice(0, 8) }] } });
          event('chat', { sessionKey: ek, runId, state: 'delta', deltaText: answer.slice(8) });
          rows.push({ role: 'assistant', content: [{ type: 'text', text: answer }], timestamp: 1_800_000_012 });
          return event('chat', { sessionKey: ek, runId, state: 'final', message: { role: 'assistant', content: [{ type: 'text', text: answer }] } });
        }
        default: return err('METHOD_NOT_FOUND', f.method);
      }
    }
    socket.on('data', (d) => { if (frozen.has(socket)) return; buf.b = Buffer.concat([buf.b, d]); for (const m of parse(buf)) { if (m.op === 8) { socket.end(); return; } if (m.op === 1) void handle(JSON.parse(m.text)); } });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    sessions, seen, connects, url: `ws://127.0.0.1:${(server.address() as { port: number }).port}`,
    /** Another run is going in the chat, started outside Tropilla: a held message waits behind it. */
    earlierRun: (id: string | undefined) => { earlier = id; },
    /** Answer chat.history as a 2026.12 gateway does: no `inFlightRun` when nothing runs, and `sessionInfo.hasActiveRun`. */
    likeCurrent: () => { current = true; },
    /** An event of the session that names no run. */
    noise: () => { if (heldRun) latest!('agent', { sessionKey: heldRun.ek, stream: 'lifecycle', data: { phase: 'start' } }); },
    holdNextRun: () => { hold = true; }, aborted: () => aborted,
    /** The held run shows a sign of life (a tool step) on the connection open now, as a long run that keeps working does. */
    pulse: () => { if (heldRun) latest!('agent', { sessionKey: heldRun.ek, runId: heldRun.runId, stream: 'tool', data: { phase: 'start', toolCallId: `p${Date.now()}`, name: 'exec', args: {} } }); },
    /** Finish the held run: on the connection open now (`events`), or with no events at all, only in the history (`silent`). */
    finishHeld: (mode: 'events' | 'silent' = 'events') => { hold = false; release?.(mode); },
    /** Close every connection, as a proxy that drops them does. */
    dropConnections: () => { for (const s of sockets) s.destroy(); },
    /** Stop answering on the open connections without closing them (a dead socket behind a proxy); new connections still work. */
    freeze: () => { for (const s of sockets) frozen.add(s); },
    /** A gateway restart: every connection drops and the next `n` handshakes are refused with "gateway starting; retry shortly". */
    restart: (n: number) => { starting = n; for (const s of sockets) s.destroy(); },
    close: () => { for (const s of sockets) s.destroy(); server.close(); },
  };
}
