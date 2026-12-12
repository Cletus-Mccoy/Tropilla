// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { builtinConnectors } from '../src/connectors/index.ts';
import { a0ChildEvents, a0Children } from '../src/connectors/agent-zero.ts';
import { hermesChildren } from '../src/connectors/hermes.ts';
import { openclaw } from '../src/connectors/openclaw-ws.ts';
import { rowsToEvents } from '../src/connectors/transcript-util.ts';
import type { HubConfig } from '../src/core/config.ts';
import type { AgentConfig } from '../src/core/connector.ts';
import { createHub } from '../src/server/index.ts';
import { Store } from '../src/server/store.ts';
import { fakeGateway } from './fake-gateway.ts';
import { reads } from './subagents-plugin.ts';

const fx = (name: string) => JSON.parse(readFileSync(new URL(`../fixtures/subagents-${name}.json`, import.meta.url), 'utf8'));
const types = (ev: { type: string }[]) => ev.map((e) => e.type);

/** A tiny HTTP backend; records every request line. */
async function backend(handle: (url: string, body: any) => { status?: number; json?: unknown }) {
  const seen: { url: string; body: any }[] = [];
  const server = createServer((req, res) => {
    let raw = ''; req.on('data', (c) => (raw += c));
    req.on('end', () => {
      let body: any; try { body = raw ? JSON.parse(raw) : undefined; } catch { body = raw; } seen.push({ url: req.url ?? '', body });
      if (req.url?.startsWith('/login')) { res.writeHead(302, { 'set-cookie': 'session=1; Path=/', location: '/' }); return res.end(); }
      if (req.url === '/api/csrf_token') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{"ok":true,"token":"t"}'); }
      const r = handle(req.url ?? '', body);
      res.writeHead(r.status ?? 200, { 'content-type': 'application/json' }); res.end(JSON.stringify(r.json ?? {}));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, seen, close: () => { server.closeAllConnections(); server.close(); } };
}

test('agent zero: the children of a thread come from the poll contexts list, oldest first, other chats left out', () => {
  const f = fx('agent-zero');
  const kids = a0Children(f.parentPoll.contexts, 'thread-1');
  assert.deepEqual(kids.map((k) => k.id), ['ctx-child-1', 'ctx-child-2']);
  assert.equal(kids[0]!.label, 'researcher');
  assert.equal(kids[1]!.running, true);
  assert.ok(kids[0]!.startedAt! < kids[1]!.startedAt!);
  const ev = a0ChildEvents(f.childPoll.logs, 'ctx-child-1');
  assert.deepEqual(ev[0], { type: 'USER_MESSAGE', text: 'Find the release date of version 2.' });
  assert.ok(ev.some((e) => e.type === 'REASONING_CONTENT'));
  assert.ok(ev.some((e) => e.type === 'TOOL_CALL_START' && e.name === 'terminal'));
  assert.ok(ev.some((e) => e.type === 'TOOL_CALL_ARGS' && e.delta.includes('grep')));
  assert.ok(ev.some((e) => e.type === 'TEXT_MESSAGE_CONTENT' && e.delta.includes('2026-11-02')));
});

test('agent zero connector: reads a child of this thread, and never polls a context that is not its child', async () => {
  const f = fx('agent-zero');
  const b = await backend((url, body) => (url === '/api/poll' ? { json: body.context === 'thread-1' ? f.parentPoll : body.context === 'ctx-child-1' ? f.childPoll : { logs: [] } } : {}));
  try {
    const c = builtinConnectors['agent-zero']!({ id: 'a0', type: 'agent-zero', options: { baseUrl: b.url, username: 'u', password: 'p' } } as AgentConfig);
    assert.deepEqual((await c.subagents!('thread-1')).map((k) => k.id), ['ctx-child-1', 'ctx-child-2']);
    const t = await c.subagentTranscript!('thread-1', 'ctx-child-1');
    assert.equal(t.exists, true); assert.equal(t.running, false); assert.equal(t.label, 'researcher');
    assert.ok(types(t.events).includes('TOOL_CALL_RESULT'));
    const foreign = await c.subagentTranscript!('thread-1', 'ctx-other');
    assert.equal(foreign.exists, false);
    assert.ok(!b.seen.some((s) => s.body?.context === 'ctx-other'), 'a context of another chat is never polled');
    assert.ok(b.seen.every((s) => !/message_async|pause|nudge/.test(s.url)), 'read-only: nothing is sent to the agent');
  } finally { b.close(); }
});

test('hermes: sub-agent sessions are the subagent-source children of the thread session; their messages map to events', async () => {
  const f = fx('hermes');
  assert.deepEqual(hermesChildren(f.sessions, 'thread-1').map((k) => k.id), ['child-a', 'child-b'], 'a compression continuation is no sub-agent');
  const b = await backend((url) => (url.startsWith('/api/sessions?') ? { json: f.sessions } : url.startsWith('/api/sessions/child-a/messages') ? { json: f.messages } : { status: 404 }));
  try {
    const c = builtinConnectors.hermes!({ id: 'h', type: 'hermes', options: { baseUrl: `${b.url}/v1`, session: true } } as AgentConfig);
    const kids = await c.subagents!('thread-1');
    assert.deepEqual(kids.map((k) => [k.id, k.running]), [['child-a', false], ['child-b', true]]);
    assert.equal(kids[0]!.label, 'Summarise the README');
    assert.match(b.seen.find((s) => s.url.startsWith('/api/sessions?'))!.url, /include_children=true/);
    const t = await c.subagentTranscript!('thread-1', 'child-a');
    assert.equal(t.exists, true);
    assert.deepEqual(types(t.events), ['USER_MESSAGE', 'REASONING_CONTENT', 'TOOL_CALL_START', 'TOOL_CALL_ARGS', 'TOOL_CALL_RESULT', 'TOOL_CALL_END', 'TEXT_MESSAGE_START', 'TEXT_MESSAGE_CONTENT', 'TEXT_MESSAGE_END']);
    assert.equal((await c.subagentTranscript!('thread-1', 'gone')).exists, false);
    // A hub-sent Hermes agent (no session) has no way to find its children: no method, no capability.
    const plain = builtinConnectors.hermes!({ id: 'h2', type: 'hermes', options: { baseUrl: `${b.url}/v1` } } as AgentConfig);
    assert.equal(plain.subagentTranscript, undefined);
  } finally { b.close(); }
});

test('openclaw: the child session named by the sessions_spawn receipt is read with chat.history and mapped to events', async () => {
  const f = fx('openclaw');
  const gw = await fakeGateway();
  gw.sessions.set(f.childKey, f.childRows);
  const c = openclaw({ id: 'oc', type: 'openclaw', options: { url: gw.url, device: false } } as AgentConfig);
  try {
    const t = await c.subagentTranscript!('thread-1', f.childKey);
    assert.equal(t.exists, true); assert.equal(t.running, false);
    assert.deepEqual(types(t.events), ['USER_MESSAGE', 'REASONING_CONTENT', 'TEXT_MESSAGE_START', 'TEXT_MESSAGE_CONTENT', 'TEXT_MESSAGE_END', 'TOOL_CALL_START', 'TOOL_CALL_ARGS', 'TOOL_CALL_RESULT', 'TOOL_CALL_END', 'TEXT_MESSAGE_START', 'TEXT_MESSAGE_CONTENT', 'TEXT_MESSAGE_END']);
    const res = t.events.find((e) => e.type === 'TOOL_CALL_RESULT') as { content: string };
    assert.match(res.content, /LISTEN/);
    assert.ok(gw.seen.every((s) => !/chat\.send|chat\.abort|sessions\.create/.test(s.method)), 'read-only');
    assert.equal((await c.subagentTranscript!('thread-1', 'hub-thread-1')).exists, false, "the chat's own session is not a sub-agent");
  } finally { c.close?.(); gw.close(); }
});

test('rowsToEvents keeps an unknown row as RAW and skips system prompts', () => {
  const ev = rowsToEvents([{ role: 'system', content: 'x' }, { role: 'narrator', content: 'odd' }], 'p');
  assert.deepEqual(types(ev), ['RAW']);
});

async function hub() {
  const cfg = {
    host: '127.0.0.1', port: 0, dataDir: ':memory:', allowedHosts: [],
    plugins: [new URL('./subagents-plugin.ts', import.meta.url).href],
    agents: ['listed', 'unlisted', 'broken', 'none'].map((t) => ({ id: t, type: t, options: {} })),
  } as HubConfig;
  const { server } = await createHub(cfg, { store: new Store(':memory:') });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const start = async (agentId: string) => {
    const r = await fetch(`${base}/api/runs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ agentId, message: 'go' }) });
    const id = ((await r.json()) as { threadId: string }).threadId;
    for (let i = 0; i < 50; i++) { const t = (await (await fetch(`${base}/api/threads`)).json()) as { id: string; running: boolean }[]; if (!t.find((x) => x.id === id)?.running) break; await new Promise((r) => setTimeout(r, 20)); }
    return id;
  };
  const get = async (path: string) => { const r = await fetch(`${base}${path}`); return { status: r.status, body: (await r.json()) as any }; };
  return { base, start, get, close: () => { server.closeAllConnections(); server.close(); } };
}

test('endpoint: lists and reads sub-agents, refuses an agent without the capability, a child of nobody, and reports agent errors', async () => {
  const h = await hub();
  try {
    reads.length = 0;
    const agents = (await h.get('/api/agents')).body as { id: string; canSubagents: boolean }[];
    assert.deepEqual(agents.map((a) => [a.id, a.canSubagents]), [['listed', true], ['unlisted', true], ['broken', true], ['none', false]]);

    const listed = await h.start('listed');
    assert.deepEqual((await h.get(`/api/threads/${listed}/subagents`)).body, { listed: true, subagents: [{ id: 'kid-1', label: 'researcher', running: false, startedAt: 1 }] });
    const t = await h.get(`/api/threads/${listed}/subagents/kid-1`);
    assert.equal(t.status, 200); assert.equal(t.body.id, 'kid-1'); assert.equal(t.body.running, true); assert.equal(t.body.events.length, 5);
    const stranger = await h.get(`/api/threads/${listed}/subagents/kid-2`);
    assert.equal(stranger.status, 404); assert.equal(stranger.body.code, 'UNKNOWN_SUBAGENT');

    const unlisted = await h.start('unlisted');
    assert.deepEqual((await h.get(`/api/threads/${unlisted}/subagents`)).body, { listed: false, subagents: [] });
    assert.equal((await h.get(`/api/threads/${unlisted}/subagents/${encodeURIComponent('agent:main:subagent:abc')}`)).status, 200, 'named in a stored tool result');
    assert.equal((await h.get(`/api/threads/${unlisted}/subagents/${encodeURIComponent('agent:main:subagent:zzz')}`)).status, 404, 'not named anywhere in this chat');
    assert.equal((await h.get(`/api/threads/${unlisted}/subagents/${encodeURIComponent('agent:main:subagent')}`)).status, 404, 'a part of a key is not a key');
    assert.equal((await h.get(`/api/threads/${unlisted}/subagents/main`)).status, 404, 'too short to be a key');
    assert.deepEqual(reads, [`listed:${listed}:kid-1`, `unlisted:${unlisted}:agent:main:subagent:abc`], 'only children of the chat were read');

    const none = await h.start('none');
    const n = await h.get(`/api/threads/${none}/subagents/x`);
    assert.equal(n.status, 501); assert.equal(n.body.code, 'NOT_SUPPORTED'); assert.match(n.body.error, /cannot show sub-agent transcripts/);
    assert.equal((await h.get(`/api/threads/${none}/subagents`)).status, 501);

    const broken = await h.start('broken');
    const b = await h.get(`/api/threads/${broken}/subagents/kid-1`);
    assert.equal(b.status, 502); assert.match(b.body.error, /agent unreachable/); assert.equal(b.body.code, 'AGENT_ERROR', 'the page is told what kind of failure it was');
    assert.equal((await h.get('/api/threads/nope/subagents')).status, 404);
  } finally { h.close(); }
});

test('the page offers View transcript on spawn tool calls of capable agents and opens a modal with refresh, loading and error states', () => {
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  assert.match(html, /const SPAWN_TOOL = \/\^\(subagent\|sessions_spawn\|delegate_task\|call_subordinate\)\$\|subordinate\/i;/);
  assert.match(html, /if \(!SPAWN_TOOL\.test\(name \|\| ''\) \|\| !canSub\(agentId\)\) return;/, 'only for agents that declare the capability');
  assert.match(html, /el\('button', 'ghost mini subview', 'View transcript'\)/);
  assert.match(html, /<div id="subm" class="ov" hidden>/);
  assert.match(html, /<button id="subrefresh" class="ghost mini"[^>]*>Refresh<\/button>/);
  assert.match(html, /Loading the transcript from the agent…/);
  assert.match(html, /Still working: press Refresh to read it again\./);
  assert.match(html, /The agent no longer has this sub-agent\./);
  assert.match(html, /\/api\/threads\/\$\{sub\.thread\}\/subagents\/\$\{encodeURIComponent\(sub\.child\)\}/);
  assert.match(html, /const child = spawnChild\(e\.content\); if \(child\) \{ d\.dataset\.child = child; if \(sub\?\.waitFor === d\)/, "OpenClaw's receipt names the child, also for a click that came before it");
  assert.match(html, /Waiting for the agent to name its sub-agent…/);
  // The page's own spawnChild, run on the live receipt as stored, and on the same receipt JSON-escaped inside another string.
  const src = html.match(/function spawnChild\(text\) \{.*\}/)![0];
  const spawnChild = new Function(`${src}; return spawnChild;`)() as (t: unknown) => string;
  const f = fx('openclaw');
  assert.equal(spawnChild(f.spawnResult), f.childKey);
  assert.equal(spawnChild(JSON.stringify({ text: f.spawnResult })), f.childKey);
  assert.equal(spawnChild('{"status":"accepted"}'), '');
});
