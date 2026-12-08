/*
 * Consolidation: a crawl's candidates → the content model a CMS would have. Model the content, not
 * the page: one type per kind of section, list items inside their section, one collection per
 * entity, and data that another system owns left there. Pure and isomorphic; runs after the import
 * and before the AI review. Only crawl-inferred models are touched (not CMS types, not Stardust's).
 *
 *   other systems  transcripts, prices and calculators, job listings: set aside (OTHER_SYSTEMS)
 *   embed          a split list's items go back into their section unless they are an entity; a
 *                  long list of small items on one page becomes one list section
 *   same name      customer-logo, customer-logo-2: one collection when their shapes match
 *   families       sections named for one family (hero, cta, testimonial, intro…) become one type
 *   same shape     other sections with the same kinds and ≥ 2/3 of the same roles join one type
 *   duplicates     a merged type's records with the same values collapse; references follow
 */
import { decisionOf, slugify } from './proposal.js';
import { kindOf, propertyFor } from './schema-map.js';
import { camel, plural } from '../importers/infer.js';

const SPLIT_AT = 8; // as importers/dom.js: a longer list of small items is a list, not records
const SIMILAR = 2 / 3; // share of roles two shapes must have in common

/**
 * Data another system owns: tune here. A model is set aside when its name matches, or when one
 * field's value matches `field` in every record (3 or more).
 */
export const OTHER_SYSTEMS = [
  { what: 'transcript', name: /(^|-)(transcripts?|captions?|subtitles?)(-|$)/, field: /^\d{1,2}:\d{2}(:\d{2})?$/ },
  { what: 'prices', name: /(^|-)(prices?|calculators?|estimators?)(-|$)/ },
  { what: 'jobs', name: /(^|-)(jobs?|openings?|vacanc(y|ies))(-|$)/ },
];

/** Section families: a model whose name ends in one of the words is one of them. */
export const FAMILIES = [
  { name: 'hero', title: 'Hero', words: ['hero', 'masthead', 'jumbotron'] },
  { name: 'cta', title: 'Call to action', words: ['cta', 'banner', 'button'] },
  { name: 'testimonial', title: 'Testimonial', words: ['testimonial', 'quote'] },
  { name: 'intro', title: 'Intro', words: ['intro', 'introduction'] },
  { name: 'faq', title: 'FAQ', words: ['faq'] },
  { name: 'feature', title: 'Feature', words: ['feature'] },
];

/** Entities (topics): a model named for one of these, or for a part of one ("plan-card"), is shared content. */
export const ENTITY_WORDS = ['post', 'article', 'blog', 'news', 'author', 'person', 'people', 'member', 'speaker', 'customer', 'client',
  'logo', 'partner', 'testimonial', 'study', 'story', 'plan', 'product', 'faq', 'integration', 'framework', 'event', 'job', 'recipe',
  'course', 'episode', 'location', 'store'];
const PART_WORDS = ['name', 'card', 'link', 'item', 'logo', 'image', 'tile', 'title', 'category', 'tag', 'author', 'entry'];
const GENERIC = /^(main|section|item|div|page|wrapper|container)$/;

const titleOf = (name) => name.replace(/-/g, ' ').replace(/^./, (c) => c.toUpperCase());
const singular = (t) => t.replace(/ies$/, 'y').replace(/([^s])s$/, '$1');
const tokens = (name) => name.split('-').map((t) => t.replace(/\d+$/, '')).filter(Boolean);
const stem = (name) => name.replace(/-?\d+$/, '');
const COARSE = { 'long-text': 'text', 'rich-text': 'text' };
const coarse = (prop) => COARSE[kindOf(prop)] ?? kindOf(prop);
const WIDTH = ['text', 'long-text', 'rich-text'];
const words = (n) => new Set(n.replace(/([A-Z])/g, ' $1').toLowerCase().split(/[^a-z]+/).filter(Boolean));

