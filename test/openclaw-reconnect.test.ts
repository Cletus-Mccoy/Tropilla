// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openclaw } from '../src/connectors/openclaw-ws.ts';
import type { HubEventBody } from '../src/core/events.ts';
import { fakeGateway } from './fake-gateway.ts';

process.env.TROPILLA_DATA_DIR ??= mkdtempSync(join(tmpdir(), 'oc-data-'));

// A flaky proxy between the hub and the OpenClaw gateway drops the WebSocket, or leaves it open but dead. A run used to sit until
// maxSeconds (15 minutes) and fail with "openclaw run timed out"; now it reconnects and picks up where the run is.
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const start = (conn: ReturnType<typeof openclaw>, threadId: string, message: string) => {
  const ac = new AbortController(); const out: HubEventBody[] = [];
  const done = (async () => { for await (const e of conn.run({ threadId, runId: 'r1', message, history: [], signal: ac.signal })) out.push(e); })();
  return { out, done, ac };
};
const text = (ev: HubEventBody[]) => {
  let s = ''; for (const e of ev as any[]) { if (e.type === 'TEXT_MESSAGE_CONTENT') s += e.delta; if (e.type === 'TEXT_MESSAGE_SNAPSHOT') s = e.text; }
  return s;
};
const fast = { heartbeatSeconds: 0.2, heartbeatTimeoutMs: 300, reconnectMaxMs: 200, device: false, maxSeconds: 20 };

test('the connection drops and the run finishes while it is down: after reconnecting, the reply is read from the history and the run ends', async () => {
  const gw = await fakeGateway(); gw.holdNextRun();
  const conn = openclaw({ id: 'oc', type: 'openclaw', options: { url: gw.url, ...fast } });
  try {
    const r = start(conn, 'rc1', 'build it');
    // drop only once the message is with the gateway: a fixed sleep sometimes dropped the first handshake on a busy CI runner
    for (let i = 0; i < 200 && !gw.seen.some((x) => x.method === 'chat.send'); i++) await sleep(10);
    await sleep(20); gw.dropConnections(); gw.finishHeld('silent');
    const t0 = Date.now(); await r.done;
    assert.ok(Date.now() - t0 < 5000, 'ends promptly, not at the time limit');
    assert.equal(text(r.out), 'Gateway says: build it');
    assert.ok(r.out.some((e: any) => e.type === 'ACTIVITY' && /reconnecting/.test(e.activity)), 'the page shows that it is reconnecting');
    assert.equal(r.out.at(-1)!.type, 'TEXT_MESSAGE_END');
    assert.equal(gw.seen.filter((s) => s.method === 'chat.send').length, 1, 'the message is not sent twice');
  } finally { conn.close?.(); gw.close(); }
});

test('the connection drops while the run is still going: the session is subscribed again and the run ends with its final event', async () => {
  const gw = await fakeGateway(); gw.holdNextRun();
  const conn = openclaw({ id: 'oc', type: 'openclaw', options: { url: gw.url, ...fast } });
  try {
    const r = start(conn, 'rc2', 'keep going');
    await sleep(150); gw.dropConnections();
    for (let i = 0; i < 50 && !r.out.some((e: any) => e.type === 'ACTIVITY' && /Reconnected/.test(e.activity)); i++) await sleep(50);
    assert.ok(gw.seen.filter((s) => s.method === 'chat.history').length >= 1, 'asked whether the run is still in flight');
    assert.ok(gw.seen.filter((s) => s.method === 'sessions.messages.subscribe').length >= 2, 'subscribed again on the new connection');
    gw.finishHeld('events');
    await r.done;
    assert.equal(text(r.out), 'Gateway says: keep going');
  } finally { conn.close?.(); gw.close(); }
});

test('a connection that stays open but stops answering is found by the heartbeat and replaced', async () => {
  const gw = await fakeGateway(); gw.holdNextRun();
  const conn = openclaw({ id: 'oc', type: 'openclaw', options: { url: gw.url, ...fast } });
  try {
    const r = start(conn, 'rc3', 'quiet');
    await sleep(150); gw.freeze(); gw.finishHeld('silent');
    const t0 = Date.now(); await r.done;
    assert.ok(Date.now() - t0 < 5000);
    assert.equal(text(r.out), 'Gateway says: quiet');
  } finally { conn.close?.(); gw.close(); }
});

