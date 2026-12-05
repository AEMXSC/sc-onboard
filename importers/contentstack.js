/*
 * Contentstack importer: content types and entries (Content Delivery API) → models and records.
 * Deterministic: Contentstack's own field types say what each field is.
 *
 *   text → text (long-text when multiline, rich-text when it's the HTML RTE)   json RTE → rich-text
 *   number → number   boolean → boolean   isodate → date   file → image
 *   link → a url (the link's title is shown text: a second "<field>Label" field)
 *   reference → reference (a record path)   select → enum   group (multiple) → list
 * The API key and delivery token are used in memory only and never stored.
 */
import { emptyProposal, slugify } from '../core/proposal.js';
import { objectSchema } from '../core/schema-map.js';
import { kebab, plural } from './infer.js';

export const CDN = 'https://cdn.contentstack.io';

export async function readStack({ baseUrl = CDN, apiKey, token, environment, fetchFn = fetch }) {
  if (!apiKey || !token || !environment) throw new Error('Contentstack needs the stack API key, a delivery token and the environment');
  const headers = { api_key: apiKey, access_token: token };
  const get = async (path) => {
    const res = await fetchFn(`${baseUrl.replace(/\/+$/, '')}/v3${path}`, { headers });
    if (res.status === 401 || res.status === 412) throw new Error('Contentstack refused the API key or delivery token');
    if (!res.ok) throw new Error(`Contentstack ${path} returned HTTP ${res.status}`);
    return res.json();
  };
  const types = (await get('/content_types?include_global_field_schema=true')).content_types ?? [];
  const entries = {};
  for (const t of types) {
    entries[t.uid] = [];
    for (let skip = 0; ; skip += 100) {
      const page = await get(`/content_types/${t.uid}/entries?environment=${encodeURIComponent(environment)}&include_count=true&limit=100&skip=${skip}`);
      entries[t.uid].push(...(page.entries ?? []));
      if (entries[t.uid].length >= (page.count ?? 0) || !page.entries?.length) break;
    }
  }
  return { types, entries, label: `Contentstack stack (${environment})` };
}

/** One Contentstack field → field specs (a link gives two: its URL and its label). */
function specsFor(f) {
  const title = f.display_name ?? f.uid;
  const multiple = Boolean(f.multiple);
  switch (f.data_type) {
    case 'text': {
      if (f.enum?.choices?.length) return [[f.uid, { kind: 'enum', values: f.enum.choices.map((c) => String(c.value ?? c.key)), title }]];
      if (f.field_metadata?.allow_rich_text) return [[f.uid, { kind: 'rich-text', title }]];
      return [[f.uid, { kind: f.field_metadata?.multiline ? 'long-text' : 'text', title }]];
    }
    case 'json': return f.field_metadata?.allow_json_rte ? [[f.uid, { kind: 'rich-text', title }]] : [];
    case 'number': return [[f.uid, { kind: 'number', title }]];
    case 'boolean': return [[f.uid, { kind: 'boolean', title }]];
    case 'isodate': return [[f.uid, { kind: 'date', title }]];
    case 'file': return multiple ? [[f.uid, { kind: 'list', title, fields: { image: { kind: 'image' } } }]] : [[f.uid, { kind: 'image', title }]];
    case 'link': return [[f.uid, { kind: 'url', title }], [`${f.uid}Label`, { kind: 'text', title: `${title} label` }]];
    case 'reference': {
      const to = [f.reference_to].flat().filter(Boolean).map(kebab);
      return multiple ? [[f.uid, { kind: 'list', title, fields: { ref: { kind: 'reference', schemas: to } } }]] : [[f.uid, { kind: 'reference', schemas: to, title }]];
    }
    case 'group': {
      const sub = Object.fromEntries((f.schema ?? []).flatMap(specsFor).filter(([, s]) => s.kind !== 'list'));
      return multiple ? [[f.uid, { kind: 'list', title, fields: sub }]] : Object.entries(sub).map(([k, s]) => [`${f.uid}_${k}`, s]);
    }
    default: return [];
  }
}

