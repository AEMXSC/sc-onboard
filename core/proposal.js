/*
 * The proposal: what one SC Onboard run found, and what a person approves before anything is
 * written. Every importer produces this shape; the skill, the runner, the Onboard screen,
 * apply and score all read it.
 *
 * {
 *   version: 1,
 *   app:   { url, name },                       name: the run's slug (lowercase, dashes)
 *   site:  { org, site, root },                 root: the records folder, e.g. "/ridgeline"
 *   sources: [{ kind: "dom"|"contentful"|"contentstack"|"sanity"|"json-api", label }],
 *   models: [{ name, title, kind: "collection"|"singleton", folder, schema, fieldSources: { field: source }, structure? }],
 *                                               structure: the component's tag tree and parts (page crawl), to find it on other pages
 *   records: [{ path, model, title, data }],    path: site-relative, no extension, under root/folder
 *   bindings: [{ route, selector, path, field, aue, sample }],
 *                                               field: a pointer into data ("title", "items/0/question");
 *                                               aue: text|richtext|media, or null (edited in the panel)
 *   decisions: [{ id, decision: "model"|"singleton"|"skip", model, reason, confidence, routes, selector, screenshot, follows?,
 *                 role?, verdict?, why? }],
 *                                               follows: a split list's item model goes with its parent model's decision
 *                                               role: the review's thing|layout|navigation|live; verdict and why: core/classify.js
 *   pages?: [{ route, path, keys, types, templates }]
 *                                               only after page assembly (core/pages.js): where each page record's
 *                                               sections are on the page, for the front door; never written by Apply
 * }
 *
 * No credentials ever go in a proposal: it is saved to Experience Workspace and shown to authors.
 */
import { leafKinds, valuesAt } from './schema-map.js';

export const NAME = /^[a-z0-9][a-z0-9-]*$/;
const PATH = /^(\/[a-z0-9][a-z0-9-]*)+$/;
const DECISIONS = ['model', 'singleton', 'skip'];
/** What a candidate is, as the review says (core/classify.js reads it): Stardust decide's content roles, and live data. */
export const ROLES = Object.freeze(['thing', 'layout', 'navigation', 'live']);
const AUE = ['text', 'richtext', 'media', null];
const SECRET = /(token|secret|password|authorization|api[-_]?key)/i;
// always a credential, whatever it holds
const SECRET_ALWAYS = /(secret|password|authorization|api[-_]?key|access[-_]?token|auth[-_]?token|refresh[-_]?token|bearer)/i;
// a value shaped like a key or token: long, no spaces (a word on a page is not)
const KEY_LIKE = /^[A-Za-z0-9._~+/=-]{20,}$/;

/** An empty proposal for an app. */
export function emptyProposal({ url, name, org, site, root }) {
  return {
    version: 1,
    app: { url, name },
    site: { org, site, root },
    sources: [],
    models: [],
    records: [],
    bindings: [],
    decisions: [],
  };
}

