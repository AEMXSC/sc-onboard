/*
 * Classification: what each candidate is, as Stardust's decide skill decides it (adobe/skills#925, its
 * reference/profiles/structured.md): one verdict, by rules in a fixed order, with the reason, the evidence it
 * measured and a confidence. Pure and isomorphic; runs after the review, before page assembly, which follows it.
 *
 *   structured  its own model, its records in its folder: things (3 or more, or shown on several pages, or
 *               referenced), of one shape
 *   shared      a section shown on several pages (decide's "fragment"): its own model, one record the pages share
 *   page        page content: a section of its page (page assembly embeds it; cards become one section, a list)
 *   dynamic     another system supplies it at runtime: left in the app
 *   excluded    not authored content (navigation, chrome, legal, a demo's output): left in the app
 *
 * The first rule that fails decides (decide's order):
 *   1 authored    the review's or the import's skip: dynamic (live data) or excluded
 *   2 reused      referenced by another record → structured; a record shown on 2 pages or more → structured (a
 *                 thing) or shared
 *   3 collection  3 records or more, or a thing with 2 or more → on; fewer → page
 *   4 thing       a thing → on; layout, navigation or unsure → page (decide: unsure is never structured)
 *   5 shape       a layout collection fills at least ALIGNED of its fields → on, else page; a thing stays
 *                 structured and is flagged instead (its content is real, its fields need a look)
 * Where this differs from decide: references (rule 2) keep records records, and 2 things are a collection (rule
 * 3): the crawl sees a few of a site's authors or logos, not all of them. Records only page content references,
 * through a list of them (a split list), that would be page content themselves, are part of those sections:
 * verdict page, why.foldInto, and page assembly folds them in.
 *
 * role: the review's ("thing", "layout", "navigation", "live"), else consolidate's isEntity (named for an entity,
 * or its records have their own pages) as "thing", else "unsure". Confidence from distinct signals that agree
 * (the review's role, isEntity, counts that leave no doubt): 3 high, 2 medium, else low.
 */
import { isEntity } from './consolidate.js';
import { fillRate } from './merge-models.js';
import { ROLES, decisionOf } from './proposal.js';
import { referencesTo } from './schema-map.js';

export const VERDICTS = Object.freeze(['structured', 'shared', 'page', 'dynamic', 'excluded']);
const ALIGNED = 0.4;
const LIVE = /\b(live data|real-?time|another system|store system|changes between two reads|personali[sz]ed|stock levels?|price feed)\b/i;

/**
 * What the rules read, from kept models only: each record's pages, which models reference which (refs: model →
 * Set of models), and who references each record (by: record path → [referencing record paths]).
 */
function context(p) {
  const pages = new Map();
  for (const b of p.bindings) pages.set(b.path, (pages.get(b.path) ?? new Set()).add(b.route));
  const kept = new Set(p.decisions.filter((d) => d.model && decisionOf(p, d) !== 'skip').map((d) => d.model));
  const modelOf = new Map(p.records.map((r) => [r.path, r.model]));
  const refs = new Map();
  const by = new Map();
  const link = (to, from) => refs.set(to, (refs.get(to) ?? new Set()).add(from));
  for (const m of p.models.filter((x) => kept.has(x.name))) {
    for (const s of JSON.stringify(m.schema).match(/"schemas":\[[^\]]*\]/g) ?? []) {
      for (const name of JSON.parse(`{${s}}`).schemas) if (name !== m.name) link(name, m.name);
    }
  }
  for (const r of p.records.filter((x) => kept.has(x.model))) {
    for (const v of JSON.stringify(r.data).match(/"\/[^"]+"/g) ?? []) {
      const path = v.slice(1, -1);
      const to = modelOf.get(path);
      if (!to || to === r.model) continue;
      link(to, r.model);
      by.set(path, [...(by.get(path) ?? []), r.path]);
    }
  }
  return { pages, refs, by };
}

/**
 * Whether a model's records can fold into the sections that reference them: only `parents` reference the model,
 * each through a list whose items hold only that reference; each record is referenced exactly once, by a record
 * of a parent, and shown only on that record's pages.
 */
function foldable(p, m, parents, ctx) {
  const shapes = [...parents].map((name) => referencesTo(p.models.find((x) => x.name === name)?.schema ?? {}, m.name));
  if (shapes.some((s) => s.other || !s.lists.length)) return false;
  return p.records.filter((r) => r.model === m.name).every((r) => {
    const from = ctx.by.get(r.path) ?? [];
    if (from.length !== 1) return false;
    const parent = p.records.find((x) => x.path === from[0]);
    const theirs = ctx.pages.get(parent?.path) ?? new Set();
    return parents.has(parent?.model) && [...(ctx.pages.get(r.path) ?? [])].every((route) => theirs.has(route));
  });
}

/** The evidence for one model. */
function measure(p, m, d, ctx) {
  const records = p.records.filter((r) => r.model === m.name);
  const shown = records.map((r) => ctx.pages.get(r.path) ?? new Set());
  const variant = Object.keys(m.schema.properties ?? {}).filter((f) => /^variant\d*$/.test(f) && m.schema.properties[f].enum);
  const entity = isEntity(p, m);
  const role = ROLES.includes(d?.role) ? d.role : entity ? 'thing' : 'unsure';
  return {
    records: records.length,
    pages: new Set(shown.flatMap((s) => [...s])).size,
    sharedRecords: shown.filter((s) => s.size > 1).length,
    fill: Math.round(fillRate(m.schema, records, variant) * 100) / 100,
    role,
    roleFrom: ROLES.includes(d?.role) ? 'review' : entity ? 'name or detail pages' : 'none',
    entity,
    referencedBy: ctx.refs.has(m.name) ? [...ctx.refs.get(m.name)].sort() : null,
  };
}

