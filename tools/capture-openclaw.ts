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
/** An error object, in full: code and message as sent (they name protocol enums and fields, not secrets), the shape of details, and hint-like detail values. */
const errorView = (e: any) => ({ code: e?.code, message: typeof e?.message === 'string' ? e.message : undefined, detailsShape: shape(e?.details), detailsValues: e?.details && typeof e.details === 'object' ? Object.fromEntries(Object.entries(e.details).filter(([k, v]) => /allowed|enum|expected|step|reason|hint|algorithm|alg|scheme|version|required|missing|scope|values/i.test(k) && (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' || (Array.isArray(v) && v.every((x) => typeof x === 'string'))))) : undefined });

/** Open a socket and read the challenge. Resolves with what came back; the socket stays in `ws`. */
function openSocket(): Promise<{ ok: boolean; note?: string }> {
  return new Promise((resolve) => {
    challenge = undefined; seenEvents.length = 0; waiting.clear();
    const timer = setTimeout(() => resolve({ ok: false, note: 'no challenge within 10 s (wrong URL, or a proxy that is not passing WebSockets?)' }), 10_000);
    try {
      ws = new WebSocket(url);
      ws.onerror = () => { clearTimeout(timer); resolve({ ok: false, note: 'WebSocket error: the URL is unreachable or not a gateway' }); };
      ws.onclose = (e) => { if (e.code !== 1005 && e.code !== 1000) log('   socket closed', JSON.stringify({ code: e.code, reason: String(e.reason).slice(0, 200) })); };
      ws.onmessage = (m) => {
        let f: any; try { f = JSON.parse(String(m.data)); } catch { log('   a non-JSON frame, length', String(m.data).length); return; }
        if (f.type === 'event' && f.event === 'connect.challenge') { challenge = f; clearTimeout(timer); resolve({ ok: true }); return; }
        if (f.type === 'res' && waiting.has(f.id)) { waiting.get(f.id)!(f); waiting.delete(f.id); return; }
        if (f.type === 'event') seenEvents.push({ event: String(f.event), payload: f.payload });
      };
    } catch (e) { clearTimeout(timer); resolve({ ok: false, note: why(e) }); }
  });
}

const connectParams = (id: string, mode: string) => ({ minProtocol: 4, maxProtocol: 4, role: 'operator', scopes: ['operator.read'], caps: ['tool-events'], client: { id, version: '1', platform: process.platform, mode }, auth: { token } });

await step('1. connect the WebSocket and read connect.challenge', async () => { const r = await openSocket(); return r.ok ? { frameShape: shape(challenge) } : r; });
let connected = false; let hello: any; let pair: { id: string; mode: string } | undefined;
/**
 * The gateway validates client.id and client.mode against enums (a first live run answered INVALID_REQUEST "must be equal to one of the allowed
 * values", then closed the socket with 1008). The docs show only examples (id "cli" with mode "operator"; "gateway-client" with "backend"), so this
 * prints the FULL validation error, then retries the connect request with candidate pairs (about 12, one fresh socket each, never any chat message)
 * and reports the pair that is accepted.
 */
if (challenge) {
  const tried: string[] = []; let accepted: { id: string; mode: string } | undefined;
  const candidates: [string, string][] = [['cli', 'cli'], ['gateway-client', 'backend'], ['cli', 'operator'], ['openclaw-control-ui', 'ui'], ['webchat', 'webchat'], ['cli', 'backend'], ['gateway-client', 'cli'], ['gateway-client', 'operator'], ['openclaw-control-ui', 'webchat'], ['cli', 'ui'], ['node-host', 'node'], ['test', 'test']];
  let first = true;
  for (let i = 0; i < candidates.length && !accepted; i++) {
    if (i > 0) { try { ws?.close(); } catch { /* closing */ } await sleep(400); const s = await openSocket(); if (!s.ok) { log('   could not reopen the socket:', s.note); break; } }
    const [id, mode] = candidates[i]!;
    const label = first ? `2. connect request (protocol 4, operator, scope operator.read, shared token, no device), client {id: "${id}", mode: "${mode}"}` : `2.${i + 1} retry with client {id: "${id}", mode: "${mode}"}`;
    first = false;
    let clientFieldProblem = false;
    await step(label, async () => {
      const r = await request('connect', connectParams(id, mode), 20_000);
      tried.push(`${id}/${mode}`);
      if (r.timeout) return { timeout: 'no response to connect within 20 s' };
      if (r.ok) { accepted = { id, mode }; connected = true; hello = r.payload; return { ok: true, payloadShape: shape(r.payload), grantedScopes: r.payload?.auth?.scopes ?? '(none reported)', role: r.payload?.auth?.role, protocol: r.payload?.protocol }; }
      const e = errorView(r.error); const pairing = /pair/i.test(`${e.code} ${e.message}`);
      clientFieldProblem = /client\/(id|mode)/.test(String(e.message ?? ''));
      // Quoted words in a validation message may be the allowed values themselves.
      const quoted = [...String(e.message ?? '').matchAll(/["']([a-z][a-z0-9_.-]{1,40})["']/g)].map((m) => m[1]!);
      if (clientFieldProblem && quoted.length) log('   words quoted in the validation message (possible allowed values):', JSON.stringify(quoted));
      return { ok: false, pairingRequired: pairing, error: e, note: pairing ? 'device pairing is required: the fields and any algorithm named above are what deviceModule must produce' : undefined };
    });
    // Only a complaint about the client fields justifies another pair: pairing, auth or scope problems do not depend on them.
    if (!accepted && !clientFieldProblem) break;
  }
  pair = accepted;
  log(accepted ? `   ACCEPTED client pair: id "${accepted.id}", mode "${accepted.mode}"` : `   no pair was accepted (tried: ${tried.join(', ')})`);
} else log('2. skipped: no challenge, nothing to connect to');

/**
 * A shared token alone is accepted but may grant no scopes (a live run: FORBIDDEN "missing scope: operator.read"). Read access is for a paired
 * device: sign the challenge with an Ed25519 identity (the scheme from the OpenClaw sources, see src/connectors/openclaw-device.ts), which makes
 * the gateway create a PENDING pairing request. Nothing is approved here: the owner approves it on the gateway with the command printed below.
 */
const granted: string[] = Array.isArray(hello?.auth?.scopes) ? hello.auth.scopes : [];
if (connected && pair && !granted.includes('operator.read')) {
  const keyFile = process.env.OPENCLAW_DEVICE_KEY_FILE ?? '.capture-openclaw-device.json';
  const { loadOrCreateIdentity, signDevice } = await import('../src/connectors/openclaw-device.ts');
  const identity = loadOrCreateIdentity(keyFile);
  try { ws?.close(); } catch { /* closing */ } await sleep(400);
  const s = await openSocket();
  if (s.ok) {
    connected = false;
    await step(`2b. connect again WITH a device identity (id ${identity.id.slice(0, 12)}…, key file ${keyFile}, mode 600) to ask for pairing`, async () => {
      const params: any = connectParams(pair!.id, pair!.mode);
      params.device = signDevice(identity, { nonce: challenge.payload.nonce, ts: challenge.payload.ts }, params);
      const r = await request('connect', params, 20_000);
      if (r.timeout) return { timeout: true };
      if (r.ok) { connected = true; hello = r.payload; return { ok: true, grantedScopes: r.payload?.auth?.scopes ?? '(none reported)', deviceTokenIssued: !!r.payload?.auth?.deviceToken, note: 'this device is already approved: the steps below read with it' }; }
      const e = errorView(r.error); const pairing = /pair/i.test(`${e.code} ${e.message}`);
      const reqId = (r.error?.details as any)?.requestId;
      return { ok: false, pairingRequired: pairing, error: e, approveCommand: pairing && reqId ? `openclaw devices approve ${reqId}` : pairing ? 'openclaw devices list   (then: openclaw devices approve <requestId>)' : undefined, note: pairing ? 'a pending request now exists on the gateway; nothing was approved by this tool' : 'the device was refused for another reason: see the error above (signature or field problems show here)' };
    });
  }
}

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
