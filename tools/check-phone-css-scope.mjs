#!/usr/bin/env node
/**
 * Desktop-parity guard (ticket 09).
 *
 * The phone CSS may never reach a desktop page. Two mechanisms protect that:
 *   1. the layout controller only injects it when data-ra-layout="phone";
 *   2. every selector in PHONE_CSS is scoped to html[data-ra-layout="phone"].
 *
 * This check proves (2) by parsing the PHONE_CSS template and failing on any
 * selector that is not phone-scoped. It runs anywhere Node runs, no browser.
 *
 * Usage: node tools/check-phone-css-scope.mjs [client.js]
 * Exit: 0 scoped, 1 leak found, 2 the stylesheet could not be parsed.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const file = process.argv[2] ? resolve(process.argv[2]) : resolve(here, '..', 'client.js');

let source;
try {
  source = readFileSync(file, 'utf8');
} catch (err) {
  console.error(`cannot read ${file}: ${err.message}`);
  process.exit(2);
}

const match = source.match(/const PHONE_CSS = `([\s\S]*?)`;/);
if (!match) {
  console.error('PHONE_CSS template not found');
  process.exit(2);
}
const remoteMatch = source.match(/const REMOTE_CSS = `([\s\S]*?)`;/);
if (!remoteMatch) {
  console.error('REMOTE_CSS template not found');
  process.exit(2);
}

/** Selectors that are allowed without the phone prefix: nodes only created in phone mode. */
const ALLOWED_GLOBAL = [/^#dsh-ra-stats-pop\b/, /^#dsh-ra-scrim\b/];

const PHONE_PREFIX = 'html[data-ra-layout="phone"]';
const REMOTE_PREFIX = 'html[data-ra-layout]';
const leaks = [];
let checked = 0;

/** Split on top-level commas only: :where(a, b) is one selector. */
function splitSelectors(text) {
  const out = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '(') depth += 1;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    else if (ch === ',' && depth === 0) {
      out.push(text.slice(start, i));
      start = i + 1;
    }
  }
  out.push(text.slice(start));
  return out.map((s) => s.trim()).filter(Boolean);
}

function checkSheet(template, allowed) {
  const css = template.replace(/\/\*[\s\S]*?\*\//g, '');
  for (const chunk of css.split('}')) {
    const brace = chunk.indexOf('{');
    if (brace < 0) continue;
    const selectorText = chunk.slice(0, brace).trim();
    if (!selectorText) continue;
    if (selectorText.startsWith('@media')) continue; // inner rules are checked by their own chunk text
    for (const selector of splitSelectors(selectorText)) {
      if (allowed(selector)) checked += 1;
      else leaks.push(selector);
    }
  }
}

checkSheet(match[1], (selector) => selector.startsWith(PHONE_PREFIX) || ALLOWED_GLOBAL.some((re) => re.test(selector)));
// Composer chrome intentionally applies to both remote layouts. The attribute
// is only set by the remote layout controller, never on a local page.
checkSheet(remoteMatch[1], (selector) => selector.startsWith(REMOTE_PREFIX));

if (leaks.length > 0) {
  console.error(`layout CSS leaks ${leaks.length} unscoped selector(s):`);
  for (const selector of leaks) console.error(`  ${selector}`);
  process.exit(1);
}

console.log(`phone CSS scope OK: ${checked} selector(s) scoped or phone-only`);
