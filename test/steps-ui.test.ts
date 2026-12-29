// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from './harness.ts';

// The page is one file with no build step: the grouping function is taken from web/index.html and run against a tiny stand-in DOM.
const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
const src = html.slice(html.indexOf('function stepFor() {'), html.indexOf('// Streams arrive one token per event:'));

type Node = { cls: string; dataset: Record<string, string>; children: Node[]; parent?: Node; classList: { contains: (c: string) => boolean }; readonly lastElementChild: Node | undefined; append: (...n: Node[]) => void };
function node(cls: string): Node {
  const n: Node = {
    cls, dataset: {}, children: [],
    classList: { contains: (c) => n.cls.split(' ').includes(c) },
    get lastElementChild() { return n.children.at(-1); },
    append: (...kids) => { for (const k of kids) { if (k.parent) k.parent.children.splice(k.parent.children.indexOf(k), 1); k.parent = n; n.children.push(k); } },
  };
  return n;
}
const shape = (n: Node): unknown => n.children.length ? { [n.cls]: n.children.map(shape) } : n.cls;

function page() {
  const body = node('body');
  const stepFor = new Function('agentBody', 'el', `${src}; return stepFor;`)(() => body, (_t: string, cls: string) => node(cls)) as () => Node;
  const text = (ended = true) => { const m = node('md'); if (ended) m.dataset.ended = '1'; body.append(m); return m; };
  const tool = () => stepFor().append(node('tool'));
  return { body, text, tool };
}

test('a finished explanation and the tool calls after it become one step; the answer after the last tool stays outside', () => {
  const p = page();
  p.text(); p.tool(); p.tool(); // "Let me find the inventory…", read, exec
  p.text(); p.tool(); // "No inventory in the repo…", read
  p.text(false); // the answer, still streaming
  assert.deepEqual(shape(p.body), { body: [{ step: ['md', 'tool', 'tool'] }, { step: ['md', 'tool'] }, 'md'] });
});

test('a tool with no explanation before it is a step of its own; text still streaming is never moved', () => {
  const p = page();
  p.tool();
  p.text(false); p.tool(); // an agent that keeps one message open around its tools (Hermes): the text stays where it is
  assert.deepEqual(shape(p.body), { body: [{ step: ['tool'] }, 'md', { step: ['tool'] }] });
});

test('the step looks like one block: a rail on the left, the explanation in the muted colour, tools close together', () => {
  assert.match(html, /\.step \{ border-left:2px solid var\(--line\); padding:0 0 0 12px; margin:0 0 16px; \}/);
  assert.match(html, /\.step > \.md \{ margin:0 0 8px; color:var\(--mut\); \}/);
  assert.match(html, /stepFor\(\)\.append\(d\); els\[e\.toolCallId\] = d;/, 'every tool card goes through a step');
  assert.match(html, /if \(m\) m\.node\.dataset\.ended = '1';/, 'a text segment is marked finished at TEXT_MESSAGE_END');
});
