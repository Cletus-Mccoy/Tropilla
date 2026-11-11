// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from 'node:fs';
/** Known XSS payloads for the Markdown renderer (script and event handlers, javascript: and data: URLs, SVG and MathML mutation XSS, attribute breaking). */
export const corpus: string[] = JSON.parse(readFileSync(new URL('./xss-corpus.json', import.meta.url), 'utf8'));
