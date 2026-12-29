// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { PRESETS, type RunParams } from '../src/runner/presets.ts';
import { configFromEnv } from '../src/runner/server.ts';
import { test } from './harness.ts';

const API = 'https://api.anthropic.com';
const params = (over: Partial<RunParams> = {}): RunParams => ({ prompt: '--looks-like-a-flag', model: 'sonnet', baseUrl: API, apiKey: 'sk-ant-api03-x', home: '/h', cwd: '/w', extraOptions: {}, ...over });
const build = (over?: Partial<RunParams>) => PRESETS['claude-code']!.build(params(over));
const after = (args: string[], flag: string) => args[args.indexOf(flag) + 1];

test('read-only by default: read tools only, no shell, no settings or MCP from the workspace, the prompt after --', () => {
  const { args } = build();
  assert.equal(after(args, '--tools'), 'Read,Glob,Grep');
  assert.equal(after(args, '--disallowedTools'), 'Read(//proc/**)');
  assert.equal(after(args, '--setting-sources'), '');
  assert.ok(args.includes('--strict-mcp-config'));
  assert.ok(!args.join(' ').match(/Bash|dangerously|bare/));
  assert.deepEqual(args.slice(-2), ['--', '--looks-like-a-flag']);
});

test('permissions none gives no tools; workspace and full are refused', () => {
  assert.equal(after(build({ extraOptions: { permissions: 'none' } }).args, '--tools'), '');
  for (const permissions of ['workspace', 'full']) assert.throws(() => build({ extraOptions: { permissions } }), /read-only or without tools/);
});

test('an API key and a setup-token go into different variables, never both', () => {
  assert.equal(build().env.ANTHROPIC_API_KEY, 'sk-ant-api03-x');
  assert.equal(build().env.CLAUDE_CODE_OAUTH_TOKEN, undefined);
  const sub = build({ apiKey: 'sk-ant-oat01-y' }).env;
  assert.equal(sub.CLAUDE_CODE_OAUTH_TOKEN, 'sk-ant-oat01-y');
  assert.equal(sub.ANTHROPIC_API_KEY, undefined);
});

test('a setup-token is only ever sent to Anthropic; an API key may use a gateway', () => {
  assert.throws(() => build({ apiKey: 'sk-ant-oat01-y', baseUrl: 'https://gateway.example.com' }), /only sent to/);
  assert.throws(() => build({ apiKey: 'sk-ant-oat01-y', baseUrl: 'https://api.anthropic.com.example.com' }), /only sent to/);
  assert.equal(build({ baseUrl: 'https://gateway.example.com' }).env.ANTHROPIC_BASE_URL, 'https://gateway.example.com');
});

test('claude-code is never a default preset and never shares a runner', () => {
  const env = { RUNNER_TOKEN: 'x'.repeat(24) };
  assert.ok(!configFromEnv(env).presets.includes('claude-code'));
  assert.deepEqual(configFromEnv({ ...env, RUNNER_PRESETS: 'claude-code' }).presets, ['claude-code']);
  assert.throws(() => configFromEnv({ ...env, RUNNER_PRESETS: 'codex,claude-code' }), /runner of its own/);
});
