#!/usr/bin/env node
/*
 * How close a first proposal is to what a person would choose, from a saved crawl (no browser):
 * the share of generic model and field names, records per model, and the largest list.
 *
 *   node scripts/quality.mjs --capture test/fixtures/captures/testbed-local.json [--json]
 */
import { readFileSync } from 'node:fs';
import { leafKinds } from '../core/schema-map.js';
import { importDom } from '../importers/dom.js';

const GENERIC = /^(main|header|footer|section|item|text|label|title|image|link|url)\d*$/;
const argv = process.argv.slice(2);
const opt = (name) => (argv.includes(`--${name}`) ? argv[argv.indexOf(`--${name}`) + 1] : null);
const share = (names) => {
  const count = names.filter((n) => GENERIC.test(n)).length;
  return { count, total: names.length, pct: names.length ? Math.round((count / names.length) * 1000) / 10 : 0 };
};

/** The numbers for one proposal. */
function quality(p) {
  const fields = p.models.flatMap((m) => leafKinds(m.schema).map(([pointer]) => pointer.split('[].').at(-1)));
  const counts = p.models.map((m) => p.records.filter((r) => r.model === m.name).length);
  const lists = p.records.flatMap((r) => Object.entries(r.data).filter(([, v]) => Array.isArray(v))
    .map(([f, v]) => ({ at: `${r.model}.${f}`, path: r.path, items: v.length })));
  return {
    genericModels: share(p.models.map((m) => m.name)),
    genericFields: share(fields),
    records: p.records.length,
    recordsPerModel: { mean: Math.round((p.records.length / (p.models.length || 1)) * 10) / 10, max: Math.max(0, ...counts) },
    largestList: lists.sort((a, b) => b.items - a.items)[0] ?? null,
  };
}

const capture = opt('capture');
if (!capture) {
  console.error('Usage: node scripts/quality.mjs --capture <capture.json> [--json]');
  process.exit(1);
}
const q = quality(importDom(JSON.parse(readFileSync(capture, 'utf8')), { org: 'aemxsc', site: 'quality', root: '/quality', name: 'quality' }));
if (argv.includes('--json')) console.log(JSON.stringify(q, null, 1));
else {
  const line = (s) => `${s.count}/${s.total} (${s.pct}%)`;
  console.log(`${capture}
  generic model names  ${line(q.genericModels)}
  generic field names  ${line(q.genericFields)}
  records per model    ${q.recordsPerModel.mean} mean, ${q.recordsPerModel.max} max (${q.records} records)
  largest list         ${q.largestList ? `${q.largestList.items} items (${q.largestList.at} on ${q.largestList.path})` : 'none'}`);
}
