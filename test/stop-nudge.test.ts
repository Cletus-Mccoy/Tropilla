// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import type { HubConfig } from '../src/core/config.ts';
import { createHub } from '../src/server/index.ts';
import { Store } from '../src/server/store.ts';
import { calls } from './stop-nudge-plugin.ts';
import { test, until } from './harness.ts';

async function setup() {
  const cfg = {
    host: '127.0.0.1',
    port: 0,
    dataDir: ':memory:',
    allowedHosts: [],
    plugins: [new URL('./stop-nudge-plugin.ts', import.meta.url).href],
    agents: [
      { id: 'native', type: 'native', options: {} },
      { id: 'plain', type: 'plain', options: {} },
    ],
  } as HubConfig;
  const { server, store } = await createHub(cfg, { store: new Store(':memory:') });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const close = () => {
    server.closeAllConnections();
    server.close();
  };
  const types = (threadId: string) => store.events(threadId).map((e: { type: string }) => e.type);
  const start = async (agentId: string) => {
    const r = await fetch(`${base}/api/runs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ agentId, message: 'go' }) });
    return ((await r.json()) as { threadId: string }).threadId;
  };
  const post = (path: string) => fetch(`${base}${path}`, { method: 'POST' });
  /** A run of this agent that has begun its work (it goes on until it is stopped). */
  const working = async (agentId: string) => { const id = await start(agentId); await until(() => calls.includes(`${agentId}:run:go`), 'the agent to work'); return id; };
  const idle = async (threadId: string) => { await until(() => types(threadId).includes('RUN_ERROR'), 'the run to be stopped'); await until(async () => !((await (await fetch(`${base}/api/threads`)).json()) as { id: string; running: boolean }[]).find((t) => t.id === threadId)?.running, 'the chat to be idle'); };
  return { close, types, working, idle, post };
}

test('stop aborts the run and also tells the agent itself to stop', async () => {
  const { close, types, working, idle, post } = await setup();
  try {
    calls.length = 0;
    const id = await working('native');
    assert.equal((await post(`/api/threads/${id}/cancel`)).status, 202);
    await idle(id); await until(() => calls.includes(`native:stop:${id}`), 'the agent to be told');
    assert.ok(calls.includes(`native:stop:${id}`), 'connector.stop was called');
    assert.ok(types(id).includes('RUN_ERROR'));
  } finally {
    close();
  }
});

test('nudge uses the connector when it has a native nudge and leaves the run going', async () => {
  const { close, types, working, post } = await setup();
  try {
    calls.length = 0;
    const id = await working('native');
    const r = await post(`/api/threads/${id}/nudge`);
    assert.equal(r.status, 202);
    assert.equal(((await r.json()) as { mode: string }).mode, 'native');
    assert.ok(calls.includes(`native:nudge:${id}`));
    assert.ok(types(id).includes('ACTIVITY'), 'the nudge is visible in the thread');
    assert.ok(!types(id).includes('RUN_ERROR'), 'the run keeps going');
  } finally {
    close();
  }
});

test('nudge without a native one stops the run and sends "continue" in a new run', async () => {
  const { close, types, working, post } = await setup();
  try {
    calls.length = 0;
    const id = await working('plain');
    const r = await post(`/api/threads/${id}/nudge`);
    assert.equal(r.status, 202);
    assert.equal(((await r.json()) as { mode: string }).mode, 'resend');
    await until(() => types(id).at(-1) === 'RUN_FINISHED', 'the second run to finish');
    assert.ok(calls.includes('plain:run:Please continue where you left off.'));
    const t = types(id);
    assert.ok(t.includes('RUN_ERROR') && t.filter((x) => x === 'USER_MESSAGE').length === 2 && t.at(-1) === 'RUN_FINISHED');
  } finally {
    close();
  }
});

test('nudge on an idle thread is refused', async () => {
  const { close, working, idle, post } = await setup();
  try {
    calls.length = 0;
    const id = await working('plain');
    await post(`/api/threads/${id}/cancel`);
    await idle(id);
    assert.equal((await post(`/api/threads/${id}/nudge`)).status, 409);
  } finally {
    close();
  }
});