/** What a field does on the page: title, body, action, alt, image, url, list(…), … (by the words of its name; other text is body). */
export function role(name, prop) {
  const kind = kindOf(prop);
  if (kind === 'list') return `list(${[...new Set(Object.entries(prop.items?.properties ?? {}).map(([n, x]) => role(n, x)))].sort()})`;
  if (kind !== 'text' && !COARSE[kind]) return kind;
  const w = [...words(name)].map(singular);
  const has = (re) => w.some((x) => re.test(x));
  if (has(/^alt$/)) return 'alt';
  if (has(/^(cta|button|link|action)$/)) return 'action';
  if (has(/^(subhead|subheading|desc|description|text|summary|body|copy|intro|quote|answer|detail|note|footnote|comment|line|content|excerpt|bio|lead)$/)) return 'body';
  if (has(/^(head|headline|heading|title|subtitle|name|eyebrow|badge|kicker|tag|statu|label|type)$/)) return 'title';
  return 'body';
}

/** A model's shape: the set of its fields' roles and of their kinds. `loose`: a list is a list, whatever its items hold. */
function shapeOf(m, loose = false) {
  const props = Object.entries(m.schema.properties);
  const r = (f, x) => (loose && kindOf(x) === 'list' ? 'list' : role(f, x));
  return { roles: new Set(props.map(([f, x]) => r(f, x))), kinds: new Set(props.map(([, x]) => coarse(x))) };
}
const union = (shapes) => ({ roles: new Set(shapes.flatMap((s) => [...s.roles])), kinds: new Set(shapes.flatMap((s) => [...s.kinds])) });
const jaccard = (a, b) => [...a].filter((x) => b.has(x)).length / (new Set([...a, ...b]).size || 1);
const sameSet = (a, b) => a.size === b.size && [...a].every((x) => b.has(x));
/** Near-same: the same kinds, and at least SIMILAR of their roles in common. */
export const nearSame = (a, b) => sameSet(a.kinds, b.kinds) && jaccard(a.roles, b.roles) >= SIMILAR;

export const familyOf = (name) => FAMILIES.find((f) => f.words.includes(singular(tokens(name).at(-1) ?? ''))) ?? null;

/** The entity a model is about: "blog-post" → post, "plan-card" → plan; null when it isn't one. */
function entityOf(name) {
  const t = tokens(name).map(singular);
  if (ENTITY_WORDS.includes(t.at(-1))) return t.at(-1);
  return PART_WORDS.includes(t.at(-1)) ? t.find((x) => ENTITY_WORDS.includes(x)) ?? null : null;
}

/** A record with its own page: shown on a page below a listing named for it ("/blog/<slug>"), or linking to a page it's shown on. */
function hasDetailPage(p, records) {
  const routes = new Map();
  for (const b of p.bindings) routes.set(b.path, (routes.get(b.path) ?? new Set()).add(b.route));
  return records.some((r) => {
    const shown = [...(routes.get(r.path) ?? [])];
    const slug = r.path.split('/').at(-1);
    const links = Object.values(r.data).filter((v) => typeof v === 'string' && /^https?:\/\//.test(v)).map((v) => new URL(v).pathname);
    return shown.some((rt) => rt !== '/' && ((rt.split('/').length > 2 && rt.endsWith(`/${slug}`)) || links.includes(rt)));
  });
}

/** What the steps need to know about the proposal as it is now. */
function index(p) {
  const decision = new Map(p.decisions.filter((d) => d.model).map((d) => [d.model, d]));
  const records = new Map(p.models.map((m) => [m.name, p.records.filter((r) => r.model === m.name)]));
  const kept = (m) => !decision.get(m.name) || decisionOf(p, decision.get(m.name)) !== 'skip';
  const crawled = (m) => m.namedBy !== 'stardust' && Object.values(m.fieldSources ?? {}).every((s) => s === 'dom');
  const routesOf = (rs) => { const paths = new Set(rs.map((r) => r.path)); return new Set(p.bindings.filter((b) => paths.has(b.path)).map((b) => b.route)); };
  return { decision, records, kept, crawled, routesOf };
}

/** Paths moved or merged: every record's references and every binding follow (one binding per element and field). */
function repoint(p, moved) {
  const relink = (v) => (Array.isArray(v) ? v.map(relink) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, relink(x)])) : moved.get(v) ?? v);
  p.records = p.records.map((r) => ({ ...r, data: relink(r.data) }));
  const seen = new Set();
  p.bindings = p.bindings.map((b) => ({ ...b, path: moved.get(b.path) ?? b.path })).filter((b) => {
    const k = `${b.route}|${b.selector}|${b.path}|${b.field}`;
    return !seen.has(k) && seen.add(k);
  });
}

