/*
 * Page assembly (opt-in: the run's `assemble` option): one `page` record per page the crawl bound, its
 * sections in the page's order, as Contentful's and Sanity's page builders hold a page. Pure and
 * isomorphic; runs after consolidation and the AI review, before validation.
 *
 *   page model     title, route, the page's one-off headings (the import's `page` model, folded in) and
 *                  sections: a list of several models, items: { oneOf: [{ $ref: '#/$defs/<model>' }…] }, each
 *                  $def with a const `_type`, a `_key`, `_hidden` and `_variants` (core/personalize.js; the
 *                  notation SC Studio's Compose reads)
 *   embedded       a record shown on one page only, not of an entity collection (a collection consolidate.js's
 *                  isEntity calls one: posts, authors, plans…; a singleton, even of FAQs, is a section), that
 *                  nothing references, and that isn't one of several cards of its model in one section or list of
 *                  the page: an entry { _type, _key, ...its fields } of that page's
 *                  sections; its bindings follow (sections/<i>/<field>). A model with no record left is a $def only.
 *   kept           entity collections, records shown on several pages (a page entry for those is out of scope
 *                  for v1), cards, referenced records and skipped models: as they were, each said in changes
 *   order          document order: a section's place is its first bound element's in the crawl (the capture
 *                  lists a page's elements in document order); without a capture, the bindings' order
 *   proposal.pages [{ route, path, keys: { _key: root selector }, types: { _key: model },
 *                    templates: { model: { key, root, fields: { pointer: selector under root }, aue: { pointer: type } } },
 *                    own: { _key: { fields, aue } } }]
 *                  what the front door needs to find, hide, copy and move sections; Apply never writes it.
 *                  types lists every section in order; keys only those with a root: the crawl's section around
 *                  its fields, else their common ancestor, as long as no other record's field is inside it (a
 *                  section without one is left as it is by the front door). own: each such section's fields
 *                  under its root (marked by these); templates: its model's first, which a new one copies.
 */
import { isEntity } from './consolidate.js';
import { withVariants } from './personalize.js';
import { index, unusedName } from './merge-models.js';
import { slugify } from './proposal.js';
import { propertyFor } from './schema-map.js';

const PAGE = 'page';
const OWN = ['title', 'route', 'sections'];

/** A short id from a text that stays the same from run to run: 7 base-36 characters (templates/sc.ts has the same). */
function hash7(text) {
  let h = 0x811c9dc5;
  for (const c of String(text)) h = Math.imul(h ^ c.codePointAt(0), 0x01000193) >>> 0;
  return h.toString(36).padStart(7, '0');
}

/**
 * The page record of a route, one per route (templates/sc.ts pagePath is the same): "/" → <root>/pages/home,
 * "/pricing" → pricing, "/blog/a-post" → blog--a-post; a route that doesn't read back from its name like that
 * (capitals, other characters, "/home", longer than 60) gets its hash: "/Blog/Post" → blog--post-<hash>.
 */
export function pagePath(root, route) {
  const r = String(route).replace(/\/+$/, '') || '/';
  if (r === '/') return `${root}/pages/home`;
  const steps = r.split('/').slice(1);
  const name = steps.map((s) => slugify(s, Infinity)).join('--');
  const plain = r !== '/home' && name.length <= 60 && steps.every((s) => s === slugify(s, Infinity));
  return `${root}/pages/${plain ? name : `${name.slice(0, 52).replace(/-+$/, '')}-${hash7(r)}`}`;
}

/** A section's key: "s" and the hash of its record's path. */
const sectionKey = (text) => `s${hash7(text)}`;

/** The selectors' common ancestor: the longest run of " > " steps they all start with, or null. */
function commonRoot(selectors) {
  const steps = selectors.map((s) => s.split(' > '));
  const out = [];
  for (let i = 0; steps.length && steps.every((s) => s[i] !== undefined && s[i] === steps[0][i]); i += 1) out.push(steps[0][i]);
  return out.length ? out.join(' > ') : null;
}

const inside = (selector, root) => selector === root || selector.startsWith(`${root} > `);

/** What the capture says about each element: its place on the page and the crawl's section around it. */
function crawlOf(capture) {
  const at = new Map();
  for (const r of capture?.routes ?? []) r.elements.forEach((e, i) => at.set(`${r.route}|${e.selector}`, { place: i, section: e.section?.selector ?? null, list: e.item?.container ?? null }));
  return (route, selector) => at.get(`${route}|${selector}`) ?? null;
}

