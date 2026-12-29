// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { builtinConnectors } from '../src/connectors/index.ts';
import { loadConfig } from '../src/core/config.ts';
import type { AgentConfig } from '../src/core/connector.ts';
import { createHub } from '../src/server/index.ts';
import { Store } from '../src/server/store.ts';
import { test } from './harness.ts';

const read = (f: string) => readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
const env = read('.env.example');
const compose = read('docker-compose.example.yml');
const example = JSON.parse(read('config.example.json')) as Record<string, any>;

test('.env.example names the token, the management key and one key per connector type', () => {
  for (const v of ['TROPILLA_TOKEN', 'TROPILLA_MANAGER_KEY', 'OPENAI_COMPAT_API_KEY', 'HERMES_API_KEY', 'AGENT_ZERO_PASSWORD', 'OPENCLAW_GATEWAY_TOKEN']) assert.match(env, new RegExp(`^${v}=`, 'm'), v);
  assert.match(env, /openssl rand -hex 24/, 'a hint for generating the token');
  assert.ok(!/^[A-Z_]+=[^\s#]/m.test(env), 'no value is filled in: it is a template');
});

test('the compose example reads .env, so every variable in it reaches the container', () => {
  assert.match(compose, /env_file: \.env/);
  assert.ok(!/TROPILLA_TOKEN:|HERMES_API_KEY:/.test(compose), 'no hand-picked variables: env_file passes them all');
  assert.match(compose, /\.\/config\.json:\/config\/config\.json:ro/);
  assert.match(compose, /127\.0\.0\.1:8787:8787/, 'bound to localhost by default');
});

test('every connector type has an example in config.example.json, and each one builds', () => {
  const examples = Object.entries(example._agentExamples as Record<string, AgentConfig>);
  const types = examples.map(([, a]) => a.type);
  assert.deepEqual([...new Set(types)].sort(), ['agent-zero', 'claude', 'hermes', 'openai-compat'], 'openai-compat (also for LiteLLM) and OpenClaw, hermes, agent-zero, claude');
  assert.ok(examples.some(([k]) => /LiteLLM/.test(k)) && examples.some(([k]) => /OpenClaw/i.test(k)));
  assert.equal(example.agents[0].type, 'demo');
  const keys = [...env.matchAll(/^([A-Z_]+)=/gm)].map((m) => m[1]);
  process.env.OPENAI_COMPAT_API_KEY = process.env.HERMES_API_KEY = process.env.AGENT_ZERO_PASSWORD = process.env.OPENCLAW_GATEWAY_TOKEN = process.env.ANTHROPIC_API_KEY = 'x';
  try {
    for (const [, a] of examples) {
      assert.ok(builtinConnectors[a.type], a.type);
      assert.doesNotThrow(() => builtinConnectors[a.type]!(a), `${a.id} builds`);
      for (const [k, v] of Object.entries(a.options)) if (k.endsWith('Env')) assert.ok(keys.includes(String(v)), `${a.id}: ${v} is in .env.example`);
    }
  } finally { for (const k of ['OPENAI_COMPAT_API_KEY', 'HERMES_API_KEY', 'AGENT_ZERO_PASSWORD', 'OPENCLAW_GATEWAY_TOKEN', 'ANTHROPIC_API_KEY']) delete process.env[k]; }
});

test('config.example.json has three management LLM examples (gateway, cloud, local Ollama) and says Settings can do it too', () => {
  const m = example._managerExamples as Record<string, any>;
  assert.match(String(m.note), /Settings, Wrangler/);
  const named = Object.entries(m).filter(([k]) => k !== 'note');
  assert.equal(named.length, 3);
  assert.ok(named.some(([k]) => /LiteLLM/.test(k)) && named.some(([k]) => /cloud/i.test(k)) && named.some(([k, v]) => /Ollama/.test(k) && !v.apiKeyEnv));
  for (const [, v] of named) { assert.match(v.baseUrl, /^https?:\/\//); assert.ok(v.model); }
  assert.equal(example.manager.apiKeyEnv, 'TROPILLA_MANAGER_KEY');
});

test('the example config loads, ignoring the underscore keys, and the hub starts with the demo agent', async () => {
  const dir = new URL('../config.example.json', import.meta.url).pathname;
  const cfg = loadConfig(dir, {});
  assert.deepEqual(cfg.agents.map((a) => a.id), ['demo']);
  assert.equal(cfg.manager?.enabled, false);
  const { server } = await createHub({ ...cfg, port: 0, dataDir: ':memory:' }, { store: new Store(':memory:'), token: 't' });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  try {
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    assert.equal((await fetch(`${base}/healthz`)).status, 200);
    assert.equal((await fetch(`${base}/api/health`)).status, 200, 'the /api/health alias');
    assert.equal((await fetch(`${base}/api/agents`)).status, 401);
  } finally { server.closeAllConnections(); server.close(); }
});

test('the README walks through the whole set-up', () => {
  const readme = read('README.md');
  assert.match(readme, /cp docker-compose\.example\.yml docker-compose\.yml\ncp config\.example\.json config\.json\ncp \.env\.example \.env/);
  assert.match(readme, /sed -i "s\/\^TROPILLA_TOKEN=\.\*\/TROPILLA_TOKEN=\$\(openssl rand -hex 24\)\/" \.env/);
  assert.match(readme, /docker compose up -d --build/);
  for (const h of ['### Switch the demo agent for a real one', '### Turn on the Wrangler (optional)']) assert.ok(readme.includes(h), h);
});
