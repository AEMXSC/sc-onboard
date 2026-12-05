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

/** { origin, site, routes: { route: [{ selector, path, field, aue, label }] }, known: [{ text, path, field }] } */
export function frontdoorConfig(proposal, { origin, edsRoutes = [] } = {}) {
  const p = approved(proposal);
  const titles = new Map(p.models.flatMap((m) => Object.entries(m.schema.properties).map(([f, prop]) => [`${m.name}.${f}`, prop.title ?? f])));
  const modelOf = new Map(p.records.map((r) => [r.path, r.model]));
  const routes = {};
  for (const b of p.bindings) {
    (routes[b.route] ??= []).push({
      // the element in the server's HTML (what the edge rewrites); else the hydrated page's selector
      selector: b.ssr ?? b.selector, path: b.path, field: b.field, aue: b.aue ?? null,
      // the same element in the hydrated page (React re-renders and drops edge markup), and what it showed
      dom: b.selector, sample: String(b.sample ?? '').slice(0, 80),
      label: titles.get(`${modelOf.get(b.path)}.${String(b.field).split('/')[0]}`) ?? b.field,
    });
  }
  return {
    origin: origin ?? new URL(p.app.url).origin,
    site: `${p.site.org}/${p.site.site}`,
    routes,
    known: knownTexts(p, routes),
    // Edge Delivery side by side, on the same domain: these paths come from the site's aem.live
    eds: { origin: `https://main--${p.site.site}--${p.site.org}.aem.live`, routes: edsRoutes },
  };
}

