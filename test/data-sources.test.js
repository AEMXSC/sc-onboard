import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  FEATURED_PRODUCTS, createResolver, hasData, isDataValue, memoryCache, normalizeQuery, parseSources,
  publicSources, resolveData, searchCatalog, withDataBlock,
} from '../core/data-sources.js';

const ACO = {
  id: 'catalog', kind: 'aco', title: 'Commerce catalog', endpoint: 'https://na1.api.commerce.adobe.com/T1/graphql',
  headers: { 'AC-View-ID': 'v-1' }, productUrl: 'https://shop.example/products/{urlKey}/{sku}',
};
const MESH = {
  id: 'offers', kind: 'mesh', title: 'Offers', endpoint: 'https://edge-graph.adobe.io/api/m1/graphql', headers: {},
  queries: { featured: { title: 'Featured offers', query: '{ offers { id title cost { v c } pic link } }', items: 'offers', map: { name: 'title', sku: 'id', price: 'cost.v', currency: 'cost.c', image: 'pic', url: 'link' } } },
};
const view = (sku, name, value, extra = {}) => ({
  sku, name, urlKey: name.toLowerCase().replace(/\s+/g, '-'), url: '', images: [{ url: `//cdn.example/${sku}.jpg`, roles: ['image'] }],
  price: { final: { amount: { value, currency: 'USD' } } }, ...extra,
});

/** ACO over a fake fetch: products(skus) and productSearch; every request is kept. */
function aco(products, { fail = false } = {}) {
  const calls = [];
  const fetchFn = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, headers: init.headers, body });
    if (fail) return new Response('down', { status: 503 });
    if (body.variables.skus) return Response.json({ data: { products: products.filter((p) => body.variables.skus.includes(p.sku)) } });
    const cat = body.variables.filter?.[0]?.eq;
    const found = products.filter((p) => (!cat || p.cat === cat) && p.name.toLowerCase().includes(body.variables.phrase.toLowerCase()));
    return Response.json({
      data: {
        productSearch: {
          total_count: found.length,
          items: found.slice(0, body.variables.size).map((productView) => ({ productView })),
          facets: [{ attribute: 'categories', buckets: [{ title: 'gear', path: 'gear', count: 2 }, { title: 'gear/bags', path: 'gear/bags', count: 1 }] }],
        },
      },
    });
  };
  return { calls, fetchFn };
}

const bag = view('MB01', 'Joust Duffle Bag', 34, { cat: 'gear/bags' });
const pack = view('MB02', 'Fusion Backpack', 59, { cat: 'gear' });
const tee = { ...view('T1', 'Tee', 0), price: undefined, priceRange: { minimum: { final: { amount: { value: 12, currency: 'EUR' } } } }, url: 'https://shop.example/tee' };

test('sources: kept when valid; secrets, http endpoints and odd ids are refused, with why; the public view has no endpoint or headers', () => {
  const { sources, problems } = parseSources({
    sources: [ACO, MESH, { ...ACO, id: 'Bad Id' }, { ...ACO, id: 'plain', endpoint: 'http://x/graphql' },
      { ...ACO, id: 'secret', headers: { Authorization: 'Bearer x' } }, { ...ACO, id: 'other', kind: 'rest' }, { ...ACO }],
  });
  assert.deepEqual(sources.map((s) => s.id), ['catalog', 'offers']);
  assert.equal(problems.length, 5);
  assert.match(problems.join(' '), /Authorization/);
  assert.match(problems.join(' '), /twice/);
  assert.deepEqual(parseSources(null), { sources: [], problems: [] });
  assert.deepEqual(publicSources(sources), [
    { id: 'catalog', kind: 'aco', title: 'Commerce catalog', queries: [] },
    { id: 'offers', kind: 'mesh', title: 'Offers', queries: [{ name: 'featured', title: 'Featured offers' }] },
  ]);
});

test('query: SKUs (unique, in order), else a category or a search with a limit (4 by default, at most 24); a Mesh query by its name', () => {
  assert.deepEqual(normalizeQuery(ACO, { skus: [' MB01', 'MB02', 'MB01', ''], category: 'gear' }), { skus: ['MB01', 'MB02'] });
  assert.deepEqual(normalizeQuery(ACO, { category: 'gear/bags', skus: [] }), { category: 'gear/bags', limit: 4 });
  assert.deepEqual(normalizeQuery(ACO, { phrase: 'bag', limit: 99 }), { phrase: 'bag', limit: 24 });
  assert.throws(() => normalizeQuery(ACO, {}), /Pick products or a category/);
  assert.throws(() => normalizeQuery(ACO, { category: 'a"b' }), /category/);
  assert.deepEqual(normalizeQuery(MESH, { name: 'featured' }), { name: 'featured' });
  assert.throws(() => normalizeQuery(MESH, { name: 'nope' }), /featured/);
});

