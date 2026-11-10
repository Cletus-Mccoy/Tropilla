// SPDX-License-Identifier: Apache-2.0
/**
 * Live check of the Hermes sessions API that docs/SYNC.md lists as unknown. Read-mostly, and every step reports on its own: a timeout or
 * an error in one step is printed and the next step still runs. It prints status codes and the SHAPE of each body (field names and
 * types, never message text, never the key).
 *
 *   HERMES_API_KEY=... node tools/capture-hermes.ts http://host:8642
 *
 * What it does, in order:
 *  1. GET /v1/capabilities.
 *  2. POST /api/sessions: an EMPTY throwaway session, created without asking the model for anything (so it cannot time out on a slow
 *     model). Its shape is printed, then GET .../messages on it (an empty transcript), which settles what the message list looks like.
 *  3. A model turn into a second throwaway session (chat completions with an explicit X-Hermes-Session-Id), allowed 180 s. If the model is
 *     slow this step reports a timeout and the rest still runs; if it works, GET .../messages shows the real message rows.
 *  4. GET /api/sessions (shape only) and GET messages of up to two sessions that belong to ANOTHER surface (read-only), to see whether
 *     the sessions API answers 409 permission_denied. It never writes to a real session: a POST to a foreign session is not tested (the
 *     docs say it returns 409 permission_denied).
 *  5. DELETE of both throwaway sessions, then GET messages again (expected 404).
 */
const base = (process.argv[2] ?? '').replace(/\/$/, '').replace(/\/v1$/, '');
const key = process.env.HERMES_API_KEY;
if (!base || !key) { console.error('usage: HERMES_API_KEY=... node tools/capture-hermes.ts http://host:8642'); process.exit(2); }
const stamp = Date.now().toString(36);
const empty = `tropilla-capture-empty-${stamp}`, turn = `tropilla-capture-turn-${stamp}`;
const SHORT = 20_000, LONG = 180_000;

const call = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}, ms = SHORT) =>
  fetch(base + path, { method, headers: { authorization: `Bearer ${key}`, ...(body ? { 'content-type': 'application/json' } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(ms) });
const shape = (v: unknown, depth = 0): unknown => {
  if (Array.isArray(v)) return v.length ? [`${v.length} x`, shape(v[0], depth + 1)] : [];
  if (v && typeof v === 'object') return depth > 3 ? '{…}' : Object.fromEntries(Object.entries(v).map(([k, x]) => [k, shape(x, depth + 1)]));
  return v === null ? 'null' : typeof v === 'string' ? `string(${v.length})` : typeof v;
};
const why = (e: unknown) => (e instanceof Error ? (e.name === 'TimeoutError' ? 'TIMED OUT' : `${e.name}: ${e.message.slice(0, 120)}`) : String(e));

/** One step: always prints, never throws. Returns the parsed JSON body when there is one. */
async function step(label: string, fn: () => Promise<Response>): Promise<unknown> {
  const t0 = Date.now();
  try {
    const r = await fn(); const text = await r.text(); let body: unknown; let shown: unknown = text.slice(0, 80);
    try { body = JSON.parse(text); shown = shape(body); } catch { /* not JSON */ }
    console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${label}: ${r.status}`, JSON.stringify(shown));
    return body;
  } catch (e) { console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${label}: ${why(e)}`); return undefined; }
}
const rowsOf = (j: unknown): { id?: string; source?: string }[] => {
  const o = j as { sessions?: unknown; data?: unknown; items?: unknown } | unknown[] | undefined;
  const list = Array.isArray(o) ? o : o?.sessions ?? o?.data ?? o?.items;
  return Array.isArray(list) ? list : [];
};
const roles = (j: unknown) => { const o = j as { messages?: unknown; data?: unknown; items?: unknown } | unknown[] | undefined; const l = Array.isArray(o) ? o : o?.messages ?? o?.data ?? o?.items; return Array.isArray(l) ? `${l.length} messages, roles: ${l.map((m: { role?: string }) => m.role).join(',')}; keys of the first: ${Object.keys(l[0] ?? {}).join(',')}` : '(no list found)'; };

process.on('unhandledRejection', (e) => console.log('unhandled rejection (reported, continuing):', why(e)));

console.log(`throwaway sessions: ${empty}, ${turn}`);
await step('1. GET /v1/capabilities', () => call('GET', '/v1/capabilities'));

console.log('--- 2. an empty throwaway session (no model involved)');
await step('POST /api/sessions {id}', () => call('POST', '/api/sessions', { id: empty, session_id: empty }));
const m0 = await step(`GET /api/sessions/${empty}/messages`, () => call('GET', `/api/sessions/${empty}/messages`));
if (m0 !== undefined) console.log('   ', roles(m0));
await step('(if the id above was not accepted) GET /api/sessions?limit=2', () => call('GET', '/api/sessions?limit=2'));

console.log(`--- 3. a model turn into ${turn} (allowed ${LONG / 1000} s)`);
await step('POST /v1/chat/completions (X-Hermes-Session-Id)', () => call('POST', '/v1/chat/completions', { model: 'hermes-agent', stream: false, max_tokens: 64, messages: [{ role: 'user', content: 'Reply with the single word: ok' }] }, { 'X-Hermes-Session-Id': turn }, LONG));
const m1 = await step(`GET /api/sessions/${turn}/messages`, () => call('GET', `/api/sessions/${turn}/messages`));
if (m1 !== undefined) console.log('   ', roles(m1));

console.log('--- 4. sessions of other surfaces (read-only)');
const list = await step('GET /api/sessions?limit=100', () => call('GET', '/api/sessions?limit=100'));
const rows = rowsOf(list);
console.log(`    ${rows.length} sessions listed; sources: ${[...new Set(rows.map((r) => r.source ?? '(none)'))].join(', ') || '(none)'}`);
// One session of EACH other source (tui, a2a, cli, ...): GET messages only. This is the live answer to "does the sessions API answer 409
// for a session owned by another surface?". A POST is never made against a real session.
const bySource = new Map<string, { id?: string; source?: string }>();
for (const r of rows) if (r.id && r.source && r.source !== 'api_server' && r.source !== 'api' && !String(r.id).startsWith('tropilla-capture-') && !bySource.has(r.source)) bySource.set(r.source, r);
for (const [source, f] of bySource) {
  const body = await step(`GET messages of one "${source}" session`, () => call('GET', `/api/sessions/${encodeURIComponent(f.id!)}/messages`));
  if (body !== undefined) console.log('   ', roles(body));
}
if (!bySource.size) console.log('    no session from another surface in the first 100 to read: the 409 question stays open. A POST to a foreign session is never tried here; the docs say it answers 409 permission_denied.');
else console.log('    (a POST to a foreign session is documented, not probed: the docs say 409 permission_denied)');

console.log('--- 5. cleanup');
for (const id of [empty, turn]) {
  await step(`DELETE /api/sessions/${id}`, () => call('DELETE', `/api/sessions/${id}`));
  await step(`   afterwards GET messages of ${id}`, () => call('GET', `/api/sessions/${id}/messages`));
}
