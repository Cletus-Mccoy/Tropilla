// SPDX-License-Identifier: Apache-2.0
import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';

/**
 * The SSRF guard (docs/AUTH.md, "SSRF guard"): every URL the hub fetches on someone's say-so (an agent's base URL, the Wrangler's base URL, the
 * update source, a gateway WebSocket) is checked first. The host is resolved and EVERY address it resolves to must be public; loopback, private,
 * carrier-grade NAT (which is where tailnet 100.x addresses live), link-local, cloud-metadata, unspecified, multicast and reserved ranges are
 * refused unless the operator opts in:
 *  - `allowedHosts` (config): hostnames, `*.suffix` wildcards, single IPs and IPv4 CIDRs that are always allowed, e.g. ["hermes.tail1234.ts.net", "100.64.0.0/10"];
 *  - `allowPrivateUrls: true` or `TROPILLA_ALLOW_PRIVATE_URLS=1`: private, tailnet, loopback and link-local addresses are allowed (a homelab).
 * The cloud-metadata address and the unspecified, multicast and reserved ranges stay refused even then, unless listed exactly in `allowedHosts`.
 * Redirects are followed by hand and every hop is checked again. Residual risk, documented: the name is resolved here and again by the connection
 * (DNS rebinding between the two); an allow-list of exact hosts is the stronger setting.
 */
export type NetPolicy = { allowPrivate: boolean; allowedHosts: string[] };
const envOn = (v: string | undefined) => /^(1|true|yes|on)$/i.test(v ?? '');
let policy: NetPolicy = { allowPrivate: envOn(process.env.TROPILLA_ALLOW_PRIVATE_URLS), allowedHosts: [] };
export const setNetPolicy = (p: Partial<NetPolicy>) => { policy = { ...policy, ...p }; };
export const getNetPolicy = (): NetPolicy => policy;
export const envAllowsPrivate = () => envOn(process.env.TROPILLA_ALLOW_PRIVATE_URLS);

export class BlockedUrlError extends Error {
  readonly code = 'BLOCKED_URL';
  constructor(message: string) { super(message); this.name = 'BlockedUrlError'; }
}

export type IpClass = 'public' | 'loopback' | 'private' | 'cgnat' | 'link-local' | 'metadata' | 'unspecified' | 'multicast' | 'reserved';

const v4 = (ip: string): number[] | undefined => { const p = ip.split('.').map(Number); return p.length === 4 && p.every((n) => Number.isInteger(n) && n >= 0 && n <= 255) ? p : undefined; };

export function classifyIp(raw: string): IpClass {
  let ip = raw.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/%.*$/, '');
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(ip); if (mapped) ip = mapped[1]!;
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(ip); // the form the URL parser normalises [::ffff:127.0.0.1] to
  if (hex) { const hi = parseInt(hex[1]!, 16), lo = parseInt(hex[2]!, 16); ip = `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`; }
  const a = v4(ip);
  if (a) {
    const [b0, b1, b2] = a as [number, number, number, number];
    if (b0 === 0) return 'unspecified';
    if (b0 === 127) return 'loopback';
    if (b0 === 10 || (b0 === 172 && b1 >= 16 && b1 <= 31) || (b0 === 192 && b1 === 168)) return 'private';
    if (ip === '100.100.100.200') return 'metadata'; // Alibaba Cloud
    if (b0 === 100 && b1 >= 64 && b1 <= 127) return 'cgnat';
    if (b0 === 169 && b1 === 254) return ip === '169.254.169.254' || ip === '169.254.170.2' ? 'metadata' : 'link-local';
    if (b0 >= 224 && b0 <= 239) return 'multicast';
    if (b0 >= 240) return 'reserved';
    if ((b0 === 192 && b1 === 0 && (b2 === 0 || b2 === 2)) || (b0 === 192 && b1 === 88 && b2 === 99) || (b0 === 198 && (b1 === 18 || b1 === 19)) || (b0 === 198 && b1 === 51 && b2 === 100) || (b0 === 203 && b1 === 0 && b2 === 113)) return 'reserved';
    return 'public';
  }
  if (isIP(ip) === 6) {
    if (ip === '::1') return 'loopback';
    if (ip === '::') return 'unspecified';
    const first = parseInt(ip.split(':')[0] || '0', 16);
    if ((first & 0xffc0) === 0xfe80) return 'link-local';
    if ((first & 0xfe00) === 0xfc00) return ip.startsWith('fd00:ec2::') ? 'metadata' : 'private';
    if ((first & 0xff00) === 0xff00) return 'multicast';
    if (ip.startsWith('64:ff9b:') || ip.startsWith('2001:db8:') || ip.startsWith('100::') || ip.startsWith('2002:')) return 'reserved'; // NAT64, documentation, discard, 6to4
    return 'public';
  }
  return 'reserved'; // not an address at all
}

function ipv4ToInt(ip: string): number | undefined { const a = v4(ip); return a ? (((a[0]! << 24) | (a[1]! << 16) | (a[2]! << 8) | a[3]!) >>> 0) : undefined; }