test('ACO: SKUs come back in the picked order, with price (or the lowest of a complex product), an https image and the product URL', async () => {
  const { calls, fetchFn } = aco([bag, pack, tee]);
  const { resolve } = createResolver({ fetchFn });
  const r = await resolve(ACO, { skus: ['MB02', 'T1', 'MB01', 'GONE'] });
  assert.deepEqual(r.items, [
    { name: 'Fusion Backpack', sku: 'MB02', price: 59, currency: 'USD', image: 'https://cdn.example/MB02.jpg', url: 'https://shop.example/products/fusion-backpack/MB02' },
    { name: 'Tee', sku: 'T1', price: 12, currency: 'EUR', image: 'https://cdn.example/T1.jpg', url: 'https://shop.example/tee' },
    { name: 'Joust Duffle Bag', sku: 'MB01', price: 34, currency: 'USD', image: 'https://cdn.example/MB01.jpg', url: 'https://shop.example/products/joust-duffle-bag/MB01' },
  ]);
  assert.equal(calls[0].url, ACO.endpoint);
  assert.equal(calls[0].headers['AC-View-ID'], 'v-1');
  assert.match(calls[0].body.query, /products\(skus: \$skus\)/);
});

test('ACO: a category is a productSearch filtered on categoryPath, as many as the limit', async () => {
  const { calls, fetchFn } = aco([bag, pack]);
  const r = await createResolver({ fetchFn }).resolve(ACO, { category: 'gear/bags', limit: 2 });
  assert.deepEqual(r.items.map((i) => i.sku), ['MB01']);
  assert.deepEqual(calls[0].body.variables, { phrase: '', size: 2, filter: [{ attribute: 'categoryPath', eq: 'gear/bags' }] });
});

test('cache: a value is reused for 5 minutes, then fetched again; a failing source gives its last value (stale), else none and why', async () => {
  let now = 0;
  let down = false;
  const { calls, fetchFn } = aco([bag]);
  const resolver = createResolver({ fetchFn: (u, i) => (down ? Promise.reject(new Error('network')) : fetchFn(u, i)), now: () => now });
  const q = { skus: ['MB01'] };
  assert.equal((await resolver.resolve(ACO, q)).items.length, 1);
  now = 299_000;
  await resolver.resolve(ACO, q);
  assert.equal(calls.length, 1, 'fresh for 5 minutes');
  now = 301_000;
  down = true;
  const stale = await resolver.resolve(ACO, q);
  assert.deepEqual([stale.items.length, stale.stale, stale.at], [1, true, 0]);
  const none = await createResolver({ fetchFn: aco([], { fail: true }).fetchFn }).resolve(ACO, q);
  assert.deepEqual(none.items, []);
  assert.match(none.error, /503/);
});

test('cache: one request for the same query at once; a GraphQL error is an error', async () => {
  let n = 0;
  const fetchFn = async () => { n += 1; await new Promise((r) => { setTimeout(r, 5); }); return Response.json({ data: { products: [bag] } }); };
  const { resolve } = createResolver({ fetchFn, cache: memoryCache() });
  await Promise.all([resolve(ACO, { skus: ['MB01'] }), resolve(ACO, { skus: ['MB01'] })]);
  assert.equal(n, 1);
  const bad = await createResolver({ fetchFn: async () => Response.json({ errors: [{ message: 'Unknown view' }] }) }).resolve(ACO, { skus: ['MB01'] });
  assert.match(bad.error, /Unknown view/);
});

test('Mesh: a named query, its items and fields by the paths the source maps', async () => {
  const calls = [];
  const fetchFn = async (url, init) => {
    calls.push(JSON.parse(init.body));
    return Response.json({ data: { offers: [{ id: 'o1', title: 'Ten off', cost: { v: 10, c: 'CAD' }, pic: 'https://img/o1.png', link: 'https://shop/o1' }] } });
  };
  const r = await createResolver({ fetchFn }).resolve(MESH, { name: 'featured' });
  assert.deepEqual(r.items, [{ name: 'Ten off', sku: 'o1', price: 10, currency: 'CAD', image: 'https://img/o1.png', url: 'https://shop/o1' }]);
  assert.equal(calls[0].query, MESH.queries.featured.query);
});

test('search for the picker: products and the catalog\'s categories', async () => {
  const { fetchFn, calls } = aco([bag, pack]);
  const r = await searchCatalog(ACO, { phrase: 'pack', limit: 5 }, fetchFn);
  assert.deepEqual(r.items.map((i) => i.sku), ['MB02']);
  assert.deepEqual(r.categories, [{ path: 'gear', count: 2 }, { path: 'gear/bags', count: 1 }]);
  assert.equal(r.total, 1);
  assert.match(calls[0].body.query, /facets/);
  await assert.rejects(searchCatalog(MESH, {}, fetchFn), /catalog/);
});

