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
test('the home page: cards with state, last activity and today numbers (replies, tokens), Agents | Board | Timeline as one remembered tab choice', () => {
  assert.match(html, /async function drawHome\(\)[\s\S]*\/api\/overview/);
  assert.match(html, /\['cards', 'Agents'\], \['board', 'Board'\], \['timeline', 'Timeline'\]/);
  assert.match(html, /function homeViewNow\(\)[\s\S]*homeBoard[\s\S]*store\.set\('homeView', 'board'\)/, 'the old checkbox preference migrates to the Board tab');
  assert.doesNotMatch(html, /type = 'checkbox'; cb\.checked = store\.get\('homeBoard'\)/, 'no loose checkbox');
  assert.match(html, /tokens`/); assert.doesNotMatch(html, /\$\{o\.tokPerSec\}/, 'tok/s lives in the Usage tab only');
  assert.match(html, /\['idle', 'Idle'\], \['running', 'Running'\], \['attn', 'Needs attention'\]/);
  assert.match(html, /'replies'\} today/); assert.match(html, /'Last run failed'/); assert.match(html, /'Unreachable'/);
  assert.doesNotMatch(html, /cb\.checked = true/, 'off by default');
  // The card is one button that starts a new chat with the agent; the last-activity line is its own link to that chat.
  assert.match(html, /el\('button', 'hcpick'\)[\s\S]*startChatWith\(a\.id\)/);
  assert.doesNotMatch(html, /el\('button', 'ghost mini', 'New chat'\)/, 'no New chat button on a card');
  assert.match(html, /el\('button', 'hcl link'[\s\S]*Open this chat: /);
  assert.match(html, /button\.hcl\.link \{ position:relative; z-index:1;/, 'the link sits above the card button');
  assert.match(html, /\.hcpick \{ position:absolute; inset:0;/);
});

test('/api/activity: runs and new chats land on the timeline with no message text; newest first; the agent filter and paging work', async () => {
  const a = await agentServer(10), b = await agentServer(10, true);
  const h = await hub([
    { id: 'good', type: 'openai-compat', options: { baseUrl: a.baseUrl, model: 'm' } },
    { id: 'bad', type: 'openai-compat', options: { baseUrl: b.baseUrl, model: 'm' } },
  ]);
  try {
    await h.call('POST', '/api/runs', { agentId: 'good', message: 'private question text' });
    await until(async () => (await h.call('GET', '/api/activity')).json.some((e: any) => e.kind === 'run_ok'));
    await h.call('POST', '/api/runs', { agentId: 'bad', message: 'another' });
    await until(async () => (await h.call('GET', '/api/activity')).json.some((e: any) => e.kind === 'run_failed'));
    const all = (await h.call('GET', '/api/activity')).json;
    assert.deepEqual(all.map((e: any) => e.kind).sort(), ['chat_created', 'chat_created', 'run_failed', 'run_ok']);
    assert.ok(all[0].id > all[all.length - 1].id, 'newest first');
    assert.ok(all.every((e: any) => !e.detail.includes('private') && !e.detail.includes('secret reply')), 'details carry no message text');
    assert.equal(all.find((e: any) => e.kind === 'run_ok').detail.endsWith('s'), true, 'a run entry carries its duration');
    const only = (await h.call('GET', '/api/activity?agent=bad')).json;
    assert.ok(only.length === 2 && only.every((e: any) => e.agentId === 'bad'));
    const page = (await h.call('GET', `/api/activity?before=${all[1].id}`)).json;
    assert.deepEqual(page.map((e: any) => e.id), all.slice(2).map((e: any) => e.id));
    assert.equal((await h.call('GET', '/api/activity?before=x')).status, 400);
  } finally { h.close(); a.close(); b.close(); }
});

test('the home page has an Agents | Board | Timeline switch; the timeline groups by day, filters by agent and pages', () => {
  assert.match(html, /\['board', 'Board'\], \['timeline', 'Timeline'\]/);
  assert.match(html, /async function loadTimeline\(more\)[\s\S]*\/api\/activity/);
  assert.match(html, /Load more/); assert.match(html, /All agents/);
});

test('the Board cards are compact (no chat preview, no replies/tokens line; both in the tooltip) and the Timeline filter uses the project picker style', () => {
  assert.match(html, /function homeCard\(o, compact\)/);
  assert.match(html, /if \(compact\) \{[\s\S]*c\.title = /);
  assert.match(html, /if \(stats && !compact\) c\.append\(el\('div', 'hcn', stats\)\)/);
  assert.match(html, /overview\.map\(\(o\) => homeCard\(o, board\)\)/);
  assert.match(html, /el\('label', 'sel tlsel'\)/);
});
