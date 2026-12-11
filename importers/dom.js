/*
 * The DOM importer: a crawl (runner/capture.mjs) → a proposal. Deterministic; facts in,
 * candidates out. The run's judgment step may rename, retype and re-decide afterwards.
 *
 *   units      every component instance on every route: a run of look-alike siblings (cards)
 *              gives one unit per item; anything else one unit per section
 *   lists      look-alike items with no image and no link (FAQ entries) stay inside their
 *              section as a list field, not records of their own
 *   merge      a card linking to a page on this app is the same record as that page's main
 *              component (a post card and the post), matched by route
 *   reference  a component repeated on those detail pages (the author card) becomes its own
 *              collection, referenced from the detail record
 *   live data  text the browser fetched from a JSON API that isn't a CMS is skipped
 *   changing   a field whose text changed between the crawl's two reads (live or personalized) is skipped
 *   chrome     header and footer default to skip; a person can flip them to a singleton
 *   split      a list of more than SPLIT_AT items with two or more fields each (a wall of logos)
 *              becomes a collection of its own, and the list a list of references to its records
 */
import { emptyProposal, slugify } from '../core/proposal.js';
import { aueType, objectSchema, propertyFor as schemaProperty } from '../core/schema-map.js';
import { cleanHtml, norm, originalImage } from '../core/values.js';
import { camel, classesOf, fieldName, inferKind, modelName, plural, storedValue, unique } from './infer.js';
import { propertyFor } from './stardust-names.js';

const CMS_ENDPOINT = /contentful|ctfassets|contentstack|sanity\.io|graphql|execute\.json|\/api\/cms|da\.live|aem\.(page|live)|adobeaemcloud/i;
const HEADING = /^h[1-4]$/;
const SPLIT_AT = 8;
/** Why site chrome is set aside (core/consolidate.js says the same for chrome found by its text). */
export const CHROME_REASON = 'Site header or footer: usually kept in code. Make it a singleton to manage it as content.';
/** A binding's sample: the value as plain text (what the page shows), for review and readability. */
const sampleOf = (v) => String(v).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160);

/** Endpoints the app calls in the browser, split into CMS-like and other (live data). */
export function classifyEndpoints(endpoints = []) {
  return endpoints.map((e) => ({ ...e, cms: CMS_ENDPOINT.test(e.url) }));
}

/** Elements whose text came from a non-CMS JSON API in the browser and isn't in the no-JS HTML. */
function liveElements(capture) {
  const live = classifyEndpoints(capture.endpoints).filter((e) => !e.cms && e.sample);
  const hits = new Map();
  for (const r of capture.routes) {
    for (const el of r.elements) {
      if (el.kind !== 'text' || r.rawText.includes(el.text)) continue;
      const from = live.find((e) => e.sample.includes(JSON.stringify(el.text).slice(1, -1)));
      if (from) hits.set(`${r.route}|${el.selector}`, from.url);
    }
  }
  return hits;
}

const variantOf = (signature) => {
  const cls = classesOf(signature);
  const v = cls.map((c) => cls.map((base) => (c.startsWith(`${base}-`) ? c.slice(base.length + 1) : null)).find(Boolean)).find(Boolean);
  return v ?? null;
};

/** Every component instance on every route, with what it shows. */
function buildUnits(capture, live) {
  const units = new Map();
  for (const r of capture.routes) {
    for (const el of r.elements) {
      if (live.has(`${r.route}|${el.selector}`)) continue;
      const isItem = Boolean(el.item);
      const type = isItem ? `item:${el.item.signature}@${el.section.signature}` : `section:${el.section.signature}@${el.landmark}`;
      const key = isItem ? `${r.route}|${el.item.container}#${el.item.index}` : `${r.route}|${el.section.selector}`;
      if (!units.has(key)) {
        units.set(key, {
          key, type, route: r.route, screenshot: r.screenshot, landmark: el.landmark, isItem,
          signature: isItem ? el.item.signature : el.section.signature,
          parentKey: isItem ? `${r.route}|${el.section.selector}` : null,
          sectionSignature: el.section.signature,
          elements: [],
        });
      }
      units.get(key).elements.push(el);
    }
  }
  return [...units.values()];
}

