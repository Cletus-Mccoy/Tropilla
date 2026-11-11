// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { agentZero } from '../src/connectors/agent-zero.ts';

// A minimal Agent Zero: login, csrf, and a recorder for every /api/<name> call.
async function fakeA0() {
  const calls: { name: string; body: Record<string, unknown> }[] = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      if (req.url?.startsWith('/login')) {
        res.writeHead(302, { 'set-cookie': 'session=1; Path=/', location: '/' });
        return res.end();
      }
      if (req.url === '/api/csrf_token') {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: true, token: 'csrf' }));
      }
      const m = req.url?.match(/^\/api\/(\w+)$/);
      if (m) calls.push({ name: m[1]!, body: raw ? JSON.parse(raw) : {} });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, logs: [] }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return { calls, baseUrl, close: () => { server.closeAllConnections(); server.close(); } };
}

test('stop pauses the agent-zero context and nudge uses its native nudge', async () => {
  const a0 = await fakeA0();
  try {
    const c = agentZero({ id: 'a0', type: 'agent-zero', history: 'none', options: { baseUrl: a0.baseUrl, username: 'u', password: 'p' } });
    await c.stop!('thread-1');
    await c.nudge!('thread-1');
    const pause = a0.calls.find((x) => x.name === 'pause');
    assert.deepEqual(pause?.body, { paused: true, context: 'thread-1' });
    const nudge = a0.calls.find((x) => x.name === 'nudge');
    assert.equal(nudge?.body.ctxid, 'thread-1');
    assert.equal(nudge?.body.context, 'thread-1');
  } finally {
    a0.close();
  }
});

test('a new run first un-pauses the context, so a message after Stop is not swallowed', async () => {
  const a0 = await fakeA0();
  try {
    const c = agentZero({ id: 'a0', type: 'agent-zero', history: 'none', options: { baseUrl: a0.baseUrl, username: 'u', password: 'p', pollMs: 10 } });
    const ac = new AbortController();
    const it = c.run({ threadId: 't2', runId: 'r', message: 'hi', history: [], signal: ac.signal })[Symbol.asyncIterator]();
    // Abort once the first call has reached the fake Agent Zero (a fixed 100 ms raced with a slow CI machine: the abort could land
    // before the connector had sent anything; a 5 s give-up raced with the parallel test files on the CI runner, so it is 25 s).
    const started = Date.now();
    const poll = setInterval(() => { if (a0.calls.length > 0 || Date.now() - started > 25_000) { clearInterval(poll); ac.abort(); } }, 10);
    await it.next().catch(() => undefined);
    clearInterval(poll);
    const first = a0.calls[0];
    assert.equal(first?.name, 'pause');
    assert.deepEqual(first?.body, { paused: false, context: 't2' });
  } finally {
    a0.close();
  }
});
