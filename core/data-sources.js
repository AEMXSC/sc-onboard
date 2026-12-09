/*
 * Data-bound blocks: a block field of kind `data` holds { source, query }; the front door and getPage (through
 * the hosted API) resolve it at request time into items { name, sku, price, currency, image, url }, so an app
 * gets data, not a query. Pure and isomorphic: fetch and the cache are passed in.
 *
 * A site's sources, in KV at data-sources:<org>/<site> (the front door and the hosted runner share the KV):
 *   { "sources": [
 *       { "id": "catalog", "kind": "aco", "title": "Commerce catalog",
 *         "endpoint": "https://na1.api.commerce.adobe.com/<tenant>/graphql",
 *         "headers": { "AC-View-ID": "<catalog view id>" },
 *         "productUrl": "https://<storefront>/products/{urlKey}/{sku}" },
 *       { "id": "offers", "kind": "mesh", "title": "Offers", "endpoint": "https://edge-graph.adobe.io/api/<mesh>/graphql",
 *         "headers": {}, "queries": { "featured": { "title": "Featured offers", "query": "{ offers { id title … } }",
 *           "items": "offers", "map": { "name": "title", "sku": "id", "price": "price.value", "image": "img", "url": "link" } } } } ] }
 * aco: Adobe Commerce Optimizer's storefront API (Catalog Service: Magento-Environment-Id, x-api-key… work too);
 * mesh: an API Mesh (or any GraphQL) endpoint and the named queries an author may pick. Headers are the public
 * storefront ones a browser sends anyway: an Authorization or Cookie header is refused.
 *
 * The field's query: aco { skus: [..] } | { category: 'gear/bags', limit } | { phrase, limit }; mesh { name }.
 */
const ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const HEADER = /^[A-Za-z0-9-]{1,64}$/;
const SECRET = /^(authorization|proxy-authorization|cookie|x-content-source-authorization)$/i;
const SKU = /^[\w .\-/+#]{1,64}$/;
const CATEGORY = /^[\w\- /]{1,200}$/;
const FIELDS = ['name', 'sku', 'price', 'currency', 'image', 'url'];
export const TTL_MS = 5 * 60 * 1000;
export const MAX_ITEMS = 24;
const TIMEOUT_MS = 8000;

export const sourcesKey = (site) => `data-sources:${site}`;
const fail = (message, status = 400) => Object.assign(new Error(message), { status });
const at = (o, path) => String(path ?? '').split('.').filter(Boolean).reduce((n, k) => (n == null ? n : n[k]), o);
const text = (v, max = 300) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

function checkSource(s, seen) {
  if (!s || typeof s !== 'object') return 'not an object';
  if (!ID.test(s.id ?? '')) return `id "${s.id}" isn't [a-z0-9-]`;
  if (seen.has(s.id)) return `${s.id}: twice`;
  if (!['aco', 'mesh'].includes(s.kind)) return `${s.id}: kind is aco or mesh`;
  if (!/^https:\/\//.test(s.endpoint ?? '')) return `${s.id}: the endpoint must be https`;
  const headers = s.headers ?? {};
  if (typeof headers !== 'object' || Array.isArray(headers)) return `${s.id}: headers is an object`;
  const bad = Object.entries(headers).find(([k, v]) => !HEADER.test(k) || typeof v !== 'string' || SECRET.test(k));
  if (bad) return `${s.id}: header ${bad[0]} isn't allowed (public storefront headers only)`;
  if (s.productUrl && !/^https:\/\//.test(s.productUrl)) return `${s.id}: productUrl must be https`;
  return null;
}

function meshQueries(queries) {
  return Object.fromEntries(Object.entries(queries ?? {})
    .filter(([name, q]) => ID.test(name) && typeof q?.query === 'string' && q.query.length <= 8000)
    .map(([name, q]) => [name, {
      title: text(q.title) || name, query: q.query, variables: q.variables && typeof q.variables === 'object' ? q.variables : {}, items: text(q.items), map: q.map && typeof q.map === 'object' ? q.map : {},
    }]));
}

/** A site's sources from KV ({ sources: [...] } or the list): { sources, problems: ['<why one was left out>'] }. */
export function parseSources(json) {
  const list = Array.isArray(json) ? json : json?.sources;
  const sources = [];
  const problems = [];
  const seen = new Set();
  for (const s of Array.isArray(list) ? list : []) {
    const why = checkSource(s, seen);
    if (why) { problems.push(why); continue; }
    seen.add(s.id);
    sources.push({
      id: s.id, kind: s.kind, title: text(s.title) || s.id, endpoint: s.endpoint, headers: { ...(s.headers ?? {}) },
      ...(s.productUrl ? { productUrl: s.productUrl } : {}), ...(s.kind === 'mesh' ? { queries: meshQueries(s.queries) } : {}),
    });
  }
  return { sources, problems };
}

/** What an editor may see of the sources: no endpoint, no headers. */
export const publicSources = (sources) => sources.map((s) => ({
  id: s.id, kind: s.kind, title: s.title, queries: Object.entries(s.queries ?? {}).map(([name, q]) => ({ name, title: q.title })),
}));

const limitOf = (n) => Math.min(Math.max(Number.isInteger(Number(n)) && Number(n) > 0 ? Number(n) : 4, 1), MAX_ITEMS);

/** The field's query, checked against its source; a 400 error says what's wrong. */
export function normalizeQuery(source, query) {
  const q = query && typeof query === 'object' ? query : {};
  if (source.kind === 'mesh') {
    if (!source.queries?.[q.name]) throw fail(`Pick one of ${source.title}'s queries: ${Object.keys(source.queries ?? {}).join(', ') || 'none'}`);
    return { name: q.name };
  }
  const skus = [...new Set((Array.isArray(q.skus) ? q.skus : []).map((s) => text(s, 64)).filter(Boolean))];
  if (skus.length) {
    if (skus.some((s) => !SKU.test(s))) throw fail('A SKU has characters a SKU can\'t have');
    return { skus: skus.slice(0, MAX_ITEMS) };
  }
  const category = text(q.category, 200);
  if (category) {
    if (!CATEGORY.test(category)) throw fail(`"${category}" isn't a category path (gear/bags)`);
    return { category, limit: limitOf(q.limit) };
  }
  const phrase = text(q.phrase, 100);
  if (phrase) return { phrase, limit: limitOf(q.limit) };
  throw fail('Pick products or a category');
}

/** Is this value a data field's ({ source, query })? */
export const isDataValue = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v)
  && typeof v.source === 'string' && v.source !== '' && Boolean(v.query) && typeof v.query === 'object';

/** Does a record's data hold a data field anywhere? */
export function hasData(v) {
  if (isDataValue(v)) return true;
  if (Array.isArray(v)) return v.some(hasData);
  return Boolean(v) && typeof v === 'object' && Object.values(v).some(hasData);
}

/* ---- Adobe Commerce Optimizer (and Catalog Service): the storefront GraphQL API ---- */

const PRODUCT = 'sku name urlKey url images(roles: []) { url roles } '
  + '... on SimpleProductView { price { final { amount { value currency } } } } '
  + '... on ComplexProductView { priceRange { minimum { final { amount { value currency } } } } }';
const SEARCH = (facets) => 'query($phrase: String!, $size: Int, $filter: [SearchClauseInput!]) { productSearch(phrase: $phrase, page_size: $size, filter: $filter) '
  + `{ total_count items { productView { ${PRODUCT} } }${facets ? ' facets { attribute buckets { title ... on CategoryView { path count } } }' : ''} } }`;

function acoBody(q, { facets = false } = {}) {
  if (q.skus) return { query: `query($skus: [String]) { products(skus: $skus) { ${PRODUCT} } }`, variables: { skus: q.skus } };
  const filter = q.category ? [{ attribute: 'categoryPath', eq: q.category }] : [];
  return { query: SEARCH(facets), variables: { phrase: q.phrase ?? '', size: q.limit, filter } };
}

const https = (u) => {
  const s = typeof u === 'string' ? u.trim() : '';
  if (s.startsWith('//')) return `https:${s}`;
  return /^https?:\/\//.test(s) ? s : null;
};
const fillUrl = (template, p) => (template && p.urlKey && p.sku
  ? template.replaceAll('{urlKey}', encodeURIComponent(p.urlKey)).replaceAll('{sku}', encodeURIComponent(p.sku)) : null);

function acoItem(p, source) {
  const amount = p.price?.final?.amount ?? p.priceRange?.minimum?.final?.amount;
  const image = (p.images ?? []).find((i) => i?.roles?.includes('image')) ?? p.images?.[0];
  return {
    name: text(p.name), sku: String(p.sku), price: typeof amount?.value === 'number' ? amount.value : null,
    currency: amount?.currency ?? null, image: https(image?.url), url: https(p.url) ?? fillUrl(source.productUrl, p),
  };
}

async function graphql(source, body, fetchFn) {
  const signal = typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(TIMEOUT_MS) : undefined;
  const res = await fetchFn(source.endpoint, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...source.headers }, body: JSON.stringify(body), signal,
  });
  if (!res.ok) throw fail(`${source.title} answered ${res.status}`, 502);
  const json = await res.json();
  if (json.errors?.length) throw fail(`${source.title}: ${text(json.errors[0].message, 200)}`, 502);
  return json.data ?? {};
}

