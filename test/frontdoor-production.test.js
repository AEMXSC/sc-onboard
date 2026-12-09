import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import worker, { cacheable, coverageOf, robotsHeader, withBudget } from '../frontdoor/worker.js';
import { frontdoorErrors, recordFrontdoorError } from '../hosted/frontdoor-errors.js';
import { verifyCoverage } from '../hosted/coverage.js';

const APP = 'https://app.example';
const HOST = 'onboard-x.aemxsc.com';
const PAGE = '<html><head></head><body><h1 class="t">Start building</h1></body></html>';

// HTMLRewriter isn't in Node: this one calls each handler once with a stand-in element, and appends what they append
class FakeRewriter {
  static fail = new Set(); // selectors whose element throws on any change
  constructor() { this.handlers = []; }
  on(selector, h) { this.handlers.push([selector, h]); return this; }
  transform(res) {
    const added = [];
    const body = (async () => {
      let text = await res.text();
      for (const [selector, h] of this.handlers) {
        const boom = () => { if (FakeRewriter.fail.has(selector)) throw new Error(`cannot rewrite ${selector}`); };
        h.element?.({
          getAttribute: () => null,
          setAttribute: boom,
          removeAttribute: boom,
          setInnerContent: (v) => { boom(); text = text.replace('Start building', v); },
          append: (html) => { boom(); added.push(html); },
        });
      }
      return text + added.join('');
    })();
    return new Response(new ReadableStream({ async start(c) { c.enqueue(new TextEncoder().encode(await body)); c.close(); } }), res);
  }
}

const saved = { fetch: globalThis.fetch, HTMLRewriter: globalThis.HTMLRewriter, caches: globalThis.caches };
afterEach(() => {
  Object.assign(globalThis, saved);
  FakeRewriter.fail.clear();
});

/** The front door's world: KV config, the app, EW's records (with delays), the runner, the cache. */
function world({ config = {}, app, recordDelay = {}, values = { title: 'Start shipping' } } = {}) {
  const calls = [];
  const store = new Map();
  const cfg = {
    origin: APP,
    site: 'aemxsc/onboard-x',
    routes: { '/': [{ selector: 'h1.t', dom: 'h1.t', path: '/r/hero', field: 'title', aue: 'text', label: 'Title', sample: 'Start building' }] },
    ...config,
  };
  globalThis.HTMLRewriter = FakeRewriter;
  const bundles = new Map();
  globalThis.caches = {
    default: { match: async (k) => store.get(k)?.clone(), put: async (k, r) => { store.set(k, r); } },
    open: async () => ({ match: async (k) => bundles.get(k)?.clone(), put: async (k, r) => { bundles.set(k, r); } }),
  };
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input);
    calls.push({ url, init });
    if (url.startsWith('https://da-sc.')) {
      const path = url.replace(/^.*onboard-x/, '');
      if (recordDelay[path]) await new Promise((r) => { setTimeout(r, recordDelay[path]); });
      return Response.json({ data: values });
    }
    if (url.startsWith('https://runner.test/')) return new Response(null, { status: 202 });
    return app ? app(url, init) : new Response(PAGE, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
  };
  const waits = [];
  const env = { KV: { get: async (k) => (k === `frontdoor:${HOST}` ? cfg : null) }, RUNNER_URL: 'https://runner.test' };
  const ctx = { waitUntil: (p) => { waits.push(p); } };
  const go = async (path = '/', init = {}) => {
    const res = await worker.fetch(new Request(`https://${HOST}${path}`, init), env, ctx);
    await Promise.all(waits);
    return res;
  };
  return { go, calls, env, store, bundles, appCalls: () => calls.filter((c) => c.url.startsWith(APP)) };
}

test('withBudget: what misses the time is left out and counted late; a failure is not late', async () => {
  const slow = new Promise((r) => { setTimeout(() => r('slow'), 200); });
  const { values, late } = await withBudget([Promise.resolve('fast'), slow, Promise.reject(new Error('x'))], 30);
  assert.deepEqual(values, ['fast', undefined, undefined]);
  assert.equal(late, 1);
});

test('cacheable: anonymous page GETs only', () => {
  const r = (path, init = {}) => new Request(`https://${HOST}${path}`, init);
  assert.ok(cacheable(r('/')));
  assert.ok(!cacheable(r('/', { headers: { Cookie: 'sid=1' } })));
  assert.ok(!cacheable(r('/', { headers: { Authorization: 'Bearer x' } })));
  assert.ok(!cacheable(r('/', { method: 'POST', body: 'a=1' })));
  assert.ok(!cacheable(r('/?tier=preview')));
  assert.ok(!cacheable(r('/', { headers: { RSC: '1' } })), 'a React Server Components request is not the page');
});

test('robotsHeader: noindex unless the site is marked indexable', () => {
  assert.equal(robotsHeader({}), 'noindex, nofollow');
  assert.equal(robotsHeader({ indexable: 'true' }), 'noindex, nofollow');
  assert.equal(robotsHeader({ indexable: true }), null);
});

test('fail open: a rewrite that throws serves the app\'s page byte for byte, with the reason, and reports it', async () => {
  const w = world();
  FakeRewriter.fail.add('h1.t');
  const res = await w.go('/');
  assert.equal(await res.text(), PAGE);
  assert.match(res.headers.get('X-SC-Frontdoor-Error'), /cannot rewrite h1\.t/);
  const sent = w.calls.find((c) => c.url === 'https://runner.test/api/frontdoor-errors');
  assert.ok(sent, 'reported to the runner');
  assert.deepEqual(Object.keys(JSON.parse(sent.init.body)), ['host', 'path', 'reason', 'at']);
  assert.equal(JSON.parse(sent.init.body).host, HOST);
});

