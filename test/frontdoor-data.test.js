import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import worker from '../frontdoor/worker.js';

const HOST = 'onboard-x.aemxsc.com';
const SOURCES = { sources: [{ id: 'catalog', kind: 'aco', title: 'Catalog', endpoint: 'https://aco.example/graphql', headers: { 'AC-View-ID': 'v' }, productUrl: 'https://shop.example/p/{urlKey}/{sku}' }] };
const ITEMS = [
  { name: 'Joust Duffle Bag', sku: 'MB01', price: 34, currency: 'USD', image: 'https://img/mb01.jpg', url: 'https://shop.example/p/joust/MB01' },
  { name: 'Fusion Backpack', sku: 'MB02', price: 59, currency: 'USD', image: null, url: null },
];

/* ---- a small DOM (as frontdoor-page.test.js's): elements know their selector (sel) ---- */
class El {
  constructor(tag, sel, { text = '', attrs = {} } = {}, kids = []) {
    Object.assign(this, { tagName: tag.toUpperCase(), sel, _text: text, attrs: new Map(Object.entries(attrs)), children: [], parentElement: null, style: {} });
    kids.forEach((k) => { k.parentElement = this; this.children.push(k); });
  }
  get textContent() { return this.children.length ? this.children.map((c) => c.textContent).join('') : this._text; }
  set textContent(v) { this.children = []; this._text = String(v); }
  getAttribute(a) { return this.attrs.has(a) ? this.attrs.get(a) : null; }
  setAttribute(a, v) { this.attrs.set(a, String(v)); }
  hasAttribute(a) { return this.attrs.has(a); }
  removeAttribute(a) { this.attrs.delete(a); }
  append(...ns) { for (const n of ns) { n.remove?.(); n.parentElement = this; this.children.push(n); } }
  *walk() { yield this; for (const c of this.children) yield* c.walk(); }
  contains(n) { for (let e = n; e; e = e.parentElement) if (e === this) return true; return false; }
  closest(s) { for (let e = this; e; e = e.parentElement) if (e.matches(s)) return e; return null; }
  matches(s, scope) {
    const attr = /^\[([a-z-]+)(?:="(.*)")?\]$/.exec(s);
    if (attr) return attr[2] === undefined ? this.hasAttribute(attr[1]) : this.getAttribute(attr[1]) === attr[2];
    if (s.startsWith(':scope > ')) return this.sel === `${scope.sel} > ${s.slice(9)}`;
    return this.sel === s;
  }
  querySelectorAll(s) { return [...this.walk()].slice(1).filter((e) => e.matches(s, this)); }
  querySelector(s) { return this.querySelectorAll(s)[0] ?? null; }
  cloneNode() {
    const c = new El(this.tagName, this.sel, { text: this._text, attrs: Object.fromEntries(this.attrs) }, this.children.map((k) => k.cloneNode(true)));
    c.style = { ...this.style };
    return c;
  }
  remove() { if (this.parentElement) { this.parentElement.children.splice(this.parentElement.children.indexOf(this), 1); this.parentElement = null; } }
  insert(n, offset) { n.remove(); const kids = this.parentElement.children; kids.splice(kids.indexOf(this) + offset, 0, n); n.parentElement = this.parentElement; }
  after(n) { this.insert(n, 1); }
  before(n) { this.insert(n, 0); }
  replaceWith(n) { this.before(n); this.remove(); }
  getBoundingClientRect() { return { top: 10, left: 0, width: 100, height: 100 }; }
  compareDocumentPosition(o) { const all = [...top(this).walk()]; return all.indexOf(o) > all.indexOf(this) ? 4 : 2; }
}
const top = (e) => (e.parentElement ? top(e.parentElement) : e);

/** The test app's home: a hero and a FAQ; the page script and data script run on it, with a fetch that answers /.sc-frontdoor/data. */
function homePage(sections, answer = { items: ITEMS }) {
  const hero = new El('section', 'main > section.hero', {}, [new El('h1', 'main > section.hero > h1', { text: 'Hi' })]);
  const faq = new El('section', 'main > section.faq', {}, [new El('h2', 'main > section.faq > h2', { text: 'Questions' })]);
  const main = new El('main', 'main', {}, [hero, faq]);
  const body = new El('body', 'body', {}, [main]);
  const config = {
    path: '/r/pages/home', keys: { sA: 'main > section.hero', sB: 'main > section.faq' }, types: { sA: 'hero', sB: 'faq' },
    templates: { hero: { key: 'sA', root: 'main > section.hero', fields: { title: 'h1' }, aue: { title: 'text' } } }, sections,
  };
  const script = new El('script', 'script#sc-page', { text: JSON.stringify(config) });
  const listeners = {};
  const asked = [];
  const document = {
    body,
    getElementById: (id) => (id === 'sc-page' ? script : null),
    querySelector: (s) => body.querySelector(s),
    querySelectorAll: (s) => body.querySelectorAll(s),
    createComment: () => new El('#comment', ''),
    createElement: (t) => new El(t, t),
    addEventListener() {},
  };
  const run = (src) => {
    const g = {
      document, CSS: { escape: (s) => s }, console: { debug() {} }, addEventListener: (type, fn) => { listeners[type] = fn; }, setTimeout: () => 0, clearTimeout() {},
      parent: { postMessage() {} }, requestAnimationFrame: (fn) => fn(),
      fetch: async (u) => { asked.push(u); return { json: async () => answer }; },
    };
    g.window = g;
    new Function(...Object.keys(g), src)(...Object.values(g));
  };
  return {
    main, hero, faq, asked, run, draft: (list) => listeners['sc:draft']({ detail: { path: '/r/pages/home', data: { sections: list } } }),
  };
}

