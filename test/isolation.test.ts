// SPDX-License-Identifier: Apache-2.0
// Multi-user isolation (card 52, docs/AUTH.md stage 3 step 1): user B can never list, read, stream, search, change, delete or undo anything
// of user A, whichever way B authenticates (an API token or a browser session), and a member cannot reach the hub-wide admin routes.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { HubConfig } from '../src/core/config.ts';
import type { AnyStoredEvent } from '../src/core/events.ts';
import { adminOnly, createHub } from '../src/server/index.ts';
import { Jobs } from '../src/server/jobs.ts';
import { Store } from '../src/server/store.ts';
import { fakeOidc, signIn } from './fake-oidc.ts';

const TOKEN = 'isolation-test-token-0123456789';
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const SECRET = 'zanzibar'; // a word only user A ever typed

/** A fake OpenAI-compatible endpoint that records what it was sent. */
async function fakeLlm() {
  const seen: string[] = [];
  const server: Server = createServer(async (req, res) => {
    let s = ''; for await (const c of req) s += c;
    seen.push(s);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ model: 'fake', choices: [{ message: { role: 'assistant', content: JSON.stringify({ projectId: null, confidence: 0, reason: 'none', title: 'A title' }) } }] }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { seen, baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`, close: () => { server.closeAllConnections(); server.close(); } };
}

function seedChat(store: Store, id: string, owner: string, title: string, text: string, projectId: string | null = null) {
  store.createThread(id, 'd', title, projectId, owner);
  const ev = (e: object) => store.append({ ...e, seq: store.nextSeq(id), threadId: id, runId: 'r', ts: 1000 } as AnyStoredEvent);
  ev({ type: 'USER_MESSAGE', text });
  ev({ type: 'TEXT_MESSAGE_START', messageId: 'm', role: 'assistant' });
  ev({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'm', delta: `an answer about ${text}` });
  ev({ type: 'TEXT_MESSAGE_END', messageId: 'm' });
  ev({ type: 'RUN_FINISHED' });
}

async function setup(o: { bRole?: 'admin' | 'member' } = {}) {
  const llm = await fakeLlm();
  const store = new Store(':memory:');
  store.setSetting('manager', JSON.stringify({ enabled: true, baseUrl: llm.baseUrl, model: 'small', retries: 0, ratePerMin: 60_000_000, autoOrganize: false, autoTitle: false }));
  const A = store.ownerId, B = store.createUser({ name: 'Brother', role: o.bRole ?? 'member' }).id;
  // A's world: a project, chats in and out of it, an automatic move and rename, an open proposal, an API token.
  const pa = store.createProject('pa', 'A secret project', A).id;
  seedChat(store, 'a1', A, 'A private plan', `the ${SECRET} plan`, pa);
  for (const i of [2, 3, 4, 5]) seedChat(store, `a${i}`, A, `A unsorted ${i}`, `more ${SECRET} ${i}`);
  store.createProject('pa2', 'A second project', A);
  const move = store.autoMove('a5', 'pa2', 0.99, 'fits')!;
  const rename = store.autoTitle('a3', 'A renamed chat')!;
  const [aProp] = store.storeProposals([{ name: 'A proposal', description: 'd', members: ['a2', 'a3', 'a4'].map((threadId) => ({ threadId, confidence: 0.9 })) }], A);
  assert.ok(move && rename && aProp, 'fixture');
  const aTok = store.createApiToken('a-script', sha('tpk_a_token_0123456789'), Date.now(), { userId: A });
  // B's world: one chat and one project of their own, an API token and a browser session.
  store.createProject('pb', 'B project', B);
  store.setAgentGrants(B, ['d']); // B may use the agent, so what is tested here is ownership alone
  seedChat(store, 'b1', B, 'B chat', 'hello from b');
  store.createApiToken('b-script', sha('tpk_b_token_0123456789'), Date.now(), { userId: B });
  store.createAuthSession(sha('b-session-id-0123456789abcdef'), Date.now(), 86_400_000, 'test', B);

  // Sign-in with OpenID Connect (docs/AUTH.md stage 3): a local provider, so B can also hold a session that the provider's sign-in opened.
  const idp = await fakeOidc(), secretFile = join(mkdtempSync(join(tmpdir(), 'hub-iso-')), 'secret'); writeFileSync(secretFile, idp.clientSecret);
  const cfg: HubConfig = { host: '127.0.0.1', port: 0, dataDir: ':memory:', allowedHosts: [], agents: [{ id: 'd', type: 'demo', options: {} }],
    oidc: { issuer: idp.issuer, clientId: idp.clientId, clientSecretFile: secretFile, publicUrl: 'http://hub.test', allowHttp: true } };
  const { server } = await createHub(cfg, { store, token: TOKEN, auto: { tickMs: 60_000 } });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const inv = await fetch(`${base}/api/users/${B}/invite`, { method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }, body: '{}' });
  idp.next = { sub: 'brother-at-the-provider', email: 'b@example.test', email_verified: true };
  const bOidcSession = await signIn(base, { invite: new URL((await inv.json()).url).searchParams.get('invite')! });
  assert.equal(bOidcSession.location, '/', 'fixture: B signed in with the provider');
  const as = (headers: Record<string, string>) => async (method: string, path: string, body?: unknown) => {
    const r = await fetch(base + path, { method, headers: { ...headers, ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(method !== 'GET' ? { origin: base } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    if ((r.headers.get('content-type') ?? '').startsWith('text/event-stream')) { await r.body?.cancel(); return { status: r.status, json: undefined, text: '' }; } // a stream that opened is a leak: report it, do not wait on it
    const text = await r.text(); let json: any; try { json = JSON.parse(text); } catch { json = undefined; }
    return { status: r.status, json, text };
  };
  return {
    store, llm, A, B, move, rename, aProp: aProp!, aTok,
    asA: as({ authorization: `Bearer ${TOKEN}` }),
    bToken: as({ authorization: 'Bearer tpk_b_token_0123456789' }),
    bCookie: as({ cookie: 'tropilla_session=b-session-id-0123456789abcdef' }),
    bOidc: as({ cookie: bOidcSession.cookie }),
    close: () => { llm.close(); idp.close(); server.closeAllConnections(); server.close(); },
  };
}

test('migration: everything that predates accounts belongs to the owner, the first admin, and stays theirs on every restart', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-own-'));
  const db = new DatabaseSync(join(dir, 'hub.db'));
  db.exec(`
    CREATE TABLE threads (id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, title TEXT NOT NULL, created_at INTEGER NOT NULL);
    CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER NOT NULL);
    CREATE TABLE events (thread_id TEXT NOT NULL, seq INTEGER NOT NULL, run_id TEXT NOT NULL, type TEXT NOT NULL, json TEXT NOT NULL, ts INTEGER NOT NULL, PRIMARY KEY (thread_id, seq));
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE auth_sessions (id_hash TEXT PRIMARY KEY, created_at INTEGER NOT NULL, last_seen INTEGER NOT NULL, expires_at INTEGER NOT NULL, ua TEXT);
    CREATE TABLE api_tokens (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, hash TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL, last_used INTEGER, revoked_at INTEGER);
    INSERT INTO threads VALUES ('t-old', 'd', 'An old chat', 1);
    INSERT INTO projects VALUES ('p-old', 'An old project', 1);
    INSERT INTO api_tokens (name, hash, created_at) VALUES ('old-script', 'hash-old', 1);
    INSERT INTO auth_sessions VALUES ('sess-old', 1, ${Date.now()}, ${Date.now() + 86_400_000}, 'ua');
  `);
  db.close();
  const s = new Store(dir);
  const owner = s.getUser(s.ownerId)!;
  assert.equal(owner.role, 'admin');
  assert.deepEqual(s.listUsers().map((u) => u.id), [s.ownerId], 'exactly one user: the owner');
  assert.equal(s.getThread('t-old')!.ownerId, s.ownerId);
  assert.ok(s.getThread('t-old', s.ownerId)); assert.ok(s.getProject('p-old', s.ownerId));
  assert.equal(s.useApiToken('hash-old', Date.now())!.userId, s.ownerId, 'old API tokens act as the owner');
  assert.equal(s.touchAuthSession('sess-old', Date.now(), 86_400_000), s.ownerId, 'old sessions stay signed in, as the owner');
  const other = s.createUser({ name: 'Second admin', role: 'admin' });
  assert.equal(s.getThread('t-old', other.id), undefined, 'another admin does not inherit the data');
  const again = new Store(dir);
  assert.equal(again.ownerId, s.ownerId, 'the owner is pinned: a restart never picks another admin');
  assert.equal(again.listUsers().length, 2);
});

test('the matrix: user B never sees or touches user A, through an API token, a browser session or a session from the provider sign-in', async () => {
  const h = await setup();
  try {
    // A sees their own things (the fixture is sound).
    assert.ok((await h.asA('GET', '/api/threads')).json.some((t: any) => t.id === 'a1'));
    assert.ok((await h.asA('GET', `/api/search?q=${SECRET}`)).json.hits.length > 0);
    for (const [how, b] of [['api token', h.bToken], ['session', h.bCookie], ['oidc session', h.bOidc]] as const) {
      const lists = JSON.stringify([
        (await b('GET', '/api/threads')).json, (await b('GET', '/api/projects')).json, (await b('GET', '/api/overview')).json,
        (await b('GET', '/api/activity')).json, (await b('GET', '/api/auto/moves')).json, (await b('GET', '/api/auto/titles')).json,
        (await b('GET', '/api/manage/proposals')).json,
      ]);
      assert.doesNotMatch(lists, /"a[1-5]"|"pa2?"|A private|A secret|A unsorted|A renamed|A proposal|zanzibar/, `${how}: no list shows anything of A`);
      assert.deepEqual((await b('GET', `/api/search?q=${SECRET}`)).json.hits, [], `${how}: search finds nothing of A`);
      assert.deepEqual((await b('GET', '/api/search?q=private')).json.hits, [], `${how}: not even by title`);
      assert.match(lists, /B chat/, `${how}: B sees their own chat`);
      for (const p of ['events', 'state', 'stats', 'options', 'subagents']) assert.equal((await b('GET', `/api/threads/a1/${p}`)).status, 404, `${how}: GET ${p}`);
      for (const p of ['cancel', 'nudge', 'reset', 'sync']) assert.equal((await b('POST', `/api/threads/a1/${p}`, {})).status, 404, `${how}: POST ${p}`);
      assert.equal((await b('PUT', '/api/threads/a1/options', { options: {} })).status, 404);
      assert.equal((await b('PATCH', '/api/threads/a1', { title: 'mine now' })).status, 404);
      assert.equal((await b('PATCH', '/api/threads/b1', { projectId: 'pa' })).status, 400, `${how}: cannot file own chat into A's project`);
      assert.equal((await b('DELETE', '/api/threads/a1')).status, 404);
      assert.equal((await b('PATCH', '/api/projects/pa', { name: 'mine now' })).status, 404);
      assert.equal((await b('DELETE', '/api/projects/pa')).status, 404);
      assert.equal((await b('POST', '/api/runs', { agentId: 'd', threadId: 'a1', message: 'hi' })).status, 404, `${how}: cannot post into A's chat`);
      assert.equal((await b('POST', '/api/runs', { agentId: 'd', message: 'hi', projectId: 'pa' })).status, 400, `${how}: cannot start a chat in A's project`);
      assert.equal((await b('POST', `/api/auto/moves/${h.move.id}/undo`)).status, 404);
      assert.equal((await b('POST', `/api/auto/titles/${h.rename.id}/undo`)).status, 404);
      for (const act of ['dismiss', 'undo']) assert.equal((await b('POST', `/api/manage/proposals/${h.aProp.id}/${act}`, {})).status, 404, `${how}: proposal ${act}`);
      assert.equal((await b('POST', `/api/manage/proposals/${h.aProp.id}/accept`, {})).status, 409, `${how}: accepting A's proposal finds nothing`);
      assert.equal((await b('POST', '/api/manage/suggest-title', { threadId: 'a1' })).status, 404);
      assert.equal((await b('POST', '/api/manage/suggest-project', { threadId: 'a1' })).status, 404);
    }
    // Nothing of A changed, and nothing of A reached the management LLM on B's behalf.
    const a1 = h.store.getThread('a1')!;
    assert.deepEqual([a1.title, a1.projectId, h.store.getProject('pa')!.name], ['A private plan', 'pa', 'A secret project']);
    assert.equal(h.store.listProposals(3, h.A).length, 1, 'A’s proposal is still open');
    assert.equal(h.store.getAutoMove(h.move.id)!.undoneAt, null); assert.equal(h.store.getTitleChange(h.rename.id)!.undoneAt, null);
    assert.equal(h.store.listThreads().filter((t) => t.ownerId === h.B).length, 1, 'B made no chat in A’s project');
    assert.equal((await h.bOidc('GET', '/api/users')).status, 403, 'the provider sign-in gives B no admin rights');
    assert.ok(!h.llm.seen.some((s) => s.includes(SECRET)), 'no text of A was sent to the LLM');
  } finally { h.close(); }
});