/** A slug from any text: "Blog Post!" → "blog-post". */
export function slugify(text, max = 60) {
  return String(text ?? '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, max).replace(/-+$/, '') || 'item';
}

/** Does a data object have a value at a pointer ("items/0/question")? */
function hasPointer(data, pointer) {
  let node = data;
  for (const part of String(pointer).split('/')) {
    if (node == null || typeof node !== 'object' || !(part in node)) return false;
    node = node[part];
  }
  return true;
}

/** The record paths a record's data references (reference fields, in list items too). */
function references(model, data) {
  return leafKinds(model.schema).filter(([, kind]) => kind === 'reference').flatMap(([leaf]) => valuesAt(data, leaf).map(([, v]) => v))
    .filter((v) => typeof v === 'string' && v);
}

/**
 * Keys anywhere in an object that look like credentials. In a model's schema and field sources (the
 * shape, no values) and in records' data (the page's content), a key merely named like "token" (a
 * code sample's highlighting, a design token) counts only when its value looks like a key; credential
 * names (password, secret, apiKey, access_token…) count everywhere, and so does any token elsewhere.
 */
function secretKeys(value, path = '') {
  if (!value || typeof value !== 'object') return [];
  const content = /^models\.\d+\.(schema|fieldSources)\.|^records\.\d+\.data\.|^pages\.\d+\.templates\./.test(path);
  return Object.entries(value).flatMap(([k, v]) => {
    const named = SECRET.test(k);
    const hit = SECRET_ALWAYS.test(k) || (named && (!content || (typeof v === 'string' && KEY_LIKE.test(v))));
    return [...(hit ? [`${path}${k}`] : []), ...secretKeys(v, `${path}${k}.`)];
  });
}

/** Every problem with a proposal, as readable strings (empty when it is valid). */
export function validateProposal(p) {
  const errors = [];
  const err = (msg) => errors.push(msg);
  if (p?.version !== 1) err('version must be 1');
  if (!NAME.test(p?.app?.name ?? '')) err('app.name must be lowercase letters, digits and dashes');
  if (!NAME.test(p?.site?.org ?? '') || !NAME.test(p?.site?.site ?? '')) err('site.org and site.site are required');
  if (!PATH.test(p?.site?.root ?? '')) err('site.root must be a folder path like /my-app');
  const root = p?.site?.root ?? '';

  const models = new Map();
  for (const m of p?.models ?? []) {
    if (!NAME.test(m.name ?? '')) err(`model "${m.name}": name must be lowercase letters, digits and dashes`);
    if (models.has(m.name)) err(`model "${m.name}" is listed twice`);
    if (!['collection', 'singleton'].includes(m.kind)) err(`model "${m.name}": kind must be collection or singleton`);
    if (m.schema?.type !== 'object' || !m.schema?.properties) err(`model "${m.name}": schema must be an object schema`);
    try { leafKinds(m.schema); } catch (e) { err(`model "${m.name}": ${e.message}`); }
    models.set(m.name, m);
  }

  const records = new Map();
  for (const r of p?.records ?? []) {
    if (!PATH.test(r.path ?? '') || !r.path.startsWith(`${root}/`)) err(`record "${r.path}": path must be under ${root}/`);
    if (records.has(r.path)) err(`record "${r.path}" is listed twice`);
    const m = models.get(r.model);
    if (!m) err(`record "${r.path}": unknown model "${r.model}"`);
    else {
      const unknown = Object.keys(r.data ?? {}).filter((k) => !(k in m.schema.properties));
      if (unknown.length) err(`record "${r.path}": fields not in model "${r.model}": ${unknown.join(', ')}`);
    }
    records.set(r.path, r);
  }
  for (const m of models.values()) {
    const count = [...records.values()].filter((r) => r.model === m.name).length;
    if (m.kind === 'singleton' && count > 1) err(`model "${m.name}" is a singleton but has ${count} records`);
  }

  for (const b of p?.bindings ?? []) {
    const r = records.get(b.path);
    if (!r) err(`binding on ${b.route} → "${b.path}": no such record`);
    else if (!hasPointer(r.data, b.field)) err(`binding on ${b.route} → ${b.path} "${b.field}": the record has no such field`);
    if (!AUE.includes(b.aue ?? null)) err(`binding on ${b.route} → ${b.path}: aue must be text, richtext, media or null`);
    if (typeof b.route !== 'string' || !b.route.startsWith('/')) err(`binding → ${b.path}: route must start with /`);
  }

  for (const d of p?.decisions ?? []) {
    if (!DECISIONS.includes(d.decision)) err(`decision "${d.id}": must be model, singleton or skip`);
    if (d.decision !== 'skip' && d.model && !models.has(d.model)) err(`decision "${d.id}": unknown model "${d.model}"`);
  }

  const secrets = secretKeys(p);
  if (secrets.length) err(`credentials must never be in a proposal: ${secrets.join(', ')}`);
  return errors;
}

/**
 * What Apply would write that references a record it doesn't write: [{ from, to }]. Not an error
 * by itself (the record may already be in Experience Workspace): Apply checks (core/apply.js
 * missingReferences), so a review or a run isn't refused for it.
 */
export function danglingReferences(p) {
  const a = approved(p);
  const models = new Map(a.models.map((m) => [m.name, m]));
  const written = new Set(a.records.map((r) => r.path));
  return a.records.flatMap((r) => (models.has(r.model) ? references(models.get(r.model), r.data) : [])
    .filter((to) => !written.has(to)).map((to) => ({ from: r.path, to })));
}

/** The proposal after a person flips a decision: a skipped candidate's model, records and bindings drop out. */
export function withDecision(p, id, decision) {
  if (!DECISIONS.includes(decision)) throw new Error(`decision must be ${DECISIONS.join(', ')}`);
  const decisions = p.decisions.map((d) => (d.id === id ? { ...d, decision } : d));
  return { ...p, decisions };
}

/** A decision as it applies: one that follows a parent model is kept or set aside with it. */
export function decisionOf(p, d) {
  const parent = d.follows && p.decisions.find((x) => x.model === d.follows);
  if (!parent) return d.decision;
  return parent.decision === 'skip' ? 'skip' : 'model';
}

/** What apply writes: the proposal without skipped candidates' models, records and bindings. */
export function approved(p) {
  const skipped = new Set(p.decisions.filter((d) => decisionOf(p, d) === 'skip' && d.model).map((d) => d.model));
  const models = p.models
    .filter((m) => !skipped.has(m.name))
    .map((m) => {
      // the person's call wins: "singleton" is one record, "model" a collection
      const d = p.decisions.find((x) => x.model === m.name);
      if (d?.decision === 'singleton') return { ...m, kind: 'singleton' };
      if (d?.decision === 'model') return { ...m, kind: 'collection' };
      return m;
    });
  const records = p.records.filter((r) => !skipped.has(r.model));
  const paths = new Set(records.map((r) => r.path));
  return { ...p, models, records, bindings: p.bindings.filter((b) => paths.has(b.path)) };
}