test('a page\'s live records are one cached bundle: the next view fetches none; preview never uses it', async () => {
  const many = Array.from({ length: 12 }, (_, i) => ({ selector: 'h1.t', dom: 'h1.t', path: `/r/item-${i}`, field: 'title', aue: 'text', sample: 'Start building' }));
  const w = world({ config: { routes: { '/': many } } });
  const records = () => w.calls.filter((c) => c.url.startsWith('https://da-sc.')).length;
  await w.go('/');
  assert.equal(records(), 12);
  assert.equal(w.bundles.size, 1);
  const again = await w.go('/');
  assert.equal(records(), 12, 'the second view fetched no record');
  assert.match(again.headers.get('X-SC-Frontdoor'), /12 records \(live\)/);
  assert.doesNotMatch(again.headers.get('X-SC-Frontdoor'), /late/);
  await w.go('/?tier=preview');
  assert.equal(records(), 24, 'preview reads each record');
  assert.equal(w.bundles.size, 1);
});

test('error reports go through the RUNNER service binding when there is one (not the public address)', async () => {
  const w = world();
  const sent = [];
  w.env.RUNNER = { fetch: async (url, init) => { sent.push({ url: String(url), init }); return new Response(null, { status: 202 }); } };
  FakeRewriter.fail.add('h1.t');
  await w.go('/');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].url, 'https://runner.test/api/frontdoor-errors');
  assert.equal(JSON.parse(sent[0].init.body).host, HOST);
  assert.equal(w.calls.some((c) => c.url.startsWith('https://runner.test/')), false, 'nothing over the public fetch');
});

test('fail open: a failure while marking (the body handler) also serves the page as it came', async () => {
  const w = world();
  FakeRewriter.fail.add('body');
  const res = await w.go('/');
  assert.equal(await res.text(), PAGE);
  assert.ok(res.headers.get('X-SC-Frontdoor-Error'));
});

test('fail open keeps the front door\'s headers: out of search, and the editors may frame it', async () => {
  const w = world({ app: () => new Response(PAGE, { headers: { 'Content-Type': 'text/html', 'X-Frame-Options': 'DENY' } }) });
  FakeRewriter.fail.add('h1.t');
  const res = await w.go('/');
  assert.equal(await res.text(), PAGE);
  assert.equal(res.headers.get('X-Robots-Tag'), 'noindex, nofollow');
  assert.equal(res.headers.get('X-Frame-Options'), null);
});

test('the cache keeps the app\'s and Edge Delivery\'s copy of the same path apart', async () => {
  const EDS = 'https://main--onboard-x--aemxsc.aem.live';
  const w = world({
    config: { eds: { origin: EDS, routes: ['/stories'] } },
    app: (url) => new Response(url.startsWith(EDS) ? '<nav>eds</nav>' : '<html>app</html>', { headers: { 'Content-Type': 'text/html' } }),
  });
  assert.match(await (await w.go('/nav.plain.html')).text(), /app/);
  const nav = await w.go('/nav.plain.html', { headers: { Referer: `https://${HOST}/stories` } });
  assert.match(await nav.text(), /eds/);
});

test('healthy page: the record\'s value at the edge, the marks, and no error', async () => {
  const w = world();
  const res = await w.go('/', { headers: { Cookie: 'sid=1' } });
  const html = await res.text();
  assert.match(html, /<h1 class="t">Start shipping<\/h1>/);
  assert.match(html, /id="sc-frontdoor"/);
  assert.equal(res.headers.get('X-SC-Frontdoor-Error'), null);
  assert.equal(res.headers.get('X-SC-Frontdoor'), 'aemxsc/onboard-x; app; 1 bindings; 1 records (live)');
});

test('records that miss the budget are left out and counted in the header', async () => {
  const w = world({ recordDelay: { '/r/hero': 150 } });
  w.env.RECORDS_BUDGET_MS = '20';
  const res = await w.go('/', { headers: { Cookie: 'sid=1' } });
  assert.match(await res.text(), /Start building/, 'the app\'s own text');
  assert.equal(res.headers.get('X-SC-Frontdoor'), 'aemxsc/onboard-x; app; 1 bindings; 0 records (live); 1 records late');
});

test('preview (the author\'s view in SC Studio) waits longer for records than the live page', async () => {
  const w = world({ recordDelay: { '/r/hero': 400 } });
  const live = await w.go('/', { headers: { Cookie: 'sid=1' } });
  assert.match(live.headers.get('X-SC-Frontdoor'), /0 records \(live\); 1 records late/, 'live keeps its 300 ms budget');
  const preview = await w.go('/?tier=preview', { headers: { Cookie: 'sid=1' } });
  assert.match(await preview.text(), /Start shipping/, 'the previewed value, not the app\'s text');
  assert.equal(preview.headers.get('X-SC-Frontdoor'), 'aemxsc/onboard-x; app; 1 bindings; 1 records (preview)');
  w.env.RECORDS_PREVIEW_BUDGET_MS = '50';
  assert.match((await w.go('/?tier=preview', { headers: { Cookie: 'sid=1' } })).headers.get('X-SC-Frontdoor'), /1 records late/, 'its own budget can be set');
});