/** Plain text of a JSON RTE document, as HTML paragraphs. */
function jsonRteHtml(node) {
  if (!node || typeof node !== 'object') return '';
  if (typeof node.text === 'string') return node.text.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  const inner = (node.children ?? []).map(jsonRteHtml).join('');
  return { p: `<p>${inner}</p>`, h2: `<h2>${inner}</h2>`, h3: `<h3>${inner}</h3>`, li: `<li>${inner}</li>`, ul: `<ul>${inner}</ul>`, ol: `<ol>${inner}</ol>` }[node.type] ?? inner;
}

export function importContentstack(stack, { org, site, root, name, url }) {
  const proposal = emptyProposal({ url, name, org, site, root });
  proposal.sources.push({ kind: 'contentstack', label: stack.label });
  const pathOf = new Map();
  for (const t of stack.types) {
    const model = kebab(t.uid);
    const taken = new Set();
    for (const e of stack.entries[t.uid] ?? []) {
      let slug = slugify(e.url?.split('/').filter(Boolean).at(-1) ?? e.title ?? e.uid);
      for (let n = 2; taken.has(slug); n += 1) slug = `${slugify(e.title ?? e.uid)}-${n}`;
      taken.add(slug);
      pathOf.set(e.uid, `${root}/${plural(model)}/${slug}`);
    }
  }
  const value = (spec, f, entry) => {
    const raw = entry[f.uid];
    if (raw == null) return undefined;
    if (f.data_type === 'file') return spec.kind === 'list' ? [raw].flat().map((x) => ({ image: x.url })) : raw.url;
    if (f.data_type === 'link') return raw.href;
    if (f.data_type === 'json') return jsonRteHtml(raw);
    if (f.data_type === 'reference') {
      const refs = [raw].flat().map((r) => pathOf.get(r.uid)).filter(Boolean);
      return spec.kind === 'list' ? refs.map((ref) => ({ ref })) : refs[0];
    }
    if (f.data_type === 'isodate') return String(raw).slice(0, 10);
    return raw;
  };
  for (const t of stack.types) {
    const model = kebab(t.uid);
    const fields = {};
    const readers = [];
    for (const f of (t.schema ?? []).filter((x) => x.uid !== 'url')) {
      for (const [k, spec] of specsFor(f)) {
        fields[k] = spec;
        if (k === `${f.uid}Label`) readers.push([k, (e) => e[f.uid]?.title]);
        else if (f.data_type === 'group' && !f.multiple) readers.push([k, (e) => e[f.uid]?.[k.slice(f.uid.length + 1)]]);
        else if (f.data_type === 'group') readers.push([k, (e) => (e[f.uid] ?? []).map((g) => Object.fromEntries(Object.keys(spec.fields).map((sk) => [sk, g[sk]])))]);
        else readers.push([k, (e) => value(spec, f, e)]);
      }
    }
    const entries = stack.entries[t.uid] ?? [];
    const kind = t.options?.singleton || entries.length === 1 ? 'singleton' : 'collection';
    proposal.models.push({ name: model, title: t.title ?? model, kind, folder: plural(model), schema: objectSchema(fields, t.description ? { description: t.description } : {}), fieldSources: Object.fromEntries(Object.keys(fields).map((f) => [f, 'contentstack'])) });
    for (const e of entries) {
      const data = Object.fromEntries(readers.map(([k, read]) => [k, read(e)]).filter(([, v]) => v !== undefined && v !== null));
      proposal.records.push({ path: pathOf.get(e.uid), model, title: String(e.title ?? e.uid).slice(0, 120), data });
    }
    proposal.decisions.push({ id: model, decision: kind === 'singleton' ? 'singleton' : 'model', model, confidence: 0.9, routes: [], reason: `Contentstack content type "${t.title ?? t.uid}", ${entries.length} ${entries.length === 1 ? 'entry' : 'entries'}.` });
  }
  return proposal;
}