test('organize jobs and proposals only ever look at the caller’s own chats and projects', async () => {
  const h = await setup();
  try {
    const aJob = await h.asA('POST', '/api/manage/jobs', { type: 'organize' });
    assert.equal(aJob.status, 202);
    const wait = async (call: typeof h.asA, id: string) => { for (let i = 0; i < 200; i++) { const j = (await call('GET', `/api/manage/jobs/${id}`)).json.job; if (j.status !== 'running') return j; await new Promise((r) => setTimeout(r, 15)); } throw new Error('job did not finish'); };
    await wait(h.asA, aJob.json.job.id);
    assert.equal((await h.bCookie('GET', `/api/manage/jobs/${aJob.json.job.id}`)).status, 404, 'A’s job is unknown to B');
    assert.equal((await h.bCookie('GET', '/api/manage/jobs/latest')).status, 404, 'B has no latest job');
    const before = h.llm.seen.length;
    const bJob = await h.bCookie('POST', '/api/manage/jobs', { type: 'organize' });
    assert.equal(bJob.status, 202);
    const done = await wait(h.bCookie, bJob.json.job.id);
    assert.deepEqual(done.results.map((r: any) => r.threadId), ['b1'], 'B’s job covers only B’s chat');
    assert.ok(!h.llm.seen.slice(before).some((s) => s.includes(SECRET) || s.includes('A secret project')), 'neither A’s chats nor A’s project names were sent for B');
    const props = await h.bCookie('POST', '/api/manage/proposals');
    assert.equal(props.status, 200); assert.deepEqual(props.json.proposals, [], 'B has fewer than three unsorted chats of their own');
  } finally { h.close(); }
});

