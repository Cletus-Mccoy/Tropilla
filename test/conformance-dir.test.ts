// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { conformDirectory } from '../tools/conformance.ts';
import { formatReport } from '../src/core/conformance.ts';
import { test } from './harness.ts';

const manifest = (id: string, caps: string[] = ['stream', 'history-hub']) => JSON.stringify({ id, name: id, version: '1.0.0', apiVersion: 1, entry: './index.mjs', capabilities: caps, config: { type: 'object', properties: { baseUrl: { type: 'string' }, apiKey: { type: 'string', 'x-secret': true } }, required: ['baseUrl', 'apiKey'] } });
// The connector asks a tiny HTTP backend (started by conformance.mjs) and turns the answer into events. `leaky` puts the upstream's error body into its error.
const module = (leaky: boolean) => `
export default { create(ctx) { return {
  async *run({ signal }) {
    const key = await ctx.secret('apiKey');
    const res = await fetch(ctx.options.baseUrl + '/chat', { signal, headers: { authorization: 'Bearer ' + key } });
    const body = await res.text();
    if (!res.ok) throw new Error('upstream ' + res.status + ': ' + ${leaky ? 'body' : "body.replaceAll(key, '***')"});
    yield { type: 'TEXT_MESSAGE_START', messageId: 'm', role: 'assistant' };
    yield { type: 'TEXT_MESSAGE_CONTENT', messageId: 'm', delta: body };
    yield { type: 'TEXT_MESSAGE_END', messageId: 'm' };
  } }; } };
`;
const scenarios = `
import { createServer } from 'node:http';
const backend = (handler) => new Promise((resolve) => { const s = createServer(handler); s.listen(0, '127.0.0.1', () => resolve({ url: 'http://127.0.0.1:' + s.address().port, close: () => { s.closeAllConnections(); s.close(); } })); });
export default async function ({ canary }) {
  const key = canary('key');
  const start = (handler, env) => async () => { const b = await backend(handler); return { options: { baseUrl: b.url, ...(env ? { apiKeyEnv: 'CONF_TEST_KEY' } : { apiKey: key }) }, ...(env ? { env: { CONF_TEST_KEY: key } } : {}), stop: b.close }; };
  return { canaries: [key], scenarios: [
    { name: 'a normal answer', expect: 'finish', start: start((q, r) => { r.end('hello'); }) },
    { name: 'the upstream refuses and echoes the request', expect: 'fail', start: start((q, r) => { r.writeHead(401); r.end(JSON.stringify(q.headers)); }, true) },
    { name: 'silent upstream, cancelled', expect: 'cancel', cancelAfterEvents: 0, start: start(() => undefined) },
  ] };
}
`;
function dir(id: string, leaky: boolean, withScenarios = true, caps?: string[]) {
  const d = mkdtempSync(join(tmpdir(), 'conf-dir-'));
  mkdirSync(join(d, id));
  writeFileSync(join(d, id, 'connector.json'), manifest(id, caps));
  writeFileSync(join(d, id, 'index.mjs'), module(leaky));
  if (withScenarios) writeFileSync(join(d, id, 'conformance.mjs'), scenarios);
  return d;
}

test('tools/conformance: a clean connector in a directory conforms', async () => {
  const r = await conformDirectory(dir('clean', false), 'clean');
  assert.ok(r.report?.ok, r.error ?? formatReport(r.report!));
  assert.ok(r.report!.checks.length >= 9);
});

test('tools/conformance: a connector that echoes the upstream error fails the secret check, and the report says where', async () => {
  const r = await conformDirectory(dir('leaky', true), 'leaky');
  assert.equal(r.report?.ok, false);
  const bad = r.report!.checks.filter((c) => !c.ok);
  assert.ok(bad.some((c) => c.check === 'no secret leaks' && /in the error/.test(c.detail ?? '')), formatReport(r.report!));
  assert.ok(!formatReport(r.report!, true).includes('CANARY-'), 'the report never prints a canary value');
});

test('tools/conformance: without conformance.mjs only the declaration is checked; a capability that lies fails', async () => {
  const ok = await conformDirectory(dir('plain', false, false), 'plain');
  assert.equal(ok.declarationOnly, true);
  assert.ok(ok.report?.ok, formatReport(ok.report!));
  const lie = await conformDirectory(dir('liar', false, false, ['stream', 'stop']), 'liar');
  assert.equal(lie.report?.ok, false);
  assert.ok(lie.report!.checks.some((c) => c.check === 'capability stop' && !c.ok));
});

test('tools/conformance: an unknown connector or one that did not load is reported, not thrown', async () => {
  const r = await conformDirectory(dir('here', false), 'missing');
  assert.match(r.error ?? '', /no connector "missing"/);
});