/** Counts record fetches: started, open at once (the most), finished. */
function countRecords() {
  const n = { started: 0, open: 0, most: 0, done: 0 };
  const inner = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    if (!String(input).startsWith('https://da-sc.')) return inner(input, init);
    n.started += 1; n.open += 1; n.most = Math.max(n.most, n.open);
    try { return await inner(input, init); } finally { n.open -= 1; n.done += 1; }
  };
  return n;
}
const manyRecords = (count) => ({ routes: { '/': Array.from({ length: count }, (_, i) => ({ selector: 'h1.t', path: `/r/item-${i}`, field: 'title', aue: 'text', sample: 'Start building' })) } });

test('records: at most 6 fetched at a time, at most 100 per page view; the rest are counted in the header', async () => {
  const w = world({ config: manyRecords(150), recordDelay: Object.fromEntries(Array.from({ length: 150 }, (_, i) => [`/r/item-${i}`, 2])) });
  w.env.RECORDS_BUDGET_MS = '5000';
  const n = countRecords();
  const res = await w.go('/', { headers: { Cookie: 'sid=1' } });
  assert.equal(n.most, 6);
  assert.equal(n.started, 100);
  assert.equal(res.headers.get('X-SC-Frontdoor'), 'aemxsc/onboard-x; app; 150 bindings; 100 records (live); 50 records capped');
});

test('records that miss the budget keep loading after the page is sent (waitUntil), so the record cache fills', async () => {
  const w = world({ config: manyRecords(8), recordDelay: Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`/r/item-${i}`, 60])) });
  w.env.RECORDS_BUDGET_MS = '20';
  const n = countRecords();
  const res = await w.go('/', { headers: { Cookie: 'sid=1' } });
  assert.equal(res.headers.get('X-SC-Frontdoor'), 'aemxsc/onboard-x; app; 8 bindings; 0 records (live); 8 records late');
  assert.equal(n.done, 8, 'every record fetch finished before the waitUntil promises settled');
});

test('the app\'s HTML is cached for anonymous GETs, never with a cookie or for preview', async () => {
  const w = world({ app: () => new Response(PAGE, { headers: { 'Content-Type': 'text/html', 'Cache-Control': 'public, max-age=300', Vary: 'Accept-Encoding' } }) });
  await w.go('/');
  const again = await w.go('/');
  assert.equal(w.appCalls().length, 1, 'the second request came from the cache');
  assert.match(again.headers.get('X-SC-Frontdoor'), /; cached$/);
  assert.match(await again.text(), /Start shipping/, 'cached HTML is still rewritten');
  assert.equal(w.store.get(`https://${HOST}/.sc-frontdoor/cache/app/`).headers.get('Cache-Control'), 'public, max-age=60');
  await w.go('/', { headers: { Cookie: 'sid=1' } });
  await w.go('/?tier=preview');
  assert.equal(w.appCalls().length, 3);
  assert.equal(w.store.size, 1);
});

test('a page the app marks private, no-store is not cached', async () => {
  const w = world({ app: () => new Response(PAGE, { headers: { 'Content-Type': 'text/html', 'Cache-Control': 'private, no-store' } }) });
  await w.go('/');
  const again = await w.go('/');
  assert.equal(w.appCalls().length, 2, 'the second request went to the app');
  assert.doesNotMatch(again.headers.get('X-SC-Frontdoor'), /cached/);
  assert.equal(w.store.size, 0);
});

for (const headers of [{ 'Cache-Control': 'private' }, { 'Cache-Control': 'no-store' }, { 'Cache-Control': 'no-cache' }, { Vary: 'Accept-Language' }, { Vary: 'Accept-Encoding, Cookie' }]) {
  test(`not cached: the app's ${Object.entries(headers)[0].join(': ')}`, async () => {
    const w = world({ app: () => new Response(PAGE, { headers: { 'Content-Type': 'text/html', ...headers } }) });
    await w.go('/');
    await w.go('/');
    assert.equal(w.appCalls().length, 2);
    assert.equal(w.store.size, 0);
  });
}

test('a Next.js page is cached: it varies only on headers whose requests never use the cache', async () => {
  const vary = 'RSC, Next-Router-State-Tree, Next-Router-Prefetch, Next-Router-Segment-Prefetch, Next-Url, Accept-Encoding';
  const w = world({ app: () => new Response(PAGE, { headers: { 'Content-Type': 'text/html', 'Cache-Control': 's-maxage=31536000', Vary: vary } }) });
  await w.go('/');
  await w.go('/');
  assert.equal(w.appCalls().length, 1, 'the second request came from the cache');
  for (const h of ['Next-Router-Prefetch', 'Next-Router-Segment-Prefetch', 'Next-Url']) await w.go('/', { headers: { [h]: '1' } });
  assert.equal(w.appCalls().length, 4, 'a Next.js router request never uses the cache');
});

for (const headers of [{ 'HX-Request': 'true' }, { 'X-Requested-With': 'XMLHttpRequest' }, { 'X-PJAX': 'true' }, { 'X-Inertia': 'true' }, { Accept: 'application/json' }]) {
  test(`the cache is not used for a request with ${Object.entries(headers)[0].join(': ')}`, async () => {
    const w = world();
    await w.go('/', { headers });
    await w.go('/');
    await w.go('/', { headers });
    assert.equal(w.appCalls().length, 3, 'its answer is not kept, and the full page is not served to it');
    assert.equal(w.store.size, 1);
  });
}

