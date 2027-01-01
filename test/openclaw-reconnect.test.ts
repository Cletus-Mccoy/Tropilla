// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openclaw } from '../src/connectors/openclaw-ws.ts';
import type { HubEventBody } from '../src/core/events.ts';
import { fakeGateway } from './fake-gateway.ts';
import { limit, sleep, test, until } from './harness.ts';

process.env.TROPILLA_DATA_DIR ??= mkdtempSync(join(tmpdir(), 'oc-data-'));

// A flaky proxy between the hub and the OpenClaw gateway drops the WebSocket, or leaves it open but dead. A run used to sit until
// maxSeconds (15 minutes) and fail with "openclaw run timed out"; now it reconnects and picks up where the run is.
type Gateway = Awaited<ReturnType<typeof fakeGateway>>;
type Run = { out: HubEventBody[]; done: Promise<void>; ac: AbortController };
/** One gateway and one connector for a test. Whatever the test left running is stopped and waited for before it ends, also when it fails, so
 *  no run goes on (and fails on a closed gateway) after its test. */
async function session(o: Parameters<typeof fakeGateway>[0], options: Record<string, unknown>, body: (x: { gw: Gateway; conn: ReturnType<typeof openclaw>; start: (threadId: string, message: string) => Run }) => Promise<void>) {
  const gw = await fakeGateway(o); const runs: Run[] = [];
  const conn = openclaw({ id: 'oc', type: 'openclaw', options: { url: gw.url, ...fast, ...options } });
  const start = (threadId: string, message: string) => {
    const ac = new AbortController(); const out: HubEventBody[] = [];
    const done = (async () => { for await (const e of conn.run({ threadId, runId: 'r1', message, history: [], signal: ac.signal })) out.push(e); })();
    done.catch(() => undefined); // a test that is still waiting for something else must not fail on this first; it sees the error when it awaits `done`
    const run = { out, done, ac }; runs.push(run); return run;
  };
  try { await body({ gw, conn, start }); } finally {
    for (const r of runs) r.ac.abort();
    await Promise.allSettled(runs.map((r) => r.done));
    conn.close?.(); gw.close();
  }
}
const said = (r: Run, what: RegExp) => r.out.some((e: any) => e.type === 'ACTIVITY' && what.test(e.activity));
/** The gateway holds the run and the hub knows it: a sign of life from the run has come through. */
async function working(gw: Gateway, r: Run) {
  await until(() => gw.seen.some((x) => x.method === 'chat.send'), 'the message to reach the gateway');
  gw.pulse(); await until(() => r.out.some((e) => e.type === 'TOOL_CALL_START'), 'the run to show a step');
}
const text = (ev: HubEventBody[]) => {
  let s = ''; for (const e of ev as any[]) { if (e.type === 'TEXT_MESSAGE_CONTENT') s += e.delta; if (e.type === 'TEXT_MESSAGE_SNAPSHOT') s = e.text; }
  return s;
};
// maxSeconds: a run that only ends at its time limit fails with "timed out", so a test that sees it end knows it did not wait for that
const fast = { heartbeatSeconds: 0.2, heartbeatTimeoutMs: limit(300), reconnectMaxMs: 200, device: false, maxSeconds: limit(20) };

test('the connection drops and the run finishes while it is down: after reconnecting, the reply is read from the history and the run ends', async () => {
  await session({}, {}, async ({ gw, start }) => {
    gw.holdNextRun();
    const r = start('rc1', 'build it');
    await working(gw, r); gw.dropConnections(); gw.finishHeld('silent');
    await r.done;
    assert.equal(text(r.out), 'Gateway says: build it');
    assert.ok(r.out.some((e: any) => e.type === 'ACTIVITY' && /reconnecting/.test(e.activity)), 'the page shows that it is reconnecting');
    assert.equal(r.out.at(-1)!.type, 'TEXT_MESSAGE_END');
    assert.equal(gw.seen.filter((s) => s.method === 'chat.send').length, 1, 'the message is not sent twice');
  });
});

test('the connection drops while the run is still going: the session is subscribed again and the run ends with its final event', async () => {
  await session({}, {}, async ({ gw, start }) => {
    gw.holdNextRun();
    const r = start('rc2', 'keep going');
    await working(gw, r); gw.dropConnections();
    await until(() => said(r, /Reconnected/), 'the run to reconnect');
    await until(() => gw.seen.some((s) => s.method === 'chat.history'), 'the question whether the run is still in flight');
    assert.ok(gw.seen.filter((s) => s.method === 'chat.history').length >= 1, 'asked whether the run is still in flight');
    assert.ok(gw.seen.filter((s) => s.method === 'sessions.messages.subscribe').length >= 2, 'subscribed again on the new connection');
    gw.finishHeld('events');
    await r.done;
    assert.equal(text(r.out), 'Gateway says: keep going');
  });
});

test('a connection that stays open but stops answering is found by the heartbeat and replaced', async () => {
  await session({}, {}, async ({ gw, start }) => {
    gw.holdNextRun();
    const r = start('rc3', 'quiet');
    await working(gw, r); gw.freeze(); gw.finishHeld('silent');
    await r.done;
    assert.equal(text(r.out), 'Gateway says: quiet');
  });
});

test('a gateway that is restarting answers "gateway starting; retry shortly" for a while: the run keeps trying and then picks up the reply', async () => {
  await session({}, {}, async ({ gw, start }) => {
    gw.holdNextRun();
    const r = start('rc5', 'survive the restart');
    await working(gw, r); gw.restart(3); gw.finishHeld('silent'); // seen live on 0.13.4: the run failed on the first refused handshake
    await r.done;
    assert.equal(text(r.out), 'Gateway says: survive the restart');
    assert.ok(r.out.some((e: any) => e.type === 'ACTIVITY' && /Reconnected/.test(e.activity)));
  });
});

