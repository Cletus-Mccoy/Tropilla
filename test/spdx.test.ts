// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from './harness.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    if (n === '__pycache__' || n === 'node_modules') return [];
    return statSync(p).isDirectory() ? walk(p) : [p];
  });

test('every source, test and tool file carries the Apache-2.0 SPDX identifier near the top', () => {
  const files = ['src', 'test', 'tools', 'scripts'].flatMap((d) => walk(join(root, d))).filter((f) => /\.(ts|py)$/.test(f));
  assert.ok(files.length > 20);
  const missing = files.filter((f) => !readFileSync(f, 'utf8').split('\n', 3).some((l) => l.includes('SPDX-License-Identifier: Apache-2.0')));
  assert.deepEqual(missing.map((f) => f.slice(root.length)), []);
  assert.match(readFileSync(join(root, 'web/index.html'), 'utf8').slice(0, 120), /SPDX-License-Identifier: Apache-2\.0/);
});
