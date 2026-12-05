/*
 * Scores a proposal against an answer key (examples/testbed/expected/answer-key.json), so
 * "we get you most of the way" is a number. Matching is by VALUE, not by name: a proposed
 * field counts when its records hold the answer key's values, whatever the field is called.
 *
 *   models    expected models matched by a proposed model (by shared values)
 *   kinds     of those, collection/singleton right
 *   fields    expected fields found (values match in the matched model)
 *   types     of the fields found, the kind right (a list in the key accepts any of them)
 *   bindings  expected (route, value) pairs a proposed binding covers with the right record and field
 *   skips     things that must not be modeled, and weren't
 *
 * Never edit the scorer to make a run pass.
 */
import { approved } from './proposal.js';
import { leafKinds } from './schema-map.js';
import { allValues, leafName, leaves, merged, norm, overlap, valueAt } from './values.js';

export { norm } from './values.js';

const FIELD_HIT = 0.6; // share of a field's expected values a proposed field must hold
const MODEL_HIT = 0.3; // share of a model's expected values a proposed model must hold

const accepts = (expected, kind) => [expected].flat().includes(kind);
const pct = (hit, total) => ({ hit, total, pct: total ? Math.round((hit / total) * 100) : 100 });

/** Pairs each expected model with the proposed model holding most of its values. */
function matchModels(key, proposal) {
  const proposed = proposal.models.map((m) => ({
    model: m, values: merged(proposal.records.filter((r) => r.model === m.name)),
  }));
  const used = new Set();
  return key.models.map((e) => {
    const want = merged(e.records);
    const all = allValues(want);
    const ranked = proposed
      .filter((p) => !used.has(p.model.name))
      .map((p) => ({ p, share: overlap(all, allValues(p.values)) }))
      .sort((a, b) => b.share - a.share);
    const best = ranked[0]?.share >= MODEL_HIT ? ranked[0].p : null;
    if (best) used.add(best.model.name);
    return { expected: e, want, match: best };
  });
}

/** For one matched model: expected field → proposed field holding its values. */
function matchFields(want, match) {
  const fields = new Map();
  for (const [field, vals] of want) {
    let best = null;
    for (const [pf, pvals] of match?.values ?? []) {
      const share = overlap(vals, pvals);
      if (share >= FIELD_HIT && (!best || share > best.share)) best = { field: pf, share };
    }
    if (best) fields.set(field, best.field);
  }
  return fields;
}

/** Expected bindings: [{ route, value, model, field }] for every visible field on every route. */
function expectedBindings(key) {
  return key.models.flatMap((e) => Object.entries(e.bind ?? {}).flatMap(([route, fields]) => e.records.flatMap((r) => {
    const routes = route.includes(':post') ? (r._posts ?? []).map((s) => route.replace(':post', s))
      : [route.replace(':slug', r._slug ?? '')];
    const vals = leaves(r);
    return routes.flatMap((rt) => fields.flatMap((f) => [...(vals.get(f) ?? [])].map((value) => ({
      route: rt, value, model: e.id, field: f,
    }))));
  })));
}

export function score(rawProposal, key) {
  const proposal = approved(rawProposal);
  const matches = matchModels(key, proposal);
  const report = { models: [], misses: [] };
  let fieldsHit = 0; let fieldsTotal = 0; let typesHit = 0; let kindsHit = 0;
  const fieldMaps = new Map();

  for (const { expected, want, match } of matches) {
    const fields = matchFields(want, match);
    fieldMaps.set(expected.id, { match, fields });
    const kinds = new Map(match ? leafKinds(match.model.schema) : []);
    const kindOk = match && accepts(expected.kind, match.model.kind);
    if (kindOk) kindsHit += 1;
    const rows = Object.entries(expected.fields).filter(([f]) => want.has(f)).map(([f, type]) => {
      const pf = fields.get(f);
      const kind = pf ? kinds.get(pf) : undefined;
      fieldsTotal += 1;
      if (pf) fieldsHit += 1;
      if (pf && accepts(type, kind)) typesHit += 1;
      if (!pf) report.misses.push(`${expected.id}.${f}: not found`);
      else if (!accepts(type, kind)) report.misses.push(`${expected.id}.${f}: is ${kind}, expected ${[type].flat().join(' or ')}`);
      return { field: f, as: pf ?? null, kind: kind ?? null, expected: type };
    });
    if (!match) report.misses.push(`${expected.id}: no model holds its content`);
    else if (!kindOk) report.misses.push(`${expected.id}: is ${match.model.kind}, expected ${[expected.kind].flat().join(' or ')}`);
    report.models.push({ id: expected.id, as: match?.model.name ?? null, fields: rows });
  }

  // bindings: a proposed binding on the route showing the value, on the matched model's matched field
  const want = expectedBindings(key);
  const records = new Map(proposal.records.map((r) => [r.path, r]));
  let bindHit = 0;
  for (const w of want) {
    const { match, fields } = fieldMaps.get(w.model) ?? {};
    const pf = fields?.get(w.field);
    const ok = match && pf && proposal.bindings.some((b) => {
      const r = records.get(b.path);
      return b.route === w.route && r?.model === match.model.name && leafName(b.field) === pf
        && norm(valueAt(r.data, b.field)) === w.value;
    });
    if (ok) bindHit += 1;
  }

  // skips: no record may hold what must not be modeled
  const allValues = proposal.records.map((r) => JSON.stringify(r.data ?? {}).toLowerCase());
  const skips = (key.skip ?? []).map((s) => ({ id: s.id, ok: !allValues.some((v) => v.includes(s.text.toLowerCase())) }));
  skips.filter((s) => !s.ok).forEach((s) => report.misses.push(`${s.id}: modeled, but must be skipped`));

  const matched = matches.filter((m) => m.match).length;
  const extra = proposal.models.filter((m) => ![...fieldMaps.values()].some((f) => f.match?.model.name === m.name)).map((m) => m.name);
  return {
    summary: {
      models: pct(matched, key.models.length),
      kinds: pct(kindsHit, matched),
      fields: pct(fieldsHit, fieldsTotal),
      types: pct(typesHit, fieldsHit),
      bindings: pct(bindHit, want.length),
      skips: pct(skips.filter((s) => s.ok).length, skips.length),
    },
    extraModels: extra,
    ...report,
  };
}

/** One line per measure, for the CLI and the screen. */
export function formatScore({ summary, misses, extraModels }) {
  const lines = Object.entries(summary).map(([k, v]) => `${k.padEnd(9)} ${String(v.pct).padStart(3)}%  (${v.hit}/${v.total})`);
  if (extraModels.length) lines.push(`extra models (not in the key, not scored): ${extraModels.join(', ')}`);
  if (misses.length) lines.push('misses:', ...misses.map((m) => `  - ${m}`));
  return lines.join('\n');
}
