// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { createHub } from '../src/server/index.ts';
import { Store } from '../src/server/store.ts';
import { makeManager, parseJsonObject } from '../src/core/manager.ts';
import type { HubConfig } from '../src/core/config.ts';
import type { AnyStoredEvent } from '../src/core/events.ts';
import { test } from './harness.ts';

/** A fake OpenAI-compatible endpoint that records what it was sent and answers with `reply`. */
async function fakeLlm(reply: (body: any) => string) {
  const seen: { auth?: string; body: any }[] = [];
  const server: Server = createServer(async (req, res) => {
    let s = ''; for await (const c of req) s += c;
    const body = JSON.parse(s);
    seen.push({ auth: req.headers.authorization, body });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: reply(body) } }] }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { seen, baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`, close: () => { server.closeAllConnections(); server.close(); } };
}

async function hubWith(manager: HubConfig['manager']) {
  const store = new Store(':memory:');
  store.createProject('p-back', 'Backups'); store.createProject('p-net', 'Networking');
  store.createThread('t1', 'a', 'Restore the nightly backup');
  let n = 0;
  for (const b of [{ type: 'USER_MESSAGE', text: 'How do I restore the zfs backup? ' + 'x'.repeat(2000) }, { type: 'RUN_STARTED' }] as const) {
    store.append({ ...b, seq: store.nextSeq('t1'), threadId: 't1', runId: 'r1', ts: ++n } as AnyStoredEvent);
  }
  const cfg: HubConfig = { host: '127.0.0.1', port: 0, dataDir: ':memory:', allowedHosts: [], agents: [], manager };
  const { server } = await createHub(cfg, { store });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const call = async (body: unknown) => { const r = await fetch(`${base}/api/manage/suggest-project`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); return { status: r.status, json: (await r.json()) as any }; };
  return { call, close: () => { server.closeAllConnections(); server.close(); } };
}

test('the management LLM is off unless configured', async () => {
  const h = await hubWith(undefined);
  try { assert.equal((await h.call({ threadId: 't1' })).status, 503); } finally { h.close(); }
  const h2 = await hubWith({ enabled: false, baseUrl: 'http://x/v1', model: 'm' });
  try { assert.equal((await h2.call({ threadId: 't1' })).status, 503); } finally { h2.close(); }
});

test('suggest-project returns a suggestion, sends little data, and never applies it', async () => {
  process.env.TEST_MANAGER_KEY = 'sekret-123';
  const llm = await fakeLlm((b) => {
    const ids = [...JSON.stringify(b).matchAll(/p-back/g)];
    return 'Sure:\n```json\n' + JSON.stringify({ projectId: ids.length ? 'p-back' : null, confidence: 0.83, reason: 'It is about restoring a backup.' }) + '\n```';
  });
  const h = await hubWith({ baseUrl: llm.baseUrl, model: 'small', apiKeyEnv: 'TEST_MANAGER_KEY', maxChars: 100 });
  try {
    const r = await h.call({ threadId: 't1' });
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.project, { id: 'p-back', name: 'Backups' });
    assert.equal(r.json.confidence, 0.83);
    assert.match(r.json.reason, /backup/);
    const sent = llm.seen[0]!;
    assert.equal(sent.auth, 'Bearer sekret-123', 'key comes from the env var');
    assert.equal(sent.body.model, 'small');
    assert.equal(sent.body.stream, false);
    assert.equal(sent.body.tools, undefined, 'no tool use');
    const text = JSON.stringify(sent.body);
    assert.ok(!text.includes('x'.repeat(101)), 'messages are truncated to maxChars');
    assert.ok(text.includes('Networking'), 'all project names are offered');
  } finally { h.close(); llm.close(); delete process.env.TEST_MANAGER_KEY; }
});

test('a made-up project id becomes "no project", and bad requests are rejected', async () => {
  const llm = await fakeLlm(() => '{"projectId":"p-made-up","confidence":0.99,"reason":"trust me"}');
  const h = await hubWith({ baseUrl: llm.baseUrl, model: 'm' });
  try {
    const r = await h.call({ threadId: 't1' });
    assert.equal(r.status, 200);
    assert.equal(r.json.project, null);
    assert.equal(r.json.confidence, 0, 'no confidence in an answer that is not usable');
    assert.equal((await h.call({ threadId: 'nope' })).status, 404);
    assert.equal((await h.call({})).status, 404);
  } finally { h.close(); llm.close(); }
});

test('an unreachable or failing endpoint is a 502, not a crash', async () => {
  const h = await hubWith({ baseUrl: 'http://127.0.0.1:9/v1', model: 'm', timeoutMs: 1000 });
  try { assert.equal((await h.call({ threadId: 't1' })).status, 502); } finally { h.close(); }
});

test('parseJsonObject finds the object in fenced or chatty answers', () => {
  assert.deepEqual(parseJsonObject('text {"a":1} more'), { a: 1 });
  assert.equal(parseJsonObject('no json here'), undefined);
  assert.equal(parseJsonObject('{broken'), undefined);
  assert.equal(makeManager({ enabled: false, baseUrl: 'x', model: 'm' }), undefined);
});
