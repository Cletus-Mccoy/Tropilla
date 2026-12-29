// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { checkAgent, describeAgent, safeUrl } from '../src/server/describe.ts';
import { startMockAgent } from './mock-agent.ts';
import { test } from './harness.ts';

test('describeAgent shows settings but never a credential value', () => {
  const d = describeAgent({
    id: 'a0',
    type: 'agent-zero',
    history: 'none',
    options: {
      baseUrl: 'http://user:hunter2@192.0.2.5:50080/path/?key=abc',
      model: 'm',
      pollMs: 700,
      username: 'admin',
      password: 'hunter2',
      apiKeyEnv: 'MY_KEY_VAR',
      apiKey: 'sk-live-123',
    },
  });
  const text = JSON.stringify(d);
  for (const leaked of ['hunter2', 'abc', 'admin', 'sk-live-123', 'MY_KEY_VAR']) {
    assert.ok(!text.includes(leaked), `${leaked} must not appear`);
  }
  assert.equal(d.settings.baseUrl, 'http://192.0.2.5:50080/path');
  assert.equal(d.settings.model, 'm');
  assert.equal(d.history, 'none');
  assert.equal(d.credentials.password, true);
  assert.equal(d.credentials.apiKey, true);
  assert.ok(d.streams.length > 0);
});

test('safeUrl drops userinfo and query', () => {
  assert.equal(safeUrl('https://u:p@h.example:8443/v1/?x=1'), 'https://h.example:8443/v1');
  assert.equal(safeUrl('not a url'), undefined);
});

test('checkAgent reports reachable and unreachable hosts', async () => {
  const mock = await startMockAgent();
  const up = await checkAgent({ id: 'x', type: 'openai-compat', options: { baseUrl: mock.baseUrl } });
  assert.equal(up.ok, true);
  mock.server.closeAllConnections();
  mock.server.close();
  const down = await checkAgent({ id: 'x', type: 'openai-compat', options: { baseUrl: 'http://127.0.0.1:1' } });
  assert.equal(down.ok, false);
  assert.ok(down.error);
  assert.equal((await checkAgent({ id: 'x', type: 'x', options: {} })).ok, false);
});

test('checkAgent: an OpenClaw WebSocket agent (options.url, no baseUrl) is checked at its gateway address', async () => {
  const mock = await startMockAgent();
  const ws = mock.baseUrl.replace(/^http/, 'ws');
  assert.equal((await checkAgent({ id: 'c', type: 'openclaw', options: { url: ws } })).ok, true, 'reachable gateway, whatever its model credentials');
  mock.server.closeAllConnections(); mock.server.close();
  assert.equal((await checkAgent({ id: 'c', type: 'openclaw', options: { url: 'ws://127.0.0.1:1' } })).ok, false);
  assert.match((await checkAgent({ id: 'c', type: 'openclaw', options: {} })).error ?? '', /url or baseUrl/);
});

test('history rebuilds assistant text honouring snapshots', async () => {
  const { Store } = await import('../src/server/store.ts');
  const s = new Store(':memory:');
  s.createThread('t', 'a', 'x');
  const base = { threadId: 't', runId: 'r', ts: 1 };
  let seq = 0;
  const put = (e: object) => s.append({ ...base, seq: ++seq, ...e } as never);
  put({ type: 'USER_MESSAGE', text: 'hi' });
  put({ type: 'RUN_STARTED' });
  put({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'm', delta: 'Hello wrld' });
  put({ type: 'TEXT_MESSAGE_SNAPSHOT', messageId: 'm', text: 'Hello world' });
  put({ type: 'RUN_FINISHED' });
  assert.deepEqual(s.history('t'), [{ role: 'user', text: 'hi' }, { role: 'assistant', text: 'Hello world' }]);
});