/** A unit's observations: [{ key, source, value, el, role }], plus its detail route or link. */
function observe(unit, origin) {
  const obs = [];
  const texts = new Set(unit.elements.filter((e) => e.kind === 'text').map((e) => e.text));
  const hrefs = unit.elements.map((e) => e.href ?? null);
  const internal = [...new Set(hrefs.filter((h) => h && h.startsWith(origin)).map((h) => new URL(h).pathname))];
  const external = [...new Set(hrefs.filter((h) => h && !h.startsWith(origin)))];
  const sharedExternal = external.length === 1 && hrefs.every((h) => h === external[0]) ? external[0] : null;
  // a card in the main content linking to another page of the app (nav links are not cards)
  unit.detailRoute = unit.landmark === 'main' && internal.length === 1 && internal[0] !== unit.route && !sharedExternal ? internal[0] : null;
  for (const el of unit.elements) {
    const k = unit.isItem ? el.item.rel : el.rel;
    if (el.kind === 'image') {
      obs.push({ key: `${k}|image`, source: 'image', value: originalImage(el.src), el });
      if (el.alt && !texts.has(el.alt)) obs.push({ key: `${k}|alt`, source: 'text', value: el.alt, el, role: 'alt' });
    } else if (el.kind === 'rich') {
      // the page's HTML as content (formatting only); a block that's only styling wrappers is plain text
      const html = cleanHtml(el.html);
      obs.push(/<[a-z]/i.test(html) ? { key: `${k}|rich`, source: 'rich', value: html, el } : { key: `${k}|text`, source: 'text', value: html, el });
    } else if (/^\d{4}-\d{2}-\d{2}/.test(el.datetime ?? '')) {
      // a <time> holding a duration ("PT2S") or a time of day is text, not a date
      obs.push({ key: `${k}|date`, source: 'date', value: el.datetime.slice(0, 10), el });
    } else {
      const ownLink = el.tag === 'a' && el.href && !el.href.startsWith(origin) && !sharedExternal;
      obs.push({ key: `${k}|text`, source: 'text', value: el.html ? cleanHtml(el.html) : el.text, el, role: ownLink ? 'label' : undefined });
      if (ownLink) obs.push({ key: `${k}|url`, source: 'url', value: el.href, el, role: 'url', hidden: true });
    }
  }
  if (sharedExternal) obs.push({ key: 'unit|url', source: 'url', value: sharedExternal, el: unit.elements[0], role: 'url', hidden: true, name: 'url' });
  const variant = variantOf(unit.signature);
  if (variant) obs.push({ key: 'unit|variant', source: 'variant', value: variant, el: unit.elements[0], hidden: true, name: 'variant' });
  unit.obs = obs;
  unit.link = sharedExternal;
  return unit;
}

const fingerprint = (u) => JSON.stringify([u.type, ...u.obs.map((o) => [o.key, o.value]).sort(), ...(u.lists ?? []).map((l) => l.items.map((i) => i.obs.map((o) => o.value)))]);

/** Same type, same values on several routes (a promo shown twice): one record, bound everywhere. */
function dedupe(units) {
  const out = new Map();
  for (const u of units) {
    const fp = fingerprint(u);
    if (out.has(fp)) out.get(fp).copies.push(u);
    else out.set(fp, { ...u, copies: [u] });
  }
  return [...out.values()];
}

/** Proposes models, records, bindings and decisions from a crawl. `stardust`: readStardust()'s result, to name models and fields. */
const LEGAL = /^\/(privacy|privacy-policy|terms|terms-of-(use|service)|tos|cookies?|cookie-policy|legal|imprint|impressum|disclaimer|gdpr|accessibility|accessibility-statement)(\/|$)/i;