test('the cache is used for a browser\'s page request (Accept includes text/html)', async () => {
  const w = world();
  const headers = { Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' };
  await w.go('/', { headers });
  await w.go('/', { headers });
  assert.equal(w.appCalls().length, 1);
});

test('a page that sets a cookie is not cached', async () => {
  const w = world({ app: () => new Response(PAGE, { headers: { 'Content-Type': 'text/html', 'Set-Cookie': 'sid=2' } }) });
  await w.go('/');
  assert.equal(w.store.size, 0);
});

for (const [name, cache] of [
  ['match throws', { match: () => { throw new Error('cache down'); }, put: async () => {} }],
  ['match rejects', { match: async () => { throw new Error('cache down'); }, put: async () => {} }],
  ['put throws', { match: async () => undefined, put: () => { throw new Error('cache full'); } }],
]) {
  test(`a cache failure (${name}) is ignored: the page comes from the app`, async () => {
    const w = world();
    globalThis.caches = { default: cache };
    const res = await w.go('/');
    assert.equal(res.status, 200);
    assert.match(await res.text(), /Start shipping/);
    assert.equal(res.headers.get('X-SC-Frontdoor-Error'), null);
    assert.equal(w.appCalls().length, 1);
  });
}

test('X-Robots-Tag: noindex by default; none for an indexable site', async () => {
  assert.equal((await world().go('/')).headers.get('X-Robots-Tag'), 'noindex, nofollow');
  assert.equal((await world({ config: { indexable: true } }).go('/')).headers.get('X-Robots-Tag'), null);
});

test('logged-in pages and forms: cookies, POST bodies and redirects', async () => {
  const w = world({
    app: async (url, init) => {
      const path = new URL(url).pathname;
      if (path === '/login') return new Response(null, { status: 302, headers: { Location: `${APP}/account`, 'Set-Cookie': 'sid=abc; Path=/; HttpOnly' } });
      if (path === '/sso') return new Response(null, { status: 302, headers: { Location: 'https://login.example/authorize?next=/' } });
      if (path === '/sso-back') return new Response(null, { status: 302, headers: { Location: `https://login.example/authorize?redirect_uri=${APP}/cb` } });
      if (path === '/relative') return new Response(null, { status: 302, headers: { Location: '/account' } });
      if (path === '/lookalike') return new Response(null, { status: 302, headers: { Location: 'https://app.example.evil/x' } });
      if (path === '/form') return new Response(`got ${await new Response(init.body).text()}`, { headers: { 'Content-Type': 'text/plain' } });
      return new Response(PAGE, { headers: { 'Content-Type': 'text/html' } });
    },
  });
  const login = await w.go('/login', { method: 'POST', body: 'user=a&pass=b', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
  assert.equal(login.status, 302);
  assert.equal(login.headers.get('Location'), `https://${HOST}/account`, 'a redirect to the app comes back to the front door');
  assert.equal(login.headers.get('Set-Cookie'), 'sid=abc; Path=/; HttpOnly');
  const sso = await w.go('/sso');
  assert.equal(sso.headers.get('Location'), 'https://login.example/authorize?next=/', 'a third-party login is left alone');
  const back = await w.go('/sso-back');
  assert.equal(back.headers.get('Location'), `https://login.example/authorize?redirect_uri=${APP}/cb`, 'the app\'s origin inside a third-party URL is left alone');
  assert.equal((await w.go('/relative')).headers.get('Location'), '/account', 'a relative redirect stays on the front door as it is');
  assert.equal((await w.go('/lookalike')).headers.get('Location'), 'https://app.example.evil/x', 'another host that starts with the app\'s is left alone');
  const form = await w.go('/form', { method: 'POST', body: 'q=1' });
  assert.equal(await form.text(), 'got q=1');
  await w.go('/', { headers: { Cookie: 'sid=abc' } });
  assert.equal(new Headers(w.appCalls().at(-1).init.headers).get('Cookie'), 'sid=abc');
});

test('coverageOf: records and SC Studio fields marked, of those the bindings expect; the first 50 missing', () => {
  const b = (path, field, aue = 'text') => ({ path, field, aue });
  const marks = [b('/r/hero', 'title'), b('/r/hero', 'image', 'media'), b('/r/hero', 'price', null), b('/r/faq', 'items/0/q'), b('/r/promo', 'message'), b('/r/hero', 'title')];
  const c = coverageOf(marks, ['/r/hero', '/r/hero', '/r/other'], [['/r/hero', 'title'], [null, 'image'], ['/r/other', 'message']]);
  assert.deepEqual(c, { records: { found: 1, expected: 3 }, fields: { found: 1, expected: 3 }, missing: ['/r/hero/image', '/r/promo/message'] });
  const many = coverageOf(Array.from({ length: 60 }, (_, i) => b(`/r/x${i}`, 'title')), [], []);
  assert.deepEqual([many.fields.expected, many.missing.length, many.missing[0]], [60, 50, '/r/x0/title']);
});

test('coverage beacon: the latest per route for 7 days, only for routes with bindings, at most 20 KB, never cached', async () => {
  const w = world();
  const puts = [];
  const kv = new Map();
  const config = w.env.KV.get;
  w.env.KV.get = async (k, type) => (k.startsWith('coverage:') ? (kv.has(k) ? JSON.parse(kv.get(k)) : null) : config(k, type));
  w.env.KV.put = async (k, v, o) => { puts.push([k, JSON.parse(v), o]); kv.set(k, v); };
  const send = (body) => {
    const text = JSON.stringify(body);
    return w.go('/.sc-frontdoor/coverage', { method: 'POST', body: text, headers: { 'Content-Length': String(Buffer.byteLength(text)) } });
  };
  const res = await send({ path: '/', n: 1, p: [0], f: [0], extra: 'x' });
  assert.equal(res.status, 204);
  assert.equal(res.headers.get('Cache-Control'), 'no-store');
  assert.equal(puts.length, 1);
  const [key, value, options] = puts[0];
  assert.equal(key, `coverage:${HOST}:/`);
  assert.deepEqual(options, { expirationTtl: 7 * 24 * 60 * 60 });
  assert.ok(!Number.isNaN(Date.parse(value.at)));
  assert.deepEqual({ ...value, at: null }, { records: { found: 1, expected: 1 }, fields: { found: 1, expected: 1 }, missing: [], at: null });
  assert.equal((await send({ path: '/about', records: { found: 1, expected: 1 } })).status, 403, 'a route without bindings');
  assert.equal((await send({ path: '/', missing: ['x'.repeat(21 * 1024)] })).status, 413);
  const chunked = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('{"path":"/"}')); c.close(); } });
  assert.equal((await w.go('/.sc-frontdoor/coverage', { method: 'POST', body: chunked, duplex: 'half' })).status, 411, 'no Content-Length');
  assert.equal(puts.length, 1);
  assert.equal((await send({ path: '/', n: 1, p: [0], f: [0] })).status, 204);
  assert.equal(puts.length, 1, 'a second beacon within 60 s is not written');
  kv.set(`coverage:${HOST}:/`, JSON.stringify({ ...value, at: new Date(Date.now() - 61_000).toISOString() }));
  await send({ path: '/', n: 1, p: [0], f: [0] });
  assert.equal(puts.length, 2, 'one older than 60 s is replaced');
  assert.equal(w.appCalls().length, 0, 'never sent on to the app');
  assert.equal(w.store.size, 0);
  const page = await (await w.go('/', { headers: { Cookie: 'sid=1' } })).text();
  assert.match(page, /id="sc-frontdoor" data-site="aemxsc\/onboard-x" data-route="\/"/, 'a page with bindings asks the browser for its coverage');
});

