#!/usr/bin/env node
/*
 * Consolidation, before and after, for a saved proposal (no browser): kept content types, records,
 * bindings, single-use singletons, the largest family of look-alike types, and whether the result
 * is still valid (validateProposal, the front door's config, Apply's plan).
 *
 *   node scripts/consolidate-check.mjs --proposal runs/<name>/proposal.json [--json]
 */
import { readFileSync } from 'node:fs';
import { planApply } from '../core/apply.js';
import { consolidate, familyOf } from '../core/consolidate.js';
import { frontdoorConfig } from '../core/frontdoor.js';
import { approved, danglingReferences, validateProposal } from '../core/proposal.js';

const argv = process.argv.slice(2);
const opt = (name) => (argv.includes(`--${name}`) ? argv[argv.indexOf(`--${name}`) + 1] : null);
const ok = (fn) => { try { fn(); return 'OK'; } catch (e) { return `FAILED: ${e.message.split('\n')[0]}`; } };

/** The numbers for one proposal. */
function check(p) {
  const a = approved(p);
  const count = (m) => a.records.filter((r) => r.model === m.name).length;
  const routes = (m) => new Set(a.bindings.filter((b) => a.records.some((r) => r.path === b.path && r.model === m.name)).map((b) => b.route)).size;
  const families = new Map();
  for (const m of a.models) {
    const f = familyOf(m.name)?.name ?? m.name.replace(/-?\d+$/, '');
    families.set(f, [...(families.get(f) ?? []), m.name]);
  }
  const [family, members] = [...families].sort((x, y) => y[1].length - x[1].length)[0] ?? [null, []];
  const errors = validateProposal(p);
  return {
    types: a.models.length,
    records: a.records.length,
    bindings: a.bindings.length,
    singleUse: a.models.filter((m) => count(m) === 1 && routes(m) <= 1).length,
    largestFamily: { family, types: members.length, members },
    valid: errors.length ? `FAILED: ${errors[0]}` : 'OK',
    frontdoor: ok(() => frontdoorConfig(p)),
    apply: ok(() => planApply(p, { assets: 'keep' })),
    dangling: danglingReferences(p).length,
    models: a.models.map((m) => ({ name: m.name, records: count(m) })),
  };
}

const file = opt('proposal');
if (!file) {
  console.error('Usage: node scripts/consolidate-check.mjs --proposal <proposal.json> [--json]');
  process.exit(1);
}
const proposal = JSON.parse(readFileSync(file, 'utf8'));
const { proposal: after, changes } = consolidate(proposal);
const [b, c] = [check(proposal), check(after)];
if (argv.includes('--json')) console.log(JSON.stringify({ before: b, after: c, changes }, null, 1));
else {
  const row = (label, x, y) => `  ${label.padEnd(22)} ${String(x).padStart(8)}  →  ${y}`;
  const fam = (x) => `${x.types} (${x.family})`;
  console.log([
    file,
    row('kept content types', b.types, c.types),
    row('records', b.records, c.records),
    row('bindings', b.bindings, c.bindings),
    row('single-use singletons', b.singleUse, c.singleUse),
    row('largest family', fam(b.largestFamily), fam(c.largestFamily)),
    row('dangling references', b.dangling, c.dangling),
    row('validateProposal', b.valid, c.valid),
    row('frontdoorConfig', b.frontdoor, c.frontdoor),
    row('planApply', b.apply, c.apply),
    '', 'Changes:', ...changes.map((x) => `  - ${x}`),
    '', 'Content types after:', ...c.models.map((m) => `  ${m.name}: ${m.records}`),
  ].join('\n'));
}
