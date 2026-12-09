/*
 * The front door's config from a proposal (isomorphic: the CLI writes it to frontdoor/config.json,
 * the hosted runner to KV): the app's origin, the EW site, each page's bindings (approved records
 * only), and the Edge Delivery side (the site's aem.live, and the paths it serves).
 */
import { approved } from './proposal.js';

const plain = (v) => String(v).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

/**
 * For pages the crawl didn't read: each record's top-level text fields, by their exact text, so
 * the front door can find them on any page that shows them. Texts held by two records are left
 * out (which record it is would be a guess), and so are short ones ("Learn more").
 */
export function knownTexts(p, routes) {
  const labels = new Map(Object.values(routes).flat().map((b) => [`${b.path}|${b.field}`, b]));
  const byText = new Map();
  for (const r of p.records) {
    for (const [field, value] of Object.entries(r.data ?? {})) {
      const b = labels.get(`${r.path}|${field}`);
      if (typeof value !== 'string' || !b || !['text', 'richtext'].includes(b.aue)) continue;
      const text = plain(value);
      if (text.length < 12) continue;
      const seen = byText.get(text);
      byText.set(text, seen && seen.path !== r.path ? null : { text, path: r.path, field, aue: b.aue, label: b.label });
    }
  }
  return [...byText.values()].filter(Boolean);
}

/**
 * { origin, site, routes: { route: [{ selector, path, field, aue, label }] }, known: [{ text, path, field }],
 *   pages?: { route: { path, keys, types, templates, own } } }
 * A page record's section bindings also carry their section's key and the field under it (key, sub), so the
 * edge finds the value wherever an author moved the section, and pg: the page script marks them, not MARK.
 */
export function frontdoorConfig(proposal, { origin, edsRoutes = [] } = {}) {
  const p = approved(proposal);
  const titles = new Map(p.models.flatMap((m) => Object.entries(m.schema.properties).map(([f, prop]) => [`${m.name}.${f}`, prop.title ?? f])));
  const records = new Map(p.records.map((r) => [r.path, r]));
  const pages = Object.fromEntries((p.pages ?? []).filter((x) => records.has(x.path))
    .map(({ route, path, keys, types, templates, own }) => [route, { path, keys, types, templates, own }]));
  const routes = {};
  for (const b of p.bindings) {
    const section = /^sections\/(\d+)\/(.+)$/.exec(b.field);
    const key = section && pages[b.route]?.path === b.path ? records.get(b.path).data.sections?.[section[1]]?._key : null;
    (routes[b.route] ??= []).push({
      // the element in the server's HTML (what the edge rewrites); else the hydrated page's selector
      selector: b.ssr ?? b.selector, path: b.path, field: b.field, aue: b.aue ?? null,
      // the same element in the hydrated page (React re-renders and drops edge markup), and what it showed
      dom: b.selector, sample: String(b.sample ?? '').slice(0, 80),
      label: titles.get(`${records.get(b.path)?.model}.${String(b.field).split('/')[0]}`) ?? b.field,
      ...(key ? { key, sub: section[2], ...(pages[b.route].keys[key] ? { pg: true } : {}) } : {}),
    });
  }
  return {
    origin: origin ?? new URL(p.app.url).origin,
    site: `${p.site.org}/${p.site.site}`,
    routes,
    known: knownTexts(p, routes),
    // Edge Delivery side by side, on the same domain: these paths come from the site's aem.live
    eds: { origin: `https://main--${p.site.site}--${p.site.org}.aem.live`, routes: edsRoutes },
    ...(Object.keys(pages).length ? { pages } : {}),
  };
}