test('coverage beacon: the front door counts it against the route\'s bindings; an inflated beacon can\'t make up numbers', async () => {
  const w = world();
  const puts = [];
  w.env.KV.put = async (k, v) => { puts.push(JSON.parse(v)); };
  const send = (body) => {
    const text = JSON.stringify(body);
    return w.go('/.sc-frontdoor/coverage', { method: 'POST', body: text, headers: { 'Content-Length': String(Buffer.byteLength(text)) } });
  };
  assert.equal((await send({ path: '/', records: { found: 999, expected: 1 }, fields: { found: 999, expected: 1 }, missing: [] })).status, 409, 'counts of its own are refused');
  assert.equal((await send({ path: '/', n: 2, p: [0], f: [0] })).status, 409, 'a page served with other bindings');
  await send({ path: '/', n: 1, p: [0, 0, 5, -1, 'x'], f: [0, 0, 9] });
  assert.deepEqual(puts.map(({ at, ...c }) => c), [
    { records: { found: 1, expected: 1 }, fields: { found: 1, expected: 1 }, missing: [] },
  ]);
});

test('MARK: the beacon stays small on a page with hundreds of bound records', async () => {
  const src = await (await worker.fetch(new Request(`https://${HOST}/.sc-frontdoor/mark.js`), {}, {})).text();
  const marks = [];
  for (let i = 0; i < 200; i += 1) for (const field of ['name', 'quote', 'logo']) marks.push({ dom: 'li', path: `/shop/products/item-${String(i).padStart(3, '0')}`, field, top: true, aue: 'text', sample: 'x' });
  const el = (m) => ({ getAttribute: (a) => (a === 'data-content-path' ? m.path : m.field), parentElement: { closest: () => ({ getAttribute: () => m.path }) } });
  const sent = [];
  const timers = [];
  const g = {
    document: {
      getElementById: () => ({ textContent: JSON.stringify(marks), dataset: { site: 'a/b', route: '/' } }),
      querySelector: () => null,
      createElement: () => ({}),
      head: { append() {} },
      body: { querySelectorAll: () => [], append() {} },
      documentElement: {},
      querySelectorAll: (s) => (s === '[data-content-path]' || s === '[data-aue-prop]' ? marks.map(el) : []),
    },
    location: { pathname: '/' },
    navigator: { sendBeacon: (u, b) => { sent.push(b); return true; } },
    addEventListener() {},
    setTimeout: (fn, ms) => { timers.push([fn, ms]); return 0; },
    clearTimeout() {},
    MutationObserver: class { observe() {} disconnect() {} },
  };
  new Function(...Object.keys(g), src)(...Object.values(g));
  timers.filter(([, ms]) => ms === 15000).forEach(([fn]) => fn());
  assert.equal(sent.length, 1);
  assert.ok(sent[0].length < 20 * 1024, `${sent[0].length} bytes`);
  const body = JSON.parse(sent[0]);
  assert.equal(body.p.length, 200);
  assert.equal(body.f.length, 600);
});

test('records: a missing record\'s answer is let go, so its connection doesn\'t stay open', async () => {
  const w = world();
  const base = globalThis.fetch;
  let cancelled = 0;
  globalThis.fetch = async (u, i) => (String(u).startsWith('https://da-sc.')
    ? new Response(new ReadableStream({ cancel() { cancelled += 1; } }), { status: 404 })
    : base(u, i));
  await w.go('/', { headers: { Cookie: 'sid=1' } });
  assert.equal(cancelled, 1);
});

