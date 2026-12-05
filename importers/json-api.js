/*
 * Any JSON API the app already has → models and records, by looking at the data itself.
 * Objects are grouped by their type marker when the API has one (Sanity `_type`, GraphQL
 * `__typename`, Contentful `sys.contentType`, Contentstack `content_type_uid`), else by the
 * array they sit in (two or more look-alike objects). Field kinds come from the values.
 *
 * Used two ways:
 *   - the JSON the app fetches in the browser, as the crawl saw it (no credentials at all)
 *   - Sanity: every document of a public dataset (importSanity), no token needed
 */
import { emptyProposal, slugify } from '../core/proposal.js';
import { objectSchema } from '../core/schema-map.js';
import { kebab, plural } from './infer.js';

const IMAGE = /\.(jpe?g|png|gif|webp|avif|svg)(\?|$)|images\.ctfassets|cdn\.sanity\.io\/images|\/images?\//i;
const HTML = /<(p|h[1-6]|ul|ol|strong|em|a)\b[^>]*>/i;
const DATE = /^\d{4}-\d{2}-\d{2}(T[\d:.]+(Z|[+-]\d{2}:?\d{2})?)?$/;
const SKIP_KEY = /^(_id|_rev|_createdAt|_updatedAt|_key|__typename|id|uid|sys|metadata|ACL|_version|publish_details|created_at|updated_at|created_by|updated_by|locale|_in_progress|tags)$/;

const typeOf = (o) => o?._type ?? o?.__typename ?? o?.sys?.contentType?.sys?.id ?? o?.content_type_uid ?? null;
const isAsset = (o) => o?.sys?.type === 'Asset' || o?.sys?.type === 'Link' || o?._type === 'reference' || o?._type === 'image' || o?._type === 'block' || o?._type === 'span' || o?._type === 'slug';
const fieldsOf = (o) => (o?.sys?.contentType && o.fields ? o.fields : o);

/** Every typed object anywhere in a JSON value, and untyped arrays of look-alike objects. */
export function collect(json, from = 'api') {
  const groups = new Map();
  const add = (name, obj) => {
    if (!groups.has(name)) groups.set(name, []);
    if (!groups.get(name).includes(obj)) groups.get(name).push(obj);
  };
  const walk = (v, key) => {
    if (Array.isArray(v)) {
      const objs = v.filter((x) => x && typeof x === 'object' && !Array.isArray(x));
      const untyped = objs.filter((o) => !typeOf(o) && !isAsset(o));
      if (untyped.length >= 2 && key) {
        const keys = (o) => Object.keys(o).sort().join();
        const common = untyped.filter((o) => keys(o) === keys(untyped[0])).length / untyped.length;
        if (common >= 0.6) untyped.forEach((o) => add(kebab(key.replace(/s$/, '')) || slugify(from), o));
      }
      v.forEach((x) => walk(x, key));
    } else if (v && typeof v === 'object') {
      const t = typeOf(v);
      if (t && !isAsset(v)) add(kebab(t), fieldsOf(v));
      Object.entries(v).forEach(([k, x]) => walk(x, k));
    }
  };
  walk(json, null);
  return groups;
}

