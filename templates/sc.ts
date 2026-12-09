// Structured content from Adobe Experience Workspace: added to this app by SC Onboard.
// Records are read ON THE SERVER, so their content is in the HTML (search engines and AI
// crawlers read it), and SC Studio can edit them in place (data-content-path / data-aue-*).
// Adapted from AEMXSC/wknd-next src/lib/sc-delivery.ts.
//
//   SC_ORG, SC_SITE   the Experience Workspace site (org/site)
//   SC_ROOT           the records' folder in it ("/acme"): getPage reads <root>/pages/<route>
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
    if (v && typeof v === 'object') return Object.fromEntries(await Promise.all(Object.entries(v).map(async ([k, x]) => [k, await walk(x)])));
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
 * A route's page record, with the records its sections reference (two levels deep), or null. With an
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
  const data = page.data as Record<string, unknown>;
  const picked = Array.isArray(data?.sections) ? { ...data, sections: data.sections.map((s) => pickVariant(s, audience)) } : data;
  return { ...page, data: await resolveReferences(picked as T, read) };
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
