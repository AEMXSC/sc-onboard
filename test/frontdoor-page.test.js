import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import worker, { PAGE_PLAN } from '../frontdoor/worker.js';

const HOST = 'onboard-x.aemxsc.com';
const plan = new Function(`return ${PAGE_PLAN}`)();

test('page plan: hide what the list dropped, add what it doesn\'t have (after the entry before it), keep its order', () => {
  const e = (k, t = 'hero') => ({ k, t });
  assert.deepEqual(plan(['a', 'b'], [e('a'), e('b')]), { hide: [], add: [], order: ['a', 'b'], moved: false });
  assert.deepEqual(plan(['a', 'b'], [e('b'), e('a')]), { hide: [], add: [], order: ['b', 'a'], moved: true });
  assert.deepEqual(plan(['a', 'b'], [e('b')]), { hide: ['a'], add: [], order: ['b'], moved: false });
  assert.deepEqual(plan(['a', 'b'], [e('a'), e('n', 'faq'), e('b')]), {
    hide: [], add: [{ k: 'n', t: 'faq', after: 'a', before: 'b' }], order: ['a', 'n', 'b'], moved: false,
  });
  assert.deepEqual(plan(['a'], [e('n'), e('a')]).add, [{ k: 'n', t: 'hero', after: null, before: 'a' }]);
  assert.deepEqual(plan([], []), { hide: [], add: [], order: [], moved: false });
});

/* ---- a small DOM: elements know their crawl selector (sel); selectors match it, or an attribute ---- */
class El {
  constructor(tag, sel, { text = '', attrs = {} } = {}, kids = []) {
    Object.assign(this, { tagName: tag.toUpperCase(), sel, _text: text, attrs: new Map(Object.entries(attrs)), children: [], parentElement: null, style: {}, hidden: false });
    kids.forEach((k) => { k.parentElement = this; this.children.push(k); });
  }
  get textContent() { return this.children.length ? this.children.map((c) => c.textContent).join('') : this._text; }
  set textContent(v) { this.children = []; this._text = String(v); }
  getAttribute(a) { return this.attrs.has(a) ? this.attrs.get(a) : null; }
  setAttribute(a, v) { this.attrs.set(a, String(v)); }
  hasAttribute(a) { return this.attrs.has(a); }
  removeAttribute(a) { this.attrs.delete(a); }
  append(n) { n.remove?.(); n.parentElement = this; this.children.push(n); }
  *walk() { yield this; for (const c of this.children) yield* c.walk(); }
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
    c.hidden = this.hidden; c.style = { ...this.style };
    return c;
  }
  remove() { if (this.parentElement) { this.parentElement.children.splice(this.parentElement.children.indexOf(this), 1); this.parentElement = null; } }
  insert(n, offset) { n.remove(); const kids = this.parentElement.children; kids.splice(kids.indexOf(this) + offset, 0, n); n.parentElement = this.parentElement; }
  after(n) { this.insert(n, 1); }
  before(n) { this.insert(n, 0); }
  replaceWith(n) { this.before(n); this.remove(); }
  compareDocumentPosition(o) { const all = [...top(this).walk()]; return all.indexOf(o) > all.indexOf(this) ? 4 : 2; }
}
const top = (e) => (e.parentElement ? top(e.parentElement) : e);
const marks = (el) => [...el.walk()].filter((e) => e.hasAttribute('data-aue-prop')).map((e) => [e.getAttribute('data-aue-prop'), e.textContent]);

