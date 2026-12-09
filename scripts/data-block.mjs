#!/usr/bin/env node
/*
 * Adds the "Featured products" block (core/data-sources.js) to a page model, as its Experience Workspace page:
 *   node scripts/data-block.mjs page.html > page.new.html
 * page.html is the model as EW keeps it (GET https://admin.da.live/source/<org>/<site>/.da/forms/schemas/page.html).
 * Nothing is written to EW: upload page.new.html yourself (docs/data-sources.md). Running it twice changes nothing.
 */
import { readFileSync } from 'node:fs';
import { modelFromHtml, modelToHtml } from '../core/apply.js';
import { withDataBlock } from '../core/data-sources.js';

const [file] = process.argv.slice(2);
if (!file) {
  console.error('Usage: node scripts/data-block.mjs <page model .html>');
  process.exit(2);
}
const schema = modelFromHtml(readFileSync(file, 'utf8'));
if (!schema) {
  console.error(`${file} has no model (no <code> block)`);
  process.exit(1);
}
process.stdout.write(modelToHtml(withDataBlock(schema)));
