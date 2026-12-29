// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openclaw, redactFrame } from '../src/connectors/openclaw-ws.ts';
import { fakeGateway } from './fake-gateway.ts';
import { test } from './harness.ts';

process.env.TROPILLA_DATA_DIR ??= mkdtempSync(join(tmpdir(), 'oc-data-'));

// Diagnostics: what does the gateway really send? (A live OpenClaw run with reasoning on showed minutes of silence and no unmapped events.)
test('traceFile records every gateway event of a run, redacted, in the data directory; caps replaces the handshake capabilities', async () => {
  const gw = await fakeGateway({ token: 'gw-shared-secret-123' });
  const conn = openclaw({ id: 'oc', type: 'openclaw', options: { url: gw.url, token: 'gw-shared-secret-123', device: false, maxSeconds: 20, traceFile: '../../escape/trace.jsonl', caps: 'tool-events, thinking' } });
  try {
    for await (const _ of conn.run({ threadId: 'tr1', runId: 'r1', message: 'hello', history: [], signal: new AbortController().signal })) { /* drain */ }
  } finally { conn.close?.(); gw.close(); }
  const file = join(process.env.TROPILLA_DATA_DIR!, 'trace.jsonl');
  assert.ok(existsSync(file), 'written in the data directory, whatever path was given');
  const lines = readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(lines.length >= 5 && lines.every((l) => typeof l.at === 'string' && typeof l.event === 'string'));
  assert.ok(lines.some((l) => l.event === 'agent' && l.payload.stream === 'tool'), 'events before any mapping');
  assert.ok(lines.some((l) => l.event === 'chat' && l.payload.state === 'final'));
  assert.ok(!lines.some((l) => l.event === 'connect.challenge'), 'the handshake is not recorded');
  assert.ok(!readFileSync(file, 'utf8').includes('gw-shared-secret-123'));
  assert.deepEqual(gw.connects.at(-1).caps, ['tool-events', 'thinking']);
});

test('redactFrame blanks secret-looking keys and the shared secret, keeps the rest', () => {
  const clean = (s: string) => s.split('s3cr3t-value').join('***');
  assert.deepEqual(redactFrame({ auth: { deviceToken: 'x', role: 'op' }, text: 'key s3cr3t-value here', list: [{ apiKey: 'k', n: 1 }] }, clean),
    { auth: { deviceToken: '[redacted]', role: 'op' }, text: 'key *** here', list: [{ apiKey: '[redacted]', n: 1 }] });
});