/** References to these models (and decisions that follow them) now go to that one. */
function renameRefs(p, from, to) {
  const fix = (schema) => JSON.parse(JSON.stringify(schema), (k, v) => (k === 'schemas' && Array.isArray(v) ? [...new Set(v.map((s) => (from.includes(s) ? to : s)))] : v));
  p.models = p.models.map((m) => ({ ...m, schema: fix(m.schema) }));
  p.decisions = p.decisions.map((d) => (from.includes(d.follows) ? { ...d, follows: to } : d));
}

/** Drops every field that references a model's records (a reference, or a list of only that), with its data and bindings. */
function dropRefsTo(p, name) {
  const refs = (y) => kindOf(y) === 'reference' && y['x-reference']?.schemas?.includes(name);
  for (const m of p.models) {
    const gone = Object.entries(m.schema.properties)
      .filter(([, x]) => refs(x) || (kindOf(x) === 'list' && Object.values(x.items?.properties ?? {}).every(refs))).map(([f]) => f);
    if (!gone.length) continue;
    const keep = ([f]) => !gone.includes(f);
    m.schema = { ...m.schema, properties: Object.fromEntries(Object.entries(m.schema.properties).filter(keep)) };
    if (m.fieldSources) m.fieldSources = Object.fromEntries(Object.entries(m.fieldSources).filter(keep));
    const paths = new Set();
    p.records = p.records.map((r) => {
      if (r.model !== m.name) return r;
      paths.add(r.path);
      return { ...r, data: Object.fromEntries(Object.entries(r.data).filter(keep)) };
    });
    p.bindings = p.bindings.filter((b) => !paths.has(b.path) || !gone.includes(String(b.field).split('/')[0]));
  }
}

/** d. Data another system owns: skipped, with the reason; nothing kept references it. */
function setAside(p, changes) {
  const { records, kept, crawled } = index(p);
  for (const m of p.models.filter((x) => kept(x) && crawled(x))) {
    const rs = records.get(m.name);
    const hit = OTHER_SYSTEMS.find((o) => o.name.test(m.name)
      || (o.field && rs.length >= 3 && Object.keys(m.schema.properties).some((f) => rs.every((r) => o.field.test(String(r.data[f] ?? ''))))));
    if (!hit) continue;
    const reason = `Looks like data from another system (${hit.what}): keep it in that system.`;
    p.decisions = p.decisions.map((d) => {
      if (d.model !== m.name) return d;
      const { follows, ...rest } = d;
      return { ...rest, decision: 'skip', reason };
    });
    dropRefsTo(p, m.name);
    changes.push(`${m.name} set aside: data from another system (${hit.what})`);
  }
}

