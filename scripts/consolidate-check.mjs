#!/usr/bin/env node
/*
 * Consolidation, before and after (no browser): kept content types, records, bindings, single-use
 * singletons, the largest family of look-alike types, whether the result is still valid
 * (validateProposal, the front door's config, Apply's plan), and each kept type with 3 sample values.
 *
 *   node scripts/consolidate-check.mjs --proposal runs/<name>/proposal.json [--json]
 *   node scripts/consolidate-check.mjs --capture runs/<name>/capture.json [--json]   (imports it as a run does)
 */
import { readFileSync } from 'node:fs';
import { planApply } from '../core/apply.js';
import { consolidate, familyOf } from '../core/consolidate.js';
import { frontdoorConfig } from '../core/frontdoor.js';
import { mergeImports } from '../core/merge.js';
import { approved, danglingReferences, validateProposal } from '../core/proposal.js';
import { importDom } from '../importers/dom.js';
import { importEndpoints } from '../importers/json-api.js';

const argv = process.argv.slice(2);
const opt = (name) => (argv.includes(`--${name}`) ? argv[argv.indexOf(`--${name}`) + 1] : null);
const ok = (fn) => { try { fn(); return 'OK'; } catch (e) { return `FAILED: ${e.message.split('\n')[0]}`; } };
const texts = (v) => (typeof v === 'string' ? [v.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()].filter((s) => s && !/^(https?:|\/)/.test(s))
  : v && typeof v === 'object' ? Object.values(v).flatMap(texts) : []);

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
    models: a.models.map((m) => ({
      name: m.name, records: count(m), pages: routes(m),
      samples: [...new Set(a.records.filter((r) => r.model === m.name).flatMap((r) => texts(r.data)))].slice(0, 3).map((s) => s.slice(0, 50)),
    })),
  };
}

/** A saved crawl, imported as a run does (core/onboard.js): the page crawl, plus content JSON the app fetched. */
function importCapture(file) {
  const capture = JSON.parse(readFileSync(file, 'utf8'));
  const site = { org: 'aemxsc', site: 'onboard-check', root: '/check', name: 'check', url: capture.url };
  const dom = importDom(capture, site);
  const api = importEndpoints(capture, site);
  return api?.models.length ? mergeImports(api, dom) : dom;
}

const file = opt('proposal') ?? opt('capture');
if (!file) {
  console.error('Usage: node scripts/consolidate-check.mjs --proposal <proposal.json> | --capture <capture.json> [--json]');
  process.exit(1);
}
const proposal = opt('capture') ? importCapture(file) : JSON.parse(readFileSync(file, 'utf8'));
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
    '', 'Content types after (records, pages: 3 sample values):',
    ...c.models.map((m) => `  ${m.name} (${m.records}, ${m.pages}): ${m.samples.map((s) => JSON.stringify(s)).join(' · ')}`),
  ].join('\n'));
}
