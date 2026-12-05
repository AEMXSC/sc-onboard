/*
 * Contentful importer: content types and entries (Content Delivery API) → a proposal's models
 * and records. Deterministic: Contentful's own types say what each field is.
 *
 *   Symbol → text (enum with an "in" validation, url with an http regexp)   Text → long-text
 *   RichText → rich-text (as HTML)   Number/Integer → number   Boolean → boolean   Date → date
 *   Link:Asset → image   Link:Entry → reference (a record path)   Array<Symbol> → list of text
 *   Array<Link:Entry> of a type used only there → a list inlined in the parent (FAQ items)
 *   Array<Link:Entry> otherwise → list of references   Object, Location → left for review
 *
 * A "slug" field becomes the record's name. The token is used for reading only and is never
 * stored: proposals are saved to Experience Workspace and shown to authors.
 */
import { emptyProposal, slugify } from '../core/proposal.js';
import { objectSchema } from '../core/schema-map.js';
import { plural } from './infer.js';
import { richTextToHtml } from './rich-text.js';

export const CDA = 'https://cdn.contentful.com';
const kebab = (id) => slugify(String(id).replace(/([a-z0-9])([A-Z])/g, '$1-$2'));

/** Reads every content type and entry. `fetchFn` is fetch; the token goes in a header only. */
export async function readSpace({ baseUrl = CDA, space, environment = 'master', token, fetchFn = fetch }) {
  if (!space || !token) throw new Error('Contentful needs a space id and a delivery token');
  const base = `${baseUrl.replace(/\/+$/, '')}/spaces/${encodeURIComponent(space)}/environments/${encodeURIComponent(environment)}`;
  const get = async (path) => {
    const res = await fetchFn(`${base}${path}`, { headers: { Authorization: `Bearer ${token}` } });
    if (res.status === 401) throw new Error('Contentful refused the token (401). Check it is a Content Delivery API token for this space.');
    if (!res.ok) throw new Error(`Contentful ${path} returned HTTP ${res.status}`);
    return res.json();
  };
  const types = (await get('/content_types?limit=1000')).items;
  const entries = []; const assets = new Map(); const linked = new Map();
  for (let skip = 0; ; skip += 1000) {
    const page = await get(`/entries?limit=1000&skip=${skip}&include=0`);
    entries.push(...page.items);
    if (skip + page.items.length >= (page.total ?? page.items.length)) break;
  }
  for (let skip = 0; ; skip += 1000) {
    const page = await get(`/assets?limit=1000&skip=${skip}`).catch(() => null);
    if (!page) break;
    page.items.forEach((a) => assets.set(a.sys.id, a));
    if (skip + page.items.length >= (page.total ?? page.items.length)) break;
  }
  entries.forEach((e) => linked.set(e.sys.id, e));
  return { types, entries, assets, linked, label: `Contentful space ${space} (${environment})` };
}

const typeOfEntry = (e) => e.sys.contentType.sys.id;
const linkTypes = (f) => (f.items?.validations ?? f.validations ?? []).flatMap((v) => v.linkContentType ?? []);

/** Content types referenced from exactly one parent field and nowhere else: inline them. */
function ownedTypes(types) {
  const refs = new Map();
  for (const t of types) {
    for (const f of t.fields) {
      for (const target of linkTypes(f)) {
        if (!refs.has(target)) refs.set(target, []);
        refs.get(target).push({ parent: t.sys.id, field: f.id, array: f.type === 'Array' });
      }
    }
  }
  return new Map([...refs].filter(([, from]) => from.length === 1 && from[0].array).map(([target, [from]]) => [target, from]));
}

function fieldSpec(f, owned, typesById) {
  const title = f.name;
  const v = f.validations ?? [];
  const inValues = v.find((x) => x.in)?.in;
  if (f.type === 'Symbol') {
    if (inValues) return { kind: 'enum', values: inValues, title };
    if (v.some((x) => /^\^?https?/.test(x.regexp?.pattern ?? ''))) return { kind: 'url', title };
    return { kind: 'text', title };
  }
  if (f.type === 'Text') return { kind: 'long-text', title };
  if (f.type === 'RichText') return { kind: 'rich-text', title };
  if (f.type === 'Number' || f.type === 'Integer') return { kind: 'number', title };
  if (f.type === 'Boolean') return { kind: 'boolean', title };
  if (f.type === 'Date') return { kind: 'date', title };
  if (f.type === 'Link' && f.linkType === 'Asset') return { kind: 'image', title };
  if (f.type === 'Link' && f.linkType === 'Entry') return { kind: 'reference', schemas: linkTypes(f).map(kebab), title };
  if (f.type === 'Array' && f.items?.type === 'Symbol') return { kind: 'list', fields: { value: { kind: 'text' } }, title, scalar: true };
  if (f.type === 'Array' && f.items?.linkType === 'Entry') {
    const targets = linkTypes(f);
    if (targets.length === 1 && owned.get(targets[0])?.field === f.id) {
      const child = typesById.get(targets[0]);
      return { kind: 'list', title, inline: targets[0], fields: Object.fromEntries(child.fields.filter((cf) => cf.id !== 'slug').map((cf) => [cf.id, fieldSpec(cf, owned, typesById)])) };
    }
    return { kind: 'list', title, fields: { ref: { kind: 'reference', schemas: targets.map(kebab) } } };
  }
  if (f.type === 'Array' && f.items?.linkType === 'Asset') return { kind: 'list', title, fields: { image: { kind: 'image' } } };
  return null; // Object, Location: left for review
}

