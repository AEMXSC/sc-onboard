/*
 * Merging models: the machinery consolidation (core/consolidate.js) and the AI review's `merge`
 * (core/refine.js) share. Fields are unified (same name, else the same role and kind), records move
 * into the merged model's folder, and everything that pointed at them follows: bindings, references,
 * decisions that follow a member. Pure and isomorphic; works on a proposal it may change in place.
 */
import { decisionOf, slugify } from './proposal.js';
import { kindOf, propertyFor } from './schema-map.js';
import { plural } from '../importers/infer.js';

const COARSE = { 'long-text': 'text', 'rich-text': 'text' };
const WIDTH = ['text', 'long-text', 'rich-text'];
export const coarse = (prop) => COARSE[kindOf(prop)] ?? kindOf(prop);
export const singular = (t) => t.replace(/ies$/, 'y').replace(/([^s])s$/, '$1');
export const titleOf = (name) => name.replace(/-/g, ' ').replace(/^./, (c) => c.toUpperCase());
const words = (n) => new Set(n.replace(/([A-Z])/g, ' $1').toLowerCase().split(/[^a-z]+/).filter(Boolean));
export const jaccard = (a, b) => [...a].filter((x) => b.has(x)).length / (new Set([...a, ...b]).size || 1);
const sameSet = (a, b) => a.size === b.size && [...a].every((x) => b.has(x));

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

/** A model's shape: the set of its fields' roles and of their kinds. */
export function shapeOf(m) {
  const props = Object.entries(m.schema.properties);
  return { roles: new Set(props.map(([f, x]) => role(f, x))), kinds: new Set(props.map(([, x]) => coarse(x))) };
}
/** Near-same: the same kinds, and at least 2/3 of their roles in common. */
export const nearSame = (a, b) => sameSet(a.kinds, b.kinds) && jaccard(a.roles, b.roles) >= 2 / 3;

/**
 * How full a model's fields are: for each top-level field, the share of its records holding a value (a list:
 * an item or more), averaged; 1 with no fields or records. `skip`: fields left out (a merge's variant).
 */
export function fillRate(schema, records, skip = []) {
  const fields = Object.keys(schema?.properties ?? {}).filter((f) => !skip.includes(f));
  if (!fields.length || !records.length) return 1;
  const has = (v) => (Array.isArray(v) ? v.length > 0 : v !== undefined && v !== null && v !== '');
  return fields.reduce((sum, f) => sum + records.filter((r) => has(r.data?.[f])).length / records.length, 0) / fields.length;
}

/** What the steps need to know about the proposal as it is now. */
export function index(p) {
  const decision = new Map(p.decisions.filter((d) => d.model).map((d) => [d.model, d]));
  const records = new Map(p.models.map((m) => [m.name, p.records.filter((r) => r.model === m.name)]));
  const kept = (m) => !decision.get(m.name) || decisionOf(p, decision.get(m.name)) !== 'skip';
  const crawled = (m) => m.namedBy !== 'stardust' && Object.values(m.fieldSources ?? {}).every((s) => s === 'dom');
  const routesOf = (rs) => { const paths = new Set(rs.map((r) => r.path)); return new Set(p.bindings.filter((b) => paths.has(b.path)).map((b) => b.route)); };
  return { decision, records, kept, crawled, routesOf };
}

