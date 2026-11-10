// SPDX-License-Identifier: Apache-2.0
/**
 * Live check of the Hermes sessions API that docs/SYNC.md lists as unknown. Read-mostly: it creates ONE throwaway session through chat
 * completions (an explicit X-Hermes-Session-Id), reads it back, probes a session from another surface (409?), and deletes the throwaway.
 * It prints status codes and the SHAPE of each body (field names and types, never message text, never the key).
 *
 *   HERMES_API_KEY=... node tools/capture-hermes.ts http://host:8642
 */
const base = (process.argv[2] ?? '').replace(/\/$/, '').replace(/\/v1$/, '');
const key = process.env.HERMES_API_KEY;
if (!base || !key) { console.error('usage: HERMES_API_KEY=... node tools/capture-hermes.ts http://host:8642'); process.exit(2); }
const id = `tropilla-capture-${Date.now().toString(36)}`;
const call = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
  fetch(base + path, { method, headers: { authorization: `Bearer ${key}`, ...(body ? { 'content-type': 'application/json' } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(60_000) });
const shape = (v: unknown, depth = 0): unknown => {
  if (Array.isArray(v)) return v.length ? [`${v.length} x`, shape(v[0], depth + 1)] : [];
  if (v && typeof v === 'object') return depth > 3 ? '{…}' : Object.fromEntries(Object.entries(v).map(([k, x]) => [k, shape(x, depth + 1)]));
  return v === null ? 'null' : typeof v === 'string' ? `string(${v.length})` : typeof v;
};
const show = async (label: string, r: Response) => { const t = await r.text(); let b: unknown = t.slice(0, 80); try { b = shape(JSON.parse(t)); } catch { /* not JSON */ } console.log(`${label}: ${r.status}`, JSON.stringify(b)); return t; };

try {
  console.log('throwaway session id:', id);
  await show('GET /v1/capabilities', await call('GET', '/v1/capabilities'));
  await show('POST /v1/chat/completions (session header)', await call('POST', '/v1/chat/completions', { model: 'hermes-agent', stream: false, messages: [{ role: 'user', content: 'Reply with the single word: ok' }] }, { 'X-Hermes-Session-Id': id }));
  const msgs = await call('GET', `/api/sessions/${id}/messages`); const t = await show(`GET /api/sessions/${id}/messages`, msgs);
  try { const j = JSON.parse(t); const list = Array.isArray(j) ? j : j.messages ?? j.data ?? j.items ?? []; console.log('roles:', list.map((m: { role?: string }) => m.role).join(','), '| message keys:', Object.keys(list[0] ?? {}).join(',')); } catch { /* shown above */ }
  await show('GET /api/sessions?limit=3', await call('GET', '/api/sessions?limit=3'));
  await show('GET /api/sessions?limit=3&source=cli (another surface)', await call('GET', '/api/sessions?limit=3&source=cli'));
  const other = await (await call('GET', '/api/sessions?limit=20')).json().catch(() => null) as { sessions?: { id?: string; source?: string }[]; data?: { id?: string; source?: string }[] } | { id?: string; source?: string }[] | null;
  const rows = Array.isArray(other) ? other : other?.sessions ?? other?.data ?? [];
  const foreign = rows.find((s) => s.source && s.source !== 'api' && s.id);
  if (foreign?.id) await show(`GET messages of a session from source "${foreign.source}"`, await call('GET', `/api/sessions/${foreign.id}/messages`));
  else console.log('no session from another surface found to probe (the 409 question stays open)');
} finally {
  const del = await call('DELETE', `/api/sessions/${id}`).catch(() => undefined);
  console.log(`DELETE /api/sessions/${id} (the throwaway):`, del?.status ?? 'failed');
  if (del) console.log('afterwards GET messages:', (await call('GET', `/api/sessions/${id}/messages`).catch(() => undefined))?.status);
}
