// SPDX-License-Identifier: Apache-2.0
import { createServer, type Server } from 'node:http';

/** Fake OpenAI-compatible streaming agent: reasoning, a tool call, then text. */
export function startMockAgent(): Promise<{ server: Server; baseUrl: string }> {
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || !req.url?.endsWith('/chat/completions')) {
      res.writeHead(404).end();
      return;
    }
    for await (const _ of req) void _;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (delta: object, finish: string | null = null) =>
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
    send({ reasoning_content: 'thinking…' });
    send({ tool_calls: [{ index: 0, id: 'call_1', function: { name: 'search', arguments: '{"q":' } }] });
    send({ tool_calls: [{ index: 0, function: { arguments: '"x"}' } }] }, 'tool_calls');
    send({ content: 'Hel' });
    send({ content: 'lo' });
    res.write('data: [DONE]\n\n');
    res.end();
  });
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}/v1` });
    }),
  );
}