const scripts = async () => {
  const get = async (p) => (await worker.fetch(new Request(`https://${HOST}${p}`), {}, {})).text();
  return `${await get('/.sc-frontdoor/data.js')}\n${await get('/.sc-frontdoor/page.js')}`;
};
const featured = (more = {}) => ({ _type: 'featured-products', _key: 'sF', heading: 'Gear we love', products: { source: 'catalog', query: { skus: ['MB01', 'MB02'] }, ...more } });
const flush = () => new Promise((r) => { setImmediate(r); });

test('data script: a featured products block the app has no block for gets a grid of its items where the record has it, marked for SC Studio', async () => {
  const page = homePage([{ _type: 'hero', _key: 'sA', title: 'Hi' }, featured({ items: ITEMS }), { _type: 'faq', _key: 'sB' }]);
  page.run(await scripts());
  const grid = page.main.children[1];
  assert.equal(grid.tagName, 'SECTION');
  assert.ok(grid.hasAttribute('data-sc-data') && grid.hasAttribute('data-sc-clone'));
  assert.deepEqual([grid.getAttribute('data-sc-key'), grid.getAttribute('data-sc-type'), grid.getAttribute('data-content-path')], ['sF', 'featured-products', '/r/pages/home']);
  const h2 = grid.querySelector('h2');
  assert.deepEqual([h2.textContent, h2.getAttribute('data-aue-prop'), h2.getAttribute('data-aue-type')], ['Gear we love', 'sections/1/heading', 'text']);
  const cards = grid.querySelectorAll('li');
  assert.equal(cards.length, 2);
  assert.equal(cards[0].querySelector('a').getAttribute('href'), 'https://shop.example/p/joust/MB01');
  assert.equal(cards[0].querySelector('img').getAttribute('src'), 'https://img/mb01.jpg');
  assert.match(cards[0].textContent, /Joust Duffle Bag.*34/);
  assert.equal(cards[1].querySelector('img'), null, 'no image, no img');
  assert.equal(cards[1].querySelector('div').tagName, 'DIV', 'no URL, no link');
  assert.deepEqual(page.asked, [], 'the record had its items: nothing asked');
});

test('data script: a draft\'s query (no items yet) asks the front door once, then shows them; removing the block removes it', async () => {
  const page = homePage([{ _type: 'hero', _key: 'sA' }, { _type: 'faq', _key: 'sB' }]);
  page.run(await scripts());
  page.draft([{ _type: 'hero', _key: 'sA' }, { _type: 'faq', _key: 'sB' }, featured()]);
  const grid = page.main.children[2];
  assert.match(grid.textContent, /Loading products/);
  assert.equal(page.asked.length, 1);
  const u = new URL(page.asked[0], 'https://x');
  assert.equal(u.pathname, '/.sc-frontdoor/data');
  assert.deepEqual([u.searchParams.get('source'), JSON.parse(u.searchParams.get('query'))], ['catalog', { skus: ['MB01', 'MB02'] }]);
  await flush();
  assert.equal(grid.querySelectorAll('li').length, 2);
  page.draft([{ _type: 'hero', _key: 'sA' }, featured(), { _type: 'faq', _key: 'sB' }]);
  assert.equal(page.main.children[1], grid, 'moved, not redrawn');
  assert.equal(grid.querySelector('h2').getAttribute('data-aue-prop'), 'sections/1/heading', 'marked at its new index');
  assert.equal(page.asked.length, 1, 'asked once per query');
  page.draft([{ _type: 'hero', _key: 'sA' }, { _type: 'faq', _key: 'sB' }]);
  assert.equal(page.main.children.length, 2);
});

test('data script: no items says so; a block without a data field is still never invented', async () => {
  const page = homePage([{ _type: 'hero', _key: 'sA' }, featured({ items: [] }), { _type: 'quote', _key: 'sQ', text: 'x' }]);
  page.run(await scripts());
  assert.match(page.main.children[1].textContent, /No products to show/);
  assert.equal(page.main.children.length, 4 - 1, 'hero, products, faq: no quote');
});

