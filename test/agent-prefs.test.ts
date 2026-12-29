// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { avatarText, checkColor, contrast, normalizeHex, PALETTE } from '../src/core/color.ts';
import type { HubConfig } from '../src/core/config.ts';
import { createHub } from '../src/server/index.ts';
import { Store } from '../src/server/store.ts';
import { test } from './harness.ts';

const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');

test('the palette is eight colours and every one carries readable text (4.5:1)', () => {
  assert.equal(Object.keys(PALETTE).length, 8);
  for (const [name, hex] of Object.entries(PALETTE)) assert.ok(avatarText(hex).ratio >= 4.5, `${name} ${hex} ${avatarText(hex).ratio.toFixed(2)}`);
  assert.ok(contrast('#000000', '#ffffff') > 20.9 && contrast('#ffffff', '#ffffff') === 1);
});

test('checkColor: palette names, 3 and 6 digit hex (with or without #), and a refusal when no text colour would be readable', () => {
  assert.deepEqual(checkColor('Teal'), { hex: '#0f766e' });
  assert.deepEqual(checkColor('#ABC'), { hex: '#aabbcc' });
  assert.deepEqual(checkColor('0f766e'), { hex: '#0f766e' });
  assert.deepEqual(checkColor('#ffff00'), { hex: '#ffff00' }, 'a light colour is fine: the letter turns dark');
  assert.match((checkColor('#777777') as { error: string }).error, /hard to read \(contrast 4\.[0-9]:1/);
  for (const bad of ['banana', '#12', '#12345g', 12, null, '']) assert.ok('error' in checkColor(bad), String(bad));
  assert.equal(normalizeHex('#FFF'), '#ffffff');
});

async function hub(agents: HubConfig['agents']) {
  const store = new Store(':memory:'); const cfg: HubConfig = { host: '127.0.0.1', port: 0, dataDir: ':memory:', allowedHosts: [], agents, updateCheck: false };
  const { server } = await createHub(cfg, { store });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const call = async (method: string, path: string, body?: unknown) => { const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }); return { status: r.status, json: await r.json().catch(() => ({})) as any }; };
  return { store, call, close: () => { server.closeAllConnections(); server.close(); } };
}

test('config colour is the default, the user\'s choice overrides it, Reset returns to the default; name likewise', async () => {
  const h = await hub([{ id: 'a', name: 'Alpha', type: 'demo', color: 'purple', options: {} }, { id: 'b', type: 'demo', options: {} }]);
  try {
    const list = (await h.call('GET', '/api/agents')).json as any[];
    assert.deepEqual([list[0].color, list[0].defaultColor, list[0].name, list[1].color], ['#7e22ce', '#7e22ce', 'Alpha', null], 'b has no colour: the page derives one from its id');
    const set = await h.call('PUT', '/api/agents/a/prefs', { color: 'teal', name: '  Alfa  ' });
    assert.deepEqual([set.status, set.json.color, set.json.defaultColor, set.json.name, set.json.baseName, set.json.custom], [200, '#0f766e', '#7e22ce', 'Alfa', 'Alpha', { color: true, name: true }]);
    assert.equal(((await h.call('GET', '/api/agents')).json as any[])[0].color, '#0f766e', 'it sticks');
    const custom = await h.call('PUT', '/api/agents/b/prefs', { color: '#c0392b' }); assert.equal(custom.json.color, '#c0392b');
    const reset = await h.call('PUT', '/api/agents/a/prefs', { color: null, name: null });
    assert.deepEqual([reset.json.color, reset.json.name, reset.json.custom], ['#7e22ce', 'Alpha', { color: false, name: false }]);
    assert.equal(h.store.getSetting('agentPrefs'), JSON.stringify({ b: { color: '#c0392b' } }), 'only what differs is stored; the record per agent can grow');
    await h.call('PUT', '/api/agents/b/prefs', { color: null });
    assert.equal(h.store.getSetting('agentPrefs'), undefined, 'nothing left, nothing stored');
  } finally { h.close(); }
});

test('bad input is refused with a reason: unknown agent, bad colour, unreadable colour, empty or long name', async () => {
  const h = await hub([{ id: 'a', type: 'demo', options: {} }]);
  try {
    assert.equal((await h.call('PUT', '/api/agents/zzz/prefs', { color: 'teal' })).status, 404);
    assert.match((await h.call('PUT', '/api/agents/a/prefs', { color: 'banana' })).json.error, /hex colour/);
    assert.match((await h.call('PUT', '/api/agents/a/prefs', { color: '#777' })).json.error, /hard to read/);
    assert.equal((await h.call('PUT', '/api/agents/a/prefs', { name: '   ' })).status, 400);
    assert.equal((await h.call('PUT', '/api/agents/a/prefs', { name: 'x'.repeat(41) })).status, 400);
    assert.equal(h.store.getSetting('agentPrefs'), undefined, 'a refused change stores nothing');
  } finally { h.close(); }
});

test('a bad colour in the config stops the start with a message that names the agent', async () => {
  await assert.rejects(hub([{ id: 'oops', type: 'demo', color: '#777', options: {} }]), /agent oops: the letter on #777777 would be hard to read/);
  await assert.rejects(hub([{ id: 'oops', type: 'demo', color: 'chartreuse-ish', options: {} }]), /agent oops: color must be a hex colour/);
});

test('the page uses one colour source everywhere and offers an Appearance row with the palette, a hex field with the contrast check, and Reset', () => {
  assert.match(html, /const colorOf = \(id\) => agents\.find\(\(a\) => a\.id === id\)\?\.color \|\| `hsl\(\$\{hue\(id\)\} 55% 45%\)`/);
  assert.match(html, /dot\.style\.background = colorOf\(agentId\)/, 'the chat list marker');
  assert.match(html, /e\.style\.background = c; if \(c\[0\] === '#'\) e\.style\.color = textOn\(c\)/, 'avatars: sidebar, home cards, header, picker');
  assert.match(html, /function appearance\(c, onSaved\)/); assert.match(html, /apv\.append\(appearance\(c, drawLine\)\)/);
  assert.match(html, /contrast \$\{r\.toFixed\(1\)\}:1, 4\.5:1 needed/);
  assert.match(html, /reset\.onclick = \(\) => save\(\{ color: null, name: null \}\)/);
  assert.match(html, /setAttribute\('aria-pressed', String\(cur === hx\)\)/, 'the chosen swatch is announced');
});