/** The test app's home page: hero, products (not a section), FAQ; the page script's config; the script run on it. */
function homePage({ sections, siblings = true, config: more = {} } = {}) {
  const hero = new El('section', 'main > section.hero', {}, [
    new El('img', 'main > section.hero > img', { attrs: { src: 'https://app/hero.jpg', alt: 'Barn' } }),
    new El('div', 'main > section.hero > div.hero-copy', {}, [new El('h1', 'main > section.hero > div.hero-copy > h1', { text: 'Built for the long haul' })]),
  ]);
  const products = new El('section', 'main > section.products', {}, [new El('h2', 'main > section.products > h2', { text: 'Products' })]);
  const faq = new El('section', 'main > section.faq', {}, [new El('h2', 'main > section.faq > h2', { text: 'Questions' }),
    new El('p', 'main > section.faq > p', {}, [new El('#text', '', { text: 'Read ' }), new El('a', 'main > section.faq > p > a', { text: 'our guide' }), new El('#text', '', { text: '.' })])]);
  const main = siblings ? new El('main', 'main', {}, [hero, products, faq]) : new El('main', 'main', {}, [hero, new El('div', 'main > div', {}, [products, faq])]);
  const body = new El('body', 'body', {}, [main]);
  const config = {
    path: '/r/pages/home',
    keys: { sA: 'main > section.hero', sB: 'main > section.faq' },
    types: { sA: 'hero', sB: 'faq' },
    templates: {
      hero: { key: 'sA', root: 'main > section.hero', fields: { image: 'img', imageAlt: 'img', title: 'div.hero-copy > h1' }, aue: { image: 'media', imageAlt: 'text', title: 'text' } },
      faq: { key: 'sB', root: 'main > section.faq', fields: { title: 'h2' }, aue: { title: 'text' } },
    },
    sections: sections ?? null,
    ...more,
  };
  const data = new El('script', 'script#sc-page', { text: JSON.stringify(config) });
  const listeners = {};
  const timers = [];
  const debug = [];
  const document = {
    body,
    getElementById: (id) => (id === 'sc-page' ? data : null),
    querySelector: (s) => body.querySelector(s),
    querySelectorAll: (s) => body.querySelectorAll(s),
    createComment: () => new El('#comment', ''),
    createElement: (t) => new El(t, t),
  };
  return {
    body, main, hero, faq, products, listeners, timers, debug,
    run: (src) => {
      const g = {
        document, CSS: { escape: (s) => s }, console: { debug: (m) => debug.push(m) },
        addEventListener: (type, fn) => { listeners[type] = fn; }, setTimeout: (fn, ms) => { timers.push([fn, ms]); return 0; },
      };
      new Function(...Object.keys(g), src)(...Object.values(g));
    },
    draft: (path, list) => listeners['sc:draft']({ detail: { path, data: { sections: list } } }),
  };
}

const script = async () => (await worker.fetch(new Request(`https://${HOST}/.sc-frontdoor/page.js`), {}, {})).text();
const published = [
  { _type: 'hero', _key: 'sA', image: 'https://app/hero.jpg', imageAlt: 'Barn', title: 'Built for the long haul' },
  { _type: 'faq', _key: 'sB', title: 'Questions' },
];

test('page script: served as JavaScript, parses, and marks each section for SC Studio at its current index', async () => {
  const res = await worker.fetch(new Request(`https://${HOST}/.sc-frontdoor/page.js`), {}, {});
  assert.match(res.headers.get('Content-Type'), /javascript/);
  const src = await res.text();
  assert.doesNotThrow(() => new Function(src));
  const page = homePage({ sections: published });
  page.run(src);
  assert.equal(page.hero.getAttribute('data-content-path'), '/r/pages/home');
  assert.equal(page.faq.getAttribute('data-content-path'), '/r/pages/home');
  assert.equal(page.products.getAttribute('data-content-path'), null, 'not a section');
  assert.deepEqual(marks(page.hero), [['sections/0/image', ''], ['sections/0/title', 'Built for the long haul']]);
  assert.equal(page.hero.children[0].getAttribute('data-aue-type'), 'media');
  assert.deepEqual(marks(page.faq), [['sections/1/title', 'Questions']]);
  assert.equal(page.hero.children[1].children[0].textContent, 'Built for the long haul', 'an unchanged value keeps the app\'s markup');
});