function meshItems(data, q) {
  const list = at(data, q.items);
  return (Array.isArray(list) ? list : []).map((row) => {
    const item = Object.fromEntries(FIELDS.map((f) => [f, at(row, q.map[f] ?? f) ?? null]));
    return {
      ...item, name: text(String(item.name ?? '')), sku: item.sku == null ? null : String(item.sku), price: typeof item.price === 'number' ? item.price : null, image: https(item.image), url: https(item.url),
    };
  });
}

/** A query's items from its source, now (no cache). */
export async function fetchItems(source, q, fetchFn) {
  if (source.kind === 'mesh') {
    const named = source.queries[q.name];
    return meshItems(await graphql(source, { query: named.query, variables: named.variables }, fetchFn), named).slice(0, MAX_ITEMS);
  }
  const data = await graphql(source, acoBody(q), fetchFn);
  if (q.skus) {
    const bySku = new Map((data.products ?? []).filter(Boolean).map((p) => [String(p.sku), p]));
    return q.skus.filter((s) => bySku.has(s)).map((s) => acoItem(bySku.get(s), source));
  }
  return (data.productSearch?.items ?? []).map((i) => i.productView).filter(Boolean).map((p) => acoItem(p, source));
}

/** The picker's search: { items, total, categories: [{ path, count }] } (ACO only). */
export async function searchCatalog(source, { phrase = '', category = '', limit = 12 } = {}, fetchFn = fetch) {
  if (source.kind !== 'aco') throw fail(`${source.title} isn't a catalog: pick one of its queries`);
  const cat = text(category, 200);
  if (cat && !CATEGORY.test(cat)) throw fail(`"${cat}" isn't a category path (gear/bags)`);
  const q = { phrase: text(phrase, 100), category: cat || undefined, limit: limitOf(limit) };
  const data = await graphql(source, acoBody(q, { facets: true }), fetchFn);
  const s = data.productSearch ?? {};
  const buckets = (s.facets ?? []).find((f) => f.attribute === 'categories')?.buckets ?? [];
  return {
    items: (s.items ?? []).map((i) => i.productView).filter(Boolean).map((p) => acoItem(p, source)),
    total: s.total_count ?? 0,
    categories: buckets.filter((b) => b.path).map((b) => ({ path: b.path, count: b.count ?? 0 })),
  };
}

/* ---- the cache: fresh for 5 minutes; when the source fails, its last value ---- */

function hash(s) {
  let h = 0x811c9dc5;
  for (const c of String(s)) h = Math.imul(h ^ c.codePointAt(0), 0x01000193) >>> 0;
  return h.toString(36);
}
const cacheKey = (source, q) => `${source.id}-${hash(`${source.endpoint}|${JSON.stringify(source.headers)}|${JSON.stringify(q)}`)}`;

/** A cache in memory: { get(key), put(key, { at, items }) }. */
export function memoryCache(max = 500) {
  const map = new Map();
  return {
    get: async (key) => map.get(key) ?? null,
    async put(key, value) {
      map.delete(key);
      map.set(key, value);
      if (map.size > max) map.delete(map.keys().next().value);
    },
  };
}

/** The Cache API (caches.default) as a cache: entries kept a day, so a source that is down gives its last value. */
export const responseCache = (store, prefix, keepS = 86400) => ({
  async get(key) {
    const hit = await store.match(`${prefix}/${key}`);
    return hit ? hit.json() : null;
  },
  put: (key, value) => store.put(`${prefix}/${key}`, new Response(JSON.stringify(value), { headers: { 'Content-Type': 'application/json', 'Cache-Control': `max-age=${keepS}` } })),
});