/** Why a record stays a record of its own, or null when it is a section of its one page. */
function keptBecause(p, r, ctx) {
  const routes = ctx.routes.get(r.path) ?? new Set();
  if (!routes.size) return 'none';
  if (routes.size > 1) return `shown on ${routes.size} pages (${[...routes].join(', ')}): stays a record of its own; a page entry for a shared record is out of scope for v1`;
  if (ctx.referenced.has(r.path) || ctx.referencedModels.has(r.model)) return 'referenced by another record or model: stays a record of its own';
  const [route] = routes;
  const others = p.records.filter((x) => x !== r && x.model === r.model && ctx.routes.get(x.path)?.has(route));
  if (!others.length) return null;
  // cards: records of one model in one section, or one list, of the page (without a capture: any two on one page)
  const where = (x) => ctx.bindings.get(x.path).filter((b) => b.route === route).map((b) => ctx.crawl(route, b.selector)).filter(Boolean);
  const mine = where(r);
  const shared = (x) => where(x).some((o) => mine.some((c) => (c.list && c.list === o.list) || (c.section && c.section === o.section)));
  return !ctx.capture || others.some(shared) ? `cards in one section on ${route}: stay records (a list of items, not sections)` : null;
}

/** The records that become sections, by route, in document order; and what stays, said once per model and reason. */
function pick(p, ctx, changes) {
  const { kept, decision } = index(p);
  const byRoute = new Map();
  const said = new Map();
  for (const m of p.models.filter((x) => kept(x) && x.name !== PAGE && !decision.get(x.name)?.follows)) {
    // an entity collection (a singleton is one record: a section, even of FAQs)
    const collection = (decision.get(m.name)?.decision ?? (m.kind === 'collection' ? 'model' : 'singleton')) !== 'singleton';
    if (collection && isEntity(p, m)) { if (p.records.some((r) => r.model === m.name)) changes.push(`${m.name}: an entity collection, kept as it is`); continue; }
    for (const r of p.records.filter((x) => x.model === m.name)) {
      const why = keptBecause(p, r, ctx);
      if (why === 'none') continue;
      if (why) { said.set(`${m.name}: ${why}`, (said.get(`${m.name}: ${why}`) ?? 0) + 1); continue; }
      const [route] = ctx.routes.get(r.path);
      byRoute.set(route, [...(byRoute.get(route) ?? []), r]);
    }
  }
  for (const [line, n] of said) changes.push(n > 1 ? `${line} (${n} records)` : line);
  const place = (r, route) => Math.min(...ctx.bindings.get(r.path).filter((b) => b.route === route)
    .map((b) => ctx.crawl(route, b.selector)?.place ?? (ctx.capture ? Infinity : ctx.order.get(b))));
  for (const [route, rs] of byRoute) rs.sort((a, b) => place(a, route) - place(b, route));
  return byRoute;
}

/** A section's root on its page (see the header), or null. */
function rootOf(p, r, route, ctx) {
  const selectors = ctx.bindings.get(r.path).filter((b) => b.route === route).map((b) => b.selector);
  const sections = [...new Set(selectors.map((s) => ctx.crawl(route, s)?.section))];
  const foreign = p.bindings.filter((b) => b.route === route && b.path !== r.path).map((b) => b.selector);
  const fromCrawl = sections.length === 1 && sections[0] && selectors.every((s) => inside(s, sections[0])) ? sections[0] : null;
  return [fromCrawl, commonRoot(selectors)].find((root) => root && !foreign.some((s) => inside(s, root))) ?? null;
}

/** Where the front door finds a page's sections, and how to copy one of each model: an entry of proposal.pages. */
function frontdoorPage(p, route, path, entries, ctx) {
  const page = { route, path, keys: {}, types: {}, templates: {}, own: {} };
  for (const { r, key } of entries) {
    // every section is in types (in order: its index), only those with a root in keys
    page.types[key] = r.model;
    const root = rootOf(p, r, route, ctx);
    if (!root) continue;
    page.keys[key] = root;
    const fields = {};
    const aue = {};
    for (const b of ctx.bindings.get(r.path).filter((x) => x.route === route && inside(x.selector, root) && !(x.field in fields))) {
      fields[b.field] = b.selector === root ? '' : b.selector.slice(root.length + 3);
      aue[b.field] = b.aue ?? null;
    }
    // its own selectors mark it; the model's first section is the template a new one is copied from
    page.own[key] = { fields, aue };
    page.templates[r.model] ??= { key, root, fields, aue };
  }
  return page;
}