test('a record: every data field gets its items; an unknown source or a bad query says why; nothing else changes', async () => {
  assert.ok(isDataValue({ source: 'catalog', query: {} }));
  assert.ok(!isDataValue({ source: '', query: {} }) && !isDataValue({ source: 'x' }) && !isDataValue('x'));
  const data = {
    title: 'Home',
    sections: [
      { _type: 'hero', _key: 'a', title: 'Hi' },
      { _type: 'featured-products', _key: 'b', heading: 'Gear', products: { source: 'catalog', query: { skus: ['MB01'] } } },
      { _type: 'featured-products', _key: 'c', products: { source: 'gone', query: { skus: ['MB01'] } } },
      { _type: 'featured-products', _key: 'd', products: { source: 'catalog', query: {} } },
    ],
  };
  assert.ok(hasData(data));
  assert.ok(!hasData({ sections: [{ title: 'x' }] }));
  const { fetchFn } = aco([bag]);
  const out = await resolveData(data, [ACO], createResolver({ fetchFn }).resolve);
  assert.deepEqual(out.sections[0], data.sections[0]);
  assert.equal(out.sections[1].products.items[0].sku, 'MB01');
  assert.equal(out.sections[1].heading, 'Gear');
  assert.match(out.sections[2].products.error, /No data source "gone"/);
  assert.match(out.sections[3].products.error, /Pick products/);
  assert.equal(data.sections[1].products.items, undefined, 'the record itself is not changed');
});

/* ---- the hosted API: /api/data/:org/:site/(sources|search|resolve) ---- */
const { dataApi } = await import('../hosted/data.js');
function hosted({ kv = { sources: [ACO, { ...ACO, id: 'leaky', headers: { Cookie: 'x' } }] }, signedIn = async () => 'token' } = {}) {
  const env = { ORG: 'aemxsc', KV: { get: async (k, type) => (k === 'data-sources:aemxsc/onboard-x' && type === 'json' ? kv : null) } };
  const { calls, fetchFn } = aco([bag, pack]);
  const call = (action, { method = 'POST', body, org = 'aemxsc' } = {}) => dataApi(
    new Request(`https://api/api/data/${org}/onboard-x/${action}`, { method, ...(body ? { body: JSON.stringify(body) } : {}) }),
    env, ['api', 'data', org, 'onboard-x', action], { signedIn, fetchFn },
  );
  return { calls, call };
}

test('hosted: sources and search need a sign-in; sources show no endpoint or headers, and a leaky one is left out', async () => {
  const api = hosted();
  const sources = await (await api.call('sources', { method: 'GET' })).json();
  assert.deepEqual(sources, { sources: [{ id: 'catalog', kind: 'aco', title: 'Commerce catalog', queries: [] }] });
  const found = await (await api.call('search', { body: { source: 'catalog', phrase: 'bag' } })).json();
  assert.deepEqual(found.items.map((i) => i.sku), ['MB01']);
  await assert.rejects(api.call('search', { body: { source: 'nope' } }), (e) => e.status === 404);
  const out = hosted({ signedIn: async () => { throw Object.assign(new Error('Sign in'), { status: 401 }); } });
  await assert.rejects(out.call('sources', { method: 'GET' }), (e) => e.status === 401);
  await assert.rejects(api.call('sources', { method: 'GET', org: 'other' }), (e) => e.status === 403);
});

test('hosted: resolve is public (getPage), each field\'s items or why not, cacheable for a minute; too many fields is a 400', async () => {
  let asked = false;
  const api = hosted({ signedIn: async () => { asked = true; } });
  const res = await api.call('resolve', { body: { fields: [{ source: 'catalog', query: { skus: ['MB02'] } }, { source: 'gone', query: {} }] } });
  const { results } = await res.json();
  assert.equal(asked, false);
  assert.equal(results[0].items[0].name, 'Fusion Backpack');
  assert.match(results[1].error, /gone/);
  assert.equal(res.headers.get('Cache-Control'), 'public, max-age=60');
  await assert.rejects(api.call('resolve', { body: { fields: Array(21).fill({}) } }), (e) => e.status === 400);
  await assert.rejects(api.call('resolve', { body: 'x' }), (e) => e.status === 400);
});

test('Featured products: a block model with a data field, added to a page model once', () => {
  assert.equal(FEATURED_PRODUCTS.properties._type.const, 'featured-products');
  assert.equal(FEATURED_PRODUCTS.properties.products['x-semantic-type'], 'data');
  const page = { type: 'object', properties: { sections: { type: 'array', items: { oneOf: [{ $ref: '#/$defs/hero' }] } } }, $defs: { hero: {} } };
  const once = withDataBlock(page);
  assert.deepEqual(once.properties.sections.items.oneOf.map((o) => o.$ref), ['#/$defs/hero', '#/$defs/featured-products']);
  assert.deepEqual(withDataBlock(once), once);
  assert.equal(page.$defs['featured-products'], undefined, 'the model passed in is not changed');
});