/** Caches tried in order (memory, then the Cache API); a value goes to all. A cache that fails is skipped. */
export const tieredCache = (...caches) => ({
  async get(key) {
    for (const c of caches) {
      const v = await c.get(key).catch(() => null);
      if (v) return v;
    }
    return null;
  },
  put: (key, value) => Promise.all(caches.map((c) => Promise.resolve().then(() => c.put(key, value)).catch(() => {}))),
});

/**
 * resolve(source, query) → { items, at } (fresh), { items, at, stale: true, error } (the source failed: its last
 * value), or { items: [], error }. A bad query throws (400). One request at a time per query.
 */
export function createResolver({
  fetchFn = fetch, cache = memoryCache(), now = Date.now, ttlMs = TTL_MS,
} = {}) {
  const pending = new Map();
  const load = async (source, q, key) => {
    const hit = await cache.get(key).catch(() => null);
    if (hit && now() - hit.at < ttlMs) return { items: hit.items, at: hit.at };
    try {
      const entry = { at: now(), items: await fetchItems(source, q, fetchFn) };
      await cache.put(key, entry).catch(() => {}); // a cache that can't keep it: the next request asks again
      return entry;
    } catch (e) {
      const error = String(e?.message ?? e);
      return hit ? { items: hit.items, at: hit.at, stale: true, error } : { items: [], error };
    }
  };
  return {
    resolve(source, query) {
      const q = normalizeQuery(source, query);
      const key = cacheKey(source, q);
      if (!pending.has(key)) pending.set(key, load(source, q, key).finally(() => pending.delete(key)));
      return pending.get(key);
    },
  };
}

/** One data field's value with its items (and stale or error); the field's own { source, query } kept. */
export async function resolveValue(value, sources, resolve) {
  const source = sources.find((s) => s.id === value.source);
  if (!source) return { ...value, items: [], error: `No data source "${value.source}" on this site` };
  try {
    const r = await resolve(source, value.query);
    return { ...value, items: r.items, ...(r.stale ? { stale: true } : {}), ...(r.error ? { error: r.error } : {}) };
  } catch (e) {
    return { ...value, items: [], error: String(e?.message ?? e) };
  }
}

/** A record's data with every data field resolved (all at once); the data passed in is not changed. */
export async function resolveData(data, sources, resolve) {
  const walk = async (v) => {
    if (isDataValue(v)) return resolveValue(v, sources, resolve);
    if (Array.isArray(v)) return Promise.all(v.map(walk));
    if (v && typeof v === 'object') return Object.fromEntries(await Promise.all(Object.entries(v).map(async ([k, x]) => [k, await walk(x)])));
    return v;
  };
  return walk(data);
}

/* ---- the block model ---- */

/** A field of kind `data`: { source, query } (EW Headless draws its picker by x-semantic-type "data"). */
export const dataProperty = (title, description) => ({
  type: 'object',
  title,
  ...(description ? { description } : {}),
  'x-semantic-type': 'data',
  properties: {
    source: { type: 'string', title: 'Source' },
    query: {
      type: 'object',
      title: 'Query',
      properties: {
        skus: { type: 'array', title: 'SKUs', items: { type: 'string' } },
        category: { type: 'string', title: 'Category' },
        phrase: { type: 'string', title: 'Search' },
        limit: { type: 'integer', title: 'How many', minimum: 1, maximum: MAX_ITEMS },
        name: { type: 'string', title: 'Query name' },
      },
    },
  },
});

/** The "Featured products" block: a heading and products from a catalog. */
export const FEATURED_PRODUCTS = {
  type: 'object',
  title: 'Featured products',
  properties: {
    _type: { type: 'string', title: 'Type', const: 'featured-products', readOnly: true },
    heading: { type: 'string', title: 'Heading' },
    products: dataProperty('Products', 'Products picked from the site\'s catalog, or a category of it'),
    _key: { type: 'string', title: 'Key' },
    _hidden: { type: 'boolean', title: 'Hidden' },
  },
};

/** A page model with a block added to its sections (once); the model passed in is not changed. */
export function withDataBlock(schema, def = FEATURED_PRODUCTS) {
  const name = def.properties._type.const;
  const out = structuredClone(schema);
  const ref = `#/$defs/${name}`;
  out.$defs = { ...(out.$defs ?? {}), [name]: structuredClone(def) };
  const oneOf = out.properties?.sections?.items?.oneOf;
  if (!Array.isArray(oneOf)) throw fail('This model has no sections list (items.oneOf)');
  if (!oneOf.some((o) => o.$ref === ref)) oneOf.push({ $ref: ref });
  return out;
}
