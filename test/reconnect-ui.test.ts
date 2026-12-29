// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test, until } from './harness.ts';

// The page is one file with no build step, so these tests read web/index.html as text; the follow() loop is exercised by evaluating
// its source with stubbed globals (the same trick as test/stream-errors.test.ts does for rawText).
const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');

function loadFollow() {
  const src = html.slice(html.indexOf('async function follow(id, agentId) {'), html.indexOf('// ---- views ----'));
  const ctx = {
    follower: null,
    els: {},
    jump: null,
    noteSeenCalls: [],
    rendered: [],
    hidden: {},
    texts: {},
    requests: [],
    responses: [],
    sleeps: [],
  };
  const sandbox = `
    let follower = null, els = {}, jump = null;
    const requests = [], rendered = [], noteSeenCalls = [];
    const hidden = { reconn: true }, texts = { reconntx: 'Connection lost. Reconnecting…' };
    const $ = (x) => ({ get hidden() { return hidden[x]; }, set hidden(v) { hidden[x] = v; }, get textContent() { return texts[x]; }, set textContent(v) { texts[x] = v; } });
    const render = (ev) => rendered.push(ev);
    const noteSeen = (id, seq) => noteSeenCalls.push(seq);
    const doJump = () => {};
    const showLogin = () => { throw new Error('unexpected login'); };
    let plan = [];
    const api = (path, init) => { requests.push(path); const next = plan.shift(); if (!next) return new Promise(() => {}); return typeof next === 'function' ? next(init) : next; };
    ${src}
    return { follow, setPlan: (p) => { plan = p; }, state: () => ({ requests, rendered, noteSeenCalls, hidden, texts, follower }) };
  `;
  return new Function(sandbox)() as {
    follow: (id: string, agentId: string) => Promise<void>;
    setPlan: (p: unknown[]) => void;
    state: () => { requests: string[]; rendered: { seq?: number }[]; noteSeenCalls: number[]; hidden: Record<string, boolean>; texts: Record<string, string> };
  };
}

function sse(events: object[], then: 'open' | 'close' | 'fail' = 'close'): Promise<Response> {
  const body = events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('');
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(new TextEncoder().encode(body));
      if (then === 'close') c.close();
      else if (then === 'fail') c.error(new TypeError('network error'));
      // 'open' stays pending forever: a live stream
    },
  });
  return Promise.resolve(new Response(stream, { status: 200 }));
}

test('the page has a reconnect banner, hidden until the stream drops', () => {
  assert.match(html, /<div id="reconn" role="status" hidden><span id="reconntx">Connection lost\. Reconnecting…<\/span><\/div>/);
  assert.match(html, /#reconn\[hidden\] \{ display:none; \}/, 'hidden means display:none');
  assert.doesNotMatch(html, /Connection lost: ' \+ err\.message/, 'no dead-end error line in the log anymore');
});

test('a dropped stream retries with backoff and resumes after the last event seen', async () => {
  const env = loadFollow();
  env.setPlan([
    sse([{ type: 'TEXT_MESSAGE_START', seq: 1 }, { type: 'TEXT_MESSAGE_CONTENT', seq: 2 }], 'close'), // proxy timeout: a clean close mid-run
    sse([{ type: 'TEXT_MESSAGE_CONTENT', seq: 3 }], 'open'), // the retry connects and stays live
  ]);
  const p = env.follow('t1', 'demo');
  await until(() => env.state().hidden.reconn === false, 'the banner'); const dropped = Date.now(); // the first read loop ended; the retry comes 1 s later
  const s1 = env.state();
  assert.equal(s1.requests.length, 1, 'no instant retry storm');
  assert.equal(s1.requests[0], '/api/threads/t1/events', 'the first connect reads the whole log');
  assert.equal(s1.hidden.reconn, false, 'the banner shows while reconnecting');
  assert.match(s1.texts.reconntx!, /Reconnecting/);
  await until(() => env.state().rendered.length === 3, 'the retry');
  assert.ok(Date.now() - dropped > 800, 'it waited before trying again');
  const s2 = env.state();
  assert.equal(s2.requests.length, 2, 'the retry went out after the backoff');
  assert.equal(s2.requests[1], '/api/threads/t1/events?after=2', 'it resumes after the last seq rendered, not from scratch');
  assert.equal(s2.hidden.reconn, true, 'the banner hides once the stream is back');
  assert.equal(s2.rendered.at(-1)!.seq, 3, 'events after the gap arrive');
  assert.deepEqual([...s2.noteSeenCalls].sort((a, b) => a - b), [1, 2, 3]);
  void p;
});

test('an error response also retries, and aborting (chat closed) stops the loop', async () => {
  const env = loadFollow();
  env.setPlan([Promise.resolve(new Response('x', { status: 503 })), sse([{ type: 'RUN_FINISHED', seq: 5 }], 'open')]);
  const p = env.follow('t9', 'demo');
  await until(() => env.state().hidden.reconn === false, 'the banner, which shows for a failed connect too');
  await until(() => env.state().rendered.length === 1, 'the retry');
  assert.equal(env.state().requests[1], '/api/threads/t9/events', 'nothing was seen yet, so no after= is sent');
  assert.equal(env.state().hidden.reconn, true);
  void p;
});

test('backoff doubles and caps, and an aborted follower never reconnects', async () => {
  const src = html.slice(html.indexOf('async function follow(id, agentId) {'), html.indexOf('// ---- views ----'));
  assert.match(src, /Math\.min\(1000 \* 2 \*\* \(tries - 1\), 15000\)/, 'exponential backoff capped at 15 s');
  assert.match(src, /if \(done\) break;[\s\S]*throw new Error\('the stream ended'\)/, 'a clean end of the reader is treated as a drop');
  assert.match(src, /ac\.signal\.aborted \|\| follower !== ac\) return/, 'switching or closing the chat stops the retries');
  assert.match(src, /if \(res\.status === 401\) return showLogin/, 'an expired session still goes to the sign-in form, not a retry loop');
});
