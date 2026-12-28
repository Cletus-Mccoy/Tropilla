// SPDX-License-Identifier: Apache-2.0
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ConfigSchema } from '../core/connector-api.ts';

/**
 * "How to set this up": what has to be done at the agent's end, as markdown. A built-in connector's text is `setup/<type>.md` next to its
 * schema; an out-of-tree connector ships its own as `SETUP.md` next to its connector.json. The page shows it in Settings, and
 * docs/AGENT-SETUP.md links to the same files, so there is one version of each. The page's renderer is small: one line per list item or
 * paragraph, headings up to ###, code blocks at the left margin, https links.
 */
const DIR = fileURLToPath(new URL('./setup/', import.meta.url));
const MAX_BYTES = 40_000;

const read = (file: string): string | undefined => {
  try { return existsSync(file) && statSync(file).size <= MAX_BYTES ? readFileSync(file, 'utf8').trim() || undefined : undefined; } catch { return undefined; }
};

export const builtinSetup = (type: string): string | undefined => (/^[a-z-]+$/.test(type) && type !== 'hub' ? read(join(DIR, `${type}.md`)) : undefined);
export const pluginSetup = (dir: string): string | undefined => read(join(dir, 'SETUP.md'));

/** The whole text for the page: the connector's own, then what can go wrong on the hub's side when the connector has an address to reach. */
export function withHubNotes(text: string, schema?: ConfigSchema): string {
  const reaches = Object.keys(schema?.properties ?? {}).some((k) => /url$/i.test(k)), hub = reaches ? read(join(DIR, 'hub.md')) : undefined;
  return hub ? `${text}\n\n${hub}` : text;
}