const confidence = (e) => {
  const signals = [e.roleFrom === 'review', e.entity === (e.role === 'thing'), e.records >= 3 || e.records === 1].filter(Boolean).length;
  return signals >= 3 ? 'high' : signals === 2 ? 'medium' : 'low';
};

/** One model's verdict: { verdict, rule, reason, flags }. */
function verdictOf(e, skipped, reason) {
  const thing = e.role === 'thing';
  const pct = (x) => `${Math.round(x * 100)}%`;
  if (skipped) {
    return e.role === 'live' || LIVE.test(reason ?? '')
      ? { verdict: 'dynamic', rule: 'authored', reason: 'Another system supplies it: left in the app.' }
      : { verdict: 'excluded', rule: 'authored', reason: 'Not authored content: left in the app.' };
  }
  if (e.referencedBy) return { verdict: 'structured', rule: 'reused', reason: `Referenced by ${e.referencedBy.join(', ')}: records of its own.` };
  if (e.sharedRecords) {
    const which = e.sharedRecords === e.records ? (e.records === 1 ? 'Its record is' : 'Each record is') : `${e.sharedRecords} of its ${e.records} records are`;
    return thing
      ? { verdict: 'structured', rule: 'reused', reason: `${which} shown on several pages.` }
      : { verdict: 'shared', rule: 'reused', reason: `The same ${e.records === 1 ? 'section is' : 'sections are'} shown on several pages: one record each page shares.` };
  }
  if (e.records < 3 && !(thing && e.records >= 2)) {
    const where = e.records === 1 ? 'One section on one page' : e.pages > 1 ? `${e.records} sections, each on its own page` : `${e.records} items on one page`;
    return { verdict: 'page', rule: 'collection', reason: `${where}: content of ${e.pages > 1 ? 'those pages' : 'that page'}, not a collection.` };
  }
  if (!thing) return { verdict: 'page', rule: 'thing', reason: `${e.role === 'unsure' ? 'Not clearly a thing people find or reuse' : `A ${e.role} block`}: a section of its page.` };
  const flags = e.fill < ALIGNED ? [`sparse: ${pct(e.fill)} of its fields filled; check its fields`] : [];
  return { verdict: 'structured', rule: 'shape', reason: `${e.records} ${e.records === 1 ? 'thing' : 'things'} of one kind: a collection.`, flags };
}

/**
 * Every candidate's verdict, on its decision ({ verdict, why: { rule, reason, confidence, evidence, flags? } }),
 * and a summary: { counts: { structured, shared, page, dynamic, excluded }, models: [{ name, verdict, … }] }.
 * The proposal is copied, not changed. A split list's items and referenced records stay structured, unless only
 * page content references them and they would be page content themselves: then they're part of those sections
 * (why.foldInto: the referencing models; page assembly folds them in).
 */
export function classify(proposal) {
  const p = structuredClone(proposal);
  const ctx = context(p);
  const seen = [];
  for (const d of p.decisions.filter((x) => x.model)) {
    const m = p.models.find((x) => x.name === d.model);
    if (!m || m.name === 'page') continue;
    const e = measure(p, m, d, ctx);
    const skipped = decisionOf(p, d) === 'skip';
    const v = d.follows && !skipped
      ? { verdict: 'structured', rule: 'reused', reason: `The items of ${d.follows}'s list: records of their own.` }
      : verdictOf(e, skipped, d.reason);
    d.verdict = v.verdict;
    d.why = { rule: v.rule, reason: v.reason, confidence: confidence(e), evidence: e, ...(v.flags?.length ? { flags: v.flags } : {}) };
    seen.push({ d, m, e, skipped });
  }
  // referenced only by page content, and page content by its own rules: part of those sections (chains too)
  const verdictOfModel = (name) => p.decisions.find((x) => x.model === name)?.verdict;
  for (let changed = true; changed;) {
    changed = false;
    for (const { d, m, e, skipped } of seen) {
      const parents = new Set(e.referencedBy ?? (d.follows ? [d.follows] : []));
      if (skipped || d.verdict !== 'structured' || d.why.rule !== 'reused' || !parents.size) continue;
      if (![...parents].every((x) => verdictOfModel(x) === 'page') || verdictOf({ ...e, referencedBy: null, sharedRecords: 0 }, false).verdict !== 'page' || !foldable(p, m, parents, ctx)) continue;
      d.verdict = 'page';
      d.why = { ...d.why, rule: 'reused', reason: `Part of ${[...parents].join(', ')}'s section${parents.size > 1 ? 's' : ''}: folded into ${parents.size > 1 ? 'them' : 'it'}.`, foldInto: [...parents].sort() };
      changed = true;
    }
  }
  const models = seen.map(({ d, m, e }) => ({
    name: m.name, verdict: d.verdict, reason: d.why.reason, confidence: d.why.confidence, records: e.records, pages: e.pages, flags: d.why.flags ?? [],
  }));
  const counts = Object.fromEntries(VERDICTS.map((k) => [k, models.filter((x) => x.verdict === k).length]));
  return { proposal: p, summary: { counts, models } };
}

/** The run log's line: "Classified 76 candidates: 8 structured, 1 shared, 3 page content, 2 dynamic, 62 left out". */
export function summaryLine({ counts }) {
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  return `Classified ${total} candidates: ${counts.structured} structured, ${counts.shared} shared, ${counts.page} page content, ${counts.dynamic} dynamic, ${counts.excluded} left out`;
}