test('MARK: the beacon is for the page it was served with; after a client-side navigation, none is sent', async () => {
  const src = await (await worker.fetch(new Request(`https://${HOST}/.sc-frontdoor/mark.js`), {}, {})).text();
  const run = (pathname) => {
    const timers = [];
    const sent = [];
    const el = (path, prop) => ({ getAttribute: (a) => (a === 'data-content-path' ? path : prop), parentElement: { closest: () => ({ getAttribute: () => '/r/hero' }) } });
    const g = {
      document: {
        getElementById: () => ({ textContent: JSON.stringify([{ dom: 'h1', path: '/r/hero', field: 'title', top: true, aue: 'text', sample: 'x' }]), dataset: { site: 'a/b', route: '/pricing' } }),
        querySelector: () => null,
        createElement: () => ({}),
        head: { append() {} },
        body: { querySelectorAll: () => [], append() {} },
        documentElement: {},
        querySelectorAll: (s) => (s === '[data-content-path]' ? [el('/r/hero')] : s === '[data-aue-prop]' ? [el(null, 'title')] : []),
      },
      location: { pathname },
      navigator: { sendBeacon: (u, b) => { sent.push([u, JSON.parse(b)]); return true; } },
      addEventListener() {},
      setTimeout: (fn, ms) => { timers.push([fn, ms]); return 0; },
      clearTimeout() {},
      MutationObserver: class { observe() {} disconnect() {} },
    };
    new Function(...Object.keys(g), src)(...Object.values(g));
    timers.filter(([, ms]) => ms === 15000).forEach(([fn]) => fn());
    return sent;
  };
  const sent = run('/pricing/');
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0], ['/.sc-frontdoor/coverage', { path: '/pricing', n: 1, p: [0], f: [0] }]);
  assert.deepEqual(run('/about'), []);
});

test('verifyCoverage: each bound route in the browser until its marks stop growing; saved and logged', async () => {
  const puts = [];
  const kv = { put: async (k, v, o) => { puts.push([k, JSON.parse(v), o]); } };
  const counts = [0, 0, 1, 2, 2];
  const idle = [];
  const visited = [];
  const page = () => ({
    goto: async (u) => { visited.push(u); if (u.endsWith('/broken')) throw new Error('net::ERR_NAME_NOT_RESOLVED\nmore'); return { ok: () => true, status: () => 200, headers: () => ({}) }; },
    evaluate: async (fn) => (fn.name === 'markedCount' ? counts.shift() : { paths: ['/r/hero'], fields: [['/r/hero', 'title']] }),
    waitForLoadState: async (state) => { idle.push(state); },
    waitForTimeout: async () => {},
    close: async () => {},
  });
  let closed = false;
  const browser = { newPage: async () => page(), close: async () => { closed = true; } };
  const bound = [{ path: '/r/hero', field: 'title', aue: 'text' }, { path: '/r/promo', field: 'message', aue: 'text' }];
  const lines = await verifyCoverage(HOST, { '/': bound, '/empty': [], '/broken': bound }, { launch: async () => browser, kv });
  assert.deepEqual(lines, ['coverage /: 1/2 records', "coverage /broken: couldn't check (net::ERR_NAME_NOT_RESOLVED)"]);
  assert.deepEqual(visited, [`https://${HOST}/`, `https://${HOST}/broken`]);
  assert.equal(counts.length, 0, 'polled past no marks yet, until the count stopped growing');
  assert.deepEqual(idle, ['networkidle'], 'waited for the network first');
  assert.equal(puts.length, 1);
  assert.equal(puts[0][0], `coverage:${HOST}:/`);
  assert.deepEqual(puts[0][1].fields, { found: 1, expected: 2 });
  assert.ok(closed);
});

test('verifyCoverage: a page that didn\'t load (not OK, or served as it came after an error) saves nothing', async () => {
  const puts = [];
  const kv = { put: async (k, v) => { puts.push([k, JSON.parse(v)]); } };
  const answers = {
    '/missing': { ok: () => false, status: () => 404, headers: () => ({}) },
    '/failed': { ok: () => true, status: () => 200, headers: () => ({ 'x-sc-frontdoor-error': 'cannot rewrite h1.t' }) },
  };
  const page = () => {
    let route;
    return {
      goto: async (u) => { route = new URL(u).pathname; return answers[route]; },
      evaluate: async (fn) => (fn.name === 'markedCount' ? 0 : { paths: [], fields: [] }),
      waitForLoadState: async () => {},
      waitForTimeout: async () => {},
      close: async () => {},
    };
  };
  const browser = { newPage: async () => page(), close: async () => {} };
  const bound = [{ path: '/r/hero', field: 'title', aue: 'text' }];
  const lines = await verifyCoverage(HOST, { '/missing': bound, '/failed': bound }, { launch: async () => browser, kv });
  assert.deepEqual(lines, ["coverage /missing: couldn't check (HTTP 404)", "coverage /failed: couldn't check (HTTP 200)"]);
  assert.equal(puts.length, 0);
});