/* ---- the edge ---- */
const saved = { fetch: globalThis.fetch, HTMLRewriter: globalThis.HTMLRewriter, caches: globalThis.caches };
afterEach(() => Object.assign(globalThis, saved));

function edge({ records, sources = SOURCES, acoMs = 0, env: more = {} }) {
  const appended = [];
  const asked = [];
  globalThis.HTMLRewriter = class {
    constructor() { this.h = []; }
    on(selector, handlers) { this.h.push([selector, handlers]); return this; }
    transform(res) {
      for (const [, handlers] of this.h) handlers.element?.({ getAttribute: () => null, setAttribute() {}, removeAttribute() {}, setInnerContent() {}, append: (html) => appended.push(html) });
      return res;
    }
  };
  globalThis.caches = { default: { match: async () => undefined, put: async () => {} }, open: async () => ({ match: async () => undefined, put: async () => {} }) };
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.startsWith('https://da-sc.')) {
      const data = records[u.replace(/^.*onboard-x/, '')];
      return data ? Response.json({ data }) : new Response(null, { status: 404 });
    }
    if (u === 'https://aco.example/graphql') {
      asked.push(JSON.parse(init.body));
      await new Promise((r) => { setTimeout(r, acoMs); });
      return Response.json({ data: { products: [{ sku: 'MB01', name: 'Joust Duffle Bag', urlKey: 'joust', images: [], price: { final: { amount: { value: 34, currency: 'USD' } } } }] } });
    }
    return new Response('<html><head></head><body></body></html>', { headers: { 'Content-Type': 'text/html' } });
  };
  const config = { origin: 'https://app.example', site: 'aemxsc/onboard-x', routes: {}, pages: { '/': { path: '/r/pages/home', keys: {}, types: {}, templates: {} } } };
  const env = {
    KV: { get: async (k) => ({ [`frontdoor:${HOST}`]: config, 'data-sources:aemxsc/onboard-x': sources })[k] ?? null }, ...more,
  };
  return { appended, asked, go: (path) => worker.fetch(new Request(`https://${HOST}${path}`), env, {}) };
}
const embedded = (appended) => JSON.parse(/id="sc-page"[^>]*>(.*?)<\/script>/.exec(appended.join(''))[1]);

test('edge: a page\'s data fields are resolved before the record is embedded; the data script comes before the page script', async () => {
  const fd = edge({ records: { '/r/pages/home': { sections: [{ _type: 'hero', _key: 'sA' }, featured()] } } });
  await fd.go('/');
  const [hero, products] = embedded(fd.appended).sections;
  assert.deepEqual(hero, { _type: 'hero', _key: 'sA' });
  assert.deepEqual(products.products.items.map((i) => [i.sku, i.price, i.url]), [['MB01', 34, 'https://shop.example/p/joust/MB01']]);
  assert.deepEqual(products.products.query, { skus: ['MB01', 'MB02'] }, 'the query stays');
  assert.match(fd.appended.join(''), /<script src="\/\.sc-frontdoor\/data\.js\?v=[a-z0-9]+"><\/script><script src="\/\.sc-frontdoor\/page\.js/);
});

test('edge: a source slower than the page\'s budget leaves the field for the browser; a page without data fields never reads the sources', async () => {
  const slow = edge({ records: { '/r/pages/home': { sections: [featured({ query: { category: 'gear', limit: 2 } })] } }, acoMs: 200, env: { RECORDS_BUDGET_MS: '20' } });
  await slow.go('/');
  assert.equal(embedded(slow.appended).sections[0].products.items, undefined);
  let read = 0;
  const plain = edge({ records: { '/r/pages/home': { sections: [{ _type: 'hero', _key: 'sA' }] } } });
  plain.asked.length = 0;
  const get = globalThis.fetch;
  globalThis.fetch = (u, i) => { if (String(u).includes('aco.example')) read += 1; return get(u, i); };
  await plain.go('/');
  assert.equal(read, 0);
});

test('edge: /.sc-frontdoor/data answers one field\'s items, says why when it can\'t, and a bad request is a 400', async () => {
  const fd = edge({ records: {} });
  const q = encodeURIComponent(JSON.stringify({ skus: ['MB01'] }));
  const ok = await fd.go(`/.sc-frontdoor/data?source=catalog&query=${q}`);
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).items[0].name, 'Joust Duffle Bag');
  assert.match(ok.headers.get('Cache-Control'), /max-age=60/);
  const gone = await (await fd.go(`/.sc-frontdoor/data?source=gone&query=${q}`)).json();
  assert.match(gone.error, /No data source "gone"/);
  assert.equal((await fd.go('/.sc-frontdoor/data?source=catalog&query=nope')).status, 400);
  const res = await fd.go('/.sc-frontdoor/data.js');
  assert.match(res.headers.get('Content-Type'), /javascript/);
  const src = await res.text();
  assert.doesNotThrow(() => new Function(src));
});
