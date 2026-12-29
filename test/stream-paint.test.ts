// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from './harness.ts';

// The page is one file with no build step, so this reads web/index.html as text (as scroll-ui.test.ts does).
const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
const between = (from: string, to: string) => html.slice(html.indexOf(from), html.indexOf(to, html.indexOf(from)));

test('streamed text is drawn once per frame, not once per token (opening a long chat must not re-parse the reply per delta)', () => {
  assert.match(html, /function repaint\(m\) \{ later\(m, /, 'a text delta only marks its message for the next frame');
  assert.match(html, /function drawNow\(\) \{ for \(const draw of dirty\.values\(\)\) draw\(\); dirty\.clear\(\); \}/, 'one draw per changed message');
  assert.match(html, /function flushPaint\(\) \{ paint = false; drawNow\(\); scroll\(\);/, 'then one scroll per frame');
  assert.match(html, /function endRun\(\) \{ stopWait\(\); drawNow\(\);/, 'a run that ends (or fails, or is stopped) is drawn in full at once');
  assert.match(html, /case 'TEXT_MESSAGE_END': \{ const m = els\[e\.messageId\], draw = m && dirty\.get\(m\); if \(draw\) \{ dirty\.delete\(m\); draw\(\); \}/, 'so is a message that ends');
  const render = between('function render(e) {', 'async function follow(');
  assert.doesNotMatch(render, /textContent \+=/, 'no growing string copied into the DOM per delta');
  assert.match(render, /r\.raw \+= e\.delta; later\(r, /, 'reasoning collects its text and is drawn per frame too');
  assert.match(between('function clearLog(', '\n'), /dirty\.clear\(\)/, 'switching chats drops pending draws of the old one');
  assert.match(between('function doJump() {', '\n}'), /if \(paint\) return;/, 'a search jump waits for the text to be drawn');
});

test('collecting the deltas and drawing once gives the same output as the whole reply', () => {
  const code = html.slice(html.indexOf('// ---- unwrap begin'), html.indexOf('document.addEventListener', html.indexOf('function markdown')));
  const { markdown, unwrapMd } = new Function(`${code}; return { markdown, unwrapMd };`)() as { markdown: (s: string) => string; unwrapMd: (s: string) => string };
  let reply = '';
  for (let i = 0; i < 40; i++) reply += `${i % 8 === 0 ? `\n## Section ${i}\n` : ''}${'Some **bold** text with `code` and a [link](https://example.com). '.repeat(3)}\n- one\n- two\n\n`;
  const deltas = reply.match(/.{1,4}/gs)!;
  let raw = '';
  for (const d of deltas) raw += d; // what the page now does per event
  assert.equal(markdown(unwrapMd(raw)), markdown(unwrapMd(reply)), 'the final draw renders the whole reply');
});
