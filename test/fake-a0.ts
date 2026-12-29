// SPDX-License-Identifier: Apache-2.0
import { createServer } from 'node:http';

type Item = { no: number; type: string; content: string; heading?: string; kvps?: Record<string, unknown>; timestamp?: number };
/**
 * A small stateful Agent Zero. mode: 'normal' answers every message; 'taken' logs the message and then stays idle (the turn was finished by
 * another client, so no finish marker ever appears); 'ignore' drops the message; 'stuck' logs it and works forever.
 */
export async function fakeA0(mode: 'normal' | 'taken' | 'ignore' | 'stuck' = 'normal') {
  const s = { logs: [] as Item[], active: false, paused: false, mode, calls: [] as string[], answerMs: 40, fail: 0, progressActive: undefined as boolean | undefined, listContexts: true, tokenStatus: undefined as unknown, tokenStatusAsks: [] as unknown[] };
  const add = (type: string, content: string, kvps?: Record<string, unknown>) => { s.logs.push({ no: s.logs.length, type, content, ...(kvps ? { kvps } : {}), timestamp: Date.now() / 1000 }); };
  // The field names of a real /api/poll answer (helpers/state_snapshot.py in Agent Zero); there is no top-level `active`.
  const working = (id: string) => ({ log_progress_active: s.progressActive ?? s.active, contexts: s.listContexts ? [{ id, running: s.active }] : [] });
  const server = createServer((req, res) => {
    let raw = ''; req.on('data', (c) => (raw += c));
    req.on('end', () => {
      if (req.url?.startsWith('/login')) { res.writeHead(302, { 'set-cookie': 'session=1; Path=/', location: '/' }); return res.end(); }
      if (req.url === '/api/csrf_token') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ ok: true, token: 'csrf' })); }
      // The connector plugin's token_status route (card 41): unset = an Agent Zero without the plugin (404, as for any unknown route).
      if (req.url === '/api/plugins/_a0_connector/v1/token_status') {
        s.tokenStatusAsks.push(raw ? JSON.parse(raw) : {});
        if (s.tokenStatus === undefined) { res.writeHead(404, { 'content-type': 'text/html' }); return res.end('<h1>Not Found</h1>'); }
        res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify(s.tokenStatus));
      }
      const name = req.url?.match(/^\/api\/(\w+)$/)?.[1]; const body = raw ? JSON.parse(raw) : {};
      if (name) s.calls.push(name);
      if (name === 'poll' && s.fail > 0) { s.fail--; res.writeHead(502); return res.end('bad gateway'); }
      if (name === 'message_async') {
        if (s.mode !== 'ignore') add('user', String(body.text));
        if (s.mode === 'normal') { s.active = true; setTimeout(() => { add('response', `answer to ${body.text}`, { finished: true }); s.active = false; }, s.answerMs); }
        if (s.mode === 'stuck') s.active = true;
      }
      if (name === 'pause') s.paused = !!body.paused;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, logs: s.logs, ...working(String(body.context)), paused: s.paused, log_progress: s.active ? 'A0: Working' : 'Waiting for input' }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return {
    s, baseUrl,
    /** The owner types into Agent Zero's own UI and A0 answers. */
    external(text: string, reply: string) { add('user', text); add('response', reply, { finished: true }); },
    /** The next n polls fail with 502. */
    failNext(n: number) { s.fail = n; },
    close: () => { server.closeAllConnections(); server.close(); },
  };
}