/** The page model: title, route, the page's own headings, and its sections (one $def per section model). */
function pageModel(p, defs, headings) {
  const $defs = Object.fromEntries(defs.map((name) => {
    const m = p.models.find((x) => x.name === name);
    return [name, {
      type: 'object',
      title: m.title ?? name,
      ...(m.schema.required ? { required: m.schema.required } : {}),
      properties: { _type: { type: 'string', title: 'Type', const: name, readOnly: true }, ...m.schema.properties, _key: { type: 'string', title: 'Key' }, _hidden: { type: 'boolean', title: 'Hidden' } },
    }];
  }));
  const own = headings ? Object.fromEntries(Object.entries(headings.schema.properties).filter(([f]) => !OWN.includes(f))) : {};
  const properties = {
    title: propertyFor('text', { title: 'Title' }),
    route: propertyFor('text', { title: 'Route' }),
    ...own,
    sections: { type: 'array', title: 'Sections', items: { oneOf: defs.map((name) => ({ $ref: `#/$defs/${name}` })) } },
  };
  return {
    name: PAGE, title: 'Page', kind: 'collection', folder: 'pages',
    schema: withVariants({ type: 'object', properties, $defs }),
    fieldSources: Object.fromEntries(Object.keys(properties).map((f) => [f, headings?.fieldSources?.[f] ?? 'dom'])),
  };
}

/** A skipped `page` model (the import's headings, set aside) moves out of the page model's way. */
function moveAside(p) {
  const m = p.models.find((x) => x.name === PAGE);
  const { kept } = index(p);
  if (!m || kept(m)) return;
  const name = unusedName(p, 'page-headings');
  const moved = new Map(p.records.filter((r) => r.model === PAGE).map((r) => [r.path, `${p.site.root}/${name}/${r.path.split('/').at(-1)}`]));
  Object.assign(m, { name, folder: name });
  p.records = p.records.map((r) => (moved.has(r.path) ? { ...r, model: name, path: moved.get(r.path) } : r));
  p.bindings = p.bindings.map((b) => (moved.has(b.path) ? { ...b, path: moved.get(b.path) } : b));
  p.decisions = p.decisions.map((d) => (d.model === PAGE ? { ...d, id: d.id === PAGE ? name : d.id, model: name } : d));
}

