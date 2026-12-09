/*
 * Consolidation: a crawl's candidates → a content model closer to what a CMS would have, with only
 * the merges whose identity is near-certain. Semantic merges (two heroes the crawl named main7 and
 * 5px3) are the AI review's: `merges` in its patch, checked by core/refine.js. Pure and isomorphic;
 * runs after the import and before the review. Only crawl-inferred models are touched (not CMS
 * types, not Stardust's).
 *
 *   chrome          skip links, sign-in, ©, legal links, cookie text, a record on nearly every page:
 *                   set aside before anything merges (CHROME)
 *   other systems   transcripts, prices and calculators, job listings: set aside (OTHER_SYSTEMS)
 *   embed           a split list's items go back into their section unless they are an entity
 *   numbered        customer-logo, customer-logo-2: one collection when their shapes match
 *   families        hero, docs-hero: one type, for names a person or the review gave (not class names)
 *   same component  the same structure (tag tree and parts) on different pages, whatever its classes
 *   entities        plan-name and plan-card: one collection, for names a person or the review gave
 *   long lists      a long list of small items on one page becomes one list record
 * Every merge but parts of the same items passes a coherence guard: short labels and paragraphs
 * don't merge, whatever their shape.
 */
import { slugify } from './proposal.js';
import { kindOf, propertyFor } from './schema-map.js';
import { dropRefsTo, index, jaccard, mergeModels, nearSame, role, shapeOf, singular, titleOf, unusedName } from './merge-models.js';
import { camel, meaningful, plural } from '../importers/infer.js';
import { CHROME_REASON } from '../importers/dom.js';

const SPLIT_AT = 8; // as importers/dom.js: a longer list of small items is a list, not records
const STRUCTURE = 0.75; // share of their structure two components must have in common
const PARTS = 3; // a structure smaller than this (one link, one image) says nothing about identity

/**
 * Site chrome in a crawl's content, record by record: a value that only a header or footer holds (`place`: a skip
 * link, ©, the site's own logo text), a third or more of its values UI text (`ui`: sign-in, "Copied", legal
 * links, pagination, cookie text), or a record shown on `everywhere` of the pages.
 */
export const CHROME = {
  place: [/^skip to (main )?content$/i, /^(©|\(c\)\s|copyright\b)/i, /all rights reserved/i],
  ui: [/^(log ?in|sign ?in|log ?out|sign ?out|sign ?up)$/i, /^copied!?$/i, /\b(we use cookies|accept (all )?cookies|cookie (settings|preferences|consent))\b/i,
    /^(terms( of (use|service))?|privacy( policy)?|security|sitemap|legal|imprint|cookies?( policy| settings)?|accessibility|status:.*)$/i,
    /^page \d+( of \d+)?$/i],
  everywhere: 3 / 4,
};

/**
 * Data another system owns: tune here. A model is set aside when its name matches, or when one
 * field's value matches `field` in every record (3 or more).
 */
export const OTHER_SYSTEMS = [
  { what: 'transcript', name: /(^|-)(transcripts?|captions?|subtitles?)(-|$)/, field: /^\d{1,2}:\d{2}(:\d{2})?$/ },
  { what: 'prices', name: /(^|-)(prices?|calculators?|estimators?)(-|$)/ },
  { what: 'jobs', name: /(^|-)(jobs?|openings?|vacanc(y|ies))(-|$)/ },
];

/** Section families: a model whose (human) name ends in one of the words is one of them. */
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
const GENERIC = /^(main|section|item|div|page|wrapper|container|header|footer|nav)$/;

const tokens = (name) => name.split('-').map((t) => t.replace(/\d+$/, '')).filter(Boolean);
const stem = (name) => name.replace(/-?\d+$/, '');

/** A name from markup, not from a person or the review: "main7", "5px", "set-border-ctx-gray", "page-j-jv-yyw-…". */
export const rawName = (name) => GENERIC.test(stem(name)) || stem(name).split('-')
  .some((t) => /\d/.test(t) || t.length < 2 || !/[aeiou]/.test(t) || !meaningful(t));

export const familyOf = (name) => (rawName(name) ? null : FAMILIES.find((f) => f.words.includes(singular(tokens(name).at(-1) ?? ''))) ?? null);

