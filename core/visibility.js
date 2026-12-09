/*
 * SEO and AI visibility of one page, for EW Headless's Visibility tab (isomorphic, no dependencies).
 * findings() reads the page's HTML as served (what a crawler that runs no JavaScript sees) and, when the
 * rendered text is known (the crawl's capture), how much of it is in that HTML: AI readability.
 * A finding may carry a fix for a page field: title, description, or the headline (the h1) block field.
 *
 * Outside providers (brand visibility, Semrush) add findings only when their env vars are set;
 * without them they're off and say so. See docs/visibility.md.
 */
import { textWithoutJs } from './crawl.js';

export const TITLE_MAX = 60;
export const TITLE_MIN = 15;
export const DESCRIPTION_MAX = 160;
export const DESCRIPTION_MIN = 50;
export const READABLE_MIN = 60;

const decode = (s) => String(s ?? '')
  .replace(/&amp;/g, '&').replace(/&#x27;|&#39;/g, "'").replace(/&quot;/g, '"').replace(/&nbsp;/g, ' ')
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>');
const plain = (s) => decode(String(s ?? '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
const attr = (tag, name) => {
  const m = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(tag);
  return m ? decode(m[1] ?? m[2] ?? m[3]) : null;
};
const tags = (html, name) => [...html.matchAll(new RegExp(`<${name}\\b[^>]*>`, 'gi'))].map((m) => m[0]);
const metaNamed = (html, name) => tags(html, 'meta').find((t) => (attr(t, 'name') ?? '').toLowerCase() === name);

/** A shorter text that ends on a whole word. */
function clip(text, max) {
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1);
  return `${cut.slice(0, cut.lastIndexOf(' ') > max / 2 ? cut.lastIndexOf(' ') : cut.length).replace(/[\s,;:.-]+$/, '')}…`;
}

/** The page's parts a crawler reads first. */
export function readPage(html) {
  const body = html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>|<!--[\s\S]*?-->/gi, ' ');
  const title = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(body);
  const description = metaNamed(body, 'description');
  const robots = metaNamed(body, 'robots');
  const headings = [...body.matchAll(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi)].map((m) => ({ level: Number(m[1]), text: plain(m[2]) }));
  const paragraph = [...body.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)].map((m) => plain(m[1])).find((t) => t.length >= 40);
  return {
    title: title ? plain(title[1]) : null,
    description: description ? (attr(description, 'content') ?? '').trim() : null,
    robots: robots ? attr(robots, 'content') ?? '' : '',
    canonical: tags(body, 'link').some((t) => /(^|\s)canonical(\s|$)/i.test(attr(t, 'rel') ?? '') && attr(t, 'href')),
    jsonLd: /<script\b[^>]*type\s*=\s*["']?application\/ld\+json/i.test(html),
    headings,
    imagesWithoutAlt: tags(body, 'img').filter((t) => !/\balt\s*=/i.test(t)).length,
    paragraph: paragraph ?? null,
  };
}

const lower = (s) => s.toLowerCase().replace(/\s+/g, ' ').trim();

/**
 * AI readability: the share (0-100) of the rendered page's visible text that's in the HTML as served,
 * by its sentences and lines (4 characters or more). null without rendered text.
 */
export function readableShare(html, renderedText) {
  if (!renderedText?.trim()) return null;
  const raw = lower(textWithoutJs(html));
  const parts = renderedText.split(/\n+|(?<=[.!?])\s+/).map(lower).filter((p) => p.length >= 4);
  const total = parts.reduce((n, p) => n + p.length, 0);
  if (!total) return null;
  const hit = parts.filter((p) => raw.includes(p)).reduce((n, p) => n + p.length, 0);
  return Math.round((hit / total) * 100);
}

/** A crawled route's visible text after scripts ran (capture.json's elements), one line per element. */
export const renderedTextOf = (route) => (route?.elements ?? [])
  .filter((e) => e.kind !== 'image' && typeof e.text === 'string')
  .map((e) => plain(e.text))
  .filter(Boolean)
  .join('\n');

const finding = (id, severity, title, detail, fix) => ({ id, severity, title, detail, ...(fix ? { fix } : {}) });

function titleFindings(p) {
  const h1 = p.headings.find((h) => h.level === 1)?.text;
  if (!p.title) return [finding('title-missing', 'high', 'The page has no title', 'Search results and AI answers show the title first.', { field: 'title', ...(h1 ? { value: clip(h1, TITLE_MAX) } : {}) })];
  if (p.title.length > TITLE_MAX) return [finding('title-long', 'medium', `The title is ${p.title.length} characters`, `Search results cut titles after about ${TITLE_MAX} characters: "${p.title}".`, { field: 'title', value: clip(p.title, TITLE_MAX) })];
  if (p.title.length < TITLE_MIN) return [finding('title-short', 'low', `The title is only ${p.title.length} characters`, `"${p.title}" says little about the page; aim for ${TITLE_MIN}-${TITLE_MAX}.`, { field: 'title' })];
  return [];
}

function descriptionFindings(p) {
  const suggestion = p.paragraph ? { value: clip(p.paragraph, DESCRIPTION_MAX) } : {};
  if (!p.description) return [finding('description-missing', 'high', 'The page has no meta description', 'Search engines and AI answers write their own summary without one.', { field: 'description', ...suggestion })];
  const n = p.description.length;
  if (n > DESCRIPTION_MAX) return [finding('description-long', 'low', `The description is ${n} characters`, `Search results cut it after about ${DESCRIPTION_MAX}.`, { field: 'description', value: clip(p.description, DESCRIPTION_MAX) })];
  if (n < DESCRIPTION_MIN) return [finding('description-short', 'low', `The description is only ${n} characters`, `Aim for ${DESCRIPTION_MIN}-${DESCRIPTION_MAX}: "${p.description}".`, { field: 'description', ...suggestion })];
  return [];
}

function headingFindings(p) {
  const out = [];
  const h1s = p.headings.filter((h) => h.level === 1);
  if (!h1s.length) out.push(finding('h1-missing', 'high', 'The page has no main heading (h1)', 'Crawlers and AI read the h1 as what the page is about.', { field: 'headline', ...(p.title ? { value: p.title } : {}) }));
  else if (h1s.length > 1) out.push(finding('h1-many', 'medium', `The page has ${h1s.length} main headings (h1)`, `Keep one: ${h1s.map((h) => `"${h.text}"`).join(', ')}.`));
  const skips = [];
  p.headings.forEach((h, i) => {
    const before = p.headings[i - 1];
    if (before && h.level > before.level + 1) skips.push(`h${before.level} → h${h.level} ("${h.text}")`);
  });
  if (skips.length) out.push(finding('heading-order', 'low', 'Headings skip a level', `${skips.slice(0, 3).join('; ')}${skips.length > 3 ? `; ${skips.length - 3} more` : ''}.`));
  return out;
}

/**
 * The page's findings, most serious first.
 *   html          the page as served
 *   url           its address (for the details)
 *   renderedText  optional: its visible text after scripts ran (the crawl's capture)
 *   robotsHeader  optional: the X-Robots-Tag response header
 */
export function findings({ html, url, renderedText, robotsHeader = '' }) {
  const p = readPage(String(html ?? ''));
  const out = [...titleFindings(p), ...descriptionFindings(p), ...headingFindings(p)];
  if (/noindex/i.test(`${p.robots} ${robotsHeader}`)) {
    const where = /noindex/i.test(p.robots) ? 'its robots meta tag' : 'its X-Robots-Tag header';
    out.push(finding('noindex', 'high', 'Search engines are told not to index the page', `${url ?? 'The page'} says noindex in ${where}.`));
  }
  if (!p.canonical) out.push(finding('canonical-missing', 'low', 'The page has no canonical link', 'Without it, copies of the page (query strings, other hosts) compete with it.'));
  if (!p.jsonLd) out.push(finding('structured-data-missing', 'medium', 'The page has no structured data', 'JSON-LD (application/ld+json) tells search and AI what the page is: an article, a product, an organization.'));
  if (p.imagesWithoutAlt) out.push(finding('images-alt', 'medium', `${p.imagesWithoutAlt} image${p.imagesWithoutAlt === 1 ? ' has' : 's have'} no alt text`, 'Crawlers and screen readers read alt text, not pictures.'));
  const share = readableShare(String(html ?? ''), renderedText);
  if (share != null && share < READABLE_MIN) {
    out.push(finding('ai-readability', 'high', `AI crawlers read ${share}% of the page`, `Only ${share}% of the text people see is in the HTML before scripts run; GPTBot, ClaudeBot and PerplexityBot don't run them.`));
  }
  const rank = { high: 0, medium: 1, low: 2 };
  return out.sort((a, b) => rank[a.severity] - rank[b.severity]);
}

const WEIGHT = { high: 20, medium: 8, low: 3 };

/** 0-100: 100 less each finding's weight. */
export const visibilityScore = (list) => Math.max(0, 100 - list.reduce((n, f) => n + (WEIGHT[f.severity] ?? 0), 0));

/*
 * Outside providers, off unless their env vars are set. Each run(url, env, fetchFn) returns findings
 * in the same shape (and never invents any: an error is reported as one).
 */
export const PROVIDERS = [
  {
    id: 'brand-visibility',
    name: 'Adobe LLM Optimizer (brand visibility)',
    env: ['LLMO_API_URL', 'LLMO_API_KEY'],
    async run(url, env, fetchFn) {
      const res = await fetchFn(`${env.LLMO_API_URL.replace(/\/$/, '')}?url=${encodeURIComponent(url)}`, { headers: { Authorization: `Bearer ${env.LLMO_API_KEY}` } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = await res.json();
      return (Array.isArray(body?.findings) ? body.findings : [])
        .filter((f) => f?.title && ['high', 'medium', 'low'].includes(f.severity))
        .map((f, i) => finding(`brand-visibility-${f.id ?? i}`, f.severity, String(f.title), String(f.detail ?? '')));
    },
  },
  {
    id: 'semrush',
    name: 'Semrush',
    env: ['SEMRUSH_API_KEY'],
    async run(url, env, fetchFn) {
      const q = new URLSearchParams({
        type: 'url_organic', key: env.SEMRUSH_API_KEY, url, database: env.SEMRUSH_DATABASE || 'us', display_limit: '5', export_columns: 'Ph,Po,Nq',
      });
      const res = await fetchFn(`https://api.semrush.com/?${q}`);
      const text = await res.text();
      if (!res.ok || /^ERROR/.test(text)) {
        if (/NOTHING FOUND/.test(text)) return [finding('semrush-no-keywords', 'medium', 'Semrush finds no keywords this page ranks for', `${url} isn't in Semrush's top 100 results for any tracked keyword.`)];
        throw new Error(text.trim().slice(0, 120) || `HTTP ${res.status}`);
      }
      const rows = text.trim().split(/\r?\n/).slice(1).map((l) => l.split(';')).filter((r) => r[0]);
      return rows.length ? [finding('semrush-keywords', 'low', `Ranks for ${rows.map((r) => `"${r[0]}" (#${r[1]})`).join(', ')}`, `Semrush's top keywords for ${url}, with their positions and monthly searches: ${rows.map((r) => `${r[0]} ${r[2]}`).join(', ')}.`)] : [];
    },
  },
];

/** Each provider with whether it's on (all its env vars set). */
export const providerStatus = (env = {}) => PROVIDERS.map(({ id, name, env: keys }) => ({ id, name, on: keys.every((k) => env[k]), needs: keys }));

/** The findings of every provider that's on; a provider's error is one low finding, not a failure. */
export async function providerFindings(url, env = {}, fetchFn = fetch) {
  const on = PROVIDERS.filter((p) => p.env.every((k) => env[k]));
  const lists = await Promise.all(on.map((p) => p.run(url, env, fetchFn)
    .catch((e) => [finding(`${p.id}-error`, 'low', `${p.name} didn't answer`, e.message)])));
  return lists.flat();
}