test('API tokens belong to their user: listed, created and revoked only by them', async () => {
  const h = await setup();
  try {
    const bList = await h.bCookie('GET', '/api/tokens');
    assert.deepEqual(bList.json.tokens.map((t: any) => t.name), ['b-script']);
    assert.equal((await h.bCookie('DELETE', `/api/tokens/${h.aTok}`)).status, 404, 'B cannot revoke A’s token');
    assert.ok(h.store.useApiToken(sha('tpk_a_token_0123456789'), Date.now()), 'A’s token still works');
    const made = await h.bCookie('POST', '/api/tokens', { name: 'b-new' });
    assert.equal(made.status, 201);
    assert.equal(h.store.useApiToken(sha(made.json.token), Date.now())!.userId, h.B, 'a token B makes acts as B');
    assert.ok(!(await h.asA('GET', '/api/tokens')).json.tokens.some((t: any) => t.name.startsWith('b-')), 'A does not see B’s tokens');
  } finally { h.close(); }
});

test('the audit log names the user who acted', async () => {
  const h = await setup();
  try {
    await h.bCookie('POST', '/api/tokens', { name: 'b-audit' });
    await h.asA('DELETE', '/api/threads/a4');
    const entries = (await h.asA('GET', '/api/audit')).json.entries as { kind: string; user: string; actor: string }[];
    assert.equal(entries.find((e) => e.kind === 'token_created')!.user, h.B);
    assert.equal(entries.find((e) => e.kind === 'thread_deleted')!.user, h.A);
  } finally { h.close(); }
});