test('a gateway that is restarting answers "gateway starting; retry shortly" for a while: the run keeps trying and then picks up the reply', async () => {
  const gw = await fakeGateway(); gw.holdNextRun();
  const conn = openclaw({ id: 'oc', type: 'openclaw', options: { url: gw.url, ...fast } });
  try {
    const r = start(conn, 'rc5', 'survive the restart');
    await sleep(150); gw.restart(3); gw.finishHeld('silent'); // seen live on 0.13.4: the run failed on the first refused handshake
    const t0 = Date.now(); await r.done;
    assert.ok(Date.now() - t0 < 8000, 'ends once the gateway accepts again, not at the time limit');
    assert.equal(text(r.out), 'Gateway says: survive the restart');
    assert.ok(r.out.some((e: any) => e.type === 'ACTIVITY' && /Reconnected/.test(e.activity)));
  } finally { conn.close?.(); gw.close(); }
});

test('Stop still works while the connection is down', async () => {
  const gw = await fakeGateway(); gw.holdNextRun();
  const conn = openclaw({ id: 'oc', type: 'openclaw', options: { url: gw.url, ...fast } });
  try {
    const r = start(conn, 'rc4', 'stop me');
    await sleep(150); gw.close(); // the gateway is gone entirely: reconnect attempts keep failing
    await sleep(300); r.ac.abort();
    await assert.rejects(r.done, /cancelled/);
  } finally { conn.close?.(); }
});

test('the time limit counts silence, not length: a long run that keeps working is not cut off, a silent one is', async () => {
  // Seen live on 0.13.6: a 15+ minute task (clone, PR, CI, deploy) failed with "openclaw run timed out" while the agent was still working.
  const gw = await fakeGateway(); gw.holdNextRun();
  const conn = openclaw({ id: 'oc', type: 'openclaw', options: { url: gw.url, ...fast, maxSeconds: 0.6 } });
  try {
    const r = start(conn, 'rc6', 'a long job');
    for (let i = 0; i < 6; i++) { await sleep(250); gw.pulse(); } // 1.5 s in all, more than twice the limit, never 0.6 s quiet
    gw.finishHeld('events');
    await r.done;
    assert.equal(text(r.out), 'Gateway says: a long job');
    gw.holdNextRun();
    const quiet = start(conn, 'rc7', 'then nothing');
    await assert.rejects(quiet.done, /openclaw run timed out: the agent sent nothing for 1 s/);
  } finally { conn.close?.(); gw.close(); }
});

test('a gateway that is down or restarting when a run starts is waited for, not failed at once (card 17)', async () => {
  const gw = await fakeGateway(); gw.restart(3); // the next three handshakes are refused with "gateway starting; retry shortly"
  const conn = openclaw({ id: 'oc', type: 'openclaw', options: { url: gw.url, ...fast } });
  try {
    const r = start(conn, 'rc6', 'are you back');
    await r.done;
    assert.equal(text(r.out), 'Gateway says: are you back');
    assert.ok(r.out.some((e: any) => e.type === 'ACTIVITY' && /not reachable/.test(e.activity)), 'the page says it is waiting for the gateway');
    assert.ok(r.out.some((e: any) => e.type === 'ACTIVITY' && /Connected to OpenClaw/.test(e.activity)));
    assert.equal(gw.seen.filter((s) => s.method === 'chat.send').length, 1);
  } finally { conn.close?.(); gw.close(); }
});

test('a refusal at run start (pairing) still fails at once', async () => {
  const gw = await fakeGateway({ requirePairing: true });
  const conn = openclaw({ id: 'oc', type: 'openclaw', options: { url: gw.url, ...fast } });
  try {
    const r = start(conn, 'rc7', 'hello');
    const t0 = Date.now(); await assert.rejects(r.done, /approved/); assert.ok(Date.now() - t0 < 3000);
  } finally { conn.close?.(); gw.close(); }
});

test('Stop pressed while the gateway is down reaches OpenClaw once it is back (card 17)', async () => {
  const gw = await fakeGateway(); gw.holdNextRun();
  const conn = openclaw({ id: 'oc', type: 'openclaw', options: { url: gw.url, ...fast } });
  try {
    const r = start(conn, 'rc8', 'long job');
    await sleep(150);
    gw.restart(4); // down for the next four handshakes
    r.ac.abort(); await r.done.catch(() => undefined); // the hub aborts the run, then asks the agent to stop
    await conn.stop!('rc8'); // returns at once; the abort is sent in the background
    for (let i = 0; i < 60 && !gw.aborted().includes('hub-rc8'); i++) await sleep(50);
    assert.ok(gw.aborted().includes('hub-rc8'), 'chat.abort arrived after the gateway came back');
  } finally { conn.close?.(); gw.close(); }
});