test('page script: a draft reorders, hides, adds (from this page\'s template) and fills as text; other records\' drafts are ignored', async () => {
  const src = await script();
  const page = homePage({ sections: published });
  page.run(src);

  page.draft('/r/pages/home', [published[1], { ...published[0], title: '<b>New</b> title' }]);
  assert.deepEqual(page.main.children.map((c) => c.sel), ['main > section.faq', 'main > section.products', 'main > section.hero'], 'reordered in their slots');
  assert.deepEqual(marks(page.faq), [['sections/0/title', 'Questions']]);
  assert.deepEqual(marks(page.hero), [['sections/1/image', ''], ['sections/1/title', 'New title']], 'as text, never as HTML');

  page.draft('/r/pages/home', [published[0]]);
  assert.equal(page.faq.style.display, 'none', 'a removed section is hidden');
  assert.deepEqual(marks(page.faq), [], 'and no longer marked');
  page.draft('/r/pages/home', published);
  assert.equal(page.faq.style.display, '', 'shown again when it comes back');
  assert.deepEqual(page.main.children.map((c) => c.sel), ['main > section.hero', 'main > section.products', 'main > section.faq']);

  page.draft('/r/pages/home', [published[0], { _type: 'hero', title: 'A second hero', image: 'https://ew/second.jpg' }, published[1]]);
  const clone = page.main.children[1];
  assert.equal(clone.getAttribute('data-sc-type'), 'hero');
  assert.equal(clone.children[0].getAttribute('src'), 'https://ew/second.jpg');
  assert.equal(clone.children[0].getAttribute('alt'), '', 'a field the entry doesn\'t have is emptied in a copy');
  assert.deepEqual(marks(clone), [['sections/1/image', ''], ['sections/1/title', 'A second hero']]);
  assert.deepEqual(marks(page.faq), [['sections/2/title', 'Questions']]);
  assert.deepEqual(marks(page.hero), [['sections/0/image', ''], ['sections/0/title', 'Built for the long haul']], 'the original keeps its own text');

  page.draft('/r/pages/home', published);
  assert.equal(page.main.children.length, 3, 'a copy the list dropped is removed');

  page.draft('/r/other', [published[1]]);
  assert.equal(page.hero.style.display, undefined, 'another record\'s draft changes nothing');
  assert.deepEqual(page.debug, [], 'nothing went wrong on the way');
});

test('page script: never throws; a model with no instance on the page is skipped (console.debug); no reordering across parents', async () => {
  const src = await script();
  const page = homePage({ sections: published, siblings: false });
  page.run(src);
  page.draft('/r/pages/home', [published[1], published[0]]);
  assert.equal(page.main.children[0], page.hero, 'not siblings: the order is left as it is');
  assert.deepEqual(marks(page.faq), [['sections/0/title', 'Questions']], 'but the marks follow the list');
  assert.ok(page.debug.some((m) => /order/.test(m)));

  page.draft('/r/pages/home', [...published, { _type: 'quote', _key: 'sQ', text: 'Hi' }]);
  assert.ok(page.debug.some((m) => /quote/.test(m)));
  for (const bad of [null, 'x', [null, 7, { _type: 'hero' }], [{ _key: 'sA' }]]) {
    assert.doesNotThrow(() => page.draft('/r/pages/home', bad));
  }
  assert.doesNotThrow(() => page.listeners['sc:draft']({}));
  // with no record on load (late, or missing), the crawl's sections are marked as they are
  const late = homePage();
  late.run(src);
  assert.deepEqual(marks(late.faq), [['sections/1/title', 'Questions']]);
  // a page without its config: nothing happens
  assert.doesNotThrow(() => new Function('document', src)({ getElementById: () => null }));
});