export function importDom(capture, { org, site, root, name }, { stardust = null } = {}) {
  const origin = new URL(capture.url).origin;
  const proposal = emptyProposal({ url: capture.url, name, org, site, root });
  proposal.sources.push({ kind: 'dom', label: `Page crawl of ${capture.url} (${capture.routes.length} pages)` });
  const live = liveElements(capture);
  const units = buildUnits(capture, live).map((u) => observe(u, origin));

  // lists: look-alike items with no image and no link stay inside their section
  const isListItem = (u) => u.isItem && !u.obs.some((o) => o.source === 'image' || o.source === 'url') && !u.detailRoute;
  const byKey = new Map(units.map((u) => [u.key, u]));
  for (const u of units.filter(isListItem)) {
    const parent = byKey.get(u.parentKey) ?? (() => {
      const p = observe({ key: u.parentKey, type: `section:${u.sectionSignature}@${u.landmark}`, route: u.route, screenshot: u.screenshot, landmark: u.landmark, isItem: false, signature: u.sectionSignature, elements: [] }, origin);
      byKey.set(p.key, p); units.push(p); return p;
    })();
    parent.lists ??= [];
    let list = parent.lists.find((l) => l.signature === u.signature);
    if (!list) parent.lists.push(list = { signature: u.signature, items: [] });
    list.items.push(u);
  }
  let records = dedupe(units.filter((u) => !isListItem(u) && (u.obs.length || u.lists?.length)));

  // one-off headings (a section showing only a title): fields of a per-page record
  const headingOnly = (u) => !u.isItem && !u.lists && u.obs.length === 1 && HEADING.test(u.obs[0].el.tag) && u.landmark === 'main';
  const pages = new Map();
  for (const u of records.filter(headingOnly)) {
    for (const c of u.copies) {
      if (!pages.has(c.route)) pages.set(c.route, { key: `page|${c.route}`, type: 'page', route: c.route, screenshot: c.screenshot, landmark: 'main', isItem: false, signature: 'page', obs: [], copies: [] });
      const page = pages.get(c.route);
      page.obs.push({ ...c.obs[0], key: `${modelName(c.signature, 'section')}|title`, name: `${camel(modelName(c.signature, 'section'))}Title` });
      page.copies.push(c);
    }
  }
  records = records.filter((u) => !headingOnly(u));
  for (const p of pages.values()) records.push({ ...p, copies: [p] });

  // merge: a card linking to a page of this app + that page's main component = one record
  const types = (rs) => [...new Set(rs.map((r) => r.type))];
  for (const a of types(records)) {
    const cards = records.filter((r) => r.type === a && r.detailRoute);
    if (cards.length < 2) continue;
    const detailRoutes = new Map(cards.map((c) => [c.detailRoute, c]));
    for (const b of types(records).filter((t) => t !== a && t !== 'page')) {
      const pagesOfB = records.filter((r) => r.type === b);
      const onDetail = pagesOfB.every((r) => r.copies.length === 1 && detailRoutes.has(r.route));
      const sameEntity = onDetail && pagesOfB.every((r) => {
        const card = detailRoutes.get(r.route);
        return r.obs.some((o) => card.obs.some((co) => norm(co.value) === norm(o.value) && norm(o.value)));
      });
      if (!sameEntity || !pagesOfB.length) continue;
      for (const r of pagesOfB) {
        const card = detailRoutes.get(r.route);
        for (const o of r.obs) {
          const same = card.obs.find((co) => co.source === o.source && norm(co.value) === norm(o.value));
          card.obs.push({ ...o, key: same ? same.key : `detail:${o.key}`, extraCopy: Boolean(same), route: r.route });
        }
        card.copies.push(...r.copies);
      }
      records = records.filter((r) => r.type !== b);
    }
  }

  // references: a component repeated on those detail pages (author card) → its own collection
  const refs = [];
  for (const c of types(records).filter((t) => t.startsWith('section:') && t.endsWith('@main'))) {
    const rs = records.filter((r) => r.type === c);
    const cards = records.filter((r) => r.detailRoute);
    const routesOf = (r) => r.copies.map((x) => x.route);
    const host = types(cards).find((t) => rs.every((r) => routesOf(r).every((rt) => cards.some((cd) => cd.type === t && cd.detailRoute === rt))));
    if (!host || rs.length < 2 && rs[0]?.copies.length < 2) continue;
    refs.push({ type: c, host });
  }

  if (stardust) proposal.sources.push({ kind: 'stardust', label: `Stardust components: ${[...stardust.components.keys()].join(', ')}` });
  return buildProposal(proposal, records, refs, live, capture, stardust);
}

