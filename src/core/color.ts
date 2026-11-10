// SPDX-License-Identifier: Apache-2.0
/** Agent colours: the palette, hex parsing and the contrast check against the avatar text (WCAG relative luminance). */
export const PALETTE: Record<string, string> = { blue: '#1d4ed8', teal: '#0f766e', green: '#15803d', amber: '#b45309', red: '#b91c1c', purple: '#7e22ce', pink: '#be185d', slate: '#475569' };

export function normalizeHex(v: string): string | undefined {
  const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(v.trim());
  if (!m) return undefined;
  const h = m[1]!.length === 3 ? [...m[1]!].map((c) => c + c).join('') : m[1]!;
  return '#' + h.toLowerCase();
}
const lin = (c: number) => { const s = c / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; };
export const luminance = (hex: string) => { const n = parseInt(hex.slice(1), 16); return 0.2126 * lin((n >> 16) & 255) + 0.7152 * lin((n >> 8) & 255) + 0.0722 * lin(n & 255); };
export const contrast = (a: string, b: string) => { const x = luminance(a), y = luminance(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
/** The text colour for an avatar of this colour: white or near-black, whichever reads better, and the ratio it reaches. */
export function avatarText(hex: string): { text: '#ffffff' | '#111111'; ratio: number } {
  const w = contrast(hex, '#ffffff'), d = contrast(hex, '#111111');
  return w >= d ? { text: '#ffffff', ratio: w } : { text: '#111111', ratio: d };
}

/** A palette name or a hex colour, as a hex colour; an error message when it is neither or the text on it would not be readable (4.5:1). */
export function checkColor(v: unknown): { hex: string } | { error: string } {
  if (typeof v !== 'string') return { error: 'color must be a palette name or a hex colour' };
  const hex = PALETTE[v.trim().toLowerCase()] ?? normalizeHex(v);
  if (!hex) return { error: `color must be a hex colour such as #0f766e or one of: ${Object.keys(PALETTE).join(', ')}` };
  const r = avatarText(hex).ratio;
  if (r < 4.5) return { error: `the letter on ${hex} would be hard to read (contrast ${r.toFixed(1)}:1, at least 4.5:1 is needed): pick a lighter or darker colour` };
  return { hex };
}
