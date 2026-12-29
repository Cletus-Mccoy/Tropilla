// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { licenseOk, readDeps, report } from '../tools/licenses.ts';
import { test } from './harness.ts';

test('permissive licences pass; copyleft, unknown and missing ones fail', () => {
  for (const ok of ['MIT', 'Apache-2.0', 'ISC', 'BSD-3-Clause', '(MIT OR Apache-2.0)', 'MIT AND BSD-2-Clause', '(MIT AND (ISC OR GPL-3.0))', 'Apache-2.0+']) assert.equal(licenseOk(ok), true, ok);
  for (const bad of ['GPL-3.0', 'AGPL-3.0-only', 'LGPL-2.1', 'MPL-2.0', 'SSPL-1.0', 'UNLICENSED', '(none)', '', undefined, 'MIT AND GPL-2.0', '(GPL-2.0 OR LGPL-3.0)', 'SEE LICENSE IN file']) assert.equal(licenseOk(bad), false, String(bad));
});

test('the project\'s own lockfile passes the gate and docs/THIRD-PARTY.md matches it', async () => {
  const { readFileSync } = await import('node:fs');
  const deps = readDeps(fileURLToPath(new URL('../package-lock.json', import.meta.url)));
  assert.ok(deps.length > 0);
  assert.deepEqual(deps.filter((d) => !licenseOk(d.license)), []);
  assert.equal(readFileSync(new URL('../docs/THIRD-PARTY.md', import.meta.url), 'utf8'), report(deps), 'regenerate with `npm run licenses`');
  assert.deepEqual(deps.filter((d) => !d.dev).map((d) => d.name), ['jose', 'oauth4webapi', 'openid-client'], 'the only production dependency is the OpenID Connect client (and its two dependencies)');
});
