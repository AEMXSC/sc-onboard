/*
 * AI readability: how much of an app's content a crawler that doesn't run JavaScript
 * (GPTBot, ClaudeBot, PerplexityBot, most SEO tools) can read. For every value the proposal
 * binds on a route, is it in that route's HTML as served, before any script runs?
 *
 * Measured on the crawl before onboarding, and again on the app after its PR: records read
 * on the server put the content in the HTML.
 */
import { norm } from './values.js';

const TEXT_AUE = new Set(['text', 'richtext']);

/** { overall: { hit, total, pct }, routes: [{ route, hit, total, pct, missing: [sample] }] } */
export function readability(capture, proposal) {
  const raw = new Map(capture.routes.map((r) => [r.route, norm(r.rawText)]));
  const byRoute = new Map();
  for (const b of proposal.bindings) {
    if (!TEXT_AUE.has(b.aue) || !raw.has(b.route)) continue;
    const value = norm(b.sample);
    if (value.length < 4) continue;
    if (!byRoute.has(b.route)) byRoute.set(b.route, { route: b.route, hit: 0, total: 0, missing: [] });
    const r = byRoute.get(b.route);
    r.total += 1;
    if (raw.get(b.route).includes(value.slice(0, 120))) r.hit += 1;
    else r.missing.push(String(b.sample).replace(/<[^>]+>/g, '').slice(0, 80));
  }
  const routes = [...byRoute.values()].map((r) => ({ ...r, pct: r.total ? Math.round((r.hit / r.total) * 100) : 100 }));
  const hit = routes.reduce((n, r) => n + r.hit, 0);
  const total = routes.reduce((n, r) => n + r.total, 0);
  return { overall: { hit, total, pct: total ? Math.round((hit / total) * 100) : 100 }, routes };
}

/** One line per route, for the CLI. */
export function formatReadability({ overall, routes }) {
  return [
    `AI readability (text in the HTML without JavaScript): ${overall.pct}% (${overall.hit}/${overall.total})`,
    ...routes.map((r) => `  ${r.route.padEnd(36)} ${String(r.pct).padStart(3)}%${r.missing.length ? `  missing e.g. "${r.missing[0]}"` : ''}`),
  ].join('\n');
}
