// SPDX-License-Identifier: Apache-2.0
/**
 * Read-only live check of the OpenClaw Gateway WebSocket, for the unknowns listed in docs/SYNC.md. It NEVER sends a chat message and
 * NEVER creates a session. It prints frame types and field SHAPES (names and types), never message text, and never the token.
 *
 *   OPENCLAW_GATEWAY_TOKEN=... node tools/capture-openclaw.ts ws://host:port
 *
 * Steps (each has its own timeout and reports even on failure):
 *  1. connect and read the connect.challenge event (shape).
 *  2. the documented `connect` request (protocol 4, role operator, scopes operator.read only, the shared token, no device).
 *     If the gateway demands device pairing, the error is printed as it is (code, message, the field names and the text of the hint fields
 *     in `details`), so the device signing can be wired through `deviceModule`.
 *  3. sessions.list (shape), then chat.history of ONE existing session (shape of the response and of a message row, roles).
 *  4. does the gateway push `chat` events without a subscribe? Listen, then call sessions.messages.subscribe (if offered) and listen again.
 */
const url = process.argv[2] ?? '';
const token = process.env.OPENCLAW_GATEWAY_TOKEN;
if (!url || !token) { console.error('usage: OPENCLAW_GATEWAY_TOKEN=... node tools/capture-openclaw.ts ws://host:port'); process.exit(2); }

const shape = (v: unknown, depth = 0): unknown => {
  if (Array.isArray(v)) return v.length ? [`${v.length} x`, shape(v[0], depth + 1)] : [];
  if (v && typeof v === 'object') return depth > 3 ? '{…}' : Object.fromEntries(Object.entries(v).map(([k, x]) => [k, shape(x, depth + 1)]));
  return v === null ? 'null' : typeof v === 'string' ? `string(${v.length})` : typeof v;
};
const why = (e: unknown) => (e instanceof Error ? `${e.name}: ${e.message.slice(0, 160)}` : String(e));
const log = (label: string, ...rest: unknown[]) => console.log(label, ...rest);
process.on('unhandledRejection', (e) => log('unhandled rejection (reported, continuing):', why(e)));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const seenEvents: { event: string; payload: unknown }[] = [];
const waiting = new Map<string, (f: any) => void>(); let n = 0; let challenge: any;
let ws: WebSocket | undefined;

function request(method: string, params: Record<string, unknown>, ms = 15_000): Promise<any> {
  const id = method === 'connect' ? 'connect' : `r${++n}`;
  return new Promise((resolve) => {
    const timer = setTimeout(() => { waiting.delete(id); resolve({ timeout: true }); }, ms);
    waiting.set(id, (f) => { clearTimeout(timer); resolve(f); });
    try { ws!.send(JSON.stringify({ type: 'req', id, method, params })); } catch (e) { clearTimeout(timer); waiting.delete(id); resolve({ sendError: why(e) }); }
  });
}
async function step(label: string, fn: () => Promise<unknown>) {
  const t0 = Date.now();
  try { const out = await fn(); log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${label}`, out === undefined ? '' : JSON.stringify(out)); return out; }
  catch (e) { log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${label}: ${why(e)}`); return undefined; }
}
/** An error object: the code and message as sent (they are not secrets), the shape of details, and the text of hint-like detail fields. */
const errorView = (e: any) => ({ code: e?.code, message: typeof e?.message === 'string' ? e.message.slice(0, 300) : undefined, detailsShape: shape(e?.details), hints: Object.fromEntries(Object.entries(e?.details ?? {}).filter(([k, v]) => /step|reason|hint|algorithm|alg|scheme|version|required|missing|scope/i.test(k) && (typeof v === 'string' || Array.isArray(v) || typeof v === 'boolean')).map(([k, v]) => [k, v])) });

await step('1. connect the WebSocket and read connect.challenge', () => new Promise((resolve) => {
  const timer = setTimeout(() => resolve({ timeout: 'no challenge within 10 s (wrong URL, or a proxy that is not passing WebSockets?)' }), 10_000);
  try {
    ws = new WebSocket(url);
    ws.onerror = () => { clearTimeout(timer); resolve({ error: 'WebSocket error: the URL is unreachable or not a gateway' }); };
    ws.onclose = (e) => log('   socket closed', JSON.stringify({ code: e.code, reason: String(e.reason).slice(0, 120) }));
    ws.onmessage = (m) => {
      let f: any; try { f = JSON.parse(String(m.data)); } catch { log('   a non-JSON frame, length', String(m.data).length); return; }
      if (f.type === 'event' && f.event === 'connect.challenge') { challenge = f; clearTimeout(timer); resolve({ frameShape: shape(f) }); return; }
      if (f.type === 'res' && waiting.has(f.id)) { waiting.get(f.id)!(f); waiting.delete(f.id); return; }
      if (f.type === 'event') { seenEvents.push({ event: String(f.event), payload: f.payload }); }
    };
  } catch (e) { clearTimeout(timer); resolve({ error: why(e) }); }
}));

