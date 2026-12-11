// Structured content from Adobe Experience Workspace: added to this app by SC Onboard.
// Records are read ON THE SERVER, so their content is in the HTML (search engines and AI
// crawlers read it), and SC Studio can edit them in place (data-content-path / data-aue-*).
// Adapted from AEMXSC/wknd-next src/lib/sc-delivery.ts.
//
//   SC_ORG, SC_SITE   the Experience Workspace site (org/site)
//   SC_ROOT           the records' folder in it ("/acme"): getPage reads <root>/pages/<route>
//   SC_DATA           SC Onboard's API, which resolves data-bound blocks (products from the site's catalog)
//   tier              "live" (published) by default; SC Studio opens the app with ?tier=preview
//
// The Structured Content API is an experimental worker, not a supported product API; that is
// why it is isolated here. Never POST to query.json from the app.

const SC_API = process.env.SC_API ?? 'https://sc-api.adobeaem.workers.dev';
const DA_SC = process.env.DA_SC ?? 'https://da-sc.adobeaem.workers.dev';
export const SC_ORG = process.env.SC_ORG ?? '__ORG__';
export const SC_SITE = process.env.SC_SITE ?? '__SITE__';
// the records' folder in the site (pages are read from <root>/pages/)
export const SC_ROOT = process.env.SC_ROOT ?? '__ROOT__';
const TIMEOUT_MS = 5000;

export type Tier = 'live' | 'preview';
export interface ScRecord<T = Record<string, unknown>> {
  path: string;
  metadata: { schemaName: string; title?: string };
  data: T;
}

/** The tier to read: ?tier=preview when SC Studio (or an author) asks for it. */
export function tierOf(searchParams?: Record<string, string | string[] | undefined>): Tier {
  return searchParams?.tier === 'preview' ? 'preview' : 'live';
}

class NotFound extends Error {}

async function getJson<T>(url: string): Promise<T> {
  const res = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (res.status === 404) throw new NotFound(url);
  if (!res.ok) throw new Error(`[sc] ${url} returned HTTP ${res.status}`);
  return (await res.json()) as T;
}

const recordUrl = (tier: Tier, path: string) => `${DA_SC}/${tier}/${SC_ORG}/${SC_SITE}${path.split('/').map(encodeURIComponent).join('/')}`;

/** One record by path (published, or previewed on the preview tier), or null. */
export async function getRecord<T = Record<string, unknown>>(path: string, tier: Tier = 'live'): Promise<ScRecord<T> | null> {
  try {
    const doc = await getJson<Omit<ScRecord<T>, 'path'>>(recordUrl(tier, path));
    return { ...doc, path };
  } catch (err) {
    if (err instanceof NotFound) return null;
    throw err;
  }
}

/** Every record of a model under a folder, freshest copy each (the index can lag a publish). */
export async function listRecords<T = Record<string, unknown>>(model: string, folder: string, tier: Tier = 'live'): Promise<ScRecord<T>[]> {
  const url = new URL(`${SC_API}/${tier}/${SC_ORG}/${SC_SITE}/query.json`);
  url.searchParams.set('q', `schemaName:${model}`);
  url.searchParams.set('limit', '500');
  const index = await getJson<{ data?: { path: string; metadata?: { schemaName?: string } }[] }>(url.href);
  const paths = (index.data ?? [])
    .filter((r) => r.metadata?.schemaName === model && r.path.startsWith(`${folder}/`))
    .map((r) => r.path);
  const records = await Promise.all(paths.map((p) => getRecord<T>(p, tier)));
  return records.filter((r): r is ScRecord<T> => r !== null);
}

// Pages built from sections (SC Onboard's page assembly): one record per route at <root>/pages/<name>,
// data { title, route, sections: [{ _type, _key, ...fields }] }.

const slug = (text: string): string => text.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
  .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'item';

function hash7(text: string): string {
  let h = 0x811c9dc5;
  for (const c of text) h = Math.imul(h ^ (c.codePointAt(0) ?? 0), 0x01000193) >>> 0;
  return h.toString(36).padStart(7, '0');
}

/**
 * A route's page record (SC Onboard's core/pages.js pagePath, the same): "/" → <root>/pages/home, "/pricing" →
 * pricing, "/blog/a-post" → blog--a-post; any other route gets its hash: "/Blog/Post" → blog--post-<hash>.
 */
export function pagePath(route: string): string {
  const r = route.replace(/\/+$/, '') || '/';
  if (r === '/') return `${SC_ROOT}/pages/home`;
  const steps = r.split('/').slice(1);
  const name = steps.map(slug).join('--');
  const plain = r !== '/home' && name.length <= 60 && steps.every((s) => s === slug(s));
  return `${SC_ROOT}/pages/${plain ? name : `${name.slice(0, 52).replace(/-+$/, '')}-${hash7(r)}`}`;
}