/** The entity a model is about: "blog-post" → post, "plan-card" → plan; null when it isn't one. */
function entityOf(name) {
  const t = tokens(name).map(singular);
  if (ENTITY_WORDS.includes(t.at(-1))) return t.at(-1);
  return PART_WORDS.includes(t.at(-1)) ? t.find((x) => ENTITY_WORDS.includes(x)) ?? null : null;
}

/** A URL's path, or nothing for a value that only looks like a URL ("https://<your-app>.vercel.app"). */
const pathOf = (v) => { try { return [new URL(v).pathname]; } catch { return []; } };

/** A record with its own page: shown on a page below a listing named for it ("/blog/<slug>"), or linking to a page it's shown on. */
function hasDetailPage(p, records) {
  const routes = new Map();
  for (const b of p.bindings) routes.set(b.path, (routes.get(b.path) ?? new Set()).add(b.route));
  return records.some((r) => {
    const shown = [...(routes.get(r.path) ?? [])];
    const slug = r.path.split('/').at(-1);
    const links = Object.values(r.data).filter((v) => typeof v === 'string' && /^https?:\/\//.test(v)).flatMap((v) => pathOf(v));
    return shown.some((rt) => rt !== '/' && ((rt.split('/').length > 2 && rt.endsWith(`/${slug}`)) || links.includes(rt)));
  });
}

/** Is a model an entity collection (shared content: posts, authors, plans…): named for one, or its records have their own pages. */
export const isEntity = (p, m) => Boolean(entityOf(m.name)) || hasDetailPage(p, p.records.filter((r) => r.model === m.name));

/** A record's text values, as a reader sees them (no URLs, no paths). */
const texts = (v) => (typeof v === 'string' ? [v.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()].filter((s) => s && !/^(https?:|tel:|mailto:|\/)/.test(s))
  : v && typeof v === 'object' ? Object.values(v).flatMap(texts) : []);

/** Skips a model with a reason; nothing kept references it any more. */
function skip(p, name, reason) {
  p.decisions = p.decisions.map((d) => {
    if (d.model !== name) return d;
    const { follows, ...rest } = d;
    return { ...rest, decision: 'skip', reason };
  });
  dropRefsTo(p, name);
}

/** What makes a record site chrome, or null: the value that gives it away. */
function chromeOf(values, pages, shownOn, brand) {
  const place = [...CHROME.place, ...(brand ? [new RegExp(`^${brand}( [a-z]+)? logo$`, 'i')] : [])];
  const at = values.find((v) => place.some((re) => re.test(v)));
  if (at) return `"${at.slice(0, 40)}"`;
  // UI text only when every value is (a card titled "Security" with a sentence under it is content)
  if (values.length && values.every((v) => CHROME.ui.some((re) => re.test(v)))) return `"${values[0].slice(0, 40)}"`;
  return pages >= 4 && shownOn >= CHROME.everywhere * pages ? 'on nearly every page' : null;
}

/** Takes these records out of every reference to them: a reference field is emptied, a list loses those entries (bindings follow the list). */
function unlink(p, paths) {
  for (const r of p.records) {
    const data = { ...r.data };
    for (const [f, v] of Object.entries(r.data)) {
      if (typeof v === 'string' && paths.has(v)) delete data[f];
      if (!Array.isArray(v)) continue;
      const keep = v.map((item, i) => [item, i]).filter(([item]) => !Object.values(item ?? {}).some((x) => paths.has(x)));
      if (keep.length === v.length) continue;
      data[f] = keep.map(([item]) => item);
      const at = new Map(keep.map(([, i], j) => [String(i), String(j)]));
      p.bindings = p.bindings.flatMap((b) => {
        const [head, i, ...rest] = String(b.field).split('/');
        if (b.path !== r.path || head !== f || i === undefined) return [b];
        return at.has(i) ? [{ ...b, field: [head, at.get(i), ...rest].join('/') }] : [];
      });
    }
    r.data = data;
  }
}

/**
 * Site chrome the page crawl kept as content (a header that isn't a <header>): set aside before anything
 * merges. A model that is all chrome, and that nothing references, is skipped; otherwise its chrome records
 * leave any list that points at them and move to a skipped "<model>-chrome" model of their own (the model,
 * and the lists referencing it, stay).
 */
function setAsideChrome(p, changes) {
  const { records, kept, crawled } = index(p);
  const pages = new Set(p.bindings.map((b) => b.route)).size;
  const brand = new URL(p.app.url).hostname.replace(/^www\./, '').split('.')[0].replace(/[^a-z0-9]/gi, '');
  const routes = new Map();
  for (const b of p.bindings) routes.set(b.path, (routes.get(b.path) ?? new Set()).add(b.route));
  // the same text on many pages, in whichever model each page's crawl put it (a header's buttons)
  const keyOf = (r) => JSON.stringify(texts(r.data));
  const spread = new Map();
  for (const r of p.records) spread.set(keyOf(r), new Set([...(spread.get(keyOf(r)) ?? []), ...(routes.get(r.path) ?? [])]));
  const shownOn = (r) => (texts(r.data).length ? spread.get(keyOf(r)).size : routes.get(r.path)?.size ?? 0);
  const referenced = new Set(p.records.flatMap((r) => JSON.stringify(r.data).match(/"\/[^"]+"/g) ?? []).map((v) => v.slice(1, -1)));
  for (const m of p.models.filter((x) => kept(x) && crawled(x))) {
    const hits = records.get(m.name).map((r) => [r, chromeOf(texts(r.data), pages, shownOn(r), brand)]).filter(([, hit]) => hit);
    if (!hits.length) continue;
    const reason = `${CHROME_REASON} Found: ${hits[0][1]}.`;
    const rs = records.get(m.name);
    if (hits.length === rs.length && !rs.some((r) => referenced.has(r.path))) {
      skip(p, m.name, reason);
      changes.push(`${m.name} set aside: site chrome (${hits[0][1]})`);
      continue;
    }
    unlink(p, new Set(hits.map(([r]) => r.path)));
    const name = unusedName(p, `${m.name}-chrome`);
    const moved = new Map(hits.map(([r]) => [r.path, `${p.site.root}/${plural(name)}/${r.path.split('/').at(-1)}`]));
    p.models.push({ ...structuredClone(m), name, title: `${m.title ?? titleOf(m.name)} (site chrome)`, kind: hits.length > 1 ? 'collection' : 'singleton', folder: plural(name) });
    p.records = p.records.map((r) => (moved.has(r.path) ? { ...r, path: moved.get(r.path), model: name } : r));
    p.bindings = p.bindings.map((b) => (moved.has(b.path) ? { ...b, path: moved.get(b.path) } : b));
    const { follows, ...d } = p.decisions.find((x) => x.model === m.name);
    p.decisions.push({ ...d, id: name, model: name, decision: 'skip', reason, routes: [...new Set(hits.flatMap(([r]) => [...(routes.get(r.path) ?? [])]))] });
    changes.push(`${hits.length} of ${m.name}'s records set aside: site chrome (${hits[0][1]})`);
  }
}

/** A kept model with nothing an author could edit (no text with a letter or digit, no image): set aside. */
function setAsideEmpty(p, changes) {
  const { records, kept, crawled } = index(p);
  const images = (props, data) => Object.entries(data ?? {}).some(([f, v]) => (Array.isArray(v)
    ? v.some((item) => images(props?.[f]?.items?.properties, item)) : props?.[f] && kindOf(props[f]) === 'image' && Boolean(v)));
  for (const m of p.models.filter((x) => kept(x) && crawled(x) && x.name !== 'page')) {
    const rs = records.get(m.name);
    if (rs.some((r) => texts(r.data).some((t) => /[\p{L}\p{N}]/u.test(t)) || images(m.schema.properties, r.data))) continue;
    skip(p, m.name, 'No text to edit.');
    changes.push(`${m.name} set aside: no text to edit`);
  }
}

/** Data another system owns: skipped, with the reason. */
function setAside(p, changes) {
  const { records, kept, crawled } = index(p);
  for (const m of p.models.filter((x) => kept(x) && crawled(x))) {
    const rs = records.get(m.name);
    const hit = OTHER_SYSTEMS.find((o) => o.name.test(m.name)
      || (o.field && rs.length >= 3 && Object.keys(m.schema.properties).some((f) => rs.every((r) => o.field.test(String(r.data[f] ?? ''))))));
    if (!hit) continue;
    skip(p, m.name, `Looks like data from another system (${hit.what}): keep it in that system.`);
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

/** A split list's items back inside their parent's list, as objects; their bindings as list/N/field. */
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

/** A long list of small items on one page (no entity, nothing references them): one record holding the list. */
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

/** The kept, crawl-inferred models that may merge: not a page's headings, not split items. */
function candidates(p) {
  const { records, kept, crawled, decision } = index(p);
  return p.models.filter((m) => kept(m) && crawled(m) && m.name !== 'page' && !decision.get(m.name)?.follows && records.get(m.name).length);
}

/** How long a model's text values typically are, in words, by the role of their top-level field (alt text describes an image: left out). */
function sizesOf(p, name) {
  const m = p.models.find((x) => x.name === name);
  const byRole = new Map();
  for (const r of p.records.filter((x) => x.model === name)) {
    for (const [f, v] of Object.entries(r.data ?? {})) {
      const prop = m.schema.properties[f];
      const role0 = prop && typeof v === 'string' ? role(f, prop) : 'alt';
      if (role0 !== 'alt') byRole.set(role0, [...(byRole.get(role0) ?? []), ...texts(v).map((t) => t.split(' ').length)]);
    }
  }
  const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
  return new Map([...byRole].filter(([, xs]) => xs.length).map(([r, xs]) => [r, median(xs)]));
}

/**
 * The coherence guard: the members whose text is the same class as the largest one's, role by role. Short
 * labels (≤ 4 words) and paragraphs (≥ 12) in the same role are different content, whatever their shape.
 */
const LABEL = 4;
const PROSE = 12;
function coherent(p, ms) {
  const count = (n) => p.records.filter((r) => r.model === n).length;
  const a = sizesOf(p, [...ms].sort((x, y) => count(y.name) - count(x.name))[0].name);
  return ms.filter((m) => [...sizesOf(p, m.name)].every(([r, b]) => !a.has(r) || !((a.get(r) <= LABEL && b >= PROSE) || (b <= LABEL && a.get(r) >= PROSE))));
}

const few = (names) => (names.length > 4 ? `${names.slice(0, 4).join(', ')}…` : names.join(', '));
const counted = (r) => `${r.records} record${r.records === 1 ? '' : 's'}${r.dupes ? `, ${r.dupes} duplicate${r.dupes === 1 ? '' : 's'} merged` : ''}`;
const pagesOf = (p, names) => index(p).routesOf(p.records.filter((r) => names.includes(r.model))).size;
const onPages = (n) => `on ${n} page${n === 1 ? '' : 's'}`;

/** customer-logo, customer-logo-2, customer-logo-3: one collection when their shapes match (human names; families come later). */
function mergeNumbered(p, changes) {
  const groups = new Map();
  for (const m of candidates(p).filter((x) => !rawName(x.name) && !familyOf(x.name))) groups.set(stem(m.name), [...(groups.get(stem(m.name)) ?? []), m]);
  for (const [s, ms] of groups) {
    const first = shapeOf(ms[0]);
    const same = coherent(p, ms.filter((m) => nearSame(first, shapeOf(m))));
    if (same.length < 2 || !same.some((m) => m.name !== s)) continue;
    const names = same.map((m) => m.name);
    const r = mergeModels(p, names, s, titleOf(s), `${names.join(', ')}: one collection.`);
    changes.push(`${names.join(', ')} → ${titleOf(r.name)} (${counted(r)})`);
  }
}

/** Sections of one family, by human names (hero, docs-hero, on-demand-hero): one type. */
function mergeFamilies(p, changes) {
  for (const family of FAMILIES) {
    const ms = candidates(p).filter((m) => familyOf(m.name) === family);
    const names = ms.length > 1 ? coherent(p, ms).map((m) => m.name) : [];
    if (names.length < 2) continue;
    const pages = pagesOf(p, names);
    const r = mergeModels(p, names, family.name, family.title, `${names.length} ${family.name} sections (${few(names)}): one type, a record each.`);
    changes.push(`${names.length} ${family.title.toLowerCase()} sections ${onPages(pages)} (${few(names)}) → one ${family.title} type (${counted(r)})`);
  }
}

/**
 * The same component on several pages (its tag tree and parts alike, whatever its classes): one type. A
 * structure too small to say much (one link) counts only when the two also hold a record with the same text;
 * a model whose every record another model also holds, word for word, is that model's too.
 */
function mergeComponents(p, changes) {
  const textsOf = new Map(p.records.map((r) => [r.path, JSON.stringify(texts(r.data))]));
  const shown = (m) => new Set(p.records.filter((r) => r.model === m.name).map((r) => textsOf.get(r.path)).filter((t) => t !== '[]'));
  const within = (a, b) => shown(a).size > 0 && [...shown(a)].every((t) => shown(b).has(t));
  const ms = candidates(p).filter((m) => m.structure?.length);
  const same = (a, b) => within(a, b) || within(b, a) || (jaccard(new Set(a.structure), new Set(b.structure)) >= STRUCTURE
    && ((a.structure.length >= PARTS && b.structure.length >= PARTS) || [...shown(a)].some((t) => shown(b).has(t))));
  const seen = new Set();
  for (const m of ms) {
    if (seen.has(m.name)) continue;
    const group = [m];
    seen.add(m.name);
    for (let i = 0; i < group.length; i += 1) {
      for (const x of ms.filter((y) => !seen.has(y.name) && same(group[i], y))) { group.push(x); seen.add(x.name); }
    }
    const names = group.length > 1 ? coherent(p, group).map((x) => x.name) : [];
    if (names.length < 2) continue;
    const count = (n) => p.records.filter((r) => r.model === n).length;
    const want = [...names].sort((a, b) => Number(rawName(a)) - Number(rawName(b)) || count(b) - count(a))[0];
    const pages = pagesOf(p, names);
    const r = mergeModels(p, names, want, p.models.find((x) => x.name === want).title ?? titleOf(want), `${names.length} sections with the same structure (${few(names)}): one type, a record each.`, { variant: !names.some(rawName) });
    changes.push(`${names.length} sections with the same structure ${onPages(pages)} (${few(names)}) → one ${titleOf(r.name)} type (${counted(r)})`);
  }
}

/**
 * Collections about one entity, by human names (plan-name and plan-card, blog-post and featured-post): one
 * collection. Parts of the same items (as many records, on the same page, no field role in common) are zipped
 * into one record each.
 */
function mergeEntities(p, changes) {
  const { records, routesOf } = index(p);
  const groups = new Map();
  for (const m of candidates(p).filter((x) => !rawName(x.name) && entityOf(x.name))) groups.set(entityOf(m.name), [...(groups.get(entityOf(m.name)) ?? []), m]);
  for (const [entity, all] of groups) {
    if (all.length < 2) continue;
    const rs = all.map((m) => records.get(m.name));
    const routes = rs.map((x) => [...routesOf(x)].join());
    const fields = all.map((m) => Object.entries(m.schema.properties).map(([f, x]) => role(f, x)));
    const zip = rs.every((x) => x.length === rs[0].length) && routes.every((x) => x === routes[0] && !x.includes(','))
      && fields.every((f, i) => fields.every((g, j) => i === j || !f.some((x) => g.includes(x))));
    const ms = zip ? all : coherent(p, all);
    if (ms.length < 2) continue;
    const names = ms.map((m) => m.name);
    const sameEnd = ms.every((m) => tokens(m.name).at(-1) === tokens(ms[0].name).at(-1));
    const want = names.includes(entity) ? entity : sameEnd ? [...ms].sort((a, b) => records.get(b.name).length - records.get(a.name).length)[0].name : entity;
    const r = mergeModels(p, names, want, titleOf(want), `${names.join(', ')}: one ${entity}${zip ? ', each record holding its parts' : ''}.`, { zip });
    changes.push(`${names.join(', ')} → ${titleOf(r.name)} (${counted(r)}${zip ? ', parts of the same items joined' : ''})`);
  }
}

/** What Apply would write: content types and records. */
export function modelCounts(p) {
  const { kept } = index(p);
  const names = new Set(p.models.filter(kept).map((m) => m.name));
  return { types: names.size, records: p.records.filter((r) => names.has(r.model)).length };
}

/** The proposal with its near-certain merges done, and what changed: { proposal, changes: [text] }. */
export function consolidate(proposal) {
  const p = structuredClone(proposal);
  const changes = [];
  setAsideChrome(p, changes);
  setAsideEmpty(p, changes);
  setAside(p, changes);
  embedSplits(p, changes);
  mergeNumbered(p, changes);
  mergeFamilies(p, changes);
  mergeComponents(p, changes);
  mergeEntities(p, changes);
  embedItemLists(p, changes);
  return { proposal: p, changes };
}
