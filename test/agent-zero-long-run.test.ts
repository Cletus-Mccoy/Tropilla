// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { agentZero } from '../src/connectors/agent-zero.ts';
import type { HubEventBody } from '../src/core/events.ts';
import { fakeA0 } from './fake-a0.ts';
import { limit, sleep, test, until } from './harness.ts';

async function drain(gen: AsyncIterable<HubEventBody>) { const out: HubEventBody[] = []; for await (const e of gen) out.push(e); return out; }
const input = (threadId: string) => ({ threadId, runId: 'r1', message: 'do the long task', history: [], signal: new AbortController().signal });

test('a long Agent Zero task that keeps working is not cut off by maxSeconds (card 21)', async () => {
  const a0 = await fakeA0('stuck'); // takes the message and works until we say so
  try {
    const c = agentZero({ id: 'a0', type: 'agent-zero', history: 'none', options: { baseUrl: a0.baseUrl, username: 'u', password: 'p', pollMs: 10, maxSeconds: limit(300) / 1000 } });
    const run = drain(c.run(input('t1') as never));
    // work for three times the limit, with a new log item ten times as often as the limit asks for
    const busyUntil = Date.now() + 3 * limit(300);
    for (let i = 0; Date.now() < busyUntil; i++) { await sleep(limit(30)); a0.s.logs.push({ no: a0.s.logs.length, type: 'code_exe', heading: 'terminal', content: `step ${i}` }); }
    a0.s.logs.push({ no: a0.s.logs.length, type: 'response', content: 'all done', kvps: { finished: true } }); a0.s.active = false;
    const events = await run;
    assert.ok(events.some((e) => e.type === 'TEXT_MESSAGE_CONTENT' && (e as { delta: string }).delta.includes('all done')), 'the answer arrived');
  } finally { a0.close(); }
});

test('an Agent Zero run that shows nothing new for maxSeconds still ends, and says why', async () => {
  const a0 = await fakeA0('stuck');
  try {
    a0.s.listContexts = false; // this Agent Zero does not say whether its task is alive
    const c = agentZero({ id: 'a0', type: 'agent-zero', history: 'none', options: { baseUrl: a0.baseUrl, username: 'u', password: 'p', pollMs: 10, maxSeconds: 0.2 } });
    await assert.rejects(drain(c.run(input('t2') as never)), /agent-zero run timed out: nothing new from Agent Zero/);
  } finally { a0.close(); }
});

test('an Agent Zero that says its task is running is not cut off, however long it shows nothing new (card 36)', async () => {
  const a0 = await fakeA0('stuck');
  try {
    const c = agentZero({ id: 'a0', type: 'agent-zero', history: 'none', options: { baseUrl: a0.baseUrl, username: 'u', password: 'p', pollMs: 10, maxSeconds: limit(200) / 1000 } });
    const run = drain(c.run(input('t6') as never));
    let over = false; run.then(() => { over = true; }, () => { over = true; });
    await sleep(4 * limit(200)); // silent for four times the limit
    assert.equal(over, false, 'the run is still open');
    a0.s.logs.push({ no: a0.s.logs.length, type: 'response', content: 'quiet but done', kvps: { finished: true } }); a0.s.active = false;
    assert.ok((await run).some((e) => e.type === 'TEXT_MESSAGE_CONTENT' && (e as { delta: string }).delta.includes('quiet but done')));
  } finally { a0.close(); }
});

test('a failed poll mid-run is retried instead of ending the run (card 21: fetch failed)', async () => {
  const a0 = await fakeA0('stuck');
  try {
    const c = agentZero({ id: 'a0', type: 'agent-zero', history: 'none', options: { baseUrl: a0.baseUrl, username: 'u', password: 'p', pollMs: 10, maxSeconds: limit(5) } });
    const run = drain(c.run(input('t3') as never));
    // fail polls only once the run is in its poll loop (the poll before the message is not retried, by design): on a slow CI runner a fixed
    // sleep was not always long enough
    const inLoop = () => { const m = a0.s.calls.indexOf('message_async'); return m >= 0 && a0.s.calls.lastIndexOf('poll') > m; };
    await until(inLoop, 'the run to poll for its answer');
    assert.ok(a0.s.calls.indexOf('message_async') >= 0, 'the message was sent');
    a0.failNext(3); // the next polls answer 502, like a proxy while A0 restarts
    await until(() => a0.s.fail === 0, 'the failed polls to be over');
    a0.s.logs.push({ no: a0.s.logs.length, type: 'response', content: 'survived', kvps: { finished: true } }); a0.s.active = false;
    const events = await run;
    assert.ok(events.some((e) => e.type === 'TEXT_MESSAGE_CONTENT' && (e as { delta: string }).delta.includes('survived')));
  } finally { a0.close(); }
});

// Card 36: the connector read a field `active` that no Agent Zero sends, so an idle agent was never noticed: a turn that ended without a
// finish marker kept the chat on Working for maxSeconds and then failed with "timed out".
for (const [name, set] of [
  ['its context says the task is over', () => ({})],
  ['a killed task left the progress line active', () => ({ progressActive: true })],
  ['a version without `running` says it waits for input', () => ({ listContexts: false })],
] as const) {
  test(`an Agent Zero turn that ends without a finish marker closes the run, not the silence limit (${name})`, async () => {
    const a0 = await fakeA0('taken');
    try {
      Object.assign(a0.s, set());
      const c = agentZero({ id: 'a0', type: 'agent-zero', history: 'none', options: { baseUrl: a0.baseUrl, username: 'u', password: 'p', pollMs: 10, idleSeconds: 0.05, maxSeconds: limit(3) } });
      const events = await drain(c.run(input('t4') as never));
      assert.ok(events.some((e) => e.type === 'ACTIVITY' && /waiting for input/.test((e as { activity: string }).activity)));
      assert.equal((await c.state!('t4')).working, false);
    } finally { a0.close(); }
  });
}

test('an Agent Zero whose task is alive is working, also when its progress line already waits for input', async () => {
  const a0 = await fakeA0('stuck');
  try {
    a0.s.active = true; a0.s.progressActive = false;
    const c = agentZero({ id: 'a0', type: 'agent-zero', history: 'none', options: { baseUrl: a0.baseUrl, username: 'u', password: 'p' } });
    assert.equal((await c.state!('t5')).working, true);
    a0.s.paused = true;
    assert.equal((await c.state!('t5')).working, false);
  } finally { a0.close(); }
});
