// Structured content from Adobe Experience Workspace: added to this app by SC Onboard.
// Records are read ON THE SERVER, so their content is in the HTML (search engines and AI
// crawlers read it), and SC Studio can edit them in place (data-content-path / data-aue-*).
// Adapted from AEMXSC/wknd-next src/lib/sc-delivery.ts.
//
//   SC_ORG, SC_SITE   the Experience Workspace site (org/site)
//   tier              "live" (published) by default; SC Studio opens the app with ?tier=preview
//
// The Structured Content API is an experimental worker, not a supported product API; that is
// why it is isolated here. Never POST to query.json from the app.

const SC_API = process.env.SC_API ?? 'https://sc-api.adobeaem.workers.dev';
const DA_SC = process.env.DA_SC ?? 'https://da-sc.adobeaem.workers.dev';
export const SC_ORG = process.env.SC_ORG ?? 'aemxsc';
export const SC_SITE = process.env.SC_SITE ?? 'sc-onboard-testbed';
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

/** SC Studio's markup for an element showing one record: spread it on the element. */
export const scRecord = (path: string) => ({ 'data-content-path': path });

/** SC Studio's markup for an element showing one field (type: text | richtext | media). */
export const scField = (field: string, type: 'text' | 'richtext' | 'media', label?: string) => ({
  'data-aue-prop': field,
  'data-aue-type': type,
  'data-aue-label': label ?? field,
});
