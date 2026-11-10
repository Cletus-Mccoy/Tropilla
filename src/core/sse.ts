// SPDX-License-Identifier: Apache-2.0
// Minimal Server-Sent Events reader for connectors and the capture tool.

export type SseMessage = { event?: string; id?: string; data: string };

export async function* readSse(body: ReadableStream<Uint8Array>): AsyncGenerator<SseMessage> {
  const decoder = new TextDecoder();
  let buf = '';
  let cur: { event?: string; id?: string; data: string[] } = { data: [] };
  const flush = (): SseMessage | undefined => {
    if (cur.data.length === 0 && !cur.event) return undefined;
    const msg = { event: cur.event, id: cur.id, data: cur.data.join('\n') };
    cur = { data: [] };
    return msg;
  };
  for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) {
    buf += decoder.decode(chunk, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).replace(/\r$/, '');
      buf = buf.slice(nl + 1);
      if (line === '') {
        const m = flush();
        if (m) yield m;
      } else if (line.startsWith(':')) {
        // comment / heartbeat
      } else {
        const i = line.indexOf(':');
        const field = i < 0 ? line : line.slice(0, i);
        const value = i < 0 ? '' : line.slice(i + 1).replace(/^ /, '');
        if (field === 'data') cur.data.push(value);
        else if (field === 'event') cur.event = value;
        else if (field === 'id') cur.id = value;
      }
    }
  }
  const m = flush();
  if (m) yield m;
}
