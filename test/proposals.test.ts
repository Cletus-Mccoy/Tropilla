// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { HubConfig } from '../src/core/config.ts';
import type { AnyStoredEvent } from '../src/core/events.ts';
import { cleanProjectName } from '../src/core/manager.ts';
import { createHub } from '../src/server/index.ts';
import { Store } from '../src/server/store.ts';
import { test } from './harness.ts';

async function fakeLlm(reply: (body: any) => string) {
  const seen: any[] = [];
  const server: Server = createServer(async (req, res) => {
    let s = ''; for await (const c of req) s += c;
    const body = JSON.parse(s); seen.push(body);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ model: 'fake', choices: [{ message: { role: 'assistant', content: reply(body) } }] }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { seen, baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`, close: () => { server.closeAllConnections(); server.close(); } };
}

function seedChat(store: Store, id: string, title: string) {
  store.createThread(id, 'a', title);
  store.append({ type: 'USER_MESSAGE', text: `question about ${title}`, seq: store.nextSeq(id), threadId: id, runId: 'r', ts: 1000 } as AnyStoredEvent);
  store.append({ type: 'TEXT_MESSAGE_START', messageId: 'm', role: 'assistant', seq: store.nextSeq(id), threadId: id, runId: 'r', ts: 1000 } as AnyStoredEvent);
}

async function hub(llm: { baseUrl: string }, store = new Store(':memory:'), threshold = 80) {
  store.setSetting('manager', JSON.stringify({ enabled: true, baseUrl: llm.baseUrl, model: 'small', autoOrganize: false, autoThreshold: threshold }));
  const cfg: HubConfig = { host: '127.0.0.1', port: 0, dataDir: ':memory:', allowedHosts: [], agents: [] };
  const { server } = await createHub(cfg, { store });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const call = async (method: string, path: string, body?: unknown) => {
    const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, json: await r.json() as any };
  };
  return { store, call, close: () => { server.closeAllConnections(); server.close(); } };
}

const proposal = (name: string, ids: [string, number][]) => ({ name, description: `about ${name}`, members: ids.map(([id, confidence]) => ({ id, confidence })) });

test('cleanProjectName keeps one short plain line', () => {
  assert.equal(cleanProjectName('  "**Home backups**".  '), 'Home backups');
  assert.equal(cleanProjectName('x'.repeat(41)), undefined);
  assert.equal(cleanProjectName(7), undefined);
});

test('proposals: generated, thresholded, accepted into a project, logged and undoable', async () => {
  const store = new Store(':memory:');
  for (const [id, t] of [['a', 'Nightly backup'], ['b', 'Restic offsite'], ['c', 'Backup restore test'], ['d', 'Weak fit'], ['e', 'Pizza dough']]) seedChat(store, id!, t!);
  const llm = await fakeLlm(() => JSON.stringify({ proposals: [
    proposal('Backups', [['a', 0.95], ['b', 0.9], ['c', 0.85], ['d', 0.4], ['zzz', 0.99]]),
    proposal('Cooking', [['e', 0.99], ['a', 0.99]]), // too small, and a is already used
  ] }));
  const h = await hub(llm, store);
  try {
    const r = await h.call('POST', '/api/manage/proposals');
    assert.equal(r.status, 200);
    assert.equal(r.json.proposals.length, 1, 'the thin cluster is not offered');
    const p = r.json.proposals[0];
    assert.deepEqual(p.members.map((m: any) => m.threadId).sort(), ['a', 'b', 'c'], 'below the threshold and invented ids are left out');
    const sent = llm.seen[0].messages.map((m: any) => m.content).join('\n');
    assert.match(sent, /Nightly backup/); assert.doesNotMatch(sent, /an answer/, 'only titles and the first user turns are sent');
    assert.equal(h.store.listProjects().length, 0, 'a proposal creates nothing by itself');

    const ok = await h.call('POST', `/api/manage/proposals/${p.id}/accept`, { name: 'Backup stuff' });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.project.name, 'Backup stuff');
    assert.equal(ok.json.moves.length, 3);
    assert.equal(h.store.getThread('a')?.projectId, ok.json.project.id);
    assert.equal(h.store.getThread('a')?.projectSource, 'auto');
    assert.equal((await h.call('GET', '/api/auto/moves')).json.moves.length, 3, 'in the audit log');
    assert.equal((await h.call('GET', '/api/manage/proposals')).json.proposals.length, 0);
    assert.equal((await h.call('POST', `/api/manage/proposals/${p.id}/accept`)).status, 409, 'not twice');

    const undo = await h.call('POST', `/api/manage/proposals/${p.id}/undo`);
    assert.equal(undo.status, 200);
    assert.equal(h.store.getThread('a')?.projectId, null);
    assert.equal(h.store.listProjects().length, 0, 'the empty project is removed again');
    assert.equal((await h.call('POST', `/api/manage/proposals/${p.id}/undo`)).status, 409);
  } finally { h.close(); llm.close(); }
});

test('a dismissed proposal is remembered and not offered again; chats filed meanwhile shrink it', async () => {
  const store = new Store(':memory:');
  for (const id of ['a', 'b', 'c', 'd']) seedChat(store, id, `Chat ${id}`);
  const llm = await fakeLlm(() => JSON.stringify({ proposals: [proposal('Alpha', [['a', 0.9], ['b', 0.9], ['c', 0.9], ['d', 0.9]])] }));
  const h = await hub(llm, store);
  try {
    const first = (await h.call('POST', '/api/manage/proposals')).json.proposals[0];
    assert.equal((await h.call('POST', `/api/manage/proposals/${first.id}/dismiss`)).status, 200);
    assert.equal((await h.call('POST', `/api/manage/proposals/${first.id}/dismiss`)).status, 404);
    assert.equal((await h.call('POST', '/api/manage/proposals')).json.proposals.length, 0, 'same members: remembered');
    assert.match(JSON.stringify(llm.seen[1].messages), /Alpha/, 'the dismissed name is passed on to the model');
    // a new cluster is accepted only while three of its chats are still unsorted
    store.createProject('p', 'Mine');
    llm.seen.length = 0;
    const again = await fakeLlm(() => JSON.stringify({ proposals: [proposal('Beta', [['a', 0.9], ['b', 0.9], ['c', 0.9]])] }));
    await h.call('PUT', '/api/settings', { manager: { enabled: true, baseUrl: again.baseUrl, model: 'small', autoOrganize: false, autoThreshold: 80 } });
    const beta = (await h.call('POST', '/api/manage/proposals')).json.proposals[0];
    store.setThreadProject('a', 'p');
    assert.equal((await h.call('GET', '/api/manage/proposals')).json.proposals.length, 0, 'two left: hidden');
    assert.equal((await h.call('POST', `/api/manage/proposals/${beta.id}/accept`)).status, 409);
    again.close();
  } finally { h.close(); llm.close(); }
});

test('proposals need the management LLM and at least three unsorted chats', async () => {
  const store = new Store(':memory:');
  const cfg: HubConfig = { host: '127.0.0.1', port: 0, dataDir: ':memory:', allowedHosts: [], agents: [] };
  const { server } = await createHub(cfg, { store });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    assert.equal((await fetch(base + '/api/manage/proposals', { method: 'POST' })).status, 503);
  } finally { server.closeAllConnections(); server.close(); }
  const llm = await fakeLlm(() => '{"proposals":[]}');
  seedChat(store, 'a', 'Only one');
  const h = await hub(llm, store);
  try {
    const r = await h.call('POST', '/api/manage/proposals');
    assert.equal(r.status, 200); assert.match(r.json.note, /at least 3/); assert.equal(llm.seen.length, 0, 'no model call for a handful of chats');
  } finally { h.close(); llm.close(); }
});