test('frontdoor-errors: only for front door hosts, one write per 10 s, the last 50 kept', async () => {
  const kv = new Map([[`frontdoor:${HOST}`, '{}']]);
  const env = { KV: { get: async (k, type) => { const v = kv.get(k); return v == null ? null : type === 'json' ? JSON.parse(v) : v; }, put: async (k, v) => { kv.set(k, v); } } };
  const post = (body, now) => {
    const text = JSON.stringify(body);
    return recordFrontdoorError(new Request('https://runner.test/api/frontdoor-errors', { method: 'POST', body: text, headers: { 'Content-Length': String(Buffer.byteLength(text)) } }), env, now);
  };
  const t0 = Date.parse('2026-12-05T12:00:00Z');
  assert.equal((await post({ host: 'evil.example', path: '/', reason: 'x' }, t0)).status, 403);
  assert.equal((await post({ host: HOST, path: '/', reason: 'boom', at: 'x' }, t0)).status, 202);
  assert.equal((await post({ host: HOST, path: '/', reason: 'again' }, t0 + 5000)).status, 429);
  assert.equal((await post({ host: HOST, path: '/b', reason: 'later' }, t0 + 11_000)).status, 202);
  assert.equal(JSON.parse(kv.get(`frontdoor-errors:${HOST}`)).length, 2);
  for (let i = 0; i < 60; i += 1) await post({ host: HOST, path: `/${i}`, reason: 'r' }, t0 + 20_000 + i * 10_000);
  const kept = JSON.parse(kv.get(`frontdoor-errors:${HOST}`));
  assert.equal(kept.length, 50);
  assert.equal(kept.at(-1).path, '/59');
  const summary = await frontdoorErrors(env, HOST, t0 + 2 * 24 * 60 * 60 * 1000);
  assert.equal(summary.day, 0, 'older than a day');
  assert.equal((await frontdoorErrors(env, HOST, t0 + 700_000)).day, 50);
});

test('frontdoor-errors: 413 before reading, without a Content-Length or over 4 KB', async () => {
  const env = { KV: { get: async () => '{}', put: async () => {} } };
  const text = JSON.stringify({ host: HOST, path: '/', reason: 'x' });
  for (const headers of [{}, { 'Content-Length': String(4 * 1024 + 1) }]) {
    const req = new Request('https://runner.test/api/frontdoor-errors', { method: 'POST', body: text, headers });
    assert.equal((await recordFrontdoorError(req, env)).status, 413);
    assert.equal(req.bodyUsed, false, 'the body was not read');
  }
});

test('whereIs: the front door page that shows a record, preferring the page that binds most of it', async () => {
  const { whereIs } = await import('../frontdoor/worker.js');
  const b = (path, field) => ({ path, field });
  const configs = [
    ['onboard-other.aemxsc.com', { site: 'aemxsc/onboard-other', routes: { '/': [b('/x/hero/default', 'title')] } }],
    ['onboard-sanity-demo.aemxsc.com', { site: 'aemxsc/onboard-sanity', routes: {
      '/': [b('/sanity/recent-posts-sections/default', 'title')],
      '/blog': [b('/sanity/recent-posts-sections/default', 'title'), b('/sanity/recent-posts-sections/default', 'intro')],
    } }],
  ];
  assert.deepEqual(whereIs(configs, 'aemxsc/onboard-sanity', '/sanity/recent-posts-sections/default'), { host: 'onboard-sanity-demo.aemxsc.com', route: '/blog' });
  assert.equal(whereIs(configs, 'aemxsc/onboard-sanity', '/sanity/nowhere/default'), null);
  assert.equal(whereIs(configs, 'aemxsc/onboard-x', '/x/hero/default'), null, 'another site\'s record is not this site\'s');
});

test('where route: a record\'s page on the front door, for Canvas\'s layout view (any origin may ask)', async () => {
  const config = { origin: APP, site: 'aemxsc/onboard-x', routes: { '/pricing': [{ selector: 'h1', path: '/r/plan/basic', field: 'title' }] } };
  const env = { KV: {
    get: async (k, type) => (k === `frontdoor:${HOST}` ? (type === 'json' ? config : JSON.stringify(config)) : null),
    list: async ({ prefix }) => ({ keys: prefix === 'frontdoor:' ? [{ name: `frontdoor:${HOST}` }, { name: 'frontdoor-errors:x' }] : [], list_complete: true }),
  } };
  const ask = (q) => worker.fetch(new Request(`https://sc-onboard-frontdoor.compass-xsc.workers.dev/.sc-frontdoor/where?${q}`), env, {});
  const res = await ask('site=aemxsc/onboard-x&path=/r/plan/basic');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Access-Control-Allow-Origin'), '*');
  assert.deepEqual(await res.json(), { url: `https://${HOST}/pricing?tier=preview#sc-record=%2Fr%2Fplan%2Fbasic`, route: '/pricing' });
  assert.equal((await ask('site=aemxsc/onboard-x&path=/r/none')).status, 404);
  assert.equal((await ask('path=/r/plan/basic')).status, 400);
});

test('MARK: #sc-record=<path> outlines that record and scrolls to it', async () => {
  const src = await (await worker.fetch(new Request(`https://${HOST}/.sc-frontdoor/mark.js`), {}, {})).text();
  const timers = [];
  const target = { style: {}, scrolled: null, scrollIntoView(o) { this.scrolled = o; } };
  const g = {
    document: {
      getElementById: () => ({ textContent: '[]', dataset: { site: 'a/b', route: '/' } }),
      querySelector: (s) => (s === '[data-content-path="/r/plan/basic"]' ? target : null),
      createElement: () => ({ remove() {} }), head: { append() {} }, body: { querySelectorAll: () => [], append() {} }, documentElement: {}, querySelectorAll: () => [],
    },
    location: { pathname: '/', hash: '#sc-record=%2Fr%2Fplan%2Fbasic' },
    navigator: {}, addEventListener() {}, setTimeout: (fn, ms) => { timers.push([fn, ms]); return 0; }, clearTimeout() {},
    MutationObserver: class { observe() {} disconnect() {} }, CSS: { escape: (s) => s },
  };
  new Function(...Object.keys(g), src)(...Object.values(g));
  timers.filter(([, ms]) => ms < 15000).forEach(([fn]) => fn());
  assert.match(target.style.outline ?? '', /solid/);
  assert.equal(target.scrolled?.block, 'start', 'to the top, clear of a sticky header (scroll margin)');
  assert.equal(target.style.scrollMarginTop, '120px');
});

