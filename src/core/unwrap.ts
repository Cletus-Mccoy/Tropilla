// SPDX-License-Identifier: Apache-2.0
// Agent Zero (and some tools behind it) hand back results as a JSON object {"heading": "...", "content": "..."}
// (or a list of them) inside a plain string. Shown raw that is a wall of \n and \" escapes, so this module
// recognises the shape and returns the readable parts. It also copes with the object being cut off mid-stream,
// because Agent Zero streams these strings while they are still growing.
//
// web/index.html carries a copy of the same logic (the page has no build step); test/unwrap.test.ts runs both
// against one corpus so they cannot drift apart.

export type Section = { heading: string; content: string };

type Val = { kind: 'string'; value: string } | { kind: 'other'; raw: string };

/** Decode a JSON string body starting at s[i] (just after the opening quote). An unfinished tail is dropped. */
function readString(s: string, i: number): { value: string; end: number; closed: boolean } {
  let out = '';
  while (i < s.length) {
    const c = s[i]!;
    if (c === '"') return { value: out, end: i + 1, closed: true };
    if (c !== '\\') {
      out += c;
      i++;
      continue;
    }
    const n = s[i + 1];
    if (n === undefined) break; // lone backslash at the end: wait for the rest
    if (n === 'u') {
      const hex = s.slice(i + 2, i + 6);
      if (hex.length < 4 || !/^[0-9a-fA-F]{4}$/.test(hex)) {
        if (hex.length < 4 && /^[0-9a-fA-F]*$/.test(hex)) break; // unfinished \uXXXX
        out += 'u';
        i += 2;
        continue;
      }
      out += String.fromCharCode(parseInt(hex, 16));
      i += 6;
      continue;
    }
    out += ({ n: '\n', t: '\t', r: '\r', b: '\b', f: '\f' } as Record<string, string>)[n] ?? n;
    i += 2;
  }
  return { value: out, end: s.length, closed: false };
}

/** Parse one (possibly unfinished) flat JSON object starting at s[i] === '{'. Other value kinds are skipped. */
function readObject(s: string, i: number): { obj: Record<string, Val>; end: number; closed: boolean } {
  const obj: Record<string, Val> = {};
  i++;
  for (;;) {
    while (i < s.length && /[\s,]/.test(s[i]!)) i++;
    if (i >= s.length) return { obj, end: s.length, closed: false };
    if (s[i] === '}') return { obj, end: i + 1, closed: true };
    if (s[i] !== '"') return { obj, end: s.length, closed: false }; // not the shape we know
    const key = readString(s, i + 1);
    if (!key.closed) return { obj, end: s.length, closed: false };
    i = key.end;
    while (i < s.length && /\s/.test(s[i]!)) i++;
    if (s[i] !== ':') return { obj, end: s.length, closed: false };
    i++;
    while (i < s.length && /\s/.test(s[i]!)) i++;
    if (i >= s.length) return { obj, end: s.length, closed: false };
    if (s[i] === '"') {
      const v = readString(s, i + 1);
      obj[key.value] = { kind: 'string', value: v.value };
      if (!v.closed) return { obj, end: s.length, closed: false };
      i = v.end;
    } else {
      // number, boolean, null, or a nested value: skip to the next top-level comma or closing brace
      let depth = 0;
      let inStr = false;
      const from = i;
      for (; i < s.length; i++) {
        const c = s[i]!;
        if (inStr) {
          if (c === '\\') i++;
          else if (c === '"') inStr = false;
        } else if (c === '"') inStr = true;
        else if (c === '{' || c === '[') depth++;
        else if ((c === '}' || c === ']') && depth > 0) depth--;
        else if ((c === ',' || c === '}') && depth === 0) break;
      }
      obj[key.value] = { kind: 'other', raw: s.slice(from, i).trim() };
    }
  }
}

// A finished object needs both keys; one that is still streaming may not have reached "content" yet.
const sectionOf = (obj: Record<string, Val>, closed: boolean): Section | null => {
  const h = obj.heading;
  const c = obj.content;
  if (!h || h.kind !== 'string') return null;
  if (!c) return closed ? null : { heading: h.value, content: '' };
  if (c.kind === 'string') return { heading: h.value, content: c.value };
  // content that is a list or an object (not a string): readable text, never raw JSON. A list of strings becomes lines; anything else, indented JSON.
  // Still being streamed (unparseable yet) it shows as empty until it completes. A bare number or boolean is not our shape.
  try {
    const v: unknown = JSON.parse(c.raw);
    if (Array.isArray(v) && v.every((x) => typeof x === 'string')) return { heading: h.value, content: v.join('\n') };
    if (v && typeof v === 'object') return { heading: h.value, content: JSON.stringify(v, null, 2) };
    return null;
  } catch { return closed ? null : { heading: h.value, content: '' }; }
};

/** A closed list item that is not a heading/content pair (a stray object): its indented JSON as a section without a heading, so the list still reads. */
const strayItem = (s: string, from: number, o: { end: number; closed: boolean }): Section | null => {
  if (!o.closed) return null;
  try { return { heading: '', content: JSON.stringify(JSON.parse(s.slice(from, o.end)), null, 2) }; } catch { return null; }
};

/** Content that is itself a wrapper (a tool whose output is the tool's own heading/content JSON): unwrapped once more, so no layer shows as raw JSON. */
const deepen = (x: Section, depth: number): Section => {
  const inner = unwrapHeading(x.content, depth + 1);
  return inner ? { heading: x.heading, content: sectionsToText(inner, x.heading) } : x;
};

/**
 * Sections when the whole text is a {"heading","content"} object or a list of them (finished or still streaming),
 * otherwise null. Prose that merely mentions such JSON is left alone: the text has to start with the object.
 */
export function unwrapHeading(text: string, depth = 0): Section[] | null {
  const s = text.trim();
  if (!s || depth > 1) return null;
  if (s[0] === '"') {
    // a JSON string that itself holds the JSON (double-encoded)
    const str = readString(s, 1);
    return str.closed && str.end === s.length ? unwrapHeading(str.value, depth + 1) : null;
  }
  const list = s[0] === '[';
  if (!list && s[0] !== '{') return null;
  const sections: Section[] = [];
  let real = 0; // list items that are genuine heading/content pairs: stray objects only read as part of a list that has some
  let i = list ? 1 : 0;
  for (;;) {
    while (i < s.length && /[\s,]/.test(s[i]!)) i++;
    if (i >= s.length) break;
    if (s[i] === ']' && list) {
      i++;
      break;
    }
    if (s[i] !== '{') return null;
    const from = i, o = readObject(s, i);
    const own = sectionOf(o.obj, o.closed);
    if (own) real++;
    const sec = own ?? (list ? strayItem(s, from, o) : null);
    if (!sec) return null;
    sections.push(deepen(sec, depth));
    i = o.end;
    if (!list) break;
  }
  if (i < s.length && s.slice(i).trim()) return null; // trailing prose: not a pure wrapper
  return sections.length && (!list || real) ? sections : null;
}

/** Plain readable text for sections. The heading is left out when it is already shown as the tool name. */
export function sectionsToText(sections: Section[], knownHeading = ''): string {
  if (sections.length === 1 && (!sections[0]!.heading || sections[0]!.heading === knownHeading)) return sections[0]!.content;
  return sections.map((x) => (x.heading ? `${x.heading}\n${x.content}` : x.content)).join('\n\n');
}