/** Is a list's item model an entity: named like one, its own pages, or the same item under two parents or on two pages. */
function itemIsEntity(p, m, rs, parents) {
  if (entityOf(m.name) || hasDetailPage(p, rs)) return true;
  const holders = new Map();
  for (const r of parents) for (const v of new Set(JSON.stringify(r.data).match(/"\/[^"]+"/g) ?? [])) holders.set(v, (holders.get(v) ?? 0) + 1);
  if (rs.some((r) => (holders.get(`"${r.path}"`) ?? 0) > 1)) return true;
  const { routesOf } = index(p);
  return rs.some((r) => routesOf([r]).size > 1);
}

/** b. A split list's items back inside their parent's list, as objects; their bindings as list/N/field. */
function embedSplits(p, changes) {
  for (const d of p.decisions.filter((x) => x.follows && x.model)) {
    const { records, kept } = index(p);
    const item = p.models.find((m) => m.name === d.model);
    const parent = p.models.find((m) => m.name === d.follows);
    if (!item || !parent || !kept(parent)) continue;
    const rs = records.get(item.name);
    if (itemIsEntity(p, item, rs, records.get(parent.name))) continue;
    const field = Object.entries(parent.schema.properties).find(([, x]) => kindOf(x) === 'list'
      && Object.values(x.items?.properties ?? {}).some((y) => y['x-reference']?.schemas?.includes(item.name)));
    if (!field) continue;
    const [f, prop] = field;
    const ref = Object.keys(prop.items.properties)[0];
    const byPath = new Map(rs.map((r) => [r.path, r]));
    const into = new Map();
    p.records = p.records.map((r) => {
      if (r.model !== parent.name || !Array.isArray(r.data[f])) return r;
      const items = r.data[f].map((x, i) => { into.set(x[ref], { path: r.path, i }); return byPath.get(x[ref])?.data ?? {}; });
      return { ...r, data: { ...r.data, [f]: items } };
    });
    parent.schema.properties[f] = { ...propertyFor('list', { title: prop.title }), items: { type: 'object', properties: item.schema.properties } };
    p.bindings = p.bindings.map((b) => (into.has(b.path) ? { ...b, path: into.get(b.path).path, field: `${f}/${into.get(b.path).i}/${b.field}` } : b));
    p.records = p.records.filter((r) => r.model !== item.name);
    p.models = p.models.filter((m) => m.name !== item.name);
    p.decisions = p.decisions.filter((x) => x.model !== item.name);
    changes.push(`${item.name}: ${rs.length} items back inside ${parent.name}, as a list`);
  }
}

/** b. A long list of small items on one page (no entity, nothing references them): one record holding the list. */
function embedItemLists(p, changes) {
  const { records, kept, crawled, decision, routesOf } = index(p);
  const referenced = new Set(p.models.flatMap((m) => JSON.stringify(m.schema).match(/"schemas":\[[^\]]*\]/g) ?? []).flatMap((s) => JSON.parse(`{${s}}`).schemas));
  for (const m of p.models.filter((x) => kept(x) && crawled(x) && !decision.get(x.name)?.follows && x.name !== 'page')) {
    const rs = records.get(m.name);
    const routes = routesOf(rs);
    if (rs.length <= SPLIT_AT || routes.size !== 1 || Object.keys(m.schema.properties).length > 3) continue;
    if (entityOf(m.name) || hasDetailPage(p, rs) || referenced.has(m.name)) continue;
    if (Object.values(m.schema.properties).some((x) => ['list', 'reference'].includes(kindOf(x)))) continue; // a list holds flat items
    const name = unusedName(p, plural(m.name), [m.name]);
    const f = camel(plural(m.name));
    const [route] = routes;
    const path = `${p.site.root}/${plural(name)}/${route === '/' ? 'home' : slugify(route)}`;
    const at = new Map(rs.map((r, i) => [r.path, i]));
    const first = p.records.findIndex((r) => r.model === m.name);
    p.records = p.records.filter((r) => r.model !== m.name);
    p.records.splice(first, 0, { path, model: name, title: titleOf(name), data: { [f]: rs.map((r) => r.data) } });
    p.bindings = p.bindings.map((b) => (at.has(b.path) ? { ...b, path, field: `${f}/${at.get(b.path)}/${b.field}` } : b));
    p.models = p.models.map((x) => (x.name === m.name ? {
      ...x, name, title: titleOf(name), kind: 'singleton', folder: plural(name),
      schema: { type: 'object', properties: { [f]: { ...propertyFor('list', { title: titleOf(plural(m.name)) }), items: { type: 'object', properties: m.schema.properties } } } },
      fieldSources: { [f]: 'dom' },
    } : x));
    p.decisions = p.decisions.map((d) => (d.model === m.name ? { ...d, id: name, model: name, decision: 'singleton', reason: `${rs.length} ${m.name} items on ${route}: one list, not a record each.` } : d));
    changes.push(`${m.name}: ${rs.length} items on ${route} → one list (${name})`);
  }
}

/** A model name no other model (or its folder) uses: the name, else "<name>-section", else numbered. */
function unusedName(p, want, except = []) {
  const others = p.models.filter((m) => !except.includes(m.name));
  const taken = (n) => others.some((m) => m.name === n || m.folder === plural(n));
  const base = slugify(want);
  let name = taken(base) && !base.endsWith('-section') && !taken(`${base}-section`) ? `${base}-section` : base;
  for (let i = 2; taken(name); i += 1) name = `${base}-${i}`;
  return name;
}

/**
 * Maps a schema's fields onto a target's (changing it): same name, else same role and kind (shared words
 * first; `loose`: any list, the one holding the most alike items first); else a new field.
 */
function mapFields(target, props, loose = false) {
  const map = {};
  const used = new Set();
  const roleOf = (n, x) => (loose && kindOf(x) === 'list' ? 'list' : role(n, x));
  const items = (x) => new Set(Object.entries(x.items?.properties ?? {}).map(([n, y]) => role(n, y)));
  for (const [f, x] of Object.entries(props)) {
    const score = ([t, y]) => (t === f ? 4 : 0) + (jaccard(words(t), words(f)) > 0 ? 2 : 0) + (kindOf(x) === 'list' ? jaccard(items(x), items(y)) : 0);
    const [to] = Object.entries(target).filter(([t, y]) => !used.has(t) && roleOf(t, y) === roleOf(f, x) && coarse(y) === coarse(x))
      .sort((a, b) => score(b) - score(a))[0] ?? [];
    if (to) {
      target[to] = widen(target[to], x);
      map[f] = { to, sub: kindOf(x) === 'list' ? mapFields(target[to].items.properties, x.items.properties) : null };
    } else {
      let name = f;
      for (let i = 2; name in target; i += 1) name = `${f}${i}`;
      target[name] = structuredClone(x);
      map[f] = { to: name, sub: null };
    }
    used.add(map[f].to);
  }
  return map;
}

/** A property that holds both: the wider text kind, every enum value, every referenced model. */
function widen(a, b) {
  const [ka, kb] = [kindOf(a), kindOf(b)];
  if (WIDTH.includes(ka) && WIDTH.includes(kb)) return WIDTH.indexOf(kb) > WIDTH.indexOf(ka) ? { ...b, ...(a.title ? { title: a.title } : {}) } : a;
  if (ka === 'enum') return { ...a, enum: [...new Set([...a.enum, ...b.enum])] };
  if (ka === 'reference') return { ...a, 'x-reference': { schemas: [...new Set([...a['x-reference'].schemas, ...b['x-reference'].schemas])] } };
  return a;
}

const mapData = (data, map) => Object.fromEntries(Object.entries(data).map(([k, v]) => {
  const m = map[k];
  if (!m) return [k, v];
  return [m.to, m.sub && Array.isArray(v) ? v.map((item) => mapData(item, m.sub)) : v];
}));
const mapPointer = (field, map) => {
  const [head, i, ...rest] = String(field).split('/');
  const m = map[head];
  if (!m) return field;
  if (i === undefined) return m.to;
  return [m.to, i, ...(rest.length ? [m.sub ? mapPointer(rest.join('/'), m.sub) : rest.join('/')] : [])].join('/');
};

/**
 * Merges models into one: fields unified, records moved into its folder, everything pointing at them follows.
 * `zip`: the members are parts of the same items (a plan's name and its card): record i of each becomes one record.
 * `loose`: lists map onto lists whatever their items hold (a shape group).
 */
function mergeModels(p, stale, want, title, why, { zip = false, loose = false } = {}) {
  const { records, decision } = index(p);
  const members = stale.map((m) => p.models.find((x) => x.name === m.name)); // as earlier merges left them
  const names = members.map((m) => m.name);
  const base = [...members].sort((a, b) => Object.keys(b.schema.properties).length - Object.keys(a.schema.properties).length
    || records.get(b.name).length - records.get(a.name).length)[0];
  const target = structuredClone(base.schema.properties);
  const identity = Object.fromEntries(Object.keys(target).map((f) => [f, { to: f, sub: null }]));
  const maps = new Map(members.map((m) => [m.name, m === base ? identity : mapFields(target, m.schema.properties, loose)]));
  const fieldSets = members.map((m) => Object.values(maps.get(m.name)).map((x) => x.to).sort().join());
  let variant = null;
  if (!zip && new Set(fieldSets).size > 1) {
    variant = 'variant';
    for (let i = 2; variant in target; i += 1) variant = `variant${i}`;
    target[variant] = propertyFor('enum', { title: 'Variant', values: names });
  }
  const name = unusedName(p, want, names);
  const folder = plural(name);
  const moved = new Map();
  const from = new Map();
  const taken = new Set(p.records.filter((r) => !names.includes(r.model)).map((r) => r.path));
  const out = [];
  for (const m of members) {
    records.get(m.name).forEach((r, i) => {
      from.set(r.path, m.name);
      const data = { ...mapData(r.data, maps.get(m.name)), ...(variant ? { [variant]: m.name } : {}) };
      if (zip && m !== members[0]) {
        out[i].data = { ...out[i].data, ...data };
        moved.set(r.path, out[i].path);
        return;
      }
      const last = r.path.split('/').at(-1);
      const slug = last === 'default' ? m.name : last;
      let path = `${p.site.root}/${folder}/${slug}`;
      for (let n = 2; taken.has(path); n += 1) path = `${p.site.root}/${folder}/${slug}-${n}`;
      taken.add(path);
      moved.set(r.path, path);
      out.push({ ...r, path, model: name, data });
    });
  }
  const ds = members.map((m) => decision.get(m.name)).filter(Boolean);
  const { required, ...schema } = base.schema; // merged members fill different fields: none is required
  const merged = {
    name, title, kind: out.length > 1 ? 'collection' : base.kind, folder, schema: { ...schema, type: 'object', properties: target },
    fieldSources: Object.fromEntries(Object.keys(target).map((f) => [f, 'dom'])),
  };
  const at = (xs, test) => { const i = xs.findIndex(test); return i < 0 ? xs.length : i; };
  const m0 = at(p.models, (m) => names.includes(m.name));
  p.models = p.models.filter((m) => !names.includes(m.name));
  p.models.splice(m0, 0, merged);
  const r0 = at(p.records, (r) => names.includes(r.model));
  p.records = p.records.filter((r) => !names.includes(r.model));
  p.records.splice(r0, 0, ...out);
  p.bindings = p.bindings.map((b) => (from.has(b.path) ? { ...b, field: mapPointer(b.field, maps.get(from.get(b.path))) } : b));
  const d0 = at(p.decisions, (d) => names.includes(d.model));
  p.decisions = p.decisions.filter((d) => !names.includes(d.model));
  p.decisions.splice(d0, 0, {
    ...(ds[0] ?? {}), id: name, model: name, decision: out.length > 1 ? 'model' : (ds[0]?.decision ?? 'model'), reason: why,
    confidence: Math.min(...ds.map((d) => d.confidence ?? 0.8)), routes: [...new Set(ds.flatMap((d) => d.routes ?? []))],
  });
  renameRefs(p, names, name);
  repoint(p, moved);
  const dupes = collapse(p, name);
  return { name, records: out.length - dupes, dupes };
}

/** c. Records of one model with the same values: one record, and everything pointing at it. */
function collapse(p, name) {
  const seen = new Map();
  const moved = new Map();
  for (const r of p.records.filter((x) => x.model === name)) {
    const key = JSON.stringify(r.data);
    if (seen.has(key)) moved.set(r.path, seen.get(key));
    else seen.set(key, r.path);
  }
  p.records = p.records.filter((r) => !moved.has(r.path));
  repoint(p, moved);
  return moved.size;
}

/** The kept, crawl-inferred models that may merge: not a page's headings, not split items. */
function candidates(p) {
  const { records, kept, crawled, decision } = index(p);
  return p.models.filter((m) => kept(m) && crawled(m) && m.name !== 'page' && !decision.get(m.name)?.follows && records.get(m.name).length);
}

const few = (names) => (names.length > 4 ? `${names.slice(0, 4).join(', ')}…` : names.join(', '));
const counted = (r) => `${r.records} record${r.records === 1 ? '' : 's'}${r.dupes ? `, ${r.dupes} duplicate${r.dupes === 1 ? '' : 's'} merged` : ''}`;

/** c. customer-logo, customer-logo-2, customer-logo-3: one collection when their shapes match (families come later). */
function mergeStems(p, changes) {
  const groups = new Map();
  for (const m of candidates(p).filter((x) => !familyOf(x.name))) groups.set(stem(m.name), [...(groups.get(stem(m.name)) ?? []), m]);
  for (const [s, ms] of groups) {
    const first = shapeOf(ms[0]);
    const same = ms.filter((m) => nearSame(first, shapeOf(m)));
    if (same.length < 2 || !same.some((m) => m.name !== s)) continue;
    const names = same.map((m) => m.name);
    const r = mergeModels(p, same, s, titleOf(s), `${names.join(', ')}: one collection.`);
    changes.push(`${names.join(', ')} → ${titleOf(r.name)} (${counted(r)})`);
  }
}

/**
 * c. Collections about one entity (plan-name and plan-card, blog-post and featured-post): one collection.
 * Parts of the same items (as many records, on the same page, no field in common) are zipped into one record each.
 */
function mergeEntities(p, changes) {
  const { records, routesOf } = index(p);
  const groups = new Map();
  for (const m of candidates(p).filter((x) => entityOf(x.name))) groups.set(entityOf(m.name), [...(groups.get(entityOf(m.name)) ?? []), m]);
  for (const [entity, ms] of groups) {
    if (ms.length < 2) continue;
    const names = ms.map((m) => m.name);
    const rs = ms.map((m) => records.get(m.name));
    const routes = rs.map((x) => [...routesOf(x)].join());
    const fields = ms.map((m) => Object.keys(m.schema.properties).map((f) => role(f, m.schema.properties[f])));
    const zip = rs.every((x) => x.length === rs[0].length) && routes.every((x) => x === routes[0] && !x.includes(','))
      && fields.every((f, i) => fields.every((g, j) => i === j || !f.some((x) => g.includes(x))));
    const sameEnd = ms.every((m) => tokens(m.name).at(-1) === tokens(ms[0].name).at(-1));
    const want = names.includes(entity) ? entity : sameEnd ? [...ms].sort((a, b) => records.get(b.name).length - records.get(a.name).length)[0].name : entity;
    const r = mergeModels(p, ms, want, titleOf(want), `${names.join(', ')}: one ${entity}${zip ? ', each record holding its parts' : ''}.`, { zip });
    changes.push(`${names.join(', ')} → ${titleOf(r.name)} (${counted(r)}${zip ? ', parts of the same items joined' : ''})`);
  }
}

/**
 * a. Sections named for one family, and other sections of the same shape, become one type. A family
 * takes a section of its kinds whose roles (lists by what their items hold) are near-same or a subset of
 * its own: the family's type with some fields left empty. The other sections group with every section
 * near-same to one of them (lists are lists, whatever they hold).
 */
function mergeShapes(p, changes) {
  const { records, routesOf } = index(p);
  const groups = [];
  for (const m of candidates(p)) {
    const family = familyOf(m.name);
    if (!family) continue;
    const g = groups.find((x) => x.family === family);
    if (g) g.members.push(m);
    else groups.push({ family, members: [m] });
  }
  const inFamily = new Set(groups.flatMap((g) => g.members.map((m) => m.name)));
  const rest = [];
  for (const m of candidates(p).filter((x) => !inFamily.has(x.name) && !entityOf(x.name) && !hasDetailPage(p, records.get(x.name)))) {
    const s = shapeOf(m);
    const best = groups.map((g) => ({ g, u: union(g.members.map((x) => shapeOf(x))) }))
      .filter(({ u }) => sameSet(s.kinds, u.kinds) && (jaccard(s.roles, u.roles) >= SIMILAR || [...s.roles].every((r) => u.roles.has(r))))
      .sort((a, b) => jaccard(s.roles, b.u.roles) - jaccard(s.roles, a.u.roles) || b.g.members.length - a.g.members.length)[0];
    if (best) best.g.members.push(m);
    else rest.push(m);
  }
  const shapes = new Map(rest.map((m) => [m.name, shapeOf(m, true)]));
  const seen = new Set();
  for (const m of rest) {
    if (seen.has(m.name)) continue;
    const members = [m];
    seen.add(m.name);
    for (let i = 0; i < members.length; i += 1) {
      for (const x of rest.filter((y) => !seen.has(y.name) && nearSame(shapes.get(members[i].name), shapes.get(y.name)))) {
        members.push(x);
        seen.add(x.name);
      }
    }
    groups.push({ family: null, members });
  }
  for (const g of groups.filter((x) => x.members.length > 1)) {
    const names = g.members.map((m) => m.name);
    const want = g.family?.name ?? commonName(names) ?? shapeName(union(g.members.map((x) => shapeOf(x, true))));
    const title = g.family?.title ?? titleOf(want);
    const what = g.family ? `${g.family.title.toLowerCase()} sections` : 'sections of the same shape';
    const pages = routesOf(g.members.flatMap((m) => records.get(m.name))).size;
    const r = mergeModels(p, g.members, want, title, `${names.length} ${what} (${few(names)}): one type, a record each.`, { loose: !g.family });
    changes.push(`${names.length} ${what} on ${pages} page${pages === 1 ? '' : 's'} (${few(names)}) → one ${title} type (${counted(r)})`);
  }
}

/** The word every name ends with, or starts with: "low-latency", "standard-latency" → "latency". */
function commonName(names) {
  const t = names.map(tokens);
  const end = t[0].at(-1);
  if (end && t.every((x) => x.at(-1) === end) && !GENERIC.test(end)) return end;
  const start = t[0][0];
  if (start && t.every((x) => x[0] === start) && !GENERIC.test(start)) return `${start}-section`;
  return null;
}

/** A name from what the sections hold. */
function shapeName({ roles, kinds }) {
  if ([...kinds].every((k) => k === 'list')) return 'list-section';
  if (kinds.has('image')) return 'media-section';
  if (kinds.has('list')) return 'text-list-section';
  if (roles.has('action')) return 'cta-section';
  if (roles.size === 1 && roles.has('title')) return 'heading';
  return 'text-section';
}

/** What Apply would write: content types and records. */
export function modelCounts(p) {
  const { kept } = index(p);
  const names = new Set(p.models.filter(kept).map((m) => m.name));
  return { types: names.size, records: p.records.filter((r) => names.has(r.model)).length };
}

/** The proposal as a CMS would model it, and what changed: { proposal, changes: [text] }. */
export function consolidate(proposal) {
  const p = structuredClone(proposal);
  const changes = [];
  setAside(p, changes);
  embedSplits(p, changes);
  embedItemLists(p, changes);
  mergeStems(p, changes);
  mergeShapes(p, changes);
  mergeEntities(p, changes);
  return { proposal: p, changes };
}
