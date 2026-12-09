import assert from 'node:assert/strict';
import { test } from 'node:test';

// templates/sc.ts is copied into customer apps as it is; Node strips its types, so it is tested as it ships
process.env.SC_ORG = 'aemxsc';
process.env.SC_SITE = 'onboard-x';
process.env.SC_ROOT = '/acme';
process.env.DA_SC = 'https://da-sc.test';
const sc = await import('../templates/sc.ts');

/** EW's records by path; every fetch is counted. A record listed in `fail` answers 500. */
function ew(records, { fail = [] } = {}) {
  const calls = [];
  globalThis.fetch = async (url) => {
    const path = String(url).replace('https://da-sc.test/live/aemxsc/onboard-x', '').replace('https://da-sc.test/preview/aemxsc/onboard-x', '');
    calls.push(String(url));
    if (fail.includes(path)) return new Response('boom', { status: 500 });
    const data = records[path];
    return data ? Response.json({ metadata: { schemaName: 'x' }, data }) : new Response('no', { status: 404 });
  };
  return calls;
}

test('pagePath: the page record SC Onboard writes for a route', async () => {
  const { pagePath } = await import('../core/pages.js');
  const routes = ['/', '/home', '/blog/Fence-Repair_Checklist/', '/café/menu', '/a/b/c', '/a-b', '/a/b', '/a--b', `/docs/${'x'.repeat(70)}/one`, `/docs/${'x'.repeat(70)}/two`];
  for (const route of routes) assert.equal(sc.pagePath(route), pagePath('/acme', route), route);
  assert.equal(sc.pagePath('/'), '/acme/pages/home');
  assert.equal(sc.pagePath('/blog/fence-repair-checklist/'), '/acme/pages/blog--fence-repair-checklist');
});

test('getPage: the page record with its references resolved two levels deep, in parallel, each fetched once', async () => {
  const calls = ew({
    '/acme/pages/home': { title: 'Home', route: '/', sections: [
      { _type: 'hero', _key: 's1', title: 'Hi', author: '/acme/authors/ann' },
      { _type: 'quote', _key: 's2', by: '/acme/authors/ann', also: ['/acme/authors/bob'] },
      { _type: 'cta', _key: 's3', link: '/pricing', text: '/acme is our root' },
    ] },
    '/acme/authors/ann': { name: 'Ann', team: '/acme/teams/core' },
    '/acme/authors/bob': { name: 'Bob' },
    '/acme/teams/core': { name: 'Core', lead: '/acme/authors/ann' },
  });
  const page = await sc.getPage('/');
  assert.equal(page.path, '/acme/pages/home');
  const [hero, quote, cta] = page.data.sections;
  assert.equal(hero.author.data.name, 'Ann');
  assert.equal(hero.author.path, '/acme/authors/ann');
  assert.equal(hero.author.data.team.data.name, 'Core', 'depth 2');
  assert.equal(hero.author.data.team.data.lead, '/acme/authors/ann', 'depth 3 stays a path');
  assert.equal(quote.by.data.name, 'Ann');
  assert.equal(quote.also[0].data.name, 'Bob');
  assert.equal(cta.link, '/pricing', 'a link is not a record');
  assert.equal(cta.text, '/acme is our root');
  assert.equal(calls.filter((u) => u.endsWith('/acme/authors/ann')).length, 1, 'one fetch per record');
  assert.equal(calls.length, 4);
});

test('getPage: a missing or failing reference leaves its path; no page record is null; preview reads the preview tier', async () => {
  const calls = ew({ '/acme/pages/about': { route: '/about', sections: [{ _type: 'x', _key: 'a', ref: '/acme/gone/one', bad: '/acme/bad/one' }] } }, { fail: ['/acme/bad/one'] });
  const page = await sc.getPage('/about', 'preview');
  assert.equal(page.data.sections[0].ref, '/acme/gone/one');
  assert.equal(page.data.sections[0].bad, '/acme/bad/one');
  assert.ok(calls.every((u) => u.startsWith('https://da-sc.test/preview/')));
  assert.equal(await sc.getPage('/nowhere'), null);
});

