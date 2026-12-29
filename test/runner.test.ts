// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { goodRun, runFrames, startRunner, TOKEN } from './cli-harness.ts';
import { test, until } from './harness.ts';

// A killed process whose parent never reaps it stays a zombie (state Z) and still answers kill(pid, 0). In a CI job container
// the process tree has no init that reaps orphans, so a zombie counts as dead here: it runs nothing and holds nothing.
const alive = (pid: number) => {
  try { process.kill(pid, 0); } catch { return false; }
  try { const stat = readFileSync(`/proc/${pid}/stat`, 'utf8'); if (stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) === 'Z') return false; } catch { /* no /proc: kill(0) is the answer */ }
  return true;
};
const outs = (frames: any[]) => frames.filter((f) => f.t === 'out').map((f) => f.line);
const exit = (frames: any[]) => frames.find((f) => f.t === 'exit');

test('auth: everything but /healthz needs the token', async () => {
  const r = await startRunner();
  try {
    assert.equal((await fetch(`${r.url}/healthz`)).status, 200);
    assert.equal((await fetch(`${r.url}/v1/info`)).status, 401);
    assert.equal((await fetch(`${r.url}/v1/info`, { headers: { authorization: 'Bearer wrong-token-0123456789' } })).status, 401);
    assert.equal((await runFrames(r.url, goodRun(), 'nope')).status, 401);
    const info = await (await fetch(`${r.url}/v1/info`, { headers: { authorization: `Bearer ${TOKEN}` } })).json() as any;
    assert.deepEqual(info.presets, ['codex', 'qwen-code', 'opencode']);
    assert.equal(info.active, 0);
  } finally { r.close(); }
});

test('the caller names a preset, not a command: bad presets, prompts, urls, models and workspace names are refused before anything starts', async () => {
  const r = await startRunner({ presets: ['codex'] });
  try {
    const refused = async (over: Record<string, unknown>, status: number, pattern: RegExp) => {
      const x = await runFrames(r.url, goodRun(over)); assert.equal(x.status, status, JSON.stringify(over)); assert.match(String(x.json?.error), pattern);
    };
    await refused({ preset: 'bash' }, 400, /unknown or disabled preset/);
    await refused({ preset: 'qwen-code' }, 400, /unknown or disabled preset/); // known, but not enabled on this runner
    await refused({ prompt: '  ' }, 400, /prompt is empty/);
    await refused({ baseUrl: 'file:///etc/passwd' }, 400, /baseUrl must be an http/);
    await refused({ model: 'chat; rm -rf /' }, 400, /invalid model/);
    await refused({ sessionId: '../../x' }, 400, /invalid sessionId/);
    for (const bad of ['../escape', 'a/b', '.state', '..', '', 'x'.repeat(80), 'sp ace']) {
      const x = await runFrames(r.url, goodRun({ workspace: { user: 'owner', project: bad } }));
      if (bad === '') continue; // empty falls back to the default name
      assert.equal(x.status, 400, `project ${JSON.stringify(bad)}`);
    }
    assert.equal((await runFrames(r.url, goodRun({ workspace: { user: '../other', project: 'p' } }))).status, 400);
    assert.equal(existsSync(`${r.cfg.workspaces}/escape`), false);
  } finally { r.close(); }
});

test('the gateway allow-list: a run may only point the agent at an endpoint the operator listed', async () => {
  const r = await startRunner({ allowedBaseUrls: ['http://litellm.test:4000/'] });
  try {
    const bad = await runFrames(r.url, goodRun({ baseUrl: 'http://evil.test:4000/v1' }));
    assert.equal(bad.status, 403); assert.match(bad.json.error, /allow-list/);
    const ok = await runFrames(r.url, goodRun({ baseUrl: 'http://litellm.test:4000/v1', prompt: 'FIXTURE:cli-codex-tool' }));
    assert.equal(ok.status, 200); assert.equal(exit(ok.frames).reason, 'done');
  } finally { r.close(); }
});

