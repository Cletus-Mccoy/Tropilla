// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { assertUrlAllowed, BlockedUrlError, classifyIp, guardedFetch, matchesAllowed, type NetPolicy } from '../src/core/netguard.ts';
import { test } from './harness.ts';

const strict: NetPolicy = { allowPrivate: false, allowedHosts: [] };
const dns = (map: Record<string, string[]>) => async (h: string) => { const a = map[h]; if (!a) throw new Error('nx'); return a; };
const refused = (p: Promise<unknown>, re: RegExp) => assert.rejects(p, (e: Error) => e instanceof BlockedUrlError && re.test(e.message));

test('classifyIp: every special range is named, public stays public, IPv4-mapped IPv6 is unwrapped', () => {
  const cases: Record<string, string> = {
    '8.8.8.8': 'public', '1.1.1.1': 'public', '2606:4700::1111': 'public',
    '127.0.0.1': 'loopback', '127.9.9.9': 'loopback', '::1': 'loopback',
    '10.1.2.3': 'private', '172.16.0.1': 'private', '172.31.255.255': 'private', '192.168.1.1': 'private', 'fd00::1': 'private',
    '172.32.0.1': 'public', '100.63.255.255': 'public', '100.64.0.1': 'cgnat', '100.127.255.255': 'cgnat', '100.128.0.1': 'public',
    '169.254.1.1': 'link-local', 'fe80::1': 'link-local',
    '169.254.169.254': 'metadata', '100.100.100.200': 'metadata', 'fd00:ec2::254': 'metadata',
    '0.0.0.0': 'unspecified', '::': 'unspecified', '224.0.0.1': 'multicast', 'ff02::1': 'multicast', '240.0.0.1': 'reserved',
    '::ffff:127.0.0.1': 'loopback', '::ffff:10.0.0.1': 'private', '::ffff:8.8.8.8': 'public', '::ffff:169.254.169.254': 'metadata',
  };
  for (const [ip, want] of Object.entries(cases)) assert.equal(classifyIp(ip), want, ip);
});

test('by default only public addresses pass; loopback, private, tailnet, link-local and metadata are refused with a message that says how to allow them', async () => {
  await assertUrlAllowed('https://example.com/x', { policy: strict, resolver: dns({ 'example.com': ['93.184.216.34'] }) });
  await refused(assertUrlAllowed('http://127.0.0.1:8000', { policy: strict }), /loopback.*allowedHosts.*TROPILLA_ALLOW_PRIVATE_URLS/);
  await refused(assertUrlAllowed('http://localhost:8000', { policy: strict, resolver: dns({ localhost: ['127.0.0.1', '::1'] }) }), /loopback/);
  await refused(assertUrlAllowed('http://192.168.1.5', { policy: strict }), /private/);
  await refused(assertUrlAllowed('http://100.64.1.2:3000', { policy: strict }), /tailnet/);
  await refused(assertUrlAllowed('http://169.254.169.254/latest/meta-data', { policy: strict }), /never allowed/);
  await refused(assertUrlAllowed('http://[::ffff:7f00:1]/', { policy: strict }), /loopback/);
});

test('a name counts as its worst address: one private answer among public ones is refused; a name that does not resolve is refused', async () => {
  await refused(assertUrlAllowed('http://mixed.test', { policy: strict, resolver: dns({ 'mixed.test': ['93.184.216.34', '10.0.0.1'] }) }), /private/);
  await refused(assertUrlAllowed('http://nope.test', { policy: strict, resolver: dns({}) }), /could not be resolved/);
});

test('other schemes, credentials in the URL and junk are refused', async () => {
  await refused(assertUrlAllowed('file:///etc/passwd', { policy: strict }), /file URLs/);
  await refused(assertUrlAllowed('ftp://example.com', { policy: strict }), /ftp URLs/);
  await refused(assertUrlAllowed('http://user:pw@8.8.8.8/', { policy: strict }), /user name or password/);
  await refused(assertUrlAllowed('not a url', { policy: strict }), /not a valid URL/);
  await assertUrlAllowed('wss://8.8.8.8/', { policy: strict, protocols: ['ws:', 'wss:'] });
});