test('where route: only=1 asks for the record alone (#sc-only=)', async () => {
  const config = { origin: APP, site: 'aemxsc/onboard-x', routes: { '/pricing': [{ selector: 'h1', path: '/r/plan/basic', field: 'title' }] } };
  const env = { KV: { get: async (k) => (k === `frontdoor:${HOST}` ? config : null), list: async () => ({ keys: [{ name: `frontdoor:${HOST}` }], list_complete: true }) } };
  const res = await worker.fetch(new Request('https://fd.workers.dev/.sc-frontdoor/where?site=aemxsc/onboard-x&path=/r/plan/basic&only=1'), env, {});
  assert.equal((await res.json()).url, `https://${HOST}/pricing?tier=preview#sc-only=%2Fr%2Fplan%2Fbasic`);
});

test('MARK: #sc-only=<path> shows that record alone (everything around it hidden) and tells the frame its height', async () => {
  const src = await (await worker.fetch(new Request(`https://${HOST}/.sc-frontdoor/mark.js`), {}, {})).text();
  const timers = [];
  const posted = [];
  const node = (name, kids = []) => { const n = { name, style: {}, children: kids, parentElement: null }; kids.forEach((k) => { k.parentElement = n; }); return n; };
  const record = node('record');
  const other = node('other-section');
  const header = node('header');
  const footer = node('footer');
  const main = node('main', [other, record]);
  const body = node('body', [header, main, footer]);
  body.querySelectorAll = () => [];
  body.append = () => {};
  const g = {
    document: {
      getElementById: () => ({ textContent: '[]', dataset: { site: 'a/b', route: '/' } }),
      querySelector: (s) => (s === '[data-content-path="/r/plan/basic"]' ? record : null),
      createElement: () => ({ remove() {} }), head: { append() {} }, body, documentElement: { scrollHeight: 640 }, querySelectorAll: () => [],
    },
    location: { pathname: '/', hash: '#sc-only=%2Fr%2Fplan%2Fbasic' },
    parent: { postMessage: (m, o) => posted.push([m, o]) },
    navigator: {}, addEventListener() {}, setTimeout: (fn, ms) => { timers.push([fn, ms]); return 0; }, clearTimeout() {},
    MutationObserver: class { observe() {} disconnect() {} }, CSS: { escape: (s) => s },
  };
  new Function(...Object.keys(g), src)(...Object.values(g));
  timers.filter(([, ms]) => ms < 15000).forEach(([fn]) => fn());
  assert.equal(other.style.display, 'none');
  assert.equal(header.style.display, 'none');
  assert.equal(footer.style.display, 'none');
  assert.equal(record.style.display, undefined, 'the record stays');
  assert.equal(main.style.display, undefined, 'its containers stay');
  assert.deepEqual(posted.at(-1), [{ scRecordHeight: 640 }, '*']);
});

test('MARK: the layout view\'s current values replace the record\'s text at once, as text, only from the site\'s own pages', async () => {
  const src = await (await worker.fetch(new Request(`https://${HOST}/.sc-frontdoor/mark.js`), {}, {})).text();
  const listeners = {};
  const posted = [];
  const root = { getAttribute: (a) => (a === 'data-content-path' ? '/r/hero' : null) };
  const title = { textContent: 'Old title', parentElement: root, getAttribute: (a) => (a === 'data-aue-prop' ? 'title' : null) };
  const g = {
    document: {
      getElementById: () => ({ textContent: '[]', dataset: { site: 'aemxsc/onboard-x', route: '/' } }),
      querySelector: () => null, querySelectorAll: (s) => (s === '[data-aue-prop]' ? [title] : []),
      createElement: () => ({ remove() {} }), head: { append() {} }, body: { querySelectorAll: () => [], append() {} }, documentElement: { scrollHeight: 300 },
    },
    location: { pathname: '/', hash: '' }, parent: { postMessage: (m) => posted.push(m) },
    navigator: {}, addEventListener: (type, fn) => { listeners[type] = fn; }, setTimeout: () => 0, clearTimeout() {},
    MutationObserver: class { observe() {} disconnect() {} }, CSS: { escape: (s) => s },
  };
  new Function(...Object.keys(g), src)(...Object.values(g));
  const send = (origin, values) => listeners.message({ origin, data: { scRecordValues: { path: '/r/hero', values } } });
  send('https://evil--onboard-y--aemxsc.aem.page', { title: 'Hacked' });
  assert.equal(title.textContent, 'Old title', 'another site\'s page is ignored');
  send('https://main--onboard-x--aemxsc.aem.page', { title: '<b>New</b> title!!' });
  assert.equal(title.textContent, '<b>New</b> title!!', 'set as text, never as HTML');
  send('https://da-form--onboard-x--aemxsc.ue.da.live', { title: 'Again' });
  assert.equal(title.textContent, 'Again');
});