/** A field's kind from its values. */
function kindOf(key, values) {
  const vs = values.filter((v) => v != null && v !== '');
  if (!vs.length) return null;
  if (vs.every((v) => typeof v === 'number')) return 'number';
  if (vs.every((v) => typeof v === 'boolean')) return 'boolean';
  if (!vs.every((v) => typeof v === 'string')) return null; // objects and lists of objects: left for review
  if (vs.every((v) => /^(https?:)?\/\//.test(v))) return IMAGE.test(vs[0]) || /image|img|photo|avatar|logo|thumbnail|picture/i.test(key) ? 'image' : 'url';
  if (vs.every((v) => DATE.test(v))) return 'date';
  if (vs.some((v) => HTML.test(v))) return 'rich-text';
  if (vs.some((v) => v.length > 100)) return 'long-text';
  return 'text';
}

const valueFor = (kind, v) => {
  if (v == null) return undefined;
  if (kind === 'date') return String(v).slice(0, 10);
  if ((kind === 'image' || kind === 'url') && String(v).startsWith('//')) return `https:${v}`;
  return v;
};

/** Groups of objects → a proposal's models and records (no bindings: merge with the crawl for those). */
export function importObjects(groups, { org, site, root, name, url }, source) {
  const proposal = emptyProposal({ url, name, org, site, root });
  proposal.sources.push(source);
  for (const [model, objects] of groups) {
    if (!model) continue;
    const keys = [...new Set(objects.flatMap((o) => Object.keys(o)))].filter((k) => !SKIP_KEY.test(k) && !k.startsWith('_'));
    const fields = {};
    for (const k of keys) {
      const kind = kindOf(k, objects.map((o) => o[k]));
      if (kind) fields[k] = { kind, title: k.replace(/([A-Z])/g, ' $1').replace(/^./, (c) => c.toUpperCase()) };
    }
    if (!Object.keys(fields).length) continue;
    const kind = objects.length === 1 ? 'singleton' : 'collection';
    proposal.models.push({ name: model, title: model.replace(/-/g, ' ').replace(/^./, (c) => c.toUpperCase()), kind, folder: plural(model), schema: objectSchema(fields), fieldSources: Object.fromEntries(Object.keys(fields).map((f) => [f, source.kind])) });
    const taken = new Set();
    objects.forEach((o, i) => {
      const titleKey = ['title', 'name', 'headline', 'heading', 'label'].find((k) => typeof o[k] === 'string') ?? Object.keys(fields).find((k) => fields[k].kind === 'text');
      let slug = slugify(o.slug?.current ?? o.slug ?? (kind === 'singleton' ? 'default' : o[titleKey]) ?? `${model}-${i + 1}`);
      for (let n = 2; taken.has(slug); n += 1) slug = `${slugify(o[titleKey] ?? model)}-${n}`;
      taken.add(slug);
      const data = Object.fromEntries(Object.entries(fields).map(([k, f]) => [k, valueFor(f.kind, o[k])]).filter(([, v]) => v !== undefined));
      proposal.records.push({ path: `${root}/${plural(model)}/${slug}`, model, title: String(o[titleKey] ?? slug).slice(0, 120), data });
    });
    proposal.decisions.push({ id: model, decision: kind === 'singleton' ? 'singleton' : 'model', model, confidence: 0.8, routes: [], reason: `${objects.length} ${objects.length === 1 ? 'object' : 'objects'} of type "${model}" in ${source.label}.` });
  }
  return proposal;
}

/** The JSON the app fetched in the browser (from the crawl): CMS and content APIs only, not live data. */
export function importEndpoints(capture, site, { cmsOnly = true } = {}) {
  const groups = new Map();
  const used = [];
  for (const e of capture.endpoints ?? []) {
    if (cmsOnly && !e.cms) continue;
    let json;
    try { json = JSON.parse(e.sample); } catch { continue; } // the crawl keeps 20 KB; a cut-off sample is skipped
    const found = collect(json, new URL(e.url).pathname.split('/').filter(Boolean).at(-1));
    if (!found.size) continue;
    used.push(new URL(e.url).pathname);
    found.forEach((objs, k) => { groups.set(k, [...new Set([...(groups.get(k) ?? []), ...objs])]); });
  }
  return importObjects(groups, site, { kind: 'json-api', label: `JSON the app fetches (${used.join(', ') || 'none'})` });
}

/** Sanity: every document of a dataset. Public datasets need no token; a token is used in memory only. */
export async function importSanity({ projectId, dataset = 'production', token, fetchFn = fetch }, site) {
  if (!/^[a-z0-9]+$/.test(projectId ?? '')) throw new Error('Sanity needs its project id');
  const query = encodeURIComponent('*[!(_id in path("drafts.**")) && !(_type match "sanity.*") && !(_type match "system.*")][0...2000]');
  const res = await fetchFn(`https://${projectId}.apicdn.sanity.io/v2024-01-01/data/query/${encodeURIComponent(dataset)}?query=${query}`, token ? { headers: { Authorization: `Bearer ${token}` } } : {});
  if (res.status === 401 || res.status === 403) throw new Error('Sanity refused the request: the dataset is private, so it needs a read token');
  if (!res.ok) throw new Error(`Sanity returned HTTP ${res.status}`);
  const { result } = await res.json();
  const groups = new Map();
  for (const doc of result ?? []) {
    const t = kebab(doc._type);
    if (!groups.has(t)) groups.set(t, []);
    groups.get(t).push(doc);
  }
  return importObjects(groups, site, { kind: 'sanity', label: `Sanity project ${projectId} (${dataset})` });
}