const RECORD_PATH = /^(\/[a-z0-9][a-z0-9-]*)+$/;
type Read = (path: string) => Promise<ScRecord | null>;

/**
 * Every value in data that is a record path of this site (under SC_ROOT) replaced by that record, and
 * the references inside those, `depth` levels deep, all of one level at once. A reference that can't be
 * read keeps its path.
 */
export async function resolveReferences<T>(data: T, read: Read, depth = 2): Promise<T> {
  if (depth <= 0) return data;
  const walk = async (v: unknown): Promise<unknown> => {
    if (typeof v === 'string' && v.startsWith(`${SC_ROOT}/`) && RECORD_PATH.test(v)) {
      const r = await read(v);
      return r ? { ...r, data: await resolveReferences(r.data, read, depth - 1) } : v;
    }
    if (Array.isArray(v)) return Promise.all(v.map(walk));
    if (v && typeof v === 'object') return Object.fromEntries(await Promise.all(Object.entries(v).map(async ([k, x]) => [k, k === '_pattern' ? x : await walk(x)])));
    return v;
  };
  return (await walk(data)) as T;
}

/**
 * A block as an audience sees it (SC Onboard's core/personalize.js pickVariant, the same): the first of its
 * `_variants` (in its order) for one of the visitor's audiences, that variant's non-empty fields over the
 * block's own; never `_variants` itself. No audience, or no variant for it: the block as it is.
 */
export function pickVariant<T>(entry: T, audience?: string | string[] | null): T {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry;
  const { _variants: variants, ...own } = entry as Record<string, unknown>;
  const want = (Array.isArray(audience) ? audience : [audience]).filter((a): a is string => typeof a === 'string' && a !== '');
  const v = Array.isArray(variants) && want.length
    ? variants.find((x) => x && typeof x === 'object' && want.includes((x as { audience?: string }).audience as string)) as Record<string, unknown> | undefined
    : undefined;
  for (const [k, val] of Object.entries(v ?? {})) {
    if (['audience', '_type', '_key', '_hidden', '_variants'].includes(k) || val == null || val === '' || (Array.isArray(val) && !val.length)) continue;
    own[k] = val;
  }
  return own as T;
}

/**
 * A route's page record, its patterns merged, with the records its sections reference (two levels deep) and its data fields' items, or null. With an
 * audience (the app works it out from the request: a cookie, a header), each block is that audience's variant.
 */
export async function getPage<T = Record<string, unknown>>(route: string, tier: Tier = 'live', { audience = null }: { audience?: string | string[] | null } = {}): Promise<ScRecord<T> | null> {
  const page = await getRecord<T>(pagePath(route), tier);
  if (!page) return null;
  const seen = new Map<string, Promise<ScRecord | null>>();
  const read: Read = (path) => {
    if (!seen.has(path)) seen.set(path, getRecord(path, tier).catch(() => null));
    return seen.get(path)!;
  };
  const data = page.data as unknown as { sections?: Section[] };
  const paths = patternPaths(data?.sections);
  const found = Object.fromEntries((await Promise.all(paths.map(async (p) => [p, (await read(p))?.data] as const))).filter(([, d]) => d));
  const merged = paths.length ? { ...data, sections: mergePatterns(data.sections, found) } : data;
  const picked = Array.isArray(merged?.sections) ? { ...merged, sections: merged.sections.map((s) => pickVariant(s, audience)) } : merged;
  return { ...page, data: await resolveData(await resolveReferences(picked as unknown as T, read)) };
}

// Patterns (EW Headless): a block kept as its own record and placed on pages as { _type, _key, _pattern: '<path>',
// ...overrides }. SC Onboard's core/patterns.js, the same (tested to agree): a field the entry leaves empty is the
// pattern's, one the pattern locks (x-locked) always is.

type Section = Record<string, unknown> & { _type?: string; _key?: string; _hidden?: boolean; _pattern?: string };
const OWN = new Set(['_type', '_key', '_hidden', '_pattern', 'x-locked']);
const isObject = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const emptyValue = (v: unknown) => v === undefined || v === null || v === '' || (Array.isArray(v) && v.length === 0);

/** The record paths a page's sections place, once each, at most 20. */
export function patternPaths(sections: unknown): string[] {
  const paths = (Array.isArray(sections) ? sections : []).map((s) => s?._pattern).filter((p): p is string => typeof p === 'string' && RECORD_PATH.test(p));
  return [...new Set(paths)].slice(0, 20);
}

