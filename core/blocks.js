/*
 * The block catalog: one entry per section model of the page model (its $defs), with the place on a
 * crawled page that shows it best, for a thumbnail in EW Headless's block picker. Pure and isomorphic.
 *
 *   instance   a section of a page record: the union of the capture boxes of its bindings' elements
 *              on its route (by selector)
 *   best       per model: at least MIN_W × MIN_H; the most fields found on the page, then the widest,
 *              then the tallest (up to MAX_H), then the first
 *   box        its top MAX_H px, padded by PAD and clamped to the page
 *
 * A model without a usable instance gets no screenshot or box: the picker shows its icon.
 */

export const MIN_W = 200;
export const MIN_H = 60;
export const MAX_H = 900;
export const PAD = 16;
const PAGE_WIDTH = 1280; // the crawl's viewport

/** The page model: the one whose `sections` lists its $defs (oneOf), or null. */
function pageModelOf(proposal) {
  return proposal.models.find((m) => Array.isArray(m.schema?.properties?.sections?.items?.oneOf) && m.schema.$defs) ?? null;
}

const refName = (v) => String(v?.$ref ?? '').split('/').pop();

/** A box inside the page: { w, h }. Null when nothing of it is left. */
export function clampBox(box, page) {
  const x = Math.max(0, Math.round(box.x));
  const y = Math.max(0, Math.round(box.y));
  const w = Math.min(Math.round(box.x + box.w), page.w) - x;
  const h = Math.min(Math.round(box.y + box.h), page.h) - y;
  return w > 0 && h > 0 ? { x, y, w, h } : null;
}

/** The smallest box around all of them, or null. */
export function unionBox(boxes) {
  const ok = boxes.filter((b) => b && b.w > 0 && b.h > 0);
  if (!ok.length) return null;
  const x = Math.min(...ok.map((b) => b.x));
  const y = Math.min(...ok.map((b) => b.y));
  return { x, y, w: Math.max(...ok.map((b) => b.x + b.w)) - x, h: Math.max(...ok.map((b) => b.y + b.h)) - y };
}

/** Each route's elements by selector, and its page size (its own when the capture has one). */
function routesOf(capture) {
  return new Map((capture?.routes ?? []).map((r) => {
    const els = new Map((r.elements ?? []).filter((e) => e.box).map((e) => [e.selector, e.box]));
    const bottom = Math.max(0, ...[...els.values()].map((b) => b.y + b.h));
    const page = r.size ?? { w: PAGE_WIDTH, h: bottom };
    return [r.route, { screenshot: r.screenshot, els, page }];
  }));
}

/** Every section of every page record: { model, route, screenshot, box, fields }. */
function instancesOf(proposal, model, routes) {
  const out = [];
  for (const record of proposal.records.filter((r) => r.model === model.name)) {
    (record.data?.sections ?? []).forEach((s, i) => {
      const prefix = `sections/${i}/`;
      const bindings = proposal.bindings.filter((b) => b.path === record.path && b.field.startsWith(prefix));
      const route = bindings[0]?.route ?? record.data.route;
      const at = routes.get(route);
      const found = bindings.filter((b) => b.route === route && at?.els.has(b.selector));
      out.push({
        model: s._type, route, screenshot: at?.screenshot, page: at?.page,
        box: unionBox(found.map((b) => at.els.get(b.selector))),
        fields: new Set(found.map((b) => b.field)).size,
      });
    });
  }
  return out;
}

const usable = (i) => i.box && i.screenshot && i.box.w >= MIN_W && i.box.h >= MIN_H;
const better = (a, b) => (b.fields - a.fields) || (b.box.w - a.box.w) || (Math.min(b.box.h, MAX_H) - Math.min(a.box.h, MAX_H));

/** The best instance's box: its top MAX_H px, padded, inside the page. */
function thumbBox(i) {
  const { x, y, w } = i.box;
  const h = Math.min(i.box.h, MAX_H);
  return clampBox({ x: x - PAD, y: y - PAD, w: w + 2 * PAD, h: h + 2 * PAD }, i.page);
}

/**
 * The page model's section models, each with where it is shown best:
 * [{ name, title, description, route?, screenshot?, box? }], in the oneOf's order.
 */
export function blockCatalog(proposal, capture) {
  const model = pageModelOf(proposal);
  if (!model) return [];
  const routes = routesOf(capture);
  const all = instancesOf(proposal, model, routes);
  return model.schema.properties.sections.items.oneOf.map(refName).filter((name) => model.schema.$defs[name]).map((name) => {
    const def = model.schema.$defs[name];
    const mine = all.filter((i) => i.model === name);
    const best = mine.filter(usable).sort(better)[0];
    const route = best?.route ?? mine[0]?.route;
    const entry = { name, title: def.title ?? name, description: def.description ?? (route ? `As on ${route}` : '') };
    if (route) entry.route = route;
    const box = best && thumbBox(best);
    return box ? { ...entry, screenshot: best.screenshot, box } : entry;
  });
}

/** The catalog EW Headless reads at `<root>/.blocks.json`: { blocks: [{ name, title, description, thumbnail? }] }. */
export function catalogJson(entries, thumbnails = {}) {
  return {
    blocks: entries.map(({ name, title, description }) => ({ name, title, description, ...(thumbnails[name] ? { thumbnail: thumbnails[name] } : {}) })),
  };
}