test('page script: rich text the page already shows keeps its markup; an author\'s edit replaces it, as text', async () => {
  const src = await script();
  const templates = {
    hero: { key: 'sA', root: 'main > section.hero', fields: { title: 'div.hero-copy > h1' }, aue: { title: 'text' } },
    faq: { key: 'sB', root: 'main > section.faq', fields: { title: 'h2', text: 'p' }, aue: { title: 'text', text: 'richtext' } },
  };
  const faq = { _type: 'faq', _key: 'sB', title: 'Questions', text: 'Read <a href="/x">our guide</a>.' };
  const page = homePage({ sections: [published[0], faq], config: { templates } });
  page.run(src);
  const p = page.faq.children[1];
  assert.equal(p.children.length, 3, 'the link is still there');
  assert.equal(p.getAttribute('data-aue-prop'), 'sections/1/text');
  page.draft('/r/pages/home', [published[0], { ...faq, title: 'Tips &amp; tricks', text: '<p>Read</p><p>our guide.</p>' }]);
  assert.equal(p.children.length, 3, 'the same text in other markup is the same text');
  assert.equal(page.faq.children[0].textContent, 'Tips & tricks');
  page.draft('/r/pages/home', [published[0], { ...faq, text: 'Read <b>the</b> manual.' }]);
  assert.equal(p.textContent, 'Read the manual.');
});

test('page script: a section with no element of its own keeps its index, and is never copied', async () => {
  const src = await script();
  const config = { types: { sA: 'hero', sR: 'hero', sB: 'faq' } };
  const sections = [published[0], { _type: 'hero', _key: 'sR', title: 'Elsewhere' }, published[1]];
  const page = homePage({ sections, config });
  page.run(src);
  assert.equal(page.main.children.length, 3, 'no copy of a hero for it');
  assert.deepEqual(marks(page.faq), [['sections/2/title', 'Questions']]);
  const late = homePage({ config });
  late.run(src);
  assert.deepEqual(marks(late.faq), [['sections/2/title', 'Questions']], 'its index without the record, too');
  assert.equal(late.main.children.length, 3);
});

/* ---- the edge: the page record is fetched, its values go to their section by key, and the script is added ---- */
const saved = { fetch: globalThis.fetch, HTMLRewriter: globalThis.HTMLRewriter, caches: globalThis.caches };
afterEach(() => Object.assign(globalThis, saved));

function edge(config, records) {
  const set = [];
  const appended = [];
  globalThis.HTMLRewriter = class {
    constructor() { this.h = []; }
    on(selector, handlers) { this.h.push([selector, handlers]); return this; }
    transform(res) {
      for (const [selector, handlers] of this.h) {
        handlers.element?.({ getAttribute: () => null, setAttribute() {}, removeAttribute() {}, setInnerContent: (v) => set.push([selector, v]), append: (html) => appended.push(html) });
      }
      return res;
    }
  };
  globalThis.caches = { default: { match: async () => undefined, put: async () => {} }, open: async () => ({ match: async () => undefined, put: async () => {} }) };
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.startsWith('https://da-sc.')) {
      const data = records[u.replace(/^.*onboard-x/, '')];
      return data ? Response.json({ data }) : new Response(null, { status: 404 });
    }
    return new Response('<html><head></head><body></body></html>', { headers: { 'Content-Type': 'text/html' } });
  };
  const env = { KV: { get: async (k) => (k === `frontdoor:${HOST}` ? { origin: 'https://app.example', site: 'aemxsc/onboard-x', ...config } : null) } };
  return { set, appended, go: (path) => worker.fetch(new Request(`https://${HOST}${path}`), env, {}) };
}

const pageConfig = {
  routes: {
    '/': [
      { selector: 'main > section.hero > h1', dom: 'main > section.hero > h1', path: '/r/pages/home', field: 'sections/0/title', key: 'sA', sub: 'title', pg: true, aue: 'text', sample: 'Built for the long haul' },
      { selector: 'main > section.faq > h2', dom: 'main > section.faq > h2', path: '/r/pages/home', field: 'sections/1/title', key: 'sB', sub: 'title', pg: true, aue: 'text', sample: 'Questions' },
    ],
    '/about': [{ selector: 'h1', path: '/r/heroes/about', field: 'title', aue: 'text', sample: 'About' }],
  },
  pages: { '/': { path: '/r/pages/home', keys: { sA: 'main > section.hero', sB: 'main > section.faq' }, types: { sA: 'hero', sB: 'faq' }, templates: {} } },
};

