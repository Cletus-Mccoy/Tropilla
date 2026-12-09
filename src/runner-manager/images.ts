// SPDX-License-Identifier: Apache-2.0
/**
 * The images the runner manager may start: the release's runner-images.json (written into the hub image by the release workflow) plus
 * the deployer's own additions in RUNNER_MANAGER_IMAGES. Every entry is pinned by digest; a tag alone is refused.
 */
import { PRESET_RE } from './template.ts';

/** repository[:port]/path@sha256:<64 hex> (a tag in front of the digest is allowed and ignored by Docker). */
const DIGEST_REF = /^[a-z0-9]+(?:[._-][a-z0-9]+)*(?::\d+)?(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)*(?::[\w][\w.-]{0,127})?@sha256:[a-f0-9]{64}$/;

export const isDigestRef = (s: unknown): s is string => typeof s === 'string' && DIGEST_REF.test(s);

/** Read one list: `{ "<preset>": "<repository>@sha256:<digest>" }`. Throws naming the first bad entry. */
export function parseImageList(text: string, source: string): Record<string, string> {
  let j: unknown;
  try { j = JSON.parse(text); } catch { throw new Error(`${source}: not JSON`); }
  if (!j || typeof j !== 'object' || Array.isArray(j)) throw new Error(`${source}: expected an object of preset to image`);
  const out: Record<string, string> = {};
  for (const [preset, ref] of Object.entries(j as Record<string, unknown>)) {
    if (preset.startsWith('$')) continue; // "$comment" and the like
    if (!PRESET_RE.test(preset)) throw new Error(`${source}: invalid preset name ${JSON.stringify(preset.slice(0, 40))}`);
    if (!isDigestRef(ref)) throw new Error(`${source}: the image for ${preset} must be pinned by digest (repository@sha256:...)`);
    out[preset] = ref;
  }
  return out;
}

/** The merged allow-list: the release's, then the deployer's (which wins for a preset both name). */
export function mergeImageLists(release: Record<string, string>, extra: Record<string, string>): Record<string, string> {
  return { ...release, ...extra };
}
