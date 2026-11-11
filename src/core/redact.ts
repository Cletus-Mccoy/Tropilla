// SPDX-License-Identifier: Apache-2.0
/**
 * Keeping credentials out of text a connector produces (an error message, a log line, an event). A connector knows which secrets it holds,
 * so it scrubs what it is about to say before it says it. The hub scrubs the errors it stores once more (src/server/secrets.ts), but that is
 * the second line: the conformance kit (src/core/conformance.ts) fails a connector whose own output carries a secret.
 */

/** The forms a secret takes when something echoes it back: as is, URL-encoded, and base64 (a Basic header carries `user:pass` that way). */
export function secretForms(value: string): string[] {
  const out = new Set<string>([value, encodeURIComponent(value), Buffer.from(value).toString('base64'), Buffer.from(value).toString('base64url')]);
  return [...out].filter((s) => s.length >= 4);
}

/** Replace every given secret (in each of its forms) and any Bearer / Basic token with `***`. Values under 4 characters are not tracked: they would blank ordinary words. */
export function scrub(text: string, secrets: Iterable<string | undefined | null>): string {
  let out = text;
  const forms = new Set<string>();
  for (const s of secrets) if (typeof s === 'string' && s.length >= 4) for (const f of secretForms(s)) forms.add(f);
  for (const f of [...forms].sort((a, b) => b.length - a.length)) out = out.split(f).join('***');
  return out.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 ***');
}

/** A URL that is safe to put in a message: no user, password or query string (tokens travel there). Text that is not a URL is returned as is. */
export function safeUrlText(value: string): string {
  try { const u = new URL(value); return `${u.protocol}//${u.host}${u.pathname.replace(/\/$/, '')}`; } catch { return value; }
}