/** The Stardust component most of these observations sit in, if any. */
function stardustOf(obs) {
  const counts = new Map();
  obs.forEach((o) => { const c = o.el?.stardust?.component; if (c) counts.set(c, (counts.get(c) ?? 0) + 1); });
  const [best] = [...counts].sort((a, b) => b[1] - a[1]);
  return best && best[1] * 2 >= obs.length ? best[0] : null;
}

/** A field's name and kind hint from the Stardust property its part fills. */
function stardustField(stardust, component, el, role) {
  const part = el?.stardust?.component === component ? el.stardust.part : null;
  const prop = part ? propertyFor(stardust.components, component, part) : null;
  if (!prop) return null;
  const base = camel(prop.name);
  const name = role === 'label' ? `${base}Label` : role === 'url' ? `${base}Url` : role === 'alt' ? `${base}Alt` : base;
  return { name, title: prop.description ?? null, kind: role ? null : prop.kind, options: prop.options };
}

/** A model name from a record's first heading (its first four words), or null when it has none. */
function headingName(record) {
  const h = record.obs.find((o) => /^h[1-4]$/i.test(o.el?.tag ?? '') && String(o.value ?? o.el?.text ?? '').trim());
  if (!h) return null;
  const words = String(h.value ?? h.el.text).replace(/<[^>]+>/g, ' ').toLowerCase().match(/[a-z0-9]+/g) ?? [];
  const base = words.slice(0, 4).join('-');
  return base ? `${base}-section` : null;
}

