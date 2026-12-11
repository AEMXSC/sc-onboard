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
  append(...ns) { for (const n of ns) { n.remove?.(); n.parentElement = this; this.children.push(n); } }
  *walk() { yield this; for (const c of this.children) yield* c.walk(); }
  contains(n) { for (let e = n; e; e = e.parentElement) if (e === this) return true; return false; }
  closest(s) { for (let e = this; e; e = e.parentElement) if (e.matches(s)) return e; return null; }
  addEventListener(type, fn) { ((this.on ??= {})[type] ??= []).push(fn); }
  fire(type, init = {}) { const e = { type, target: this, preventDefault() {}, stopPropagation() {}, ...init }; for (let n = this; n; n = n.parentElement) (n.on?.[type] ?? []).forEach((fn) => fn(e)); return e; }
  getBoundingClientRect() { return { top: 10, left: 20, width: 300, height: 100, bottom: 110, right: 320 }; }
  scrollIntoView() { this.scrolled = true; }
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
  return { main, hero, faq, products, ...harness(body, config) };
}

/** The page script's world: a body, its config in #sc-page, and the window's listeners and timers. */
function harness(body, config) {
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
    addEventListener: (type, fn) => body.addEventListener(type, fn),
  };
  const parent = { posted: [], postMessage(m, o) { this.posted.push([m, o]); } };
  return {
    body, listeners, timers, debug, parent,
    run: (src) => {
      const g = {
        document, CSS: { escape: (s) => s }, console: { debug: (m) => debug.push(m) },
        addEventListener: (type, fn) => { listeners[type] = fn; }, setTimeout: (fn, ms) => { timers.push([fn, ms]); return timers.length; }, clearTimeout: (id) => { if (timers[id - 1]) timers[id - 1][0] = () => {}; },
        parent, requestAnimationFrame: (fn) => fn(),
      };
      g.window = g;
      new Function(...Object.keys(g), src)(...Object.values(g));
    },
    draft: (path, list) => listeners['sc:draft']({ detail: { path, data: { sections: list } } }),
    // an editor talking to the page: what turns on the block toolbar
    editor: (origin, data = { type: 'structured-content', org: 'a', site: 'b', path: '/r/pages/home', data: {} }) => listeners.message({ origin, source: parent, data }),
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

test('page script: never throws; a model with no instance on the page is skipped (console.debug); sections in different containers trade places', async () => {
  const src = await script();
  const page = homePage({ sections: published, siblings: false });
  page.run(src);
  const box = page.faq.parentElement;
  page.draft('/r/pages/home', [published[1], published[0]]);
  assert.equal(page.main.children[0], page.faq, 'the FAQ takes the hero\'s place');
  assert.ok(box.children.includes(page.hero), 'and the hero the FAQ\'s');
  assert.deepEqual(marks(page.faq), [['sections/0/title', 'Questions']]);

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

test('page script: a section is marked by its own selectors; a copy by its model\'s template', async () => {
  const src = await script();
  const templates = {
    hero: { key: 'sA', root: 'main > section.hero', fields: { title: 'div.hero-copy > h1' }, aue: { title: 'text' } },
    faq: { key: 'sB', root: 'main > section.faq', fields: { title: 'h3' }, aue: { title: 'text' } },
  };
  const own = { sB: { fields: { title: 'h2', guide: 'p > a' }, aue: { title: 'text', guide: 'text' } } };
  const faq = { _type: 'faq', _key: 'sB', title: 'Questions', guide: 'our guide' };
  const page = homePage({ sections: [published[0], faq], config: { templates, own } });
  page.run(src);
  assert.deepEqual(marks(page.faq), [['sections/1/title', 'Questions'], ['sections/1/guide', 'our guide']], 'its own selectors, not its template\'s');
  assert.deepEqual(marks(page.hero), [['sections/0/title', 'Built for the long haul']], 'no own entry: its template');
  page.draft('/r/pages/home', [faq, { _type: 'faq', _key: 'sN', title: 'More' }]);
  const copy = page.main.children.find((c) => c.getAttribute('data-sc-key') === 'sN');
  assert.ok(copy, 'a copy of this page\'s FAQ');
  assert.deepEqual(marks(copy), [], 'a copy uses its model\'s template (h3: nothing here), never another section\'s selectors');
  assert.deepEqual(marks(page.faq), [['sections/0/title', 'Questions'], ['sections/0/guide', 'our guide']]);
});

test('page script: sections whose crawl selectors don\'t match are found from the fields MARK found by text, then moved, hidden and copied', async () => {
  const src = await script();
  const config = { keys: { sA: 'body > div:nth-of-type(9) > section', sB: 'nowhere' }, own: {}, templates: {} };
  const page = homePage({ sections: published, config });
  // what MARK leaves on the fields it found by their text
  const h1 = page.hero.children[1].children[0];
  const h2 = page.faq.children[0];
  labelled(h1, 'sA', 'title', 0);
  labelled(h2, 'sB', 'title', 1);
  labelled(page.faq.children[1].children[1], 'sB', 'guide', 1);
  page.run(src);
  assert.equal(page.hero.getAttribute('data-sc-key'), 'sA', 'the section around its fields, up to its own container');
  assert.ok(page.hero.hasAttribute('data-sc-loose'));
  assert.equal(page.faq.getAttribute('data-sc-key'), 'sB');
  assert.equal(page.products.getAttribute('data-sc-key'), null);

  page.draft('/r/pages/home', [published[1], { ...published[0], title: 'Built to last' }]);
  assert.deepEqual(page.main.children.map((c) => c.sel), ['main > section.faq', 'main > section.products', 'main > section.hero'], 'moved');
  assert.equal(h1.textContent, 'Built to last', 'an edit shows');
  assert.equal(h1.getAttribute('data-aue-prop'), 'sections/1/title');
  assert.equal(h2.getAttribute('data-aue-prop'), 'sections/0/title');

  page.draft('/r/pages/home', [published[0]]);
  assert.equal(page.faq.style.display, 'none', 'removed: hidden');
  page.draft('/r/pages/home', [published[0], { _type: 'faq', _key: 'sN', title: 'More questions' }, published[1]]);
  const copy = page.main.children.find((c) => c.getAttribute('data-sc-key') === 'sN');
  assert.ok(copy, 'a new FAQ: a copy of this page\'s FAQ (no template from the crawl)');
  assert.ok(!copy.hasAttribute('data-sc-loose'));
  assert.deepEqual(marks(copy), [['sections/1/title', 'More questions'], ['sections/1/guide', '']], 'a field the entry doesn\'t have is emptied in a copy');
  assert.ok(![...copy.walk()].some((e) => e.hasAttribute('data-sc-sec')), 'the copy isn\'t taken for the original');
  assert.equal(page.faq.style.display, '');
  assert.deepEqual(page.debug, []);
});

/** MARK's labels on a field it found by text (what page.js reads to find a loose section). */
function labelled(el, key, sub, i, aue = 'text') {
  Object.entries({ 'data-sc-sec': key, 'data-sc-sub': sub, 'data-sc-aue': aue, 'data-aue-prop': `sections/${i}/${sub}`, 'data-aue-type': aue }).forEach(([a, v]) => el.setAttribute(a, v));
  el.parentElement.setAttribute('data-content-path', '/r/pages/home');
}

test('page script: a loose section never grows over content of its own: no main, or an extra wrapper', async () => {
  const src = await script();
  const config = { path: '/r/pages/home', keys: {}, types: { sA: 'hero' }, templates: {}, own: {}, sections: [{ _type: 'hero', _key: 'sA', title: 'Hi' }] };
  for (const layout of ['no main', 'wrapper in main']) {
    const h1 = new El('h1', 'h1', { text: 'Hi' });
    const icon = new El('svg', 'svg');
    const copy = new El('div', 'div.copy', {}, [h1]);
    const hero = new El('div', 'div.hero', {}, [icon, copy]);
    const grid = new El('div', 'div.grid', {}, [new El('p', 'p', { text: 'Products' })]);
    const pageDiv = new El('div', 'div.page', {}, [hero, grid]);
    const app = layout === 'no main'
      ? new El('div', 'div#root', {}, [new El('header', 'header', { text: 'Nav' }), pageDiv, new El('footer', 'footer', { text: '©' })])
      : new El('main', 'main', {}, [pageDiv]);
    const h = harness(new El('body', 'body', {}, [app]), config);
    labelled(h1, 'sA', 'title', 0);
    h.run(src);
    assert.equal(hero.getAttribute('data-sc-key'), 'sA', `${layout}: up through wrappers whose other children are decoration, no further`);
    h.draft('/r/pages/home', []);
    assert.equal(hero.style.display, 'none');
    assert.deepEqual([pageDiv, grid, app].map((e) => e.style.display), [undefined, undefined, undefined], `${layout}: nothing else is hidden`);
  }
});

test('page script: a loose section may hold another record\'s binding (a CTA record inside a hero); it still never climbs over one', async () => {
  const src = await script();
  const h1 = new El('h1', 'h1', { text: 'Hi' });
  const p = new El('p', 'p', { text: 'Sub' });
  const cta = new El('a', 'a.cta', { text: 'Docs', attrs: { 'data-content-path': '/r/ctas/docs' } });
  const copy = new El('div', 'div.copy', {}, [h1, cta, p]);
  const other = new El('div', 'div.promo', { attrs: { 'data-content-path': '/r/promos/x' } }, [new El('span', 'span', { text: 'Promo' })]);
  const wrap = new El('div', 'div.wrap', {}, [copy, other]);
  const config = { path: '/r/pages/home', keys: { sA: 'nowhere' }, types: { sA: 'hero' }, templates: {}, own: {}, sections: [{ _type: 'hero', _key: 'sA', title: 'Hi', text: 'Sub' }] };
  const h = harness(new El('body', 'body', {}, [new El('main', 'main', {}, [new El('div', 'div.page', {}, [wrap, new El('div', 'div.grid', {}, [new El('p', 'p', { text: 'Products' })])])])]), config);
  labelled(h1, 'sA', 'title', 0);
  labelled(p, 'sA', 'text', 0);
  h.run(src);
  assert.deepEqual(h.body.querySelectorAll('[data-sc-key]').map((e) => e.sel), ['div.copy'], 'its fields\' container, the CTA inside; not up over the promo record');
});

test('page script: a loose section is as deep as the crawl saw it: its fields\' paths inside it, when they agree', async () => {
  const src = await script();
  const h1 = new El('h1', 'h1', { text: 'Hi' });
  const p = new El('p', 'p', { text: 'Sub' });
  const copy = new El('div', 'div.copy', {}, [h1, p]);
  const hero = new El('div', 'div.hero', {}, [new El('div', 'div.demo', { text: 'Transcript 0:02' }), copy]);
  const grid = new El('div', 'div.grid', {}, [new El('p', 'p', { text: 'Products' })]);
  const own = { sA: { fields: { title: 'div.copy > h1', text: 'div.copy > p' }, aue: { title: 'text', text: 'text' } } };
  const config = { path: '/r/pages/home', keys: { sA: 'nowhere' }, types: { sA: 'hero' }, templates: {}, own, sections: [{ _type: 'hero', _key: 'sA', title: 'Hi', text: 'Sub' }] };
  const h = harness(new El('body', 'body', {}, [new El('main', 'main', {}, [new El('div', 'div.page', {}, [hero, grid])])]), config);
  labelled(h1, 'sA', 'title', 0);
  labelled(p, 'sA', 'text', 0);
  h.run(src);
  assert.equal(hero.getAttribute('data-sc-key'), 'sA', 'two levels above its fields, its demo panel included');
  const odd = harness(new El('body', 'body', {}, [new El('main', 'main', {}, [new El('div', 'div.page', {}, [new El('div', 'div.hero', {}, [new El('div', 'div.copy', {}, [new El('h1', 'h1', { text: 'Hi' })])]), new El('p', 'p', { text: 'Sub' })])])]), config);
  const [h1b] = odd.body.querySelectorAll('h1');
  labelled(h1b, 'sA', 'title', 0);
  labelled(odd.body.querySelectorAll('p')[0], 'sA', 'text', 0);
  odd.run(src);
  assert.deepEqual(odd.body.querySelectorAll('[data-sc-key]').map((e) => e.sel), ['div.page'], 'paths that disagree: their common ancestor (nothing else in it)');
});

test('page script: a copy of a section found by its selectors is filled by its template, never with the original\'s labels or index', async () => {
  const src = await script();
  const page = homePage({ sections: published });
  // MARK runs first, before the page script claims the sections: it labels their fields too
  labelled(page.hero.children[1].children[0], 'sA', 'title', 0);
  labelled(page.hero.children[0], 'sA', 'imageAlt', 0);
  page.run(src);
  page.draft('/r/pages/home', [published[0], { _type: 'hero', _key: 'sN', image: 'https://ew/new.jpg', title: 'New' }, published[1]]);
  const copy = page.main.children[1];
  assert.equal(copy.getAttribute('data-sc-key'), 'sN');
  assert.equal(copy.children[0].getAttribute('src'), 'https://ew/new.jpg');
  assert.deepEqual(marks(copy), [['sections/1/image', ''], ['sections/1/title', 'New']]);
  assert.ok(![...copy.walk()].some((e) => e.hasAttribute('data-sc-sub')));
});

/** The block toolbar the page script draws: its buttons by label, and what pressing one posts. */
const toolbar = (page) => page.body.querySelectorAll('[data-sc-ui]');
const button = (page, label) => [...page.body.walk()].find((e) => e.tagName === 'BUTTON' && e.getAttribute('aria-label') === label);
const press = (page, label) => { button(page, label).fire('pointerdown'); return page.parent.posted.at(-1); };
/** The pointer resting on an element: a switch to another block waits for the hover-intent delay. */
const hover = (page, el) => { el.fire('mouseover'); page.timers.filter(([, ms]) => ms === 180).forEach((t) => { const [fn] = t; t[0] = () => {}; fn(); }); };

test('block toolbar: only once an editor has spoken; hovering a section shows its name, move, duplicate, delete and insert', async () => {
  const src = await script();
  const page = homePage({ sections: published });
  page.run(src);
  hover(page, page.faq.children[0]);
  assert.equal(toolbar(page).length, 0, 'a visitor never sees it');
  page.editor('https://evil.example');
  hover(page, page.faq.children[0]);
  assert.equal(toolbar(page).length, 0, 'nor a page framed by anything else');

  const ew = 'https://main--ew-headless--aemxsc.preview.da.live';
  page.editor(ew);
  hover(page, page.faq.children[0]);
  assert.ok(toolbar(page).length > 0);
  assert.ok([...page.body.walk()].some((e) => e.textContent === 'Faq'), 'the block\'s name');
  const at = { type: 'structured-content-action', path: '/r/pages/home', pointer: '/data/sections' };
  // each action waits for the editor's next draft (as it comes back 250 ms later)
  const act = (label) => { const p = press(page, label); page.draft('/r/pages/home', published); return p; };
  assert.deepEqual(act('Move up'), [{ ...at, action: 'move', from: 1, to: 0 }, ew]);
  assert.equal(button(page, 'Move down').disabled, true, 'the last block');
  assert.deepEqual(act('Duplicate'), [{ ...at, action: 'duplicate', from: 1 }, ew]);
  assert.deepEqual(act('Delete'), [{ ...at, action: 'remove', from: 1 }, ew]);
  assert.deepEqual(act('Add a block below'), [{ ...at, action: 'insert', to: 2 }, ew]);
  assert.deepEqual(act('Select Faq'), [{ type: 'structured-content-select', path: '/r/pages/home', pointer: '/data/sections', index: 1 }, ew]);

  hover(page, page.hero.children[0]);
  assert.deepEqual(press(page, 'Move down'), [{ ...at, action: 'move', from: 0, to: 1 }, ew], 'follows the hover');
  assert.equal(button(page, 'Move up').disabled, true);
  const sent = page.parent.posted.length;
  button(page, 'Delete').fire('pointerdown');
  assert.equal(page.parent.posted.length, sent, 'a second press before the draft comes back is ignored (no double delete)');
  page.draft('/r/pages/home', [published[1], published[0]]);
  hover(page, page.hero.children[0]);
  assert.deepEqual(press(page, 'Move up'), [{ ...at, action: 'move', from: 1, to: 0 }, ew], 'after the draft: the block\'s new index');
  hover(page, page.products.children[0]);
  assert.equal(toolbar(page).filter((e) => e.style.display !== 'none').length, 0, 'not a block: hidden');
});

test('block menu: right-click a block in EW Headless for its actions; Escape or an action closes it; SC Studio keeps the browser\'s menu', async () => {
  const src = await script();
  const page = homePage({ sections: published });
  page.run(src);
  const menu = () => [...page.body.walk()].find((e) => e.getAttribute?.('role') === 'menu');
  const item = (label) => [...menu().walk()].find((e) => e.tagName === 'BUTTON' && e.getAttribute('aria-label') === label);
  page.editor('https://main--sc-studio--aemxsc.preview.da.live');
  let e = page.faq.children[0].fire('contextmenu', { clientX: 40, clientY: 60, preventDefault() { this.prevented = true; } });
  assert.equal(menu(), undefined);
  assert.equal(e.prevented, undefined, 'the browser\'s own menu');

  const ew = 'https://main--ew-headless--aemxsc.preview.da.live';
  page.editor(ew);
  e = page.faq.children[0].fire('contextmenu', { clientX: 40, clientY: 60, preventDefault() { this.prevented = true; } });
  assert.equal(e.prevented, true);
  assert.deepEqual([...menu().walk()].filter((x) => x.tagName === 'BUTTON').map((b) => b.getAttribute('aria-label')),
    ['Select Faq', 'Move up', 'Move down', 'Duplicate', 'Hide', 'Add a block above', 'Add a block below', 'Delete']);
  assert.equal(item('Move down').disabled, true, 'the last block');
  const at = { type: 'structured-content-action', path: '/r/pages/home', pointer: '/data/sections' };
  item('Add a block above').fire('pointerdown');
  assert.deepEqual(page.parent.posted.at(-1), [{ ...at, action: 'insert', to: 1 }, ew]);
  assert.equal(menu(), undefined, 'an action closes it');
  page.draft('/r/pages/home', published);
  page.hero.children[0].fire('contextmenu', { clientX: 40, clientY: 20 });
  assert.ok(menu());
  page.body.fire('keydown', { key: 'Escape' });
  assert.equal(menu(), undefined, 'Escape closes it');
});

test('block drag: the toolbar\'s handle drags a block; a line shows where it lands; dropping posts the move', async () => {
  const src = await script();
  const page = homePage({ sections: published });
  page.hero.getBoundingClientRect = () => ({ top: 0, left: 0, width: 300, height: 100, bottom: 100, right: 300 });
  page.faq.getBoundingClientRect = () => ({ top: 200, left: 0, width: 300, height: 100, bottom: 300, right: 300 });
  page.run(src);
  const ew = 'https://main--sc-studio--aemxsc.preview.da.live';
  page.editor(ew);
  hover(page, page.faq.children[0]);
  button(page, 'Drag to move').fire('pointerdown');
  page.body.fire('pointermove', { clientY: 20 });
  const line = [...page.body.walk()].find((x) => x.hasAttribute?.('data-sc-drop'));
  assert.ok(line && line.style.display !== 'none', 'the drop line');
  assert.equal(line.style.top, '-2px', 'above the hero');
  page.body.fire('pointerup', { clientY: 20 });
  assert.deepEqual(page.parent.posted.at(-1), [{ type: 'structured-content-action', path: '/r/pages/home', pointer: '/data/sections', action: 'move', from: 1, to: 0 }, ew]);
  assert.equal(line.style.display, 'none');
  page.draft('/r/pages/home', published);
  const sent = page.parent.posted.length;
  hover(page, page.faq.children[0]);
  button(page, 'Drag to move').fire('pointerdown');
  page.body.fire('pointerup', { clientY: 260 });
  assert.equal(page.parent.posted.length, sent, 'dropped where it was: nothing to move');
});

test('block drag: the drop goes by the block under the pointer, not the list order (an app\'s grid can place blocks out of order)', async () => {
  const src = await script();
  const page = homePage({ sections: published });
  // the FAQ (index 1) shows above the hero (index 0)
  page.faq.getBoundingClientRect = () => ({ top: 0, left: 0, width: 300, height: 100, bottom: 100, right: 300 });
  page.hero.getBoundingClientRect = () => ({ top: 200, left: 0, width: 300, height: 100, bottom: 300, right: 300 });
  page.run(src);
  const ew = 'https://main--ew-headless--aemxsc.preview.da.live';
  page.editor(ew);
  hover(page, page.hero.children[0]);
  button(page, 'Drag to move').fire('pointerdown');
  page.body.fire('pointerup', { clientY: 80 });
  assert.deepEqual(page.parent.posted.at(-1)[0], { type: 'structured-content-action', path: '/r/pages/home', pointer: '/data/sections', action: 'move', from: 0, to: 1 }, 'below the FAQ: after it in the list');
});

test('block toolbar: crossing another block on the way to the toolbar doesn\'t move it', async () => {
  const src = await script();
  const page = homePage({ sections: published });
  page.run(src);
  page.editor('https://main--ew-headless--aemxsc.preview.da.live');
  hover(page, page.faq.children[0]);
  page.hero.children[1].fire('mouseover');
  button(page, 'Move up').fire('mouseover');
  page.timers.filter(([, ms]) => ms === 180).forEach(([fn]) => fn());
  assert.ok(button(page, 'Select Faq'), 'still the FAQ\'s toolbar');
});

test('block toolbar: stays on screen for a block at the top of the viewport; the slide keeps the app\'s own transform and transition', async () => {
  const src = await script();
  const page = homePage({ sections: published });
  page.hero.getBoundingClientRect = () => ({ top: -400, left: 0, width: 300, height: 900, bottom: 500, right: 300 });
  page.run(src);
  page.editor('https://main--ew-headless--aemxsc.preview.da.live');
  hover(page, page.hero.children[0]);
  const [ui] = toolbar(page);
  assert.ok(parseFloat(ui.style.top) + parseFloat(ui.children[0].style.top) >= 0, 'the bar is inside the viewport');
  page.faq.style.transform = 'translateX(-50%)';
  page.faq.style.transition = 'opacity .2s';
  let calls = 0;
  page.faq.getBoundingClientRect = () => { calls += 1; return { top: calls === 1 ? 500 : 100, left: 0, width: 300, height: 100, bottom: 600, right: 300 }; };
  page.draft('/r/pages/home', [published[1], published[0]]);
  page.timers.filter(([, ms]) => ms === 300).forEach(([fn]) => fn());
  assert.equal(page.faq.style.transform, 'translateX(-50%)');
  assert.equal(page.faq.style.transition, 'opacity .2s');
});

test('block toolbar: SC Studio gets the actions it handles (move, delete); an editor\'s focus outlines and scrolls to the block', async () => {
  const src = await script();
  const page = homePage({ sections: published });
  page.run(src);
  page.timers.filter(([, ms]) => ms === 1500 || ms === 4000).forEach(([fn]) => fn());
  assert.ok(page.parent.posted.filter(([m, o]) => m.type === 'structured-content-ready' && o === '*').length >= 1, 'asks a slow editor again for its draft');
  page.editor('https://main--sc-studio--aemxsc.preview.da.live');
  hover(page, page.hero.children[1]);
  assert.ok(button(page, 'Move down') && button(page, 'Delete'));
  assert.equal(button(page, 'Duplicate'), undefined);
  assert.equal(button(page, 'Add a block below'), undefined);
  page.editor('https://main--sc-studio--aemxsc.preview.da.live', { type: 'structured-content-focus', path: '/r/pages/home', pointer: '/data/sections', index: 1 });
  assert.equal(page.faq.scrolled, true);
  assert.ok(button(page, 'Select Faq'), 'its toolbar');
  assert.doesNotThrow(() => page.editor('https://main--sc-studio--aemxsc.preview.da.live', { type: 'structured-content-focus', path: '/r/pages/home', index: 9 }));
  assert.deepEqual(page.debug, []);
});

test('block toolbar: EW Headless can save a block as a pattern, or detach a placed one; SC Studio can\'t', async () => {
  const src = await script();
  const page = homePage({ sections: [published[0], { ...published[1], _pattern: '/r/patterns/faq' }] });
  page.run(src);
  const ew = 'https://main--ew-headless--aemxsc.preview.da.live';
  page.editor(ew);
  const at = { type: 'structured-content-action', path: '/r/pages/home', pointer: '/data/sections' };
  hover(page, page.hero.children[0]);
  assert.equal(button(page, 'Detach pattern'), undefined);
  assert.deepEqual(press(page, 'Save as pattern'), [{ ...at, action: 'pattern', from: 0 }, ew]);
  page.draft('/r/pages/home', [published[0], { ...published[1], _pattern: '/r/patterns/faq' }]);
  hover(page, page.faq.children[0]);
  assert.equal(button(page, 'Save as pattern'), undefined);
  assert.deepEqual(press(page, 'Detach pattern'), [{ ...at, action: 'detach', from: 1 }, ew]);
  const studio = homePage({ sections: published });
  studio.run(src);
  studio.editor('https://main--sc-studio--aemxsc.preview.da.live');
  hover(studio, studio.hero.children[0]);
  assert.equal(button(studio, 'Save as pattern'), undefined);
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
  const attrs = [];
  const appended = [];
  globalThis.HTMLRewriter = class {
    constructor() { this.h = []; }
    on(selector, handlers) { this.h.push([selector, handlers]); return this; }
    transform(res) {
      for (const [selector, handlers] of this.h) {
        handlers.element?.({ getAttribute: () => null, setAttribute: (k, v) => attrs.push([selector, k, v]), removeAttribute() {}, setInnerContent: (v) => set.push([selector, v]), append: (html) => appended.push(html) });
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
  return { set, attrs, appended, go: (path) => worker.fetch(new Request(`https://${HOST}${path}`), env, {}) };
}

test('edge: an image in the Structured Content standard ({ src, alt }) shows its src, as a URL value does', async () => {
  const config = { routes: { '/about': [
    { selector: 'img.a', path: '/r/heroes/about', field: 'image', aue: 'media', sample: '' },
    { selector: 'img.b', path: '/r/heroes/about', field: 'logo', aue: 'media', sample: '' },
  ] } };
  const fd = edge(config, { '/r/heroes/about': { image: { src: 'https://x.test/new.jpg', alt: 'A barn' }, logo: 'https://x.test/logo.png' } });
  await fd.go('/about');
  assert.deepEqual(fd.attrs.filter(([, k]) => k === 'src'), [['img.a', 'src', 'https://x.test/new.jpg'], ['img.b', 'src', 'https://x.test/logo.png']]);
  const marks = JSON.parse(/<script type="application\/json" id="sc-frontdoor"[^>]*>(.*?)<\/script>/.exec(fd.appended.join(''))[1]);
  assert.equal(marks[0].value, 'https://x.test/new.jpg', 'the browser script gets the src too');
});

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
  assert.deepEqual(marks.map((m) => [m.key, m.sub, m.field, m.top]), [['sA', 'title', 'sections/1/title', true], ['sB', 'title', 'sections/0/title', true]],
    'each at its section\'s current index (MARK marks it when the page script can\'t)');

  const removed = edge(pageConfig, { '/r/pages/home': { sections: [{ _type: 'faq', _key: 'sB', title: 'Ask us anything' }] } });
  await removed.go('/');
  assert.deepEqual(removed.set, [['main > section.faq > h2', 'Ask us anything']], 'a removed section\'s element keeps the app\'s text (the script hides it)');
  const gone = JSON.parse(/id="sc-frontdoor"[^>]*>(.*?)<\/script>/.exec(removed.appended.join(''))[1]).find((m) => m.key === 'sA');
  assert.deepEqual([gone.field, gone.top], [null, false], 'a section no longer in the record is never marked onto another entry');
});

test('edge: a route without a page gets no page script', async () => {
  const fd = edge(pageConfig, { '/r/heroes/about': { title: 'About' } });
  await fd.go('/about');
  assert.doesNotMatch(fd.appended.join(''), /page\.js|sc-page/);
});

test('edge: a placed pattern is merged under the page\'s overrides (a locked field is the pattern\'s), for the values and the page script', async () => {
  const fd = edge(pageConfig, {
    '/r/pages/home': { sections: [{ _type: 'hero', _key: 'sA', _pattern: '/r/patterns/launch' }, { _type: 'faq', _key: 'sB', _pattern: '/r/patterns/faq', title: 'Mine' }] },
    '/r/patterns/launch': { title: 'Launch', sections: [{ _type: 'hero', _key: 'p1', title: 'Launch week' }] },
    '/r/patterns/faq': { title: 'FAQ', sections: [{ _type: 'faq', _key: 'p2', title: 'Ask us', 'x-locked': ['title'] }] },
  });
  await fd.go('/');
  assert.deepEqual(fd.set, [['main > section.hero > h1', 'Launch week'], ['main > section.faq > h2', 'Ask us']]);
  const embedded = JSON.parse(/<script type="application\/json" id="sc-page"[^>]*>(.*?)<\/script>/.exec(fd.appended.join(''))[1]);
  assert.deepEqual(embedded.sections, [
    { _type: 'hero', _key: 'sA', _pattern: '/r/patterns/launch', title: 'Launch week' },
    { _type: 'faq', _key: 'sB', _pattern: '/r/patterns/faq', title: 'Ask us' },
  ]);
  const missing = edge(pageConfig, { '/r/pages/home': { sections: [{ _type: 'hero', _key: 'sA', _pattern: '/r/patterns/gone', title: 'Own' }] } });
  await missing.go('/');
  assert.deepEqual(missing.set, [['main > section.hero > h1', 'Own']], 'a pattern that isn\'t there leaves the entry as it is');
});

/** MARK run on a page of the given marks: each binding's element (by dom) under a parent; `tagged` section roots exist. */
async function markRun(v, { tagged = [], renamed = {} } = {}) {
  const src = await (await worker.fetch(new Request(`https://${HOST}/.sc-frontdoor/mark.js`), {}, {})).text();
  const attrs = () => { const a = new Map(); return { getAttribute: (k) => a.get(k) ?? null, setAttribute: (k, x) => a.set(k, String(x)), removeAttribute: (k) => a.delete(k) }; };
  const els = Object.fromEntries(v.map((b) => [b.dom, { ...attrs(), textContent: b.sample, parentElement: attrs(), children: [] }]));
  // renamed: { dom: selector } an element whose crawl selector no longer matches, found only by the other
  const alias = Object.fromEntries(Object.entries(renamed).map(([a, b]) => [b, a]));
  const listeners = {};
  const beacons = [];
  const timers = [];
  const posted = [];
  const dispatched = [];
  const g = {
    document: {
      getElementById: () => ({ textContent: JSON.stringify(v), dataset: { site: 'a/b', route: '/' } }),
      querySelector: (s) => (renamed[s] ? null : els[alias[s] ?? s]) ?? (tagged.some((k) => s === `[data-sc-key="${k}"]:not([data-sc-loose])`) ? {} : null), querySelectorAll: () => [],
      createElement: () => ({ remove() {} }), head: { append() {} }, body: { querySelectorAll: () => [], append() {} }, documentElement: {},
    },
    location: { pathname: '/', hash: '' }, navigator: { sendBeacon: (u, b) => beacons.push(JSON.parse(b)) },
    addEventListener: (type, fn) => { listeners[type] = fn; }, setTimeout: (fn, ms) => { timers.push([fn, ms]); return 0; }, clearTimeout() {},
    MutationObserver: class { observe() {} disconnect() {} }, CSS: { escape: (s) => s },
    parent: { postMessage: (m, o) => posted.push([m, o]) }, dispatchEvent: (ev) => dispatched.push(ev),
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
  };
  g.window = g;
  new Function(...Object.keys(g), src)(...Object.values(g));
  const prop = (dom) => els[dom].getAttribute('data-aue-prop');
  const attr = (dom, a) => els[dom].getAttribute(a);
  return { prop, attr, listeners, beacons, timers, posted, dispatched, parent: g.parent };
}

const markV = [
  { dom: 'h2.q', path: '/r/pages/home', field: 'sections/1/title', key: 'sB', sub: 'title', pg: true, top: true, aue: 'text', sample: 'Questions', value: 'Questions' },
  { dom: 'p.r', path: '/r/pages/home', field: 'sections/0/text', key: 'sR', sub: 'text', top: true, aue: 'text', sample: 'Elsewhere', value: null },
  { dom: 'h1.t', path: '/r/promo', field: 'label', top: true, aue: 'text', sample: 'Sale', value: null },
];

test('MARK leaves a section the page script found alone, but counts it in its coverage beacon', async () => {
  const m = await markRun(markV, { tagged: ['sB'] });
  assert.equal(m.prop('h2.q'), null, 'the page script marks it');
  assert.equal(m.prop('p.r'), 'sections/0/text', 'a section with no element of its own: MARK marks it, at its index');
  assert.equal(m.prop('h1.t'), 'label');
  m.timers.filter(([, ms]) => ms === 15000).forEach(([fn]) => fn());
  assert.equal(m.beacons[0].n, 3, 'the beacon counts every binding the page was served with');
});

test('MARK speaks SC Studio\'s live drafts: says it\'s ready, and passes a draft from Studio for this site on as sc:draft', async () => {
  const m = await markRun(markV);
  assert.deepEqual(m.posted.filter(([x]) => x?.type === 'structured-content-ready').map(([, o]) => o), ['*'], 'ready, once (no data in it)');
  const studio = 'https://main--sc-studio--aemxsc.preview.da.live';
  const draft = { type: 'structured-content', org: 'a', site: 'b', path: '/r/pages/home', data: { sections: [{ _key: 'sR' }, { _key: 'sB' }] } };
  m.listeners.message({ origin: studio, source: m.parent, data: draft });
  m.listeners.message({ origin: 'https://workspace-shell--ew-headless--aemxsc.preview.da.live', source: m.parent, data: draft });
  assert.deepEqual(m.dispatched.map((e) => [e.type, e.detail.path, e.detail.data.sections.length]), [['sc:draft', '/r/pages/home', 2], ['sc:draft', '/r/pages/home', 2]], 'SC Studio and EW Headless');
  for (const [why, e] of [
    ['another origin', { origin: 'https://evil.example', source: m.parent, data: draft }],
    ['a look-alike origin', { origin: 'https://main--sc-studio--aemxsc.preview.da.live.evil.example', source: m.parent, data: draft }],
    ['another site', { origin: studio, source: m.parent, data: { ...draft, site: 'c' } }],
    ['not the parent window', { origin: studio, source: {}, data: draft }],
    ['no data', { origin: studio, source: m.parent, data: { ...draft, data: null } }],
  ]) {
    m.listeners.message(e);
    assert.equal(m.dispatched.length, 2, why);
  }
});

test('MARK finds a field whose selector has a React-generated id (new on each render) by the id\'s stable ends', async () => {
  const dom = '#radix-_R_2lah9bsnqbslb_-trigger-features-transcript';
  const v = [{ dom, path: '/r/pages/home', field: 'sections/3/items/0/text', key: 'sV', sub: 'items/0/text', pg: true, top: false, aue: 'text', sample: 'Transcript', value: null }];
  const m = await markRun(v, { renamed: { [dom]: '[id^="radix-"][id$="-trigger-features-transcript"]' } });
  assert.deepEqual(['data-sc-sec', 'data-sc-sub'].map((a) => m.attr(dom, a)), ['sV', 'items/0/text']);
  const plain = await markRun(v, { renamed: { [dom]: '#elsewhere' } });
  assert.equal(plain.attr(dom, 'data-sc-sec'), null, 'only by those ends');
});

test('MARK marks a page binding whose section the page script couldn\'t find, and follows drafts to its current index', async () => {
  const m = await markRun(markV);
  assert.equal(m.prop('h2.q'), 'sections/1/title', 'no root found: MARK marks it so it stays editable');
  assert.deepEqual(['data-sc-sec', 'data-sc-sub', 'data-sc-aue'].map((a) => m.attr('h2.q', a)), ['sB', 'title', 'text'], 'and says whose field it is, for the page script to find the section');
  assert.equal(m.attr('h1.t', 'data-sc-sec'), null, 'not on other records\' fields');
  m.listeners['sc:draft']({ detail: { path: '/r/pages/home', data: { sections: [{ _key: 'sB' }, { _key: 'sX' }, { _key: 'sR' }] } } });
  assert.equal(m.prop('p.r'), 'sections/2/text', 'moved by a draft: marked at its new index');
  assert.equal(m.prop('h2.q'), 'sections/0/title');
  m.listeners['sc:draft']({ detail: { path: '/r/other', data: { sections: [] } } });
  assert.equal(m.prop('p.r'), 'sections/2/text', 'another record\'s draft changes nothing');
  m.listeners['sc:draft']({ detail: { path: '/r/pages/home', data: { sections: [{ _key: 'sB' }] } } });
  assert.equal(m.prop('p.r'), null, 'removed from the list: no longer marked (never onto another entry)');
  assert.equal(m.prop('h1.t'), 'label', 'other records are as they were');
  for (const bad of [{}, { detail: null }, { detail: { path: '/r/pages/home', data: { sections: 'x' } } }]) assert.doesNotThrow(() => m.listeners['sc:draft'](bad));
});

test('page script: a hidden block (_hidden) is out of sight but keeps its place and index; Hide on the EW toolbar asks for it', async () => {
  const src = await script();
  const page = homePage({ sections: [published[0], { ...published[1], _hidden: true }] });
  page.run(src);
  assert.equal(page.faq.style.display, 'none');
  assert.deepEqual(marks(page.hero), [['sections/0/image', ''], ['sections/0/title', 'Built for the long haul']]);
  page.draft('/r/pages/home', published);
  assert.equal(page.faq.style.display, '', 'shown again');
  const ew = 'https://main--ew-headless--aemxsc.preview.da.live';
  page.editor(ew);
  hover(page, page.faq.children[0]);
  assert.deepEqual(press(page, 'Hide'), [{ type: 'structured-content-action', path: '/r/pages/home', pointer: '/data/sections', action: 'hide', from: 1 }, ew]);
});

test('page script: an empty page in EW Headless offers "Add a block" (insert at 0); SC Studio and a page with blocks don\'t', async () => {
  const src = await script();
  const page = homePage({ sections: published });
  page.run(src);
  page.editor('https://main--sc-studio--aemxsc.preview.da.live');
  page.draft('/r/pages/home', []);
  assert.equal(button(page, 'Add a block'), undefined, 'SC Studio has no insert');
  const ew = 'https://main--ew-headless--aemxsc.preview.da.live';
  page.editor(ew);
  assert.deepEqual(press(page, 'Add a block'), [{ type: 'structured-content-action', path: '/r/pages/home', pointer: '/data/sections', action: 'insert', to: 0 }, ew]);
  page.draft('/r/pages/home', published);
  assert.equal(button(page, 'Add a block'), undefined, 'gone once the page has a block');
});

test('page script: tells the editor which blocks it can show (one is on the page to copy), once and again only when that changes', async () => {
  const src = await script();
  const page = homePage({ sections: published });
  page.run(src);
  const ew = 'https://main--ew-headless--aemxsc.preview.da.live';
  const offers = () => page.parent.posted.filter(([m]) => m.type === 'structured-content-blocks');
  assert.equal(offers().length, 0, 'not before an editor speaks');
  page.editor(ew);
  page.draft('/r/pages/home', published);
  assert.deepEqual(offers(), [[{ type: 'structured-content-blocks', path: '/r/pages/home', pointer: '/data/sections', types: ['faq', 'hero'] }, ew]]);
});

/* ---- personalize a block (core/personalize.js): the edge picks the variant, the page script follows drafts ---- */
const varied = [
  { _type: 'hero', _key: 'sA', title: 'Built for the long haul', _variants: [{ audience: 'returning', title: 'Welcome back' }, { audience: 'search', title: 'Found us?' }] },
  { _type: 'faq', _key: 'sB', title: 'Questions' },
];

test('edge: the variant for the visitor\'s audience is in the HTML and in the page record it embeds (no flicker); returning visitors get a cookie', async () => {
  const fd = edge(pageConfig, { '/r/pages/home': { sections: varied } });
  const res = await fd.go('/?audience=returning');
  assert.deepEqual(fd.set[0], ['main > section.hero > h1', 'Welcome back']);
  const embedded = JSON.parse(/id="sc-page"[^>]*>(.*?)<\/script>/.exec(fd.appended.join(''))[1]);
  assert.deepEqual(embedded.audience, ['returning']);
  assert.equal(embedded.sections[0].title, 'Welcome back');
  assert.ok(embedded.sections.every((s) => !('_variants' in s)), 'other audiences\' variants stay at the edge');
  const marks = JSON.parse(/id="sc-frontdoor"[^>]*>(.*?)<\/script>/.exec(fd.appended.join(''))[1]);
  assert.equal(marks.find((m) => m.key === 'sA').value, 'Welcome back', 'MARK finds the variant\'s text');
  assert.match(res.headers.get('Set-Cookie') ?? '', /^sc_visit=1;/, 'a first visit to a page with variants: returning next time');

  const nobody = edge(pageConfig, { '/r/pages/home': { sections: varied } });
  await nobody.go('/?audience=none');
  assert.equal(nobody.set.find(([s]) => s === 'main > section.hero > h1'), undefined, 'the block\'s own text: the app\'s, untouched');

  const own = edge({ ...pageConfig, audiences: [{ id: 'devs', title: 'Developers', rule: 'query:ref=gh' }] }, { '/r/pages/home': { sections: [{ ...varied[0], _variants: [{ audience: 'devs', title: 'Hello, developer' }] }, varied[1]] } });
  const r2 = await own.go('/?ref=gh');
  assert.deepEqual(own.set[0], ['main > section.hero > h1', 'Hello, developer'], 'the site\'s own audiences, from the front door config');
  assert.equal(r2.headers.get('Set-Cookie'), null, 'no audience of this site reads the visit cookie');
});

test('page script: a draft shows the variant of the audience the editor previews (else the edge\'s); the block\'s own when none', async () => {
  const src = await script();
  const page = homePage({ sections: published, config: { audience: ['returning'] } });
  page.run(src);
  page.draft('/r/pages/home', varied);
  assert.deepEqual(marks(page.hero), [['sections/0/image', ''], ['sections/0/title', 'Welcome back']], 'SC Studio\'s draft: the edge\'s audience');
  const draft = (audience) => page.listeners['sc:draft']({ detail: { path: '/r/pages/home', data: { sections: varied }, audience } });
  draft('search');
  assert.equal(page.hero.children[1].children[0].textContent, 'Found us?');
  draft(null);
  assert.equal(page.hero.children[1].children[0].textContent, 'Built for the long haul', 'Everyone: the block as it is');
  draft(['mobile', 'returning']);
  assert.equal(page.hero.children[1].children[0].textContent, 'Welcome back');
  assert.deepEqual(page.debug, []);
});

test('block toolbar: Personalize asks EW Headless for a variant of the block; SC Studio has none', async () => {
  const src = await script();
  const page = homePage({ sections: published });
  page.run(src);
  page.editor('https://main--sc-studio--aemxsc.preview.da.live');
  hover(page, page.faq.children[0]);
  assert.equal(button(page, 'Personalize'), undefined);
  const ew = 'https://main--ew-headless--aemxsc.preview.da.live';
  page.editor(ew);
  hover(page, page.hero.children[0]);
  assert.deepEqual(press(page, 'Personalize'), [{ type: 'structured-content-action', path: '/r/pages/home', pointer: '/data/sections', action: 'personalize', from: 0 }, ew]);
});

test('MARK passes the audience an editor previews on with its draft', async () => {
  const m = await markRun(markV);
  const draft = { type: 'structured-content', org: 'a', site: 'b', path: '/r/pages/home', data: { sections: [] }, audience: 'returning' };
  m.listeners.message({ origin: 'https://main--ew-headless--aemxsc.preview.da.live', source: m.parent, data: draft });
  assert.equal(m.dispatched[0].detail.audience, 'returning');
});

test('block toolbar: EW Headless\'s open comment counts show on each block; Comments asks the editor to open them', async () => {
  const src = await script();
  const page = homePage({ sections: published });
  page.run(src);
  const ew = 'https://main--ew-headless--aemxsc.preview.da.live';
  page.editor(ew);
  hover(page, page.faq.children[0]);
  assert.ok(button(page, 'Comment on this block'), 'no comments yet: a way to add one');
  const counts = (data) => page.editor(ew, { type: 'structured-content-comments', path: '/r/pages/home', pointer: '/data/sections', ...data });
  counts({ counts: [0, 2] });
  assert.equal(button(page, 'Comments: 2 open').textContent, '\u{1F4AC} 2', 'redrawn at once for the block under the pointer');
  assert.deepEqual(press(page, 'Comments: 2 open'), [{ type: 'structured-content-comments-open', path: '/r/pages/home', pointer: '/data/sections', index: 1 }, ew]);
  counts({ path: '/r/pages/other', counts: [0, 5] });
  assert.ok(button(page, 'Comments: 2 open'), 'another record\'s counts are ignored');
  page.listeners.message({ origin: 'https://evil.example', source: page.parent, data: { type: 'structured-content-comments', path: '/r/pages/home', counts: [0, 9] } });
  assert.ok(button(page, 'Comments: 2 open'), 'and anyone else\'s');
  hover(page, page.hero.children[0]);
  assert.ok(button(page, 'Comment on this block'));
});

test('edge: a locale\'s route shows the app\'s route without its prefix, with the locale\'s page record', async () => {
  const locales = [{ prefix: '/fr', code: 'fr' }, { prefix: '/de', location: '/de', app: 'prefixed' }];
  const fd = edge({ ...pageConfig, locales }, { '/fr/r/pages/home': { sections: [{ _type: 'hero', _key: 'sA', title: 'Fait pour durer' }, { _type: 'faq', _key: 'sB', title: 'Questions' }] } });
  const asked = [];
  const appFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => { asked.push(String(url)); return appFetch(url, init); };
  await fd.go('/fr');
  assert.ok(asked.includes('https://app.example/'), 'the app\'s own route');
  assert.deepEqual(fd.set, [['main > section.hero > h1', 'Fait pour durer']], 'the French record\'s values');
  const embedded = JSON.parse(/<script type="application\/json" id="sc-page"[^>]*>(.*?)<\/script>/.exec(fd.appended.join(''))[1]);
  assert.equal(embedded.path, '/fr/r/pages/home', 'the page script follows drafts of the French record');
  const marks = JSON.parse(/id="sc-frontdoor"[^>]*>(.*?)<\/script>/.exec(fd.appended.join(''))[1]);
  assert.deepEqual([...new Set(marks.map((m) => m.path))], ['/fr/r/pages/home']);
  globalThis.fetch = appFetch;
});

test('localeOf: the locale a path is in, its route without the prefix, and its record path', async () => {
  const { localeOf } = await import('../frontdoor/worker.js');
  const config = { locales: [{ prefix: '/fr/', code: 'fr' }, { prefix: '/ca', code: 'fr-CA', location: '/ca/fr', path: '{root}/{code}/pages/{page}' }, { prefix: '../x' }] };
  const fr = localeOf(config, '/fr/shop');
  assert.deepEqual([fr.prefix, fr.route, fr.upstream, fr.record('/mux/pages/shop')], ['/fr', '/shop', '/shop', '/fr/mux/pages/shop']);
  assert.equal(localeOf(config, '/fr').route, '/');
  assert.equal(localeOf(config, '/ca/x').record('/mux/pages/home'), '/mux/fr-CA/pages/home');
  assert.equal(localeOf(config, '/france'), null, 'a prefix is a whole folder');
  assert.equal(localeOf(config, '/x'), null);
  assert.equal(localeOf({}, '/fr'), null);
  assert.equal(localeOf({ locales: [{ prefix: '/de', app: 'prefixed' }] }, '/de/x').upstream, '/de/x', 'an app that serves the prefix itself');
});

test('Edit | Preview: in Preview the page has no toolbar, menu, outline or "Add a block", across drafts; in Edit a click selects its block and Alt-click uses the page', async () => {
  const src = await script();
  const page = homePage({ sections: published });
  page.run(src);
  const ew = 'https://main--ew-headless--aemxsc.preview.da.live';
  const mode = (m, origin = ew) => page.editor(origin, { type: 'structured-content-mode', mode: m });
  const shown = () => toolbar(page).filter((e) => e.style.display !== 'none' && e.getAttribute('role') !== 'menu');
  page.editor(ew);
  hover(page, page.faq.children[0]);
  assert.ok(shown().length > 0, 'Edit: the toolbar');

  mode('preview', 'https://evil.example');
  hover(page, page.hero.children[0]);
  assert.ok(shown().length > 0, 'only the editor switches it');

  mode('preview');
  assert.equal(shown().length, 0, 'Preview: the toolbar goes at once');
  page.draft('/r/pages/home', published);
  page.editor(ew);
  hover(page, page.faq.children[0]);
  assert.equal(shown().length, 0, 'and stays gone across drafts');
  const sent = page.parent.posted.length;
  const right = page.faq.children[0].fire('contextmenu', { clientX: 40, clientY: 60, preventDefault() { this.prevented = true; } });
  assert.equal(right.prevented, undefined, 'the browser\'s own menu');
  const click = page.faq.children[0].fire('click', { preventDefault() { this.prevented = true; } });
  assert.equal(click.prevented, undefined, 'a click is the app\'s');
  page.editor(ew, { type: 'structured-content-focus', path: '/r/pages/home', pointer: '/data/sections', index: 1 });
  assert.equal(shown().length, 0, 'no outline from the editor\'s focus');
  page.draft('/r/pages/home', []);
  assert.equal(button(page, 'Add a block'), undefined, 'an empty page offers nothing');
  assert.equal(page.parent.posted.length, sent, 'nothing posted');

  mode('edit');
  assert.ok(button(page, 'Add a block'), 'Edit again: "Add a block" on the empty page');
  page.draft('/r/pages/home', published);
  hover(page, page.faq.children[0]);
  assert.ok(shown().length > 0, 'and the toolbar');
  const select = page.faq.children[0].fire('click', { preventDefault() { this.prevented = true; } });
  assert.equal(select.prevented, true, 'Edit: a click selects, the app doesn\'t get it');
  assert.deepEqual(page.parent.posted.at(-1), [{ type: 'structured-content-select', path: '/r/pages/home', pointer: '/data/sections', index: 1 }, ew]);
  const n = page.parent.posted.length;
  const alt = page.faq.children[0].fire('click', { altKey: true, preventDefault() { this.prevented = true; } });
  assert.equal(alt.prevented, undefined, 'Alt-click uses the page');
  assert.equal(page.parent.posted.length, n);
  page.products.children[0].fire('click', { preventDefault() { this.prevented = true; } });
  assert.equal(page.parent.posted.length, n, 'not a block: the app\'s');

  page.editor('https://main--sc-studio--aemxsc.preview.da.live');
  const studio = page.faq.children[0].fire('click', { preventDefault() { this.prevented = true; } });
  assert.equal(studio.prevented, undefined, 'SC Studio\'s clicks stay its bridge\'s');
});
