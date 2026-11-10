// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

// The page is one file with no build step, so these tests read web/index.html as text; test/browser.test.ts drives the real thing.
const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
const between = (from: string, to: string) => html.slice(html.indexOf(from), html.indexOf(to, html.indexOf(from)));

test('Go to bottom is a labelled button above the composer, with a dot for messages that arrived while you were away', () => {
  assert.match(html, /<button id="tobottom" hidden aria-label="Go to the latest message"><span>↓ Latest<\/span><i class="newdot" hidden><\/i><\/button>/);
  assert.match(html, /#tobottom \{ position:absolute; left:50%; transform:translateX\(-50%\); bottom:calc\(var\(--foot-h, 78px\) \+ 10px\);/, 'centred, just above the composer, which is where the New chat button is not');
  assert.match(html, /const away = distBottom\(\) > 160, fresh = away && unseen > 0;/, 'shown only when scrolled away; the dot only for what arrived since');
  assert.match(html, /Go to the latest message \(new messages below\)/, 'the label says so too, for screen readers');
  assert.match(html, /\$\('tobottom'\)\.onclick = \(\) => \{ paused = false; unseen = 0; pin\(true\); \$\('input'\)\.focus\(\); \}/, 'jumps, resumes following and hands the keyboard back to the composer');
  assert.match(html, /behavior: glide \? 'smooth' : 'auto'/, 'a smooth glide, instant under reduced motion');
});

test('Auto-scroll is a switch in the chat header: on by default, remembered, and it never fights a manual scroll', () => {
  const bar = between('<header id="bar">', '</header>');
  assert.match(bar, /<button id="autoscroll" class="ghost mini" role="switch" aria-checked="true" aria-label="Auto-scroll to new messages"/);
  assert.match(html, /let autoScroll = store\.get\('autoScroll'\) !== '0'/, 'on unless it was switched off');
  assert.match(html, /store\.set\('autoScroll', autoScroll \? '1' : '0'\)/, 'remembered, through the helper that guards localStorage with try/catch');
  assert.match(html, /const store = \{ get: \(k\) => \{ try \{ return localStorage\.getItem\(k\)/);
  assert.match(html, /if \(autoScroll && !paused\) pin\(false\);\n  else if \(distBottom\(\) > 80\) unseen\+\+;/, 'off or paused: the view stays where it is');
  assert.match(html, /if \(!mine\) paused = distBottom\(\) > 80;/, 'scrolling up pauses following');
  assert.match(html, /if \(distBottom\(\) <= 80\) \{ unseen = 0; paused = false; \}/, 'reaching the bottom resumes it');
  assert.match(html, /Math\.abs\(\$\('log'\)\.scrollTop - pinTop\) < 4/, 'its own scrolls are told apart from the user\'s');
  assert.match(html, /#autoscroll\[aria-checked=true\] \{ color:var\(--acc\); \}/);
});

test('the New chat button is level with the composer and is an icon on a phone', () => {
  const foot = between('<footer id="foot">', '</footer>');
  assert.match(foot, /<div id="fab">/, 'inside the composer row');
  assert.match(html, /footer \{ display:flex; align-items:center; gap:12px; \}/);
  assert.match(html, /@media \(max-width:760px\)[\s\S]*#fabbtn > span \{ display:none; \}/);
});