test('a member cannot use the hub-wide admin routes; another admin can, but still sees only their own chats', async () => {
  const h = await setup();
  try {
    const admin: [string, string, unknown?][] = [
      ['GET', '/api/audit'], ['GET', '/api/settings'], ['PUT', '/api/settings', { auto: { autoOrganize: true } }], ['POST', '/api/manage/test', {}],
      ['GET', '/api/stats'], ['DELETE', '/api/stats'], ['PUT', '/api/stats/settings', { retentionDays: 30 }], ['GET', '/api/runners'], ['GET', '/api/connectors'],
      ['PUT', '/api/update', { enabled: false }], ['POST', '/api/agents', { id: 'x', type: 'demo' }], ['DELETE', '/api/agents/d'],
      ['GET', '/api/agents/d/settings'], ['PUT', '/api/agents/d/settings', { options: { a: 1 } }], ['GET', '/api/agents/d/secrets'], ['PUT', '/api/agents/d/secrets/apiKey', { value: 'x' }],
      ['PUT', '/api/agents/d/enabled', { enabled: false }], ['PUT', '/api/agents/d/prefs', { name: 'x' }],
    ];
    for (const [m, p, body] of admin) for (const b of [h.bCookie, h.bOidc]) assert.equal((await b(m, p, body)).status, 403, `${m} ${p}`);
    for (const [m, p, body] of [['POST', `/api/users/${h.A}/invite`, {}], ['DELETE', `/api/users/${h.A}/identities`], ['PUT', '/api/auth/signup', { mode: 'approval' }]] as const) assert.equal((await h.bOidc(m, p, body)).status, 403, `${m} ${p}: a member cannot hand out or take sign-ins`);
    for (const p of ['/api/agents', '/api/connector-types', '/api/agent-mode', '/api/update', '/api/agents/d/chat-options']) assert.equal((await h.bCookie('GET', p)).status, 200, `GET ${p} is for everyone`);
  } finally { h.close(); }
  const g = await setup({ bRole: 'admin' });
  try {
    assert.equal((await g.bCookie('GET', '/api/audit')).status, 200, 'an admin reads the audit log');
    assert.equal((await g.bCookie('GET', '/api/threads/a1/events')).status, 404, 'but not another user’s chat');
    assert.doesNotMatch(JSON.stringify((await g.bCookie('GET', '/api/threads')).json), /A private/);
  } finally { g.close(); }
});