/** A pattern record's block: the one entry of its sections, or its data (a record of the block's own model). */
function patternBlock(data: unknown): Record<string, unknown> | null {
  if (!isObject(data)) return null;
  const { sections } = data;
  if (Array.isArray(sections) && sections.length === 1 && isObject(sections[0]) && typeof sections[0]._type === 'string') return sections[0];
  return data;
}

/** One entry with its pattern's block merged under it. */
export function mergePattern<T extends Section>(entry: T, block: unknown): T {
  if (!isObject(entry) || !isObject(block)) return entry;
  if (typeof block._type === 'string' && block._type !== entry._type) return entry;
  const locked = new Set(Array.isArray(block['x-locked']) ? block['x-locked'].filter((f) => typeof f === 'string' && !OWN.has(f)) : []);
  const out: Record<string, unknown> = { ...entry };
  for (const [field, value] of Object.entries(block)) {
    if (!OWN.has(field) && (locked.has(field) || emptyValue(entry[field]))) out[field] = structuredClone(value);
  }
  return out as T;
}

/** The sections with each placement merged: patterns is { path: the pattern record's data }. */
export function mergePatterns<T extends Section>(sections: T[] | undefined, patterns: Record<string, unknown>): T[] | undefined {
  if (!Array.isArray(sections)) return sections;
  return sections.map((s) => (typeof s?._pattern === 'string' && patterns[s._pattern] ? mergePattern(s, patternBlock(patterns[s._pattern])) : s));
}

// Data-bound blocks: a field { source, query } (products from the site's catalog) gets its items from SC Onboard's API.
const SC_DATA = process.env.SC_DATA ?? 'https://sc-onboard-api.compass-xsc.workers.dev';
export interface DataItem { name: string; sku: string | null; price: number | null; currency: string | null; image: string | null; url: string | null }
interface DataValue { source: string; query: Record<string, unknown>; items?: DataItem[]; stale?: boolean; error?: string }
const isDataValue = (v: unknown): v is DataValue => !!v && typeof v === 'object' && !Array.isArray(v)
  && typeof (v as DataValue).source === 'string' && (v as DataValue).source !== '' && !!(v as DataValue).query && typeof (v as DataValue).query === 'object';

/**
 * Every data field in data with its items, from SC Onboard's API (cached there 5 minutes; a source that fails gives
 * its last value, stale: true). When the API can't be reached the fields come back as they are, without items.
 */
export async function resolveData<T>(data: T): Promise<T> {
  const found: DataValue[] = [];
  const collect = (v: unknown): void => {
    if (isDataValue(v)) found.push(v);
    else if (Array.isArray(v)) v.forEach(collect);
    else if (v && typeof v === 'object') Object.values(v).forEach(collect);
  };
  collect(data);
  if (!found.length) return data;
  let results: Partial<DataValue>[] = [];
  try {
    const res = await fetch(`${SC_DATA}/api/data/${SC_ORG}/${SC_SITE}/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields: found.map(({ source, query }) => ({ source, query })) }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    results = ((await res.json()) as { results?: Partial<DataValue>[] }).results ?? [];
  } catch (err) {
    console.warn(`[sc] data fields not resolved: ${(err as Error).message}`);
    return data;
  }
  const byField = new Map(found.map((v, i) => [v, results[i] ?? {}]));
  const walk = (v: unknown): unknown => {
    if (isDataValue(v)) return { ...v, ...byField.get(v) };
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  return walk(data) as T;
}

/**
 * The blocks of a page to render: hidden ones (`_hidden`, Hide in the page builder) left out, each
 * with its index in the record, which SC Studio's marks use (`sections/<index>/<field>`).
 */
export function visibleSections<T extends { _hidden?: boolean }>(sections: T[] | undefined): { section: T, index: number }[] {
  return (sections ?? []).map((section, index) => ({ section, index })).filter(({ section }) => section?._hidden !== true);
}

/** SC Studio's markup for an element showing one record: spread it on the element. */
export const scRecord = (path: string) => ({ 'data-content-path': path });

/** SC Studio's markup for an element showing one field (type: text | richtext | media). */
export const scField = (field: string, type: 'text' | 'richtext' | 'media', label?: string) => ({
  'data-aue-prop': field,
  'data-aue-type': type,
  'data-aue-label': label ?? field,
});

/** An image field's URL: the Structured Content standard keeps an image as { src, alt }, older models the URL itself. */
export const imageSrc = (value: unknown): string | undefined => {
  if (typeof value === 'string') return value;
  const src = (value as { src?: unknown } | null)?.src;
  return typeof src === 'string' ? src : undefined;
};
