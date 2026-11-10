// SPDX-License-Identifier: Apache-2.0
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/**
 * The OpenClaw device identity, built from what the OpenClaw sources show (packages/gateway-client/src/device-auth.ts, src/infra/device-identity.ts,
 * src/infra/ed25519-signature.ts), nothing guessed:
 * - an Ed25519 key pair; the public key is sent as its 32 raw bytes in base64url (the SPKI DER minus the fixed 12-byte prefix 302a300506032b6570032100);
 * - the device id is the SHA-256 of those raw bytes, hex-encoded;
 * - the signature is Ed25519 over the UTF-8 bytes of the v3 payload, base64url-encoded:
 *     v3|deviceId|clientId|clientMode|role|scopes(comma-joined)|signedAtMs|token|nonce|platform|deviceFamily
 *   with `token` empty when there is none, `signedAtMs` the `ts` of the gateway's connect.challenge, `nonce` echoed from it, and platform and
 *   deviceFamily trimmed and lower-cased (A-Z only; an unset one is the empty string).
 * The key pair lives in a JSON file written with mode 600, created on first use.
 */
const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

export type DeviceIdentity = { id: string; publicKey: string; privateKeyPem: string };

export function loadOrCreateIdentity(file: string): DeviceIdentity {
  if (existsSync(file)) {
    const j = JSON.parse(readFileSync(file, 'utf8')) as Partial<DeviceIdentity>;
    if (j.id && j.publicKey && j.privateKeyPem) return j as DeviceIdentity;
  }
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const der = publicKey.export({ type: 'spki', format: 'der' });
  const raw = der.subarray(SPKI_PREFIX.length);
  const id: DeviceIdentity = { id: createHash('sha256').update(raw).digest('hex'), publicKey: raw.toString('base64url'), privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() };
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(id), { mode: 0o600 });
  try { chmodSync(file, 0o600); } catch { /* a filesystem without modes */ }
  return id;
}

const meta = (v: unknown) => (typeof v === 'string' ? v.trim().replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32)) : '');

/** The v3 payload string the gateway compares byte for byte. */
export function deviceAuthPayloadV3(p: { deviceId: string; clientId: string; clientMode: string; role: string; scopes: string[]; signedAtMs: number; token?: string; nonce: string; platform?: string; deviceFamily?: string }): string {
  return ['v3', p.deviceId, p.clientId, p.clientMode, p.role, p.scopes.join(','), String(p.signedAtMs), p.token ?? '', p.nonce, meta(p.platform), meta(p.deviceFamily)].join('|');
}

/** The `device` object of the connect request, signed for this challenge and these connect params. */
export function signDevice(id: DeviceIdentity, challenge: { nonce: string; ts: number }, params: { client: { id: string; mode: string; platform?: string; deviceFamily?: string }; role: string; scopes: string[]; auth?: { token?: string } }) {
  const payload = deviceAuthPayloadV3({ deviceId: id.id, clientId: params.client.id, clientMode: params.client.mode, role: params.role, scopes: params.scopes, signedAtMs: challenge.ts, token: params.auth?.token, nonce: challenge.nonce, platform: params.client.platform, deviceFamily: params.client.deviceFamily });
  const signature = sign(null, Buffer.from(payload, 'utf8'), createPrivateKey(id.privateKeyPem)).toString('base64url');
  return { id: id.id, publicKey: id.publicKey, signature, signedAt: challenge.ts, nonce: challenge.nonce };
}

/** Verify a device object the way a gateway would (used by the tests' fake gateway). */
export function verifyDevice(device: { id: string; publicKey: string; signature: string; signedAt: number; nonce: string }, params: Parameters<typeof signDevice>[2]): boolean {
  try {
    const raw = Buffer.from(device.publicKey, 'base64url');
    if (createHash('sha256').update(raw).digest('hex') !== device.id) return false;
    const key = createPublicKey({ key: Buffer.concat([SPKI_PREFIX, raw]), format: 'der', type: 'spki' });
    const payload = deviceAuthPayloadV3({ deviceId: device.id, clientId: params.client.id, clientMode: params.client.mode, role: params.role, scopes: params.scopes, signedAtMs: device.signedAt, token: params.auth?.token, nonce: device.nonce, platform: params.client.platform, deviceFamily: params.client.deviceFamily });
    return verify(null, Buffer.from(payload, 'utf8'), key, Buffer.from(device.signature, 'base64url'));
  } catch { return false; }
}