function buildProposal(proposal, records, refs, live, capture, stardust) {
  const takenModels = new Set();
  const itemNames = new Map(); // "model|list field" → a name for its items, from their class
  const models = new Map();
  const groups = [...new Set(records.map((r) => r.type))];
  for (const type of groups) {
    const rs = records.filter((r) => r.type === type);
    const sig = rs[0].signature;
    const component = stardust && type !== 'page' ? stardustOf(rs.flatMap((r) => r.obs)) : null;
    const fromClasses = modelName(sig, rs[0].landmark);
    // no meaningful class (Tailwind-only markup): name it after its section's heading, "Our process" → "our-process-section"
    const fromHeading = fromClasses === slugify(rs[0].landmark ?? '') ? headingName(rs[0]) : null;
    const name = unique(component ?? (type === 'page' ? 'page' : fromHeading ?? fromClasses), takenModels);
    const isRef = refs.some((x) => x.type === type);
    const kind = type === 'page' || rs.length > 1 || rs[0].isItem || rs[0].detailRoute || isRef ? 'collection' : 'singleton';
    models.set(type, {
      name, kind, records: rs, landmark: rs[0].landmark, component, title: component ? stardust.components.get(component).title : null,
    });
  }

  for (const [type, m] of models) {
    // fields: one per observation key, named and typed from every record's values
    const taken = new Set();
    const keys = new Map();
    for (const r of m.records) {
      for (const o of r.obs.filter((x) => !x.extraCopy)) {
        if (!keys.has(o.key)) keys.set(o.key, { obs: [], first: o });
        keys.get(o.key).obs.push(o);
      }
    }
    // a field whose every element changed between the crawl's two reads: live or personalized, left out
    for (const [key, { first }] of [...keys].filter(([, k]) => k.obs.every((o) => o.el?.changing && !o.hidden))) {
      keys.delete(key);
      const rs = m.records.filter((r) => r.obs.some((o) => o.key === key));
      rs.forEach((r) => { r.obs = r.obs.filter((o) => o.key !== key); });
      proposal.decisions.push({
        id: `changing-${m.name}-${slugify(fieldName(first.el, m.name, first.role), 30)}`, decision: 'skip', model: null, confidence: 0.8,
        routes: [...new Set(rs.map((r) => r.route))], selector: first.el.selector,
        reason: 'Changes between two reads of the page: live or personalized content',
        screenshot: rs[0]?.screenshot, box: first.el.box,
      });
    }
    const fields = {};
    const fieldOf = new Map();
    for (const [key, { obs, first }] of keys) {
      // unit-level fields (the card's own link, its variant) keep their names; parts take Stardust's
      const sd = m.component && !first.name ? stardustField(stardust, m.component, first.el, first.role) : null;
      const inferred = inferKind(obs, m.records.length);
      // a person picked a select field's options in Stardust: an enum of those, whatever the page shows
      const kind = sd?.kind === 'enum' && inferred === 'text' ? 'enum' : inferred;
      const fname = unique(sd?.name ?? first.name ?? fieldName(first.el, m.name, first.role), taken);
      const options = kind === 'enum' && sd?.options ? sd.options.map((v) => storedValue('enum', v)) : null;
      // what the page shows ("Best seller") snaps to the option it means ("bestseller")
      const snap = (v) => options?.find((x) => norm(x) === norm(v)) ?? v;
      const values = [...new Set([...(options ?? []), ...obs.map((o) => snap(storedValue(kind, o.value)))])];
      fields[fname] = { kind, ...(kind === 'enum' ? { values } : {}), title: sd?.title ?? fname.replace(/([A-Z])/g, ' $1').replace(/^./, (c) => c.toUpperCase()) };
      fieldOf.set(key, { fname, kind, snap });
    }
    // list fields (FAQ items)
    const listOf = new Map();
    for (const r of m.records) {
      for (const l of r.lists ?? []) {
        if (listOf.has(l.signature)) continue;
        const sub = {}; const subTaken = new Set(); const subOf = new Map();
        const all = m.records.flatMap((x) => (x.lists ?? []).filter((y) => y.signature === l.signature).flatMap((y) => y.items));
        for (const o of all.flatMap((i) => i.obs)) {
          if (subOf.has(o.key)) continue;
          const sameKey = all.flatMap((i) => i.obs.filter((x) => x.key === o.key));
          const kind = inferKind(sameKey, all.length);
          const fname = unique(fieldName(o.el, m.name, o.role), subTaken);
          sub[fname] = { kind, title: fname, ...(kind === 'enum' ? { values: [...new Set(sameKey.map((x) => storedValue(kind, x.value)))] } : {}) };
          subOf.set(o.key, { fname, kind });
        }
        const fname = unique(camel(plural(modelName(l.signature, 'item'))) === 'items' ? 'items' : 'items', taken);
        fields[fname] = { kind: 'list', fields: sub, title: 'Items' };
        listOf.set(l.signature, { fname, subOf });
        itemNames.set(`${m.name}|${fname}`, modelName(l.signature, 'item'));
      }
    }
    // references to collections shown on this model's detail pages
    for (const ref of refs.filter((x) => m.records.some((r) => r.type === x.host) && x.host === type)) {
      const target = models.get(ref.type);
      fields[unique(camel(target.name), taken)] = { kind: 'reference', schemas: [target.name], title: target.name };
      ref.field = Object.keys(fields).at(-1);
    }
    Object.assign(m, { fields, fieldOf, listOf, schema: objectSchema(fields) });
  }

  // records and bindings
  const { root } = proposal.site;
  const usedPaths = new Set();
  for (const [type, m] of models) {
    const folder = plural(m.name);
    for (const r of m.records) {
      const titleObs = r.obs.find((o) => o.source === 'text' && !o.role);
      const slugBase = r.detailRoute?.split('/').filter(Boolean).at(-1)
        ?? (r.link ? new URL(r.link).pathname.split('/').filter(Boolean).at(-1) : null)
        ?? (type === 'page' ? (r.route === '/' ? 'home' : slugify(r.route)) : null)
        ?? (m.kind === 'singleton' ? 'default' : null)
        ?? (titleObs ? slugify(titleObs.value.replace(/<[^>]+>/g, '')) : null)
        // no title: named after its image file ("arnel-hasanovic-…-unsplash")
        ?? slugify(String(r.obs.find((o) => o.source === 'image')?.value ?? '').split('?')[0].split('/').at(-1).replace(/\.[a-z0-9]+$/i, ''));
      let path = `${root}/${folder}/${slugify(slugBase)}`;
      for (let i = 2; usedPaths.has(path); i += 1) path = `${root}/${folder}/${slugify(slugBase)}-${i}`;
      usedPaths.add(path);
      r.path = path;
      const data = {};
      for (const o of r.obs.filter((x) => !x.extraCopy)) {
        const f = m.fieldOf.get(o.key);
        data[f.fname] = f.snap(storedValue(f.kind, o.value));
      }
      for (const l of r.lists ?? []) {
        const { fname, subOf } = m.listOf.get(l.signature);
        data[fname] = l.items.map((item) => Object.fromEntries(item.obs.map((o) => [subOf.get(o.key).fname, storedValue(subOf.get(o.key).kind, o.value)])));
        l.items.forEach((item, i) => item.obs.forEach((o) => {
          const sf = subOf.get(o.key);
          proposal.bindings.push({ route: item.route, selector: o.el.selector, ...(o.el.ssrSelector ? { ssr: o.el.ssrSelector } : {}), path, field: `${fname}/${i}/${sf.fname}`, aue: aueType(sf.kind), sample: sampleOf(o.value) });
        }));
      }
      proposal.records.push({ path, model: m.name, title: String(titleObs?.value ?? slugBase).replace(/<[^>]+>/g, '').slice(0, 120), data });
      for (const o of r.obs.filter((x) => !x.hidden)) {
        const f = m.fieldOf.get(o.extraCopy ? r.obs.find((x) => !x.extraCopy && x.source === o.source && norm(x.value) === norm(o.value))?.key ?? o.key : o.key);
        if (!f) continue;
        const route = o.route ?? r.copies.find((c) => c.elements?.includes(o.el))?.route ?? r.route;
        proposal.bindings.push({ route, selector: o.el.selector, ...(o.el.ssrSelector ? { ssr: o.el.ssrSelector } : {}), path, field: f.fname, aue: aueType(f.kind), sample: sampleOf(o.value) });
      }
      // the same record shown on other routes (deduped copies): bind each copy's elements too
      for (const c of r.copies.slice(1).filter((x) => x.type === r.type)) {
        c.obs.forEach((o) => {
          const f = m.fieldOf.get(o.key);
          if (f && !o.hidden && r.obs.some((x) => x.key === o.key)) proposal.bindings.push({ route: c.route, selector: o.el.selector, ...(o.el.ssrSelector ? { ssr: o.el.ssrSelector } : {}), path, field: f.fname, aue: aueType(f.kind), sample: sampleOf(o.value) });
        });
      }
    }
  }
  // reference values: the referenced record shown on the host record's detail page
  for (const ref of refs) {
    const host = models.get(ref.host); const target = models.get(ref.type);
    for (const r of host.records) {
      const shown = target.records.find((t) => t.copies.some((c) => c.route === r.detailRoute));
      if (shown) proposal.records.find((x) => x.path === r.path).data[ref.field] = shown.path;
    }
  }

  for (const m of models.values()) {
    const first = m.records[0];
    const chrome = m.landmark !== 'main';
    const routes = [...new Set(m.records.flatMap((r) => r.copies.map((c) => c.route)))];
    // only on legal pages (privacy, terms, cookies): boilerplate that usually stays as it is
    const legal = !chrome && routes.length > 0 && routes.every((r) => LEGAL.test(r));
    // every field changed between the two reads: nothing left to model
    const changed = !Object.keys(m.fields).length;
    proposal.models.push({ name: m.name, title: m.title ?? m.name.replace(/-/g, ' ').replace(/^./, (c) => c.toUpperCase()), kind: m.kind, folder: plural(m.name), schema: m.schema, fieldSources: Object.fromEntries(Object.keys(m.fields).map((f) => [f, 'dom'])), structure: structureOf(m), ...(m.component ? { namedBy: 'stardust' } : {}) });
    proposal.decisions.push({
      id: m.name,
      decision: chrome || legal || changed ? 'skip' : (m.kind === 'singleton' ? 'singleton' : 'model'),
      model: m.name,
      reason: changed ? 'Changes between two reads of the page: live or personalized content'
        : chrome ? CHROME_REASON
        : legal ? `Only on legal pages (${routes.join(', ')}): usually kept as they are. Make it a model to manage them as content.`
        : m.name === 'page' ? 'One-off headings, one record per page.'
          : `${m.records.length} ${m.kind === 'singleton' ? 'instance' : 'records'} on ${[...new Set(m.records.flatMap((r) => r.copies.map((c) => c.route)))].join(', ')}`,
      confidence: chrome ? 0.6 : legal ? 0.75 : m.name === 'page' ? 0.5 : m.kind === 'singleton' ? 0.75 : 0.85,
      routes,
      selector: first.elements?.[0]?.selector ?? first.obs[0]?.el.selector,
      screenshot: first.screenshot,
      box: boxOf(first.obs.map((o) => o.el)),
    });
  }
  for (const [where, endpoint] of live) {
    const [route, selector] = where.split('|');
    const el = capture.routes.find((r) => r.route === route).elements.find((e) => e.selector === selector);
    const id = `live-${slugify(el.cls || el.text, 30)}`;
    if (proposal.decisions.some((d) => d.id === id)) { proposal.decisions.find((d) => d.id === id).routes.push(route); continue; }
    proposal.decisions.push({
      id, decision: 'skip', model: null, confidence: 0.8, routes: [route], selector,
      reason: `"${el.text}" is loaded in the browser from ${new URL(endpoint).pathname}: live data, not content.`,
      screenshot: capture.routes.find((r) => r.route === route).screenshot, box: el.box,
    });
  }
  return splitLists(proposal, itemNames);
}

