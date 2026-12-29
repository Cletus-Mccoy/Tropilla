// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { limit, test, until } from './harness.ts';

test('a test that hangs fails by name, the ones after it still run, and what it left open does not hold the file (card 55)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tropilla-harness-'));
  try {
    const file = join(dir, 'hang.test.ts');
    writeFileSync(file, `import { createServer } from 'node:http';
import { test } from ${JSON.stringify(new URL('./harness.ts', import.meta.url).href)};
test('hangs', async () => { await new Promise<void>((r) => createServer().listen(0, '127.0.0.1', () => r())); await new Promise(() => {}); });
test('comes after', () => {});
`);
    const env: NodeJS.ProcessEnv = { ...process.env, TEST_TIME_FACTOR: '0.01' }; delete env.NODE_TEST_CONTEXT; // a run of its own, not a part of this one
    const r = spawnSync(process.execPath, ['--test', '--test-reporter=tap', file], { env, encoding: 'utf8', timeout: limit(30_000) });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stdout, /not ok \d+ - hangs[\s\S]*test timed out after 600ms/);
    assert.match(r.stdout, /\n\s*ok \d+ - comes after/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('until says what it waited for when it gives up', async () => {
  await assert.rejects(until(() => false, 'the moon', 20), /timed out waiting for the moon/);
  let n = 0; await until(async () => ++n === 3, 'the third time');
});

test('every test file takes `test` from the harness, so every test has a limit', () => {
  const dir = new URL('./', import.meta.url);
  const without = readdirSync(dir).filter((f) => f.endsWith('.test.ts') && !/import \{[^}]*\btest\b[^}]*\} from '\.\/harness\.ts';/.test(readFileSync(new URL(f, dir), 'utf8')));
  assert.deepEqual(without, []);
});