test('edge: a page\'s section values go to their section by key (an author\'s reorder never swaps their text); the page script is added', async () => {
  const fd = edge(pageConfig, { '/r/pages/home': { sections: [{ _type: 'faq', _key: 'sB', title: 'FAQ' }, { _type: 'hero', _key: 'sA', title: 'Built to last' }] } });
  await fd.go('/');
  assert.deepEqual(fd.set, [['main > section.hero > h1', 'Built to last'], ['main > section.faq > h2', 'FAQ']]);
  const html = fd.appended.join('');
  const embedded = JSON.parse(/<script type="application\/json" id="sc-page"[^>]*>(.*?)<\/script>/.exec(html)[1]);
  assert.deepEqual(embedded.sections.map((s) => s._key), ['sB', 'sA'], 'the page record\'s sections, for the page script');
  assert.equal(embedded.path, '/r/pages/home');
  assert.match(html, /<script src="\/\.sc-frontdoor\/page\.js\?v=[a-z0-9]+"><\/script>/);
  const marks = JSON.parse(/id="sc-frontdoor"[^>]*>(.*?)<\/script>/.exec(html)[1]);
  assert.ok(marks.every((m) => m.pg === true), 'MARK is told these are the page script\'s');

  const removed = edge(pageConfig, { '/r/pages/home': { sections: [{ _type: 'faq', _key: 'sB', title: 'Ask us anything' }] } });
  await removed.go('/');
  assert.deepEqual(removed.set, [['main > section.faq > h2', 'Ask us anything']], 'a removed section\'s element keeps the app\'s text (the script hides it)');
});

test('edge: a route without a page gets no page script', async () => {
  const fd = edge(pageConfig, { '/r/heroes/about': { title: 'About' } });
  await fd.go('/about');
  assert.doesNotMatch(fd.appended.join(''), /page\.js|sc-page/);
});

test('MARK leaves the page script\'s bindings alone, but counts them in its coverage beacon', async () => {
  const src = await (await worker.fetch(new Request(`https://${HOST}/.sc-frontdoor/mark.js`), {}, {})).text();
  const touched = [];
  const parent = { getAttribute: () => null, setAttribute: (a, v) => touched.push([a, v]) };
  const el = { textContent: 'Questions', parentElement: parent, getAttribute: () => null, setAttribute: (a) => touched.push([a]), children: [] };
  const v = [
    { dom: 'h2.q', path: '/r/pages/home', field: 'sections/1/title', pg: true, top: false, aue: 'text', sample: 'Questions', value: 'Questions' },
    { dom: 'h1.t', path: '/r/promo', field: 'label', top: true, aue: 'text', sample: 'Sale', value: null },
  ];
  const beacons = [];
  const timers = [];
  const g = {
    document: {
      getElementById: () => ({ textContent: JSON.stringify(v), dataset: { site: 'a/b', route: '/' } }),
      querySelector: (s) => (s === 'h2.q' ? el : null), querySelectorAll: () => [],
      createElement: () => ({ remove() {} }), head: { append() {} }, body: { querySelectorAll: () => [], append() {} }, documentElement: {},
    },
    location: { pathname: '/', hash: '' }, navigator: { sendBeacon: (u, b) => beacons.push(JSON.parse(b)) },
    addEventListener() {}, setTimeout: (fn, ms) => { timers.push([fn, ms]); return 0; }, clearTimeout() {},
    MutationObserver: class { observe() {} disconnect() {} }, CSS: { escape: (s) => s },
  };
  new Function(...Object.keys(g), src)(...Object.values(g));
  assert.deepEqual(touched, [], 'MARK marks none of the page\'s sections');
  timers.filter(([, ms]) => ms === 15000).forEach(([fn]) => fn());
  assert.equal(beacons[0].n, 2, 'the beacon counts every binding the page was served with');
});
