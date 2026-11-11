// SPDX-License-Identifier: Apache-2.0
/**
 * Record one real Messages API stream as a regression fixture, with ids and signatures replaced by placeholders:
 *
 *   ANTHROPIC_API_KEY=... node tools/capture-claude.ts <name> "<prompt>" [--search] [--thinking 2000] [--model <id>] [--max-tokens 1024]
 *
 * It sends exactly the request the connector would (`buildRequest` from src/connectors/claude.ts), writes the raw server-sent events to
 * fixtures/claude-<name>.sse, and prints what it wrote. The key is read from the environment and goes only into the request header: it is
 * never printed and never written. Review the file before committing: the prompt and the model's answer are in it, so use a prompt you
 * are happy to publish. One request costs what one request costs (a short prompt and --max-tokens 256 keep it cents).
 */
import { writeFileSync } from 'node:fs';
import { API_VERSION, buildRequest } from '../src/connectors/claude.ts';

const args = process.argv.slice(2);
const [name, prompt] = args;
const flag = (f: string) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : undefined; };
const key = process.env.ANTHROPIC_API_KEY;
if (!name || !prompt || !key) { console.error('usage: ANTHROPIC_API_KEY=... node tools/capture-claude.ts <name> "<prompt>" [--search] [--thinking 2000] [--model <id>] [--max-tokens 1024]'); process.exit(2); }
if (!/^[a-z0-9-]{1,40}$/.test(name)) { console.error('name: lowercase letters, digits and dashes'); process.exit(2); }

const options: Record<string, unknown> = { maxTokens: Number(flag('--max-tokens') ?? 1024), ...(flag('--model') ? { model: flag('--model') } : {}), ...(flag('--thinking') ? { thinkingBudget: Number(flag('--thinking')) } : {}), ...(args.includes('--search') ? { webSearch: true } : {}) };
const res = await fetch('https://api.anthropic.com/v1/messages', { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': API_VERSION }, body: JSON.stringify(buildRequest(options, [{ role: 'user', content: prompt }])) });
const raw = await res.text();
if (!res.ok) { console.error(`HTTP ${res.status}: ${raw.replace(key, '***').slice(0, 300)}`); process.exit(1); }

const counters: Record<string, number> = {};
const seen = new Map<string, string>();
const stand = (prefix: string, v: string) => { if (!seen.has(v)) { counters[prefix] = (counters[prefix] ?? 0) + 1; seen.set(v, `${prefix}_test${String(counters[prefix]).padStart(2, '0')}`); } return seen.get(v)!; };
const scrubbed = raw
  .replace(/\b(msg|toolu|srvtoolu)_[A-Za-z0-9]{8,}/g, (m) => stand(m.split('_')[0]!, m))
  .replace(/("(?:signature|encrypted_content|encrypted_index)"\s*:\s*")[^"]+(")/g, '$1test-redacted$2')
  .replaceAll(key, '***');
const file = new URL(`../fixtures/claude-${name}.sse`, import.meta.url);
writeFileSync(file, scrubbed);
console.log(`wrote fixtures/claude-${name}.sse (${scrubbed.length} bytes, ${scrubbed.split('\n\n').length - 1} events). Read it before you commit it.`);
