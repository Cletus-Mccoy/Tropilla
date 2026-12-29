// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from './harness.ts';

// The page is one file with no build step, so these tests read web/index.html as text; test/browser.test.ts drives the real thing.
const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
const between = (from: string, to: string) => html.slice(html.indexOf(from), html.indexOf(to, html.indexOf(from)));

test('Go to bottom is a labelled icon button above the composer, with a dot for messages that arrived while you were away', () => {
  assert.match(html, /<button id="tobottom" aria-hidden="true" tabindex="-1" aria-label="Go to the latest message" title="Go to the latest message"><svg[^>]*><path d="m6 9 6 6 6-6"\/><\/svg><i class="newdot" hidden><\/i><\/button>/, 'one round chevron-down button');
  assert.match(html, /#tobottom \{ position:absolute; left:50%; transform:translateX\(-50%\); bottom:calc\(100% \+ 14px\);/, 'centred on the composer column, 14 px above it, out of the layout flow');
  assert.match(between('<footer id="foot">', '</footer>'), /<div class="col"><button id="tobottom"/, 'inside the composer column');
  assert.match(html, /opacity:0; visibility:hidden; pointer-events:none; transition:opacity \.18s ease/, 'faded, not toggled with display');
  assert.match(html, /tb\.classList\.toggle\('show', away\)/, 'shown only while scrolled up');
  assert.doesNotMatch(html, /id="autoscroll"|id="scrollctl"/, 'no permanent follow button on the chat surface');
  assert.match(html, /<label class="chk"><input type="checkbox" id="useScroll"> Auto-scroll to new messages<\/label>/, 'the explicit switch is a preference');
  assert.match(html, /const away = distBottom\(\) > 160, fresh = away && unseen > 0;/, 'shown only when scrolled away; the dot only for what arrived since');
  assert.match(html, /Go to the latest message \(new messages below\)/, 'the label says so too, for screen readers');
  assert.match(html, /\$\('tobottom'\)\.onclick = \(\) => \{ paused = false; unseen = 0; pin\(true\); \$\('input'\)\.focus\(\); \}/, 'jumps, resumes following and hands the keyboard back to the composer');
  assert.match(html, /behavior: glide \? 'smooth' : 'auto'/, 'a smooth glide, instant under reduced motion');
});

test('Auto-scroll is a preference in Settings: on by default, remembered, and it never fights a manual scroll', () => {
  assert.doesNotMatch(between('<header id="bar">', '</header>'), /Auto-scroll: (on|off)/, 'no on/off text anywhere');
    assert.match(html, /\$\('useScroll'\)\.onchange = \(\) => \{ autoScroll = \$\('useScroll'\)\.checked; store\.set\('autoScroll', autoScroll \? '1' : '0'\)/);
  assert.match(html, /let autoScroll = store\.get\('autoScroll'\) !== '0'/, 'on unless it was switched off');
  assert.match(html, /store\.set\('autoScroll', autoScroll \? '1' : '0'\)/, 'remembered, through the helper that guards localStorage with try/catch');
  assert.match(html, /const store = \{ get: \(k\) => \{ try \{ return localStorage\.getItem\(k\)/);
  assert.match(html, /if \(autoScroll && !paused\) pin\(false\);\n  else if \(distBottom\(\) > 80\) unseen\+\+;/, 'off or paused: the view stays where it is');
  assert.match(html, /if \(!mine\) paused = distBottom\(\) > 80;/, 'scrolling up pauses following');
  assert.match(html, /if \(distBottom\(\) <= 80\) \{ unseen = 0; paused = false; \}/, 'reaching the bottom resumes it');
  assert.match(html, /Math\.abs\(\$\('log'\)\.scrollTop - pinTop\) < 4/, 'its own scrolls are told apart from the user\'s');
});

test('the New chat button is out of the flow, so hero, messages and composer share one centre line; an icon on a phone', () => {
  const foot = between('<footer id="foot">', '</footer>');
  assert.match(foot, /<div id="fab">/, 'inside the composer row');
  assert.match(html, /footer \{ position:relative; display:block; --fabw:150px; padding-left:calc\(18px \+ var\(--fabw\)\); padding-right:calc\(18px \+ var\(--fabw\)\); \} footer \.col \{ width:100%; \}/, 'symmetric side gutters, the composer is a plain centred column');
  assert.match(html, /#fab \{ position:absolute; right:18px; top:50%; transform:translateY\(-50%\);/, 'vertically centred on the composer row, not part of its layout');
  assert.match(html, /main \{ scrollbar-gutter:stable both-edges; \}/, 'a scrollbar never shifts the messages off the composer\'s axis');
  assert.match(html, /@media \(max-width:760px\)[\s\S]*#fabbtn > span \{ display:none; \}/);
});
