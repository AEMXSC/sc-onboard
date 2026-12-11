#!/usr/bin/env node
/*
 * The Structured Content standard, before and after (no browser, nothing written): Apply's models
 * and records as legacy data schemas and as the standard's document schemas (--schema standard),
 * each checked with the SC SDK (@adobe/da-sc-sdk validateSchema, validateData). Issues by reason
 * and severity; an error means the SDK can't compile the model (docs/schema-standard.md).
 *
 *   node scripts/standard-check.mjs --proposal runs/<name>/proposal.json [--json]
 */
import { readFileSync } from 'node:fs';
import { validateData, validateSchema } from '@adobe/da-sc-sdk';
import { planApply } from '../core/apply.js';

const argv = process.argv.slice(2);
const opt = (name) => (argv.includes(`--${name}`) ? argv[argv.indexOf(`--${name}`) + 1] : null);

/** The SDK's view of what Apply writes in one format. */
function check(proposal, schema) {
  const ops = planApply(proposal, { publish: false, assets: 'keep', schema, sourceBus: true });
  const models = ops.filter((o) => o.op === 'model');
  const issues = {};
  let invalid = 0;
  for (const o of models) {
    const { valid, schemaIssues } = validateSchema({ schema: o.schema });
    if (!valid) invalid += 1;
    for (const i of schemaIssues) issues[`${i.severity} ${i.reason}`] = (issues[`${i.severity} ${i.reason}`] ?? 0) + 1;
  }
  const schemaOf = new Map(models.map((o) => [o.label.slice('model '.length), o.schema]));
  const records = ops.filter((o) => o.op === 'record');
  const invalidRecords = records.filter((o) => !validateData({ schema: schemaOf.get(o.doc.metadata.schemaName), data: schema === 'standard' ? o.doc : o.doc.data }).valid);
  return {
    models: models.length,
    invalidModels: invalid,
    warnings: Object.entries(issues).filter(([k]) => k.startsWith('warning')).reduce((n, [, c]) => n + c, 0),
    issues,
    records: records.length,
    invalidRecords: invalidRecords.map((o) => o.label.slice('record '.length)),
    files: [...new Set(models.map((o) => o.url.slice(o.url.lastIndexOf('.'))))],
  };
}

const file = opt('proposal');
if (!file) {
  console.error('Usage: node scripts/standard-check.mjs --proposal <proposal.json> [--json]');
  process.exit(1);
}
const proposal = JSON.parse(readFileSync(file, 'utf8'));
const result = { before: check(proposal, 'legacy'), after: check(proposal, 'standard') };
if (argv.includes('--json')) {
  console.log(JSON.stringify(result, null, 1));
} else {
  for (const [when, r] of Object.entries(result)) {
    console.log(`\n${when === 'before' ? 'Before (legacy data schemas)' : 'After (--schema standard)'}: ${r.files.join(', ')} files`);
    console.log(`  models   ${r.models}, ${r.invalidModels} the SDK can't compile, ${r.warnings} warnings`);
    for (const [k, n] of Object.entries(r.issues).sort()) console.log(`           ${String(n).padStart(3)} ${k}`);
    console.log(`  records  ${r.records}, ${r.invalidRecords.length} invalid${r.invalidRecords.length ? `: ${r.invalidRecords.slice(0, 5).join(', ')}${r.invalidRecords.length > 5 ? ', …' : ''}` : ''}`);
  }
}
