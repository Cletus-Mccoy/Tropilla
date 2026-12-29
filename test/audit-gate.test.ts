// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { judge } from '../tools/audit.ts';
import { test } from './harness.ts';

const FAIL = new Set(['high', 'critical']);
const clean = JSON.stringify({ vulnerabilities: {}, metadata: {} });

test('no advisories passes', () => {
  const v = judge(clean, '', 'prod', FAIL);
  assert.equal(v.ok, true); assert.equal(v.unreachable, false);
});
test('a high or critical advisory fails, a moderate one is only noted', () => {
  const mk = (sev: string) => JSON.stringify({ vulnerabilities: { foo: { severity: sev } } });
  assert.equal(judge(mk('high'), '', 'prod', FAIL).ok, false);
  assert.equal(judge(mk('critical'), '', 'prod', FAIL).ok, false);
  const m = judge(mk('moderate'), '', 'prod', FAIL); assert.equal(m.ok, true); assert.match(m.lines.join('\n'), /note foo \(moderate\)/);
});
test('the development-tools report never fails (empty fail set)', () => {
  assert.equal(judge(JSON.stringify({ vulnerabilities: { foo: { severity: 'critical' } } }), '', 'dev', new Set()).ok, true);
});
test('an unreachable registry passes loudly instead of flaking', () => {
  const v = judge(JSON.stringify({ error: { code: 'ENOTFOUND', summary: 'request to https://registry.npmjs.org failed' } }), '', 'prod', FAIL);
  assert.equal(v.ok, true); assert.equal(v.unreachable, true); assert.match(v.lines[0]!, /could not be reached/);
  assert.equal(judge('', 'npm error network getaddrinfo EAI_AGAIN', 'prod', FAIL).unreachable, true);
});
test('an audit error that is not the network fails', () => {
  const v = judge(JSON.stringify({ error: { code: 'EUSAGE', summary: 'bad lock file' } }), '', 'prod', FAIL);
  assert.equal(v.ok, false);
});