test('a run streams the agent\'s lines in order between a start frame and an exit frame', async () => {
  const r = await startRunner();
  try {
    const x = await runFrames(r.url, goodRun({ prompt: 'FIXTURE:cli-codex-tool' }));
    assert.equal(x.frames[0].t, 'start'); assert.match(x.frames[0].runId, /^[0-9a-f-]{36}$/);
    assert.equal(outs(x.frames).length, 7); assert.equal(JSON.parse(outs(x.frames)[0]).type, 'thread.started');
    assert.deepEqual(exit(x.frames), { t: 'exit', code: 0, signal: null, reason: 'done' });
    assert.equal(x.frames.at(-1).t, 'exit');
  } finally { r.close(); }
});

test('the agent starts with a minimal environment: no runner token, nothing of the runner\'s own variables, and its own home and temp directory', async () => {
  process.env.HUB_SECRET_FOR_TEST = 'must-not-leak-0123456789'; process.env.RUNNER_TOKEN = TOKEN;
  const r = await startRunner();
  try {
    const x = await runFrames(r.url, goodRun({ prompt: 'ENV' }));
    const env = JSON.parse(outs(x.frames)[0]).env as Record<string, string>;
    assert.deepEqual(Object.keys(env).sort(), ['CI', 'CODEX_HOME', 'HOME', 'LANG', 'NO_COLOR', 'PATH', 'TERM', 'TMPDIR', 'TROPILLA_MODEL_KEY'].sort());
    assert.ok(existsSync(env.CODEX_HOME!), 'the CLI\'s home directory exists before it starts (codex refuses to start without it)');
    assert.equal(env.TROPILLA_MODEL_KEY, '[secret]', 'the agent got the key, and the runner blanked it in what it relays back');
    assert.ok(env.HOME!.startsWith(`${r.cfg.workspaces}/.state/owner/default/codex`), 'home is in the volume, outside the working directory');
    assert.ok(env.TMPDIR!.startsWith(r.cfg.tmp), 'temp is per run, outside the workspace');
    const q = await runFrames(r.url, goodRun({ preset: 'qwen-code', prompt: 'ENV' }));
    const qe = JSON.parse(outs(q.frames)[0]).env as Record<string, string>;
    assert.equal(qe.OPENAI_API_KEY, '[secret]'); assert.equal(qe.OPENAI_BASE_URL, 'http://gateway.test:4000/v1'); assert.equal(qe.OPENAI_MODEL, 'chat');
    assert.ok(!('RUNNER_TOKEN' in qe) && !('HUB_SECRET_FOR_TEST' in qe));
  } finally { r.close(); delete process.env.HUB_SECRET_FOR_TEST; delete process.env.RUNNER_TOKEN; }
});

test('the working directory is the user\'s project folder and the CLI home persists between runs (that is what makes a chat resumable)', async () => {
  const r = await startRunner();
  try {
    const a = JSON.parse(outs((await runFrames(r.url, goodRun({ prompt: 'PWD', workspace: { user: 'ann', project: 'proj1' } }))).frames)[0]);
    const b = JSON.parse(outs((await runFrames(r.url, goodRun({ prompt: 'PWD', workspace: { user: 'ann', project: 'proj1' } }))).frames)[0]);
    const c = JSON.parse(outs((await runFrames(r.url, goodRun({ prompt: 'PWD', workspace: { user: 'bob', project: 'proj1' } }))).frames)[0]);
    assert.ok(a.cwd.endsWith('/workspaces/ann/proj1')); assert.equal(a.home, b.home); assert.notEqual(a.home, c.home); assert.ok(c.cwd.endsWith('/workspaces/bob/proj1'));
  } finally { r.close(); }
});

