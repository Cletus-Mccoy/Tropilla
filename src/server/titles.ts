// SPDX-License-Identifier: Apache-2.0
/** Heuristics for "this title is a placeholder, not a real name": see docs/MANAGEMENT-LLM.md (auto-title). */
const GENERIC = new Set(['', 'new chat', 'untitled', 'chat', 'test', 'testing', 'hi', 'hello', 'hey', 'help', 'question', 'a question', '?']);
const norm = (s: string) => s.replace(/\s+/g, ' ').trim();

/**
 * True when the title should be replaced: empty or generic ("New chat", "hello"), too long or multi-line (a pasted prompt), or just the
 * first words of the first message (cut off, or longer than six words). A short, fully spelled-out first message is fine as it is.
 */
export function isPlaceholderTitle(title: string, firstUserMessage: string): boolean {
  const t = norm(title).replace(/…$/, '').trim();
  if (GENERIC.has(t.toLowerCase())) return true;
  if (/\n/.test(title) || title.length > 60) return true;
  const m = norm(firstUserMessage);
  const prefix = !!t && m.toLowerCase().startsWith(t.toLowerCase());
  const words = t.split(' ').filter(Boolean).length;
  return prefix && (m.length > t.length + 3 || words > 6);
}
