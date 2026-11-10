// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

// The page is one file with no build step, so these tests read web/index.html as text; test/browser.test.ts drives the real thing.
const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
const between = (from: string, to: string) => html.slice(html.indexOf(from), html.indexOf(to, html.indexOf(from)));

test('Go to bottom is a labelled icon button above the composer, with a dot for messages that arrived while you were away', () => {
  const cluster = between('<div id="scrollctl">', '<main id="log">');
  assert.match(cluster, /<button id="tobottom" class="sc" hidden aria-label="Go to the latest message" title="Go to the latest message"><svg[^>]*><path d="m6 9 6 6 6-6"\/><\/svg><i class="newdot" hidden><\/i><\/button>/, 'a single chevron in a circle');
  assert.match(cluster, /<button id="autoscroll" class="sc" aria-pressed="true" aria-label="Follow new messages" title="Follow new messages: on"><svg[^>]*><path d="m6 6 6 6 6-6"\/><path d="m6 13 6 6 6-6"\/><\/svg><\/button>/, 'a double chevron, clearly not the same icon');
  assert.ok(cluster.indexOf('id="tobottom"') < cluster.indexOf('id="autoscroll"'), 'Go to bottom first, then the toggle');
  assert.doesNotMatch(between('<header id="bar">', '</header>'), /autoscroll/, 'not in the header');
  assert.match(html, /#scrollctl \{ position:absolute; right:18px; bottom:calc\(var\(--foot-h, 78px\) \+ 10px\);/, 'a pair above the composer on the right, over the New chat button, not in it');
  assert.match(html, /const away = distBottom\(\) > 160, fresh = away && unseen > 0;/, 'shown only when scrolled away; the dot only for what arrived since');
  assert.match(html, /Go to the latest message \(new messages below\)/, 'the label says so too, for screen readers');
  assert.match(html, /\$\('tobottom'\)\.onclick = \(\) => \{ paused = false; unseen = 0; pin\(true\); \$\('input'\)\.focus\(\); \}/, 'jumps, resumes following and hands the keyboard back to the composer');
  assert.match(html, /behavior: glide \? 'smooth' : 'auto'/, 'a smooth glide, instant under reduced motion');
});

test('Auto-scroll is an icon toggle next to Go to bottom: on by default, remembered, and it never fights a manual scroll', () => {
  assert.doesNotMatch(between('<header id="bar">', '</header>'), /Auto-scroll: (on|off)/, 'no on/off text anywhere');
    assert.match(html, /b\.setAttribute\('aria-pressed', String\(autoScroll\)\); b\.title = autoScroll \? 'Follow new messages: on' : 'Follow new messages: off'/, 'pressed state and tooltip follow the setting');
  assert.match(html, /let autoScroll = store\.get\('autoScroll'\) !== '0'/, 'on unless it was switched off');
  assert.match(html, /store\.set\('autoScroll', autoScroll \? '1' : '0'\)/, 'remembered, through the helper that guards localStorage with try/catch');
  assert.match(html, /const store = \{ get: \(k\) => \{ try \{ return localStorage\.getItem\(k\)/);
  assert.match(html, /if \(autoScroll && !paused\) pin\(false\);\n  else if \(distBottom\(\) > 80\) unseen\+\+;/, 'off or paused: the view stays where it is');
  assert.match(html, /if \(!mine\) paused = distBottom\(\) > 80;/, 'scrolling up pauses following');
  assert.match(html, /if \(distBottom\(\) <= 80\) \{ unseen = 0; paused = false; \}/, 'reaching the bottom resumes it');
  assert.match(html, /Math\.abs\(\$\('log'\)\.scrollTop - pinTop\) < 4/, 'its own scrolls are told apart from the user\'s');
  assert.match(html, /#autoscroll\[aria-pressed=true\] \{ background:var\(--acc\); color:var\(--acc-fg\);/, 'teal filled when on, muted outline when off');
});

test('the New chat button is level with the composer and is an icon on a phone', () => {
  const foot = between('<footer id="foot">', '</footer>');
  assert.match(foot, /<div id="fab">/, 'inside the composer row');
  assert.match(html, /footer \{ display:flex; align-items:center; gap:12px; \}/);
  assert.match(html, /@media \(max-width:760px\)[\s\S]*#fabbtn > span \{ display:none; \}/);
});