/** What the steps read: each record's routes and bindings, what is referenced, and the crawl. */
function context(p, capture) {
  const routes = new Map();
  const bindings = new Map();
  for (const b of p.bindings) {
    routes.set(b.path, (routes.get(b.path) ?? new Set()).add(b.route));
    bindings.set(b.path, [...(bindings.get(b.path) ?? []), b]);
  }
  const referenced = new Set(p.records.flatMap((r) => (JSON.stringify(r.data).match(/"\/[^"]+"/g) ?? []).map((v) => v.slice(1, -1)).filter((v) => v !== r.path)));
  const referencedModels = new Set(p.models.flatMap((m) => JSON.stringify(m.schema).match(/"schemas":\[[^\]]*\]/g) ?? []).flatMap((s) => JSON.parse(`{${s}}`).schemas));
  return { routes, bindings, referenced, referencedModels, capture, crawl: crawlOf(capture), order: new Map(p.bindings.map((b, i) => [b, i])) };
}

/** The proposal with one page record per bound page, its sections in order: { proposal, changes: [text] }. */
export function assemblePages(proposal, { capture = null } = {}) {
  const p = structuredClone(proposal);
  const changes = [];
  const existing = p.models.find((m) => m.name === PAGE);
  if (existing && !index(p).crawled(existing)) return { proposal, changes: ['Pages not assembled: the app already has a "page" model'] };
  moveAside(p);
  const ctx = context(p, capture);
  const byRoute = pick(p, ctx, changes);
  if (!byRoute.size) return { proposal, changes: [...changes, 'Nothing to assemble: no record is a section of one page'] };
  return { proposal: build(p, ctx, byRoute, changes), changes };
}

/** One page record per bound route, the embedded records' bindings on it, the page model in place of theirs. */
function build(p, ctx, byRoute, changes) {
  const { kept } = index(p);
  const keptModels = new Set(p.models.filter(kept).map((m) => m.name));
  const headings = p.models.find((m) => m.name === PAGE) ?? null;
  const known = [...new Set(p.bindings.filter((b) => keptModels.has(p.records.find((r) => r.path === b.path)?.model)).map((b) => b.route))];
  const order = (ctx.capture?.routes ?? []).map((r) => r.route);
  const routes = [...order.filter((r) => known.includes(r)), ...known.filter((r) => !order.includes(r))];
  const embedded = new Map();
  const pages = [];
  const records = [];
  const taken = new Set(p.records.filter((r) => r.model !== PAGE).map((r) => r.path));
  for (const route of routes) {
    const own = p.records.find((r) => r.model === PAGE && ctx.routes.get(r.path)?.has(route));
    // getPage (templates/sc.ts) reads this path from the route alone: no suffix to dodge another record
    const path = pagePath(p.site.root, route);
    if (taken.has(path)) { changes.push(`${route}: ${path} is another model's record; no page record for this page`); continue; }
    taken.add(path);
    const keys = new Set();
    const entries = (byRoute.get(route) ?? []).map((r, i) => {
      let key = sectionKey(r.path);
      for (let n = 2; keys.has(key); n += 1) key = sectionKey(`${r.path}#${n}`);
      keys.add(key);
      embedded.set(r.path, { path, i });
      return { r, key };
    });
    const title = ctx.capture?.routes.find((x) => x.route === route)?.title || route;
    const data = { title, route, ...Object.fromEntries(Object.entries(own?.data ?? {}).filter(([f]) => !OWN.includes(f))), sections: entries.map(({ r, key }) => ({ _type: r.model, _key: key, ...r.data })) };
    records.push({ path, model: PAGE, title: route === '/' ? 'Home' : route, data, from: own?.path });
    pages.push(frontdoorPage(p, route, path, entries, ctx));
  }
  return finish(p, { headings, embedded, records, pages, changes });
}

/** The models, records, bindings and decisions after assembly. */
function finish(p, { headings, embedded, records, pages, changes }) {
  const defs = [...new Set(p.records.filter((r) => embedded.has(r.path)).map((r) => r.model))];
  const left = new Set(p.records.filter((r) => !embedded.has(r.path)).map((r) => r.model));
  const gone = defs.filter((name) => !left.has(name));
  const model = pageModel(p, defs, headings);
  const at = headings ? p.models.indexOf(headings) : p.models.length;
  p.models = p.models.filter((m) => m !== headings && !gone.includes(m.name));
  p.models.splice(Math.min(at, p.models.length), 0, model);
  const folded = new Set(records.map((r) => r.from).filter(Boolean));
  p.records = [...p.records.filter((r) => !embedded.has(r.path) && !folded.has(r.path)), ...records.map(({ from, ...r }) => r)];
  const moved = new Map(records.filter((r) => r.from).map((r) => [r.from, r.path]));
  p.bindings = p.bindings.map((b) => {
    const e = embedded.get(b.path);
    if (e) return { ...b, path: e.path, field: `sections/${e.i}/${b.field}` };
    return moved.has(b.path) ? { ...b, path: moved.get(b.path) } : b;
  });
  const routes = records.map((r) => r.data.route);
  const reason = `One page record per page (${routes.length}), its sections in order: ${defs.join(', ')}.`;
  p.decisions = p.decisions.filter((d) => !gone.includes(d.model) && d.model !== PAGE);
  p.decisions.push({ id: PAGE, decision: 'model', model: PAGE, reason, confidence: 0.8, routes });
  p.pages = pages;
  const rootless = records.reduce((n, r) => n + r.data.sections.length, 0) - pages.reduce((n, x) => n + Object.keys(x.keys).length, 0);
  if (rootless) changes.push(`${rootless} sections have no element of their own on the page: the front door can't hide, copy or move them`);
  changes.push(`${records.length} pages, ${embedded.size} sections embedded (${defs.join(', ')})${gone.length ? `; ${gone.join(', ')} now only in pages` : ''}`);
  return p;
}
