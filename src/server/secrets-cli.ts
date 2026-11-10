// SPDX-License-Identifier: Apache-2.0
// node src/server/secrets-cli.ts status|rotate [--data ./data] [--out new.key]
import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { newKey, SecretStore } from './secrets.ts';
import { Store } from './store.ts';

const args = process.argv.slice(2), cmd = args[0];
const flag = (n: string) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
const data = flag('--data') ?? './data';

if (cmd !== 'status' && cmd !== 'rotate') {
  console.error('usage: node src/server/secrets-cli.ts status|rotate [--data DIR] [--out FILE]\n  rotate re-seals every stored secret under a new key. The new key comes from TROPILLA_NEW_SECRET_KEY, or is generated and written to --out (mode 600, never printed).\n  Stop the hub first; afterwards point TROPILLA_SECRET_KEY (or TROPILLA_SECRET_KEY_FILE) at the new key.');
  process.exit(2);
}
const store = new Store(data);
const secrets = new SecretStore(store, data);
if (cmd === 'status') {
  console.log(`key source: ${secrets.source}, key id: ${secrets.keyId}, secrets: ${secrets.names().length}`);
  const bad = secrets.unreadable();
  console.log(bad.length ? `unreadable with this key: ${bad.join(', ')}` : 'all secrets readable');
  process.exit(bad.length ? 1 : 0);
}
const fromEnv = process.env.TROPILLA_NEW_SECRET_KEY, out = flag('--out');
if (!fromEnv && !out) { console.error('give the new key in TROPILLA_NEW_SECRET_KEY, or --out FILE to generate one'); process.exit(2); }
const next = fromEnv ?? newKey();
const r = secrets.rotate(next);
if (!fromEnv) { writeFileSync(out!, `${next}\n`, { mode: 0o600 }); try { chmodSync(out!, 0o600); } catch { /* best effort */ } }
if (secrets.source === 'generated') { writeFileSync(join(data, 'secret.key'), `${next}\n`, { mode: 0o600 }); console.log('replaced the generated key file in the data directory'); }
console.log(`re-sealed ${r.count} secret(s) under key id ${r.keyId}${fromEnv ? '' : `; new key written to ${out}`}`);