test('no shell: a prompt full of shell syntax reaches the agent as one argument; resume adds the session id the CLI-specific way', async () => {
  const r = await startRunner();
  try {
    const evil = 'ARGS; touch /tmp/pwned-by-test $(id) `id` | cat && echo "x"';
    const x = JSON.parse(outs((await runFrames(r.url, goodRun({ prompt: evil }))).frames)[0]).args as string[];
    assert.equal(x.at(-1), evil); assert.equal(x.at(-2), '--'); assert.equal(existsSync('/tmp/pwned-by-test'), false);
    const cdx = JSON.parse(outs((await runFrames(r.url, goodRun({ prompt: 'ARGS1', sessionId: 'thread-123' }))).frames)[0]).args as string[];
    assert.deepEqual(cdx.slice(0, 2), ['exec', 'resume']); assert.ok(cdx.includes('thread-123')); assert.ok(cdx.includes('sandbox_mode="workspace-write"')); assert.ok(cdx.includes('model_providers.gw.wire_api="responses"'));
    const ro = JSON.parse(outs((await runFrames(r.url, goodRun({ prompt: 'ARGS2', options: { permissions: 'readonly' } }))).frames)[0]).args as string[];
    assert.ok(ro.includes('sandbox_mode="read-only"'));
    const qw = JSON.parse(outs((await runFrames(r.url, goodRun({ preset: 'qwen-code', prompt: 'ARGS3', sessionId: 'sess-9' }))).frames)[0]).args as string[];
    assert.ok(qw.join(' ').includes('--resume sess-9')); assert.equal(qw.at(-1), '--prompt=ARGS3'); assert.ok(qw.includes('yolo'));
    const qro = JSON.parse(outs((await runFrames(r.url, goodRun({ preset: 'qwen-code', prompt: 'ARGS4', options: { permissions: 'readonly' } }))).frames)[0]).args as string[];
    assert.ok(qro.includes('plan'));
    const oc = JSON.parse(outs((await runFrames(r.url, goodRun({ preset: 'opencode', prompt: 'ARGS5', sessionId: 'ses_1' }))).frames)[0]).args as string[];
    assert.ok(oc.join(' ').includes('-s ses_1')); assert.deepEqual(oc.slice(0, 4), ['run', '--format', 'json', '-m']); assert.equal(oc[4], 'gw/chat');
  } finally { r.close(); }
});

test('opencode gets its provider config through one environment variable, with the key by reference, never the key itself', async () => {
  const r = await startRunner();
  try {
    const env = JSON.parse(outs((await runFrames(r.url, goodRun({ preset: 'opencode', prompt: 'ENV' }))).frames)[0]).env as Record<string, string>;
    const cfg = JSON.parse(env.OPENCODE_CONFIG_CONTENT!);
    assert.equal(cfg.provider.gw.options.baseURL, 'http://gateway.test:4000/v1'); assert.equal(cfg.provider.gw.options.apiKey, '{env:TROPILLA_MODEL_KEY}');
    assert.ok(!env.OPENCODE_CONFIG_CONTENT!.includes('sk-test-key')); assert.equal(cfg.permission.bash, 'allow'); assert.equal(cfg.permission.webfetch, 'deny');
    const ro = JSON.parse(JSON.parse(outs((await runFrames(r.url, goodRun({ preset: 'opencode', prompt: 'ENV', options: { permissions: 'readonly' } }))).frames)[0]).env.OPENCODE_CONFIG_CONTENT);
    assert.equal(ro.permission.bash, 'deny'); assert.equal(ro.permission.edit, 'deny');
  } finally { r.close(); }
});

test('the key is blanked out of everything the runner relays, on stdout and stderr', async () => {
  const r = await startRunner();
  try {
    const x = await runFrames(r.url, goodRun({ prompt: 'LEAK', apiKey: 'sk-canary-AAAABBBBCCCC' }));
    const all = JSON.stringify(x.frames);
    assert.ok(!all.includes('sk-canary-AAAABBBBCCCC')); assert.ok(all.includes('[secret]'));
    assert.equal(exit(x.frames).code, 1);
  } finally { r.close(); }
});

test('a non-zero exit is reported with its code and what the agent said on stderr', async () => {
  const r = await startRunner();
  try {
    const x = await runFrames(r.url, goodRun({ prompt: 'EXIT:3' }));
    assert.deepEqual(exit(x.frames), { t: 'exit', code: 3, signal: null, reason: 'done' });
    assert.ok(x.frames.some((f) => f.t === 'err' && f.line === 'bad news'));
  } finally { r.close(); }
});

