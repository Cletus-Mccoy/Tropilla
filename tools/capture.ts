// SPDX-License-Identifier: Apache-2.0
// Spike tool: record what an agent really streams, so connectors are built on
// evidence. Writes JSONL (one SSE message per line, with arrival time) to
// fixtures/. The API key is read from an env var and never written out.
//
//   node tools/capture.ts --protocol openai --url http://host:8642/v1 --model hermes-agent \
//        --key-env HERMES_KEY --prompt "list the files in /tmp" --out fixtures/hermes.jsonl
//   node tools/capture.ts --protocol a2a --url http://host:9900/ --key-env A2A_KEY \
//        --prompt "..." --out fixtures/a2a-x.jsonl
//
// Review a capture before committing it: prompts and tool output may contain
// private data. Use throwaway prompts.
import { writeFileSync } from 'node:fs';
import { readSse } from '../src/core/sse.ts';

const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i]!.replace(/^--/, ''), process.argv[i + 1] ?? '');
const need = (k: string) => args.get(k) ?? (console.error(`missing --${k}`), process.exit(2));

const protocol = need('protocol');
const url = need('url');
const prompt = need('prompt');
const out = need('out');
const key = args.get('key-env') ? process.env[args.get('key-env')!] : undefined;

let req: { url: string; body: unknown };
if (protocol === 'openai') {
  req = {
    url: `${url.replace(/\/$/, '')}/chat/completions`,
    body: { model: args.get('model') ?? 'default', stream: true, messages: [{ role: 'user', content: prompt }] },
  };
} else if (protocol === 'a2a') {
  req = {
    url,
    body: {
      jsonrpc: '2.0',
      id: 1,
      method: 'message/stream',
      params: { message: { kind: 'message', messageId: crypto.randomUUID(), role: 'user', parts: [{ kind: 'text', text: prompt }] } },
    },
  };
} else {
  console.error('protocol must be openai or a2a');
  process.exit(2);
}

const t0 = Date.now();
const lines: string[] = [];
const res = await fetch(req.url, {
  method: 'POST',
  headers: { 'content-type': 'application/json', accept: 'text/event-stream', ...(key ? { authorization: `Bearer ${key}` } : {}) },
  body: JSON.stringify(req.body),
});
lines.push(JSON.stringify({ t: Date.now() - t0, status: res.status, contentType: res.headers.get('content-type') }));
if (res.body && (res.headers.get('content-type') ?? '').includes('text/event-stream')) {
  for await (const m of readSse(res.body)) lines.push(JSON.stringify({ t: Date.now() - t0, ...m }));
} else {
  lines.push(JSON.stringify({ t: Date.now() - t0, body: (await res.text()).slice(0, 20000) }));
}
writeFileSync(out, lines.join('\n') + '\n');
console.log(`wrote ${lines.length} lines to ${out} (status ${res.status})`);