/** Does an allow-list entry cover this host (and its resolved address)? Entries: a hostname, `*.suffix`, an IP, or an IPv4 CIDR. */
export function matchesAllowed(entries: string[], host: string, ip?: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '');
  for (const raw of entries) {
    const e = raw.trim().toLowerCase(); if (!e) continue;
    if (e === h || (ip && e === ip)) return true;
    if (e.startsWith('*.') && h.endsWith(e.slice(1)) && h.length > e.length - 1) return true;
    const cidr = /^(\d+\.\d+\.\d+\.\d+)\/(\d{1,2})$/.exec(e);
    if (cidr && ip) { const base = ipv4ToInt(cidr[1]!), x = ipv4ToInt(ip), bits = Number(cidr[2]); if (base !== undefined && x !== undefined && bits >= 0 && bits <= 32) { const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0; if ((base & mask) === (x & mask)) return true; } }
  }
  return false;
}

const SAYS: Record<IpClass, string> = { public: '', loopback: 'this machine (loopback)', private: 'a private network address', cgnat: 'a carrier-grade NAT / tailnet address (100.64.0.0/10)', 'link-local': 'a link-local address', metadata: 'a cloud metadata address', unspecified: 'an unspecified address', multicast: 'a multicast address', reserved: 'a reserved address' };

type Resolver = (host: string) => Promise<string[]>;
const resolve: Resolver = async (host) => (await dnsLookup(host, { all: true, verbatim: true })).map((a) => a.address);

/** Throws BlockedUrlError unless the URL's host (every address it resolves to) is allowed by the policy. */
export async function assertUrlAllowed(input: string | URL, o: { protocols?: string[]; policy?: NetPolicy; resolver?: Resolver; passUnresolved?: boolean } = {}): Promise<URL> {
  let url: URL; try { url = typeof input === 'string' ? new URL(input) : input; } catch { throw new BlockedUrlError(`refused: "${String(input).slice(0, 80)}" is not a valid URL`); }
  const protocols = o.protocols ?? ['http:', 'https:'];
  if (!protocols.includes(url.protocol)) throw new BlockedUrlError(`refused: ${url.protocol.replace(':', '')} URLs are not allowed here (${protocols.map((p) => p.replace(':', '')).join(', ')})`);
  if (url.username || url.password) throw new BlockedUrlError('refused: a URL with a user name or password in it');
  const p = o.policy ?? policy, host = url.hostname.replace(/^\[|\]$/g, '');
  let addrs: string[];
  try { addrs = isIP(host) ? [host] : await (o.resolver ?? resolve)(host); } catch { if (o.passUnresolved) return url; throw new BlockedUrlError(`refused: "${host}" could not be resolved`); } // passUnresolved: a save-time check must not fail because a host is offline; the fetch checks again
  if (!addrs.length) throw new BlockedUrlError(`refused: "${host}" has no address`);
  for (const ip of addrs) {
    const cls = classifyIp(ip);
    if (cls === 'public' || matchesAllowed(p.allowedHosts, host, ip)) continue;
    if (p.allowPrivate && (cls === 'private' || cls === 'cgnat' || cls === 'loopback' || cls === 'link-local')) continue;
    const how = cls === 'metadata' || cls === 'unspecified' || cls === 'multicast' || cls === 'reserved' ? 'it is never allowed unless listed exactly in allowedHosts' : 'allow it with allowedHosts in the config, or TROPILLA_ALLOW_PRIVATE_URLS=1 for a homelab (docs/OPERATIONS.md, "Outbound URLs")';
    throw new BlockedUrlError(`refused: ${host}${host === ip ? '' : ` (${ip})`} is ${SAYS[cls]}; ${how}`);
  }
  return url;
}

/** Request headers that may follow a redirect to another origin: nothing that identifies or authorises the caller. */
const SAFE_CROSS_ORIGIN = new Set(['accept', 'accept-language', 'accept-encoding', 'user-agent', 'content-type']);

/** fetch with the guard: the URL is checked, redirects are followed by hand (at most 5) and each hop is checked again; `redirect: 'manual'` hands the redirect to the caller. */
export async function guardedFetch(input: string | URL, init: RequestInit = {}, o: { fetchFn?: typeof fetch; policy?: NetPolicy; resolver?: Resolver } = {}): Promise<Response> {
  const f = o.fetchFn ?? fetch; let url = await assertUrlAllowed(input, o), method = (init.method ?? 'GET').toUpperCase(), body = init.body;
  if (init.redirect === 'manual') return f(url, init); // the caller reads the redirect itself (a login that answers 302); only the first URL is checked here
  for (let hop = 0; ; hop++) {
    const res = await f(url, { ...init, method, body, redirect: 'manual' });
    const loc = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null;
    if (!loc) return res;
    if (hop >= 5) throw new BlockedUrlError('refused: too many redirects');
    const from = url.origin;
    url = await assertUrlAllowed(new URL(loc, url), o);
    // Another server must not receive what was meant for this one: credentials (whatever the header is called) or a request body.
    if (url.origin !== from && ((body !== undefined && body !== null && res.status !== 303 && !((res.status === 301 || res.status === 302) && method === 'POST')) || [...new Headers(init.headers).keys()].some((h) => !SAFE_CROSS_ORIGIN.has(h)))) {
      await res.body?.cancel().catch(() => undefined);
      throw new BlockedUrlError(`refused: redirect to another server (${url.origin}) would pass on credentials or data; use that address directly`);
    }
    if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === 'POST')) { method = 'GET'; body = undefined; }
    await res.body?.cancel().catch(() => undefined);
  }
}