test('the admin-only list covers what it should and nothing a member needs', () => {
  for (const [m, p] of [['POST', '/api/users/x/invite'], ['DELETE', '/api/users/x/identities'], ['PUT', '/api/auth/signup'], ['GET', '/api/audit'], ['PUT', '/api/update'], ['POST', '/api/agents'], ['DELETE', '/api/agents/x'], ['GET', '/api/agents/x/secrets'], ['DELETE', '/api/agents/x/secrets/apiKey'], ['GET', '/api/agents/x/settings']]) assert.ok(adminOnly(p!, m!), `${m} ${p}`);
  for (const [m, p] of [['GET', '/api/agents'], ['GET', '/api/update'], ['GET', '/api/agents/x/chat-options'], ['POST', '/api/runs'], ['GET', '/api/threads'], ['GET', '/api/connectors/x/check'], ['POST', '/api/tokens']]) assert.ok(!adminOnly(p!, m!), `${m} ${p}`);
});

test('a disabled user is signed out everywhere: sessions and API tokens stop working', async () => {
  const h = await setup();
  try {
    assert.equal((await h.bToken('GET', '/api/threads')).status, 200);
    h.store.setUserDisabled(h.B, true);
    assert.equal((await h.bToken('GET', '/api/threads')).status, 401);
    assert.equal((await h.bCookie('GET', '/api/threads')).status, 401);
    assert.equal((await h.bOidc('GET', '/api/threads')).status, 401);
    h.store.setUserDisabled(h.B, false);
    assert.equal((await h.bCookie('GET', '/api/threads')).status, 200);
    assert.equal((await h.bOidc('GET', '/api/threads')).status, 200);
  } finally { h.close(); }
});

test('the jobs list answers per user', () => {
  const s = new Store(':memory:'), b = s.createUser({ name: 'b', role: 'member' }).id;
  const jobs = new Jobs(s);
  const fake = { suggestProject: async () => ({ projectId: null, confidence: 0, reason: '' }) } as any;
  s.createProject('pa', 'A', s.ownerId);
  const j = jobs.startOrganize(s, fake, 60_000 * 1000);
  assert.equal(jobs.get(j.id, s.ownerId)?.id, j.id);
  assert.equal(jobs.get(j.id, b), undefined);
  assert.equal(jobs.get('latest', b), undefined);
  assert.equal(jobs.get('latest', s.ownerId)?.id, j.id);
});
