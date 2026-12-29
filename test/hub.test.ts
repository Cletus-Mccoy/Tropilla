// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { createHub } from '../src/server/index.ts';
import { Store } from '../src/server/store.ts';
import type { HubConfig } from '../src/core/config.ts';
import { startMockAgent } from './mock-agent.ts';
import { test } from './harness.ts';

async function setup() {
  const mock = await startMockAgent();
  const cfg: HubConfig = {
    host: '127.0.0.1',
    port: 0,
    dataDir: ':memory:',
    allowedHosts: [],
    agents: [{ id: 'mock', type: 'openai-compat', options: { baseUrl: mock.baseUrl } }],
  };
  const { server } = await createHub(cfg, { store: new Store(':memory:') });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const close = () => {
    server.closeAllConnections();
    server.close();
    mock.server.closeAllConnections();
    mock.server.close();
  };
  return { base, close };
}

test('a run maps reasoning, tool call and text to hub events and is replayable', async () => {
  const { base, close } = await setup();
  try {
    const r = await fetch(`${base}/api/runs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ agentId: 'mock', message: 'hi' }) });
    assert.equal(r.status, 202);
    const { threadId } = (await r.json()) as { threadId: string };

    await readEvents(base, threadId); // live, until the run has ended; what follows is the replay
    const types = await readEvents(base, threadId);
    assert.deepEqual(
      types.filter((t) => t !== 'TEXT_MESSAGE_CONTENT'),
      // the two stored TOOL_CALL_ARGS deltas are replayed joined (replay-merge.test.ts)
      ['USER_MESSAGE', 'RUN_STARTED', 'REASONING_CONTENT', 'TOOL_CALL_START', 'TOOL_CALL_ARGS', 'TOOL_CALL_END', 'TEXT_MESSAGE_START', 'TEXT_MESSAGE_END', 'RUN_FINISHED'],
    );

    // Resume: only events after seq 5.
    const tail = await readEvents(base, threadId, 5);
    assert.ok(tail.length > 0 && tail.length < types.length);
  } finally {
    close();
  }
});

test('refuses a public bind without a token', async () => {
  await assert.rejects(
    createHub({ host: '0.0.0.0', port: 0, dataDir: ':memory:', allowedHosts: [], agents: [] }, { store: new Store(':memory:') }),
    /without auth/,
  );
});

test('rejects requests without the token when one is set', async () => {
  const cfg: HubConfig = { host: '127.0.0.1', port: 0, dataDir: ':memory:', allowedHosts: [], agents: [] };
  const { server } = await createHub(cfg, { token: 's3cret', store: new Store(':memory:') });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    assert.equal((await fetch(`${base}/api/agents`)).status, 401);
    assert.equal((await fetch(`${base}/api/agents`, { headers: { authorization: 'Bearer s3cret' } })).status, 200);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

/** Read the SSE stream of a thread until its run has ended, and a moment longer for anything sent after the end. */
async function readEvents(base: string, threadId: string, after = 0): Promise<string[]> {
  const ac = new AbortController();
  const res = await fetch(`${base}/api/threads/${threadId}/events?after=${after}`, { signal: ac.signal });
  const types: string[] = [];
  const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
  let buf = '';
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += value;
      for (const m of buf.matchAll(/data: (\{.*\})\n\n/g)) types.push(JSON.parse(m[1]!).type);
      buf = buf.slice(buf.lastIndexOf('\n\n') + 2);
      if (types.some((t) => t === 'RUN_FINISHED' || t === 'RUN_ERROR')) timer ??= setTimeout(() => ac.abort(), 100);
    }
  } catch {
    /* the abort above */
  }
  clearTimeout(timer);
  return types;
}

test('the favicon is served without a token', async () => {
  const { base, close } = await setup();
  const svg = await fetch(base + '/favicon.svg');
  assert.equal(svg.status, 200);
  assert.match(svg.headers.get('content-type') ?? '', /image\/svg\+xml/);
  assert.match(await svg.text(), /<svg/);
  const ico = await fetch(base + '/favicon.ico');
  assert.equal(ico.status, 200);
  assert.equal(ico.headers.get('content-type'), 'image/x-icon');
  const head = Buffer.from(await ico.arrayBuffer());
  assert.deepEqual([...head.subarray(0, 4)], [0, 0, 1, 0], 'an ICO file');
  assert.equal(head.readUInt16LE(4), 3, 'with 16, 32 and 48 px images');
  close();
});

test('an error reported inside the stream fails the run instead of being shown as output', async () => {
  const { createServer } = await import('node:http');
  const bad = createServer(async (req, res) => {
    for await (const _ of req) void _;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'Let me start' }, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ error: { message: 'internal error', type: 'api_error' } })}\n\n`);
    res.end();
  });
  await new Promise<void>((r) => bad.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${(bad.address() as { port: number }).port}/v1`;
  const cfg: HubConfig = { host: '127.0.0.1', port: 0, dataDir: ':memory:', allowedHosts: [], agents: [{ id: 'bad', type: 'openai-compat', options: { baseUrl } }] };
  const { server } = await createHub(cfg, { store: new Store(':memory:') });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const run = await (await fetch(base + '/api/runs', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ agentId: 'bad', message: 'go' }) })).json();
  const ctl = new AbortController();
  const res = await fetch(`${base}/api/threads/${run.threadId}/events`, { signal: ctl.signal });
  const text = await new Promise<string>((resolve) => { let buf = ''; const rd = res.body!.getReader(); const dec = new TextDecoder();
    (async () => { for (;;) { const { value, done } = await rd.read(); if (done) break; buf += dec.decode(value); if (buf.includes('RUN_ERROR') || buf.includes('RUN_FINISHED')) { ctl.abort(); break; } } resolve(buf); })().catch(() => resolve(buf)); });
  assert.match(text, /RUN_ERROR/);
  assert.match(text, /api_error: internal error/);
  assert.doesNotMatch(text, /RUN_FINISHED/);
  assert.doesNotMatch(text, /"type":"RAW"/);
  server.closeAllConnections(); server.close(); bad.closeAllConnections(); bad.close();
});