/** Contentful space → proposal (models, records, decisions; no bindings: the crawl adds those). */
export function importContentful(space, { org, site, root, name, url }) {
  const proposal = emptyProposal({ url, name, org, site, root });
  proposal.sources.push({ kind: 'contentful', label: space.label });
  const typesById = new Map(space.types.map((t) => [t.sys.id, t]));
  const owned = ownedTypes(space.types);
  const pathOf = new Map();
  const specs = new Map();

  // records' paths first, so references can point at them
  for (const t of space.types.filter((x) => !owned.has(x.sys.id))) {
    const model = kebab(t.sys.id);
    const entries = space.entries.filter((e) => typeOfEntry(e) === t.sys.id);
    const taken = new Set();
    for (const e of entries) {
      const base = slugify(e.fields.slug ?? (entries.length === 1 ? 'default' : e.fields[t.displayField]) ?? e.sys.id);
      let slug = base;
      for (let i = 2; taken.has(slug); i += 1) slug = `${base}-${i}`;
      taken.add(slug);
      pathOf.set(e.sys.id, `${root}/${plural(model)}/${slug}`);
    }
  }

  const asset = (link) => {
    const u = space.assets.get(link?.sys?.id)?.fields?.file?.url;
    return u ? (u.startsWith('//') ? `https:${u}` : u) : undefined;
  };
  const value = (spec, raw) => {
    if (raw == null) return undefined;
    if (spec.kind === 'rich-text') return richTextToHtml(raw);
    if (spec.kind === 'image') return asset(raw);
    if (spec.kind === 'reference') return pathOf.get(raw.sys?.id);
    if (spec.kind === 'list' && spec.scalar) return raw.map((v) => ({ value: v }));
    if (spec.kind === 'list' && spec.inline) return raw.map((l) => space.linked.get(l.sys.id)).filter(Boolean).map((child) => dataOf(child.fields, spec.fields));
    if (spec.kind === 'list' && spec.fields.ref) return raw.map((l) => ({ ref: pathOf.get(l.sys.id) })).filter((x) => x.ref);
    if (spec.kind === 'list' && spec.fields.image) return raw.map((l) => ({ image: asset(l) })).filter((x) => x.image);
    return raw;
  };
  const dataOf = (fields, fieldSpecs) => Object.fromEntries(Object.entries(fieldSpecs)
    .map(([id, spec]) => [id, value(spec, fields[id])]).filter(([, v]) => v !== undefined));

  for (const t of space.types) {
    if (owned.has(t.sys.id)) {
      const parent = owned.get(t.sys.id);
      proposal.decisions.push({ id: kebab(t.sys.id), decision: 'skip', model: null, confidence: 0.9, routes: [], reason: `Contentful type "${t.name}" is only used in ${parent.parent}.${parent.field}: inlined there as a list.` });
      continue;
    }
    const model = kebab(t.sys.id);
    const fieldSpecs = {}; const unsupported = [];
    for (const f of t.fields.filter((x) => x.id !== 'slug' && !x.disabled && !x.omitted)) {
      const spec = fieldSpec(f, owned, typesById);
      if (spec) fieldSpecs[f.id] = { ...spec, required: Boolean(f.required) && !['list'].includes(spec.kind) };
      else unsupported.push(`${f.id} (${f.type})`);
    }
    specs.set(t.sys.id, fieldSpecs);
    const entries = space.entries.filter((e) => typeOfEntry(e) === t.sys.id);
    const kind = entries.length === 1 ? 'singleton' : 'collection';
    proposal.models.push({ name: model, title: t.name, kind, folder: plural(model), schema: objectSchema(fieldSpecs, t.description ? { description: t.description } : {}), fieldSources: Object.fromEntries(Object.keys(fieldSpecs).map((f) => [f, 'contentful'])) });
    for (const e of entries) {
      proposal.records.push({ path: pathOf.get(e.sys.id), model, title: String(e.fields[t.displayField] ?? e.sys.id).slice(0, 120), data: dataOf(e.fields, fieldSpecs) });
    }
    proposal.decisions.push({
      id: model, decision: kind === 'singleton' ? 'singleton' : 'model', model, confidence: 0.9, routes: [],
      reason: `Contentful content type "${t.name}", ${entries.length} ${entries.length === 1 ? 'entry' : 'entries'}${unsupported.length ? `. Not imported, review: ${unsupported.join(', ')}` : ''}.`,
    });
  }
  return proposal;
}