test('Stop still works while the connection is down', async () => {
  await session({}, {}, async ({ gw, start }) => {
    gw.holdNextRun();
    const r = start('rc4', 'stop me');
    await working(gw, r); gw.close(); // the gateway is gone entirely: reconnect attempts keep failing
    await until(() => said(r, /reconnecting/), 'the run to notice'); r.ac.abort();
    await assert.rejects(r.done, /cancelled/);
  });
});

test('the time limit counts silence, not length: a long run that keeps working is not cut off, a silent one is', async () => {
  const quiet = limit(1000);
  // Seen live on 0.13.6: a 15+ minute task (clone, PR, CI, deploy) failed with "openclaw run timed out" while the agent was still working.
  await session({}, { maxSeconds: quiet / 1000 }, async ({ gw, start }) => {
    gw.holdNextRun();
    const r = start('rc6', 'a long job');
    await working(gw, r);
    const busyUntil = Date.now() + 2.5 * quiet; // well over the limit in all, with a step ten times as often as the limit asks for
    while (Date.now() < busyUntil) { await sleep(quiet / 10); gw.pulse(); }
    gw.finishHeld('events');
    await r.done;
    assert.equal(text(r.out), 'Gateway says: a long job');
    gw.holdNextRun();
    const silent = start('rc7', 'then nothing');
    await assert.rejects(silent.done, new RegExp(`openclaw run timed out: the agent sent nothing for ${Math.round(quiet / 1000)} s`));
  });
});

// Card 39: a run started outside Tropilla (a sub-agent's completion, another client) may still be going when a message is sent.
test('a message behind an earlier run says so, shows nothing of that run, and the answer follows when it is its turn', async () => {
  await session({}, {}, async ({ gw, start }) => {
    gw.holdNextRun(); gw.earlierRun('other-1');
    const r = start('rc8', 'after that one');
    await until(() => said(r, /still busy with an earlier run/), 'the run to say that it waits');
    gw.earlierRun(undefined); gw.finishHeld('events');
    await r.done;
    assert.equal(text(r.out), 'Gateway says: after that one');
    assert.equal(r.out.filter((e: any) => e.type === 'ACTIVITY' && /earlier run/.test(e.activity)).length, 1, 'said once');
  });
});

test('a run that is only slow to start does not claim to wait behind another', async () => {
  await session({}, {}, async ({ gw, start }) => {
    gw.holdNextRun();
    const r = start('rc9', 'slow start');
    await until(() => gw.seen.some((x) => x.method === 'chat.history'), 'the question whether it waits');
    gw.finishHeld('events');
    await r.done;
    assert.ok(!said(r, /earlier run/));
  });
});

test('the silence limit ends a wait in which only events without a run id come in', async () => {
  const quiet = limit(1000);
  await session({}, { maxSeconds: quiet / 1000 }, async ({ gw, start }) => {
    gw.holdNextRun(); gw.earlierRun('other-1');
    const r = start('rc10', 'never my turn');
    const t = setInterval(() => gw.noise(), quiet / 20);
    try { await assert.rejects(r.done, /openclaw run timed out: .* waiting behind an earlier run in this chat/); } finally { clearInterval(t); }
  });
});

test('a gateway that leaves inFlightRun out when nothing runs: a run that ended while the connection was down is closed', async () => {
  await session({}, {}, async ({ gw, start }) => {
    gw.likeCurrent(); gw.holdNextRun();
    const r = start('rc11', 'build it');
    await working(gw, r); gw.dropConnections(); gw.finishHeld('silent');
    await r.done;
    assert.equal(text(r.out), 'Gateway says: build it');
  });
});

test('a gateway that is down or restarting when a run starts is waited for, not failed at once (card 17)', async () => {
  await session({}, {}, async ({ gw, start }) => {
    gw.restart(3); // the next three handshakes are refused with "gateway starting; retry shortly"
    const r = start('rc6', 'are you back');
    await r.done;
    assert.equal(text(r.out), 'Gateway says: are you back');
    assert.ok(r.out.some((e: any) => e.type === 'ACTIVITY' && /not reachable/.test(e.activity)), 'the page says it is waiting for the gateway');
    assert.ok(r.out.some((e: any) => e.type === 'ACTIVITY' && /Connected to OpenClaw/.test(e.activity)));
    assert.equal(gw.seen.filter((s) => s.method === 'chat.send').length, 1);
  });
});

test('a refusal at run start (pairing) still fails at once', async () => {
  await session({ requirePairing: true }, {}, async ({ start }) => {
    const r = start('rc7', 'hello');
    await assert.rejects(r.done, /approved/); assert.ok(!said(r, /trying again/), 'it was not waited for');
  });
});

test('Stop pressed while the gateway is down reaches OpenClaw once it is back (card 17)', async () => {
  await session({}, {}, async ({ gw, conn, start }) => {
    gw.holdNextRun();
    const r = start('rc8', 'long job');
    await working(gw, r);
    gw.restart(4); // down for the next four handshakes
    r.ac.abort(); await r.done.catch(() => undefined); // the hub aborts the run, then asks the agent to stop
    await conn.stop!('rc8'); // returns at once; the abort is sent in the background
    await until(() => gw.aborted().includes('hub-rc8'), 'the Stop to arrive');
    assert.ok(gw.aborted().includes('hub-rc8'), 'chat.abort arrived after the gateway came back');
  });
});