test('getPage: placed patterns merged under the page\'s overrides (as core/patterns.js merges), before references are read', async () => {
  const calls = ew({
    '/acme/pages/home': { route: '/', sections: [
      { _type: 'banner', _key: 'a', _pattern: '/acme/patterns/promo', title: 'Mine', cta: 'Mine too' },
      { _type: 'banner', _key: 'b', _pattern: '/acme/patterns/promo' },
      { _type: 'hero', _key: 'c', _pattern: '/acme/patterns/gone', title: 'Own' },
    ] },
    '/acme/patterns/promo': { title: 'Promo', sections: [{ _type: 'banner', _key: 'p', title: 'Sale', cta: 'Shop', author: '/acme/authors/ann', 'x-locked': ['cta'] }] },
    '/acme/authors/ann': { name: 'Ann' },
  });
  const [a, b, c] = (await sc.getPage('/')).data.sections;
  assert.deepEqual([a.title, a.cta, a._key, a._pattern], ['Mine', 'Shop', 'a', '/acme/patterns/promo'], 'an override stays; a locked field is the pattern\'s; _pattern stays a path');
  assert.deepEqual([b.title, b.author.data.name], ['Sale', 'Ann'], 'the pattern\'s references are read too');
  assert.equal(c.title, 'Own');
  assert.equal(calls.filter((u) => u.endsWith('/acme/patterns/promo')).length, 1);

  const core = await import('../core/patterns.js');
  const patterns = { '/acme/patterns/promo': { title: 'Promo', sections: [{ _type: 'banner', title: 'Sale', list: ['x'], n: 0, 'x-locked': ['n', '_key'] }] }, '/acme/shared/phone': { number: '+1' } };
  const cases = [
    [{ _type: 'banner', _key: 'a', _pattern: '/acme/patterns/promo', title: '', list: [], n: 5, _hidden: true }],
    [{ _type: 'hero', _pattern: '/acme/patterns/promo' }, { _type: 'phone', _pattern: '/acme/shared/phone', number: null }, { _type: 'x' }, null],
  ];
  for (const sections of cases) assert.deepEqual(sc.mergePatterns(sections, patterns), core.mergePatterns(sections, patterns));
  assert.deepEqual(sc.patternPaths(cases[1]), core.patternPaths(cases[1]));
});

test('visibleSections: the blocks to render, hidden ones left out, each with its index in the record (for editing marks)', () => {
  const sections = [{ _type: 'hero', _key: 'a' }, { _type: 'faq', _key: 'b', _hidden: true }, { _type: 'cta', _key: 'c' }];
  assert.deepEqual(sc.visibleSections(sections).map(({ section, index }) => [section._key, index]), [['a', 0], ['c', 2]]);
  assert.deepEqual(sc.visibleSections(undefined), []);
});

test('getPage: a data field gets its items from SC Onboard\'s API in one request; unreachable, the page comes as it is', async () => {
  const page = { route: '/', sections: [{ _type: 'hero', _key: 'a', title: 'Hi' }, { _type: 'featured-products', _key: 'b', products: { source: 'catalog', query: { skus: ['MB01'] } } }] };
  const posts = [];
  let down = false;
  globalThis.fetch = async (url, init = {}) => {
    if (String(url).endsWith('/api/data/aemxsc/onboard-x/resolve')) {
      posts.push(JSON.parse(init.body));
      return down ? new Response('no', { status: 503 }) : Response.json({ results: [{ items: [{ name: 'Joust Duffle Bag', sku: 'MB01', price: 34 }] }] });
    }
    return String(url).endsWith('/acme/pages/home') ? Response.json({ metadata: { schemaName: 'page' }, data: page }) : new Response('no', { status: 404 });
  };
  const got = await sc.getPage('/');
  assert.deepEqual(posts, [{ fields: [{ source: 'catalog', query: { skus: ['MB01'] } }] }]);
  assert.equal(got.data.sections[1].products.items[0].name, 'Joust Duffle Bag');
  assert.deepEqual(got.data.sections[1].products.query, { skus: ['MB01'] });
  assert.deepEqual(got.data.sections[0], page.sections[0]);
  down = true;
  const warn = console.warn;
  console.warn = () => {};
  try {
    assert.deepEqual((await sc.getPage('/')).data, page);
  } finally {
    console.warn = warn;
  }
});