const titleOf = (name) => name.replace(/-/g, ' ').replace(/^./, (c) => c.toUpperCase());

/** "div.grid > a.block:nth-of-type(2)" → "div>a": a part's place in its component, whatever its classes. */
const tagPath = (rel) => String(rel ?? '').split(' > ').map((s) => s.trim().split(/[.:[#]/)[0]).filter(Boolean).join('>');

/** A component's structure: its tag, and each part's tag path and what it holds ("div>a:text"). The same component on another page, styled differently, has the same. */
function structureOf(m) {
  const parts = new Set();
  for (const r of m.records) {
    if (r.signature && r.type !== 'page') parts.add(`@${r.signature.split('.')[0]}`);
    for (const el of r.elements ?? []) parts.add(`${tagPath(r.isItem ? el.item.rel : el.rel)}:${el.kind}`);
    for (const l of r.lists ?? []) for (const i of l.items) for (const el of i.elements) parts.add(`list>${tagPath(el.item.rel)}:${el.kind}`);
  }
  return [...parts].sort();
}

/** Giant records made smaller: each list of more than SPLIT_AT items with two or more fields each is split out. */
function splitLists(p, itemNames) {
  for (const m of [...p.models]) {
    const records = p.records.filter((r) => r.model === m.name);
    for (const f of Object.keys(m.schema.properties)) {
      const items = (r) => (Array.isArray(r.data[f]) ? r.data[f] : []);
      const giant = (r) => items(r).length > SPLIT_AT && items(r).every((i) => Object.keys(i).length >= 2);
      if (records.some(giant)) splitList(p, m, f, itemNames.get(`${m.name}|${f}`));
    }
  }
  return p;
}

/** One list's items → records of a new collection; the list → references to them; bindings follow. */
function splitList(p, m, f, hint) {
  const base = !hint || hint === 'item' || hint === m.name ? `${m.name}-item` : hint;
  const names = new Set(p.models.map((x) => x.name)); const folders = new Set(p.models.map((x) => x.folder));
  let name = base;
  for (let i = 2; names.has(name) || folders.has(plural(name)); i += 1) name = `${base}${i}`;
  const folder = plural(name);
  const ref = camel(base);
  const list = unique(camel(plural(base)), new Set(Object.keys(m.schema.properties).filter((k) => k !== f)));
  const itemSchema = m.schema.properties[f].items;
  p.models.push({ name, title: titleOf(name), kind: 'collection', folder, schema: { type: 'object', properties: itemSchema.properties }, fieldSources: Object.fromEntries(Object.keys(itemSchema.properties).map((k) => [k, 'dom'])) });
  const rename = (o, v) => Object.fromEntries(Object.entries(o).map(([k, x]) => (k === f ? [list, v ?? x] : [k, x])));
  m.schema.properties = rename(m.schema.properties, schemaProperty('list', { title: titleOf(plural(name)), fields: { [ref]: { kind: 'reference', schemas: [name], title: titleOf(name) } } }));
  if (m.fieldSources) m.fieldSources = rename(m.fieldSources);

  const used = new Set(p.records.map((r) => r.path));
  const moved = new Map();
  for (const r of p.records.filter((x) => x.model === m.name)) {
    const refs = (r.data[f] ?? []).map((item, i) => {
      const title = sampleOf(Object.values(item).find((v) => typeof v === 'string' && sampleOf(v)) ?? `${name} ${i + 1}`);
      let path = `${p.site.root}/${folder}/${slugify(title)}`;
      for (let n = 2; used.has(path); n += 1) path = `${p.site.root}/${folder}/${slugify(title)}-${n}`;
      used.add(path);
      moved.set(`${r.path}|${i}`, path);
      p.records.push({ path, model: name, title: title.slice(0, 120), data: item });
      return { [ref]: path };
    });
    r.data = rename(r.data, refs);
  }
  p.bindings = p.bindings.map((b) => {
    const [head, i, ...rest] = String(b.field).split('/');
    const to = head === f && rest.length ? moved.get(`${b.path}|${i}`) : null;
    return to ? { ...b, path: to, field: rest.join('/') } : b;
  });
  const d = p.decisions.find((x) => x.model === m.name);
  p.decisions.push({
    ...d, id: name, model: name, decision: d?.decision === 'skip' ? 'skip' : 'model', follows: m.name, confidence: 0.8,
    reason: `${moved.size} items of the ${m.name} list, one record each: the list holds references to them.`,
  });
}

function boxOf(els) {
  const boxes = els.filter(Boolean).map((e) => e.box).filter(Boolean);
  if (!boxes.length) return null;
  const x = Math.min(...boxes.map((b) => b.x)); const y = Math.min(...boxes.map((b) => b.y));
  return { x, y, w: Math.max(...boxes.map((b) => b.x + b.w)) - x, h: Math.max(...boxes.map((b) => b.y + b.h)) - y };
}