test('allowedHosts: exact host, *.suffix, IP and IPv4 CIDR; it never reaches beyond what it names', async () => {
  const r = dns({ 'agent.lan': ['192.168.1.9'], 'a.ts.net': ['100.101.102.103'], 'x.other': ['192.168.1.9'] });
  assert.ok(matchesAllowed(['100.64.0.0/10'], 'h', '100.101.102.103') && !matchesAllowed(['100.64.0.0/10'], 'h', '100.128.0.1'));
  assert.ok(matchesAllowed(['*.ts.net'], 'a.ts.net') && !matchesAllowed(['*.ts.net'], 'ts.net') && !matchesAllowed(['*.ts.net'], 'evilts.net'));
  await assertUrlAllowed('http://agent.lan', { policy: { allowPrivate: false, allowedHosts: ['agent.lan'] }, resolver: r });
  await assertUrlAllowed('http://a.ts.net', { policy: { allowPrivate: false, allowedHosts: ['100.64.0.0/10'] }, resolver: r });
  await assertUrlAllowed('http://a.ts.net', { policy: { allowPrivate: false, allowedHosts: ['*.ts.net'] }, resolver: r });
  await refused(assertUrlAllowed('http://x.other', { policy: { allowPrivate: false, allowedHosts: ['agent.lan'] }, resolver: r }), /private/);
  await assertUrlAllowed('http://169.254.169.254', { policy: { allowPrivate: false, allowedHosts: ['169.254.169.254'] } }); // listed exactly: the operator asked
});

test('allowPrivate opens private, tailnet, loopback and link-local, but never metadata, unspecified or multicast', async () => {
  const p: NetPolicy = { allowPrivate: true, allowedHosts: [] };
  for (const u of ['http://127.0.0.1', 'http://10.0.0.1', 'http://100.64.1.1', 'http://169.254.1.1']) await assertUrlAllowed(u, { policy: p });
  for (const u of ['http://169.254.169.254', 'http://100.100.100.200', 'http://0.0.0.0', 'http://224.0.0.1']) await refused(assertUrlAllowed(u, { policy: p }), /never allowed/);
});

test('guardedFetch checks every redirect hop and drops the body when a POST becomes a GET', async () => {
  const seen: { url: string; method: string; body: unknown }[] = [];
  const fetchFn = (async (u: URL, init: RequestInit) => {
    seen.push({ url: String(u), method: String(init.method), body: init.body });
    if (String(u) === 'http://8.8.8.8/a') return new Response(null, { status: 302, headers: { location: 'http://8.8.4.4/b' } });
    if (String(u) === 'http://8.8.4.4/b') return new Response('ok');
    return new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/latest' } });
  }) as unknown as typeof fetch;
  const ok = await guardedFetch('http://8.8.8.8/a', { method: 'POST', body: 'x' }, { fetchFn, policy: strict });
  assert.equal(await ok.text(), 'ok'); assert.deepEqual(seen.map((s) => [s.method, s.body]), [['POST', 'x'], ['GET', undefined]]);
  const evil = (async () => new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/latest' } })) as unknown as typeof fetch;
  await refused(guardedFetch('http://8.8.8.8/a', {}, { fetchFn: evil, policy: strict }), /never allowed/);
  await refused(guardedFetch('http://127.0.0.1/', {}, { fetchFn, policy: strict }), /loopback/);
  const loop = (async () => new Response(null, { status: 302, headers: { location: 'http://8.8.8.8/a' } })) as unknown as typeof fetch;
  await refused(guardedFetch('http://8.8.8.8/a', {}, { fetchFn: loop, policy: strict }), /too many redirects/);
});

test('redirect: manual is passed through to the caller after the first URL is checked', async () => {
  let n = 0; const fetchFn = (async () => { n++; return new Response(null, { status: 302, headers: { location: '/x' } }); }) as unknown as typeof fetch;
  const r = await guardedFetch('http://8.8.8.8/', { redirect: 'manual' }, { fetchFn, policy: strict });
  assert.equal(r.status, 302); assert.equal(n, 1);
});
