import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { CONSENT_BANNERS, crawl, inventory, markChanging } from '../core/crawl.js';

// just enough DOM for inventory(): elements holding text or children; selectors of tags, #id,
// .class, [attr] and [attr="v"], comma lists and descendants
const simple = (el, s) => s === '*' || [...s.matchAll(/([#.]?)([\w-]+)|\[([\w-]+)(?:="([^"]*)")?\]/g)].every(([, p, name, attr, val]) => {
  if (attr) return el.getAttribute(attr) != null && (val == null || el.getAttribute(attr) === val);
  if (p === '#') return el.id === name;
  if (p === '.') return el.classList.contains(name);
  return el.tagName === name.toUpperCase();
});
const chain = (el, parts) => {
  if (!simple(el, parts.at(-1))) return false;
  if (parts.length === 1) return true;
  for (let n = el.parentElement; n; n = n.parentElement) if (chain(n, parts.slice(0, -1))) return true;
  return false;
};
class El {
  constructor(tag, attrs = {}, kids = []) {
    Object.assign(this, { tagName: tag.toUpperCase(), attrs, id: attrs.id ?? '', dataset: {}, parentElement: null });
    this.classList = Object.assign((attrs.class ?? '').split(' ').filter(Boolean), { contains(c) { return this.includes(c); } });
    this.children = typeof kids === 'string' ? [] : kids;
    this.text = typeof kids === 'string' ? kids : '';
    this.children.forEach((c) => { c.parentElement = this; });
  }
  get textContent() { return [this.text, ...this.children.map((c) => c.textContent)].join(' '); }
  get innerHTML() { return this.textContent; }
  getAttribute(n) { return this.attrs[n] ?? null; }
  getBoundingClientRect() { return { x: 0, y: 0, width: 100, height: 20 }; }
  matches(sel) { return sel.split(',').some((s) => chain(this, s.trim().split(/\s+/))); }
  closest(sel) { for (let n = this; n; n = n.parentElement) if (n.matches(sel)) return n; return null; }
  querySelectorAll(sel) {
    const out = [];
    const walk = (n) => n.children.forEach((c) => { if (c.matches(sel)) out.push(c); walk(c); });
    walk(this);
    return out;
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null; }
}

afterEach(() => { for (const k of ['document', 'getComputedStyle', 'scrollX', 'scrollY']) delete globalThis[k]; });

test('inventory: text inside consent banners is never content', () => {
  const body = new El('body', {}, [
    new El('div', { id: 'onetrust-consent-sdk' }, [new El('p', {}, 'We use cookies to improve your experience'), new El('button', { id: 'onetrust-accept-btn-handler' }, 'Accept all')]),
    new El('div', { class: 'cky-consent-container' }, [new El('p', { class: 'cky-notice-des' }, 'This site uses cookies')]),
    new El('main', {}, [new El('section', { class: 'hero' }, [new El('h1', {}, 'Ridgeline Outfitters'), new El('p', {}, 'Gear for the long way round')])]),
  ]);
  const html = new El('html', {}, [body]);
  Object.assign(globalThis, {
    document: { body, documentElement: html, title: 'Home', scripts: [], querySelectorAll: (s) => html.querySelectorAll(s), querySelector: (s) => html.querySelector(s) },
    getComputedStyle: () => ({ visibility: 'visible', display: 'block' }),
    scrollX: 0,
    scrollY: 0,
  });
  const texts = (inv) => inv.elements.map((e) => e.text);
  assert.deepEqual(texts(inventory({ banners: CONSENT_BANNERS })), ['Ridgeline Outfitters', 'Gear for the long way round']);
  assert.equal(texts(inventory()).length, 5, 'without the banners listed, their text is read');
});

test('markChanging: text that changed in place and is gone from the page is changing; text that only moved is not', () => {
  const first = [{ selector: 'p:nth-of-type(1)', text: 'nsfw: 0.182' }, { selector: 'p:nth-of-type(2)', text: 'Hello' }, { selector: 'img', kind: 'image' }, { selector: 'h1', text: 'Same' }];
  const second = [{ selector: 'p:nth-of-type(1)', text: 'nsfw: error' }, { selector: 'p:nth-of-type(2)', text: 'A late banner' }, { selector: 'p:nth-of-type(3)', text: 'Hello' }, { selector: 'img', kind: 'image' }, { selector: 'h1', text: 'Same' }];
  const out = markChanging(first, second);
  assert.deepEqual(out.map((e) => Boolean(e.changing)), [true, false, false, false]);
  assert.equal(first[0].changing, undefined, 'the first read is left as it was');
});

test('crawl: a page whose read fails once (it reloaded) is read again after load; one that always fails is skipped', async () => {
  const thrown = new Map();
  const loads = [];
  const fail = { '/reloads': 1, '/broken': Infinity };
  const page = () => {
    let route;
    return {
      on() {},
      goto: async (u) => { route = new URL(u).pathname; return { ok: () => true, status: () => 200, headers: () => ({}) }; },
      waitForLoadState: async (state) => { if (state === 'load') loads.push(route); },
      locator: () => ({ first: () => ({ isVisible: async () => false }) }),
      waitForTimeout: async () => {},
      evaluate: async (fn) => {
        if (fn.name !== 'inventory') return [];
        const n = thrown.get(route) ?? 0;
        if (n < (fail[route] ?? 0)) { thrown.set(route, n + 1); throw new Error('page.evaluate: Execution context was destroyed\nmore'); }
        return { title: route, elements: [], links: [], sc: {}, unmatched: [] };
      },
      screenshot: async () => new Uint8Array(),
      close: async () => {},
    };
  };
  const browser = { newContext: async () => ({ newPage: async () => page() }), close: async () => {} };
  const lines = [];
  const capture = await crawl('https://app.example/', {
    launch: async () => browser,
    store: { put: async () => {} },
    log: (l) => { lines.push(l); },
    fetchFn: async () => new Response('<p>hi</p>'),
    routes: ['/', '/reloads', '/broken'],
  });
  assert.deepEqual(capture.routes.map((r) => r.route), ['/', '/reloads']);
  assert.ok(loads.includes('/reloads'), 'waited for the reloaded page to load');
  assert.ok(lines.includes('skip /broken: page.evaluate: Execution context was destroyed'), lines.join('\n'));
});