test('cancel kills the agent and everything it started, whether asked by the endpoint or by dropping the connection', async () => {
  const r = await startRunner();
  try {
    // 1. the cancel endpoint
    const res = await fetch(`${r.url}/v1/runs`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` }, body: JSON.stringify(goodRun({ prompt: 'HANG' })) });
    const reader = res.body!.getReader(); const dec = new TextDecoder(); let buf = ''; const frames: any[] = [];
    let child = 0, runId = '';
    while (!child) {
      const { value, done } = await reader.read(); if (done) break;
      buf += dec.decode(value, { stream: true });
      for (const l of buf.split('\n').slice(0, -1)) { const f = JSON.parse(l); frames.push(f); if (f.t === 'start') runId = f.runId; if (f.t === 'out') child = JSON.parse(f.line).child; }
      buf = buf.slice(buf.lastIndexOf('\n') + 1);
    }
    assert.ok(child && alive(child), 'the agent\'s child is running');
    assert.equal(r.active.size, 1);
    const c = await fetch(`${r.url}/v1/runs/${runId}/cancel`, { method: 'POST', headers: { authorization: `Bearer ${TOKEN}` } }); assert.equal(c.status, 202);
    for (;;) { const { value, done } = await reader.read(); if (done) break; buf += dec.decode(value, { stream: true }); }
    assert.ok(buf.includes('"reason":"cancelled"'), buf);
    await until(() => !alive(child) && !r.active.size, 'the agent and its child to end'); assert.equal(alive(child), false, 'the child died with the agent'); assert.equal(r.active.size, 0);
    assert.equal((await fetch(`${r.url}/v1/runs/${runId}/cancel`, { method: 'POST', headers: { authorization: `Bearer ${TOKEN}` } })).status, 404);

    // 2. the connection dropped (the hub aborted)
    const ac = new AbortController();
    const res2 = await fetch(`${r.url}/v1/runs`, { method: 'POST', signal: ac.signal, headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` }, body: JSON.stringify(goodRun({ prompt: 'HANG' })) });
    const rd = res2.body!.getReader(); let b2 = ''; let child2 = 0;
    while (!child2) { const { value } = await rd.read(); b2 += dec.decode(value, { stream: true }); const m = /"child\\":(\d+)/.exec(b2); if (m) child2 = Number(m[1]); }
    assert.ok(alive(child2)); ac.abort();
    await until(() => !alive(child2) && !r.active.size, 'the agent and its child to end');
    assert.equal(alive(child2), false); assert.equal(r.active.size, 0);
  } finally { r.close(); }
});

test('limits: a run over its time, silent for too long, or writing too much is stopped and says why; too many at once get 429', async () => {
  const t = await startRunner({ maxSeconds: 1 });
  try { assert.equal(exit((await runFrames(t.url, goodRun({ prompt: 'HANG' }))).frames).reason, 'timeout'); } finally { t.close(); }
  const i = await startRunner({ idleSeconds: 1 });
  try { assert.equal(exit((await runFrames(i.url, goodRun({ prompt: 'SILENT' }))).frames).reason, 'idle'); } finally { i.close(); }
  const o = await startRunner({ maxOutputBytes: 200_000 });
  try { const x = await runFrames(o.url, goodRun({ prompt: 'FLOOD' })); assert.equal(exit(x.frames).reason, 'output-limit'); assert.ok(x.frames.filter((f) => f.t === 'out').length < 100); } finally { o.close(); }
  const c = await startRunner({ maxConcurrent: 1 });
  try {
    const ac = new AbortController();
    const first = fetch(`${c.url}/v1/runs`, { method: 'POST', signal: ac.signal, headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` }, body: JSON.stringify(goodRun({ prompt: 'SILENT' })) });
    await first; // headers arrive once the run has started
    const second = await runFrames(c.url, goodRun({ prompt: 'hello' }));
    assert.equal(second.status, 429); assert.match(second.json.error, /too many runs/);
    ac.abort();
  } finally { c.close(); }
});

test('a long line is cut, not relayed whole', async () => {
  const r = await startRunner({ maxLineBytes: 1000 });
  try {
    const x = await runFrames(r.url, goodRun({ prompt: 'FLOOD' })); // 10 KB lines
    const first = x.frames.find((f) => f.t === 'out'); assert.ok(first.line.length < 1100); assert.ok(first.line.endsWith('[line cut]'));
  } finally { r.close(); }
});
