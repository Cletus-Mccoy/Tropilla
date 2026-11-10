// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { test } from 'node:test';
import type { HubConfig } from '../src/core/config.ts';
import { createHub } from '../src/server/index.ts';
import { Store } from '../src/server/store.ts';

const until = async (f: () => boolean | Promise<boolean>, ms = 5000) => { const t0 = Date.now(); while (!(await f())) { if (Date.now() - t0 > ms) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 15)); } };
async function agentServer(delay = 30, fail = false) {
  const server: Server = createServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    if (fail) { res.writeHead(500); return res.end('boom'); }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    await new Promise((r) => setTimeout(r, delay));
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'secret reply text' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`); res.end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`, close: () => { server.closeAllConnections(); server.close(); } };
}
async function hub(agents: HubConfig['agents']) {
  const cfg: HubConfig = { host: '127.0.0.1', port: 0, dataDir: ':memory:', allowedHosts: [], agents };
  const { server } = await createHub(cfg, { store: new Store(':memory:') });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const call = async (method: string, path: string, body?: unknown) => {
    const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, json: await r.json().catch(() => ({})) as any };
  };
  return { call, close: () => { server.closeAllConnections(); server.close(); } };
}

test('/api/overview: only the demo agent gives one idle card with no numbers', async () => {
  const h = await hub([{ id: 'demo', type: 'demo', options: {} }]);
  try {
    const r = await h.call('GET', '/api/overview');
    assert.equal(r.status, 200); assert.equal(r.json.length, 1);
    assert.equal(r.json[0].agentId, 'demo'); assert.equal(r.json[0].state, 'idle'); assert.equal(r.json[0].repliesToday, 0);
    assert.equal(r.json[0].lastThread, undefined);
  } finally { h.close(); }
});

test('/api/overview: a running agent comes first, then the last activity; a finished run counts today; no message text', async () => {
  const slow = await agentServer(600), quick = await agentServer(20);
  const h = await hub([
    { id: 'quick', type: 'openai-compat', options: { baseUrl: quick.baseUrl, model: 'm' } },
    { id: 'slow', type: 'openai-compat', options: { baseUrl: slow.baseUrl, model: 'm' } },
  ]);
  try {
    const q = await h.call('POST', '/api/runs', { agentId: 'quick', message: 'hi' });
    await until(async () => (await h.call('GET', `/api/threads/${q.json.threadId}/stats`)).json.runs.length > 0);
    const s = await h.call('POST', '/api/runs', { agentId: 'slow', message: 'hello' });
    await until(async () => (await h.call('GET', '/api/overview')).json[0]?.state === 'running');
    const mid = (await h.call('GET', '/api/overview')).json;
    assert.deepEqual(mid.map((x: any) => x.agentId), ['slow', 'quick'], 'running first');
    assert.equal(mid[0].runningThread.id, s.json.threadId); assert.ok(mid[0].runningSince > 0);
    assert.equal(mid[1].state, 'idle'); assert.equal(mid[1].repliesToday, 1); assert.equal(mid[1].lastThread.id, q.json.threadId);
    assert.ok(JSON.stringify(mid).indexOf('secret reply') < 0, 'no message text in the overview');
    await until(async () => (await h.call('GET', '/api/overview')).json.every((x: any) => x.state === 'idle'));
  } finally { h.close(); slow.close(); quick.close(); }
});

test('/api/overview: an agent whose last run failed is marked failed', async () => {
  const bad = await agentServer(10, true);
  const h = await hub([{ id: 'bad', type: 'openai-compat', options: { baseUrl: bad.baseUrl, model: 'm' } }]);
  try {
    await h.call('POST', '/api/runs', { agentId: 'bad', message: 'hi' });
    await until(async () => (await h.call('GET', '/api/overview')).json[0]?.state === 'failed');
  } finally { h.close(); bad.close(); }
});

const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
test('the home page: cards with state, last activity and today numbers, an optional board remembered in the browser, off by default', () => {
  assert.match(html, /async function drawHome\(\)[\s\S]*\/api\/overview/);
  assert.match(html, /store\.get\('homeBoard'\) === '1'/);
  assert.match(html, /\['idle', 'Idle'\], \['running', 'Running'\], \['attn', 'Needs attention'\]/);
  assert.match(html, /'replies'\} today/); assert.match(html, /'Last run failed'/); assert.match(html, /'Unreachable'/);
  assert.match(html, /nb\.onclick = \(e\) => \{ e\.stopPropagation\(\); startChatWith/, 'the New chat button does not also open the last chat');
  assert.doesNotMatch(html, /cb\.checked = true/, 'off by default');
});