/** Paths moved or merged: every record's references and every binding follow (one binding per element and field). */
export function repoint(p, moved) {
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
export function dropRefsTo(p, name) {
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

/** A model name no other model (or its folder) uses: the name, else "<name>-section", else numbered. */
export function unusedName(p, want, except = []) {
  const others = p.models.filter((m) => !except.includes(m.name));
  const taken = (n) => others.some((m) => m.name === n || m.folder === plural(n));
  const base = slugify(want);
  let name = taken(base) && !base.endsWith('-section') && !taken(`${base}-section`) ? `${base}-section` : base;
  for (let i = 2; taken(name); i += 1) name = `${base}-${i}`;
  return name;
}

/**
 * Maps a schema's fields onto a target's (changing it): `forced[field]` first (it must hold the same kind),
 * else the same name, else the same role and kind (shared words first); else a new field.
 */
function mapFields(target, props, { forced = {} } = {}) {
  const map = {};
  const used = new Set();
  for (const [f, x] of Object.entries(props)) {
    let to = forced[f];
    if (to && used.has(to)) throw new Error(`two fields can't both go into ${to}`);
    if (to && target[to] && coarse(target[to]) !== coarse(x)) throw new Error(`${f} (${kindOf(x)}) can't go into ${to} (${kindOf(target[to])})`);
    if (!to) {
      const score = ([t]) => (t === f ? 4 : 0) + (jaccard(words(t), words(f)) > 0 ? 2 : 0);
      [to] = Object.entries(target).filter(([t, y]) => !used.has(t) && role(t, y) === role(f, x) && coarse(y) === coarse(x))
        .sort((a, b) => score(b) - score(a))[0] ?? [];
    }
    if (to && target[to]) {
      target[to] = widen(target[to], x);
      map[f] = { to, sub: kindOf(x) === 'list' ? mapFields(target[to].items.properties, x.items.properties) : null };
    } else {
      let name = to ?? f;
      for (let i = 2; !to && name in target; i += 1) name = `${f}${i}`;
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
  if (ka === 'enum' && kb === 'enum') return { ...a, enum: [...new Set([...a.enum, ...b.enum])] };
  if (ka === 'reference' && kb === 'reference') return { ...a, 'x-reference': { schemas: [...new Set([...a['x-reference'].schemas, ...b['x-reference'].schemas])] } };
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
 * Merges models (by name) into one: fields unified, records moved into its folder, everything pointing
 * at them follows; records with the same values collapse into one. Returns { name, records, dupes }.
 *   zip       the members are parts of the same items (a plan's name and its card): record i of each is one record
 *   fieldMap  { member: { field: merged field } }, for the fields the automatic mapping would get wrong
 *   variant   add a `variant` field (which member a record came from) when the members' fields differ; off for
 *             members named from markup, whose names mean nothing to an author
 * Throws (and changes nothing) when a mapped field would hold another kind.
 */
export function mergeModels(p, names, want, title, why, { zip = false, fieldMap = {}, variant: withVariant = true } = {}) {
  const { records, decision, kept } = index(p);
  const members = names.map((n) => p.models.find((x) => x.name === n));
  const base = [...members].sort((a, b) => Object.keys(b.schema.properties).length - Object.keys(a.schema.properties).length
    || records.get(b.name).length - records.get(a.name).length)[0];
  const target = {};
  const order = [base, ...members.filter((m) => m !== base)];
  const maps = new Map(order.map((m) => [m.name, mapFields(target, m.schema.properties, { forced: fieldMap[m.name] ?? {} })]));
  const fieldSets = members.map((m) => Object.values(maps.get(m.name)).map((x) => x.to).sort().join());
  let variant = null;
  if (withVariant && !zip && new Set(fieldSets).size > 1) {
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
  const structure = [...new Set(members.flatMap((m) => m.structure ?? []))].sort();
  const merged = {
    name, title, kind: out.length > 1 ? 'collection' : base.kind, folder, schema: { ...schema, type: 'object', properties: target },
    fieldSources: Object.fromEntries(Object.keys(target).map((f) => [f, 'dom'])), ...(structure.length ? { structure } : {}),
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
  const anyKept = members.some(kept);
  p.decisions.splice(d0, 0, {
    ...(ds.find((d) => d.decision !== 'skip') ?? ds[0] ?? {}), id: name, model: name, reason: why,
    decision: !anyKept ? 'skip' : out.length > 1 ? 'model' : (ds.find((d) => d.decision !== 'skip')?.decision ?? 'model'),
    confidence: Math.min(...ds.map((d) => d.confidence ?? 0.8)), routes: [...new Set(ds.flatMap((d) => d.routes ?? []))],
  });
  renameRefs(p, names, name);
  repoint(p, moved);
  const dupes = collapse(p, name);
  return { name, records: out.length - dupes, dupes };
}

/** Records of one model with the same values: one record, and everything pointing at it. */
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
