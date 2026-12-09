#!/usr/bin/env node
/*
 * An existing page model, personalizable: `_variants` on each section model (core/personalize.js
 * withVariants; page assembly writes it for new runs). Reads the model's EW page (or its JSON), prints
 * the new one; nothing is written to EW. Twice is once.
 *
 *   node scripts/personalize-model.mjs page.html > page-new.html
 *   node scripts/personalize-model.mjs page.json > page-new.json
 */
import { readFileSync } from 'node:fs';
import { modelFromHtml, modelToHtml } from '../core/apply.js';
import { withVariants } from '../core/personalize.js';

const [file] = process.argv.slice(2);
if (!file) {
  console.error('usage: node scripts/personalize-model.mjs <page.html | page.json>');
  process.exit(2);
}
const text = readFileSync(file, 'utf8');
const html = !text.trimStart().startsWith('{');
const schema = html ? modelFromHtml(text) : JSON.parse(text);
if (!schema?.$defs) {
  console.error(`${file}: not a page model (no $defs)`);
  process.exit(1);
}
const out = withVariants(schema);
const added = Object.keys(out.$defs).filter((k) => out.$defs[k].properties?._variants && !schema.$defs[k].properties?._variants);
console.error(`_variants added to ${added.length} block models${added.length ? `: ${added.join(', ')}` : ''}`);
process.stdout.write(html ? modelToHtml(out) : `${JSON.stringify(out, null, 2)}\n`);