let connected = false;
if (challenge) {
  await step('2. connect request (protocol 4, operator, scope operator.read, shared token, no device)', async () => {
    const r = await request('connect', { minProtocol: 4, maxProtocol: 4, role: 'operator', scopes: ['operator.read'], caps: ['tool-events'], client: { id: 'tropilla-capture', version: '1', platform: process.platform, mode: 'operator' }, auth: { token } }, 20_000);
    if (r.timeout) return { timeout: 'no response to connect within 20 s' };
    if (r.ok) { connected = true; return { ok: true, payloadShape: shape(r.payload) }; }
    const e = errorView(r.error);
    const pairing = /pair/i.test(`${e.code} ${e.message}`);
    return { ok: false, pairingRequired: pairing, error: e, note: pairing ? 'device pairing is required: the fields and any algorithm named above are what deviceModule must produce' : undefined };
  });
} else log('2. skipped: no challenge, nothing to connect to');

if (connected) {
  await step('3. sessions.list (limit 5)', async () => {
    const r = await request('sessions.list', { limit: 5 });
    if (r.timeout) return { timeout: true };
    if (!r.ok) return { ok: false, error: errorView(r.error) };
    const rows = r.payload?.sessions ?? r.payload?.rows ?? r.payload?.items ?? (Array.isArray(r.payload) ? r.payload : []);
    (globalThis as any).__rows = rows;
    return { ok: true, payloadShape: shape(r.payload), rows: Array.isArray(rows) ? rows.length : 'not an array' };
  });
  const rows: any[] = (globalThis as any).__rows ?? [];
  const keyOf = (s: any) => s?.key ?? s?.sessionKey ?? s?.id;
  const first = rows.find((s) => keyOf(s) && !/hub-|tropilla/.test(String(keyOf(s)))) ?? rows[0];
  if (first && keyOf(first)) {
    await step('3b. chat.history of one existing session (read-only)', async () => {
      const r = await request('chat.history', { sessionKey: keyOf(first) });
      if (r.timeout) return { timeout: true };
      if (!r.ok) return { ok: false, error: errorView(r.error) };
      const msgs = Array.isArray(r.payload?.messages) ? r.payload.messages : [];
      return { ok: true, payloadShape: shape({ ...r.payload, messages: msgs.slice(0, 1) }), messages: msgs.length, roles: msgs.map((m: any) => m?.role).slice(0, 30).join(','), firstRowKeys: Object.keys(msgs[0] ?? {}), contentShape: shape(msgs[0]?.content), reset_rows: msgs.filter((m: any) => m?.__openclaw?.kind === 'reset').length };
    });
    await step('4a. events that arrive WITHOUT a subscribe (listening 8 s)', async () => { const from = seenEvents.length; await sleep(8000); const got = seenEvents.slice(from); return { events: got.length, names: [...new Set(got.map((e) => e.event))], shapes: got.slice(0, 3).map((e) => ({ event: e.event, payloadShape: shape(e.payload) })) }; });
    await step('4b. sessions.messages.subscribe for that session, then listening 8 s', async () => {
      const r = await request('sessions.messages.subscribe', { key: keyOf(first) });
      const ack = r.timeout ? { timeout: true } : r.ok ? { ok: true, payloadShape: shape(r.payload) } : { ok: false, error: errorView(r.error) };
      const from = seenEvents.length; await sleep(8000); const got = seenEvents.slice(from);
      return { ack, events: got.length, names: [...new Set(got.map((e) => e.event))], shapes: got.slice(0, 3).map((e) => ({ event: e.event, payloadShape: shape(e.payload) })) };
    });
  } else log('3b/4. skipped: no existing session to read');
}
log('done. Nothing was sent that changes anything: no chat message, no session created.');
try { ws?.close(); } catch { /* closing */ }
setTimeout(() => process.exit(0), 500);
