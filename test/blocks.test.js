import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { MAX_H, MIN_H, MIN_W, PAD, blockCatalog, catalogJson } from '../core/blocks.js';
import { consolidate } from '../core/consolidate.js';
import { assemblePages } from '../core/pages.js';
import { importDom } from '../importers/dom.js';
import { blockImage, blockPath, writeBlockCatalog } from '../hosted/blocks.js';

const load = (file) => JSON.parse(readFileSync(file, 'utf8'));
const inside = (outer, b) => b.x >= outer.x && b.y >= outer.y && b.x + b.w <= outer.x + outer.w && b.y + b.h <= outer.y + outer.h;

/**
 * Two pages: "/" with a hero (title and image), a quote too small to show and a tall feature;
 * "/about" with a hero whose title alone is on the page. A product collection, not a section.
 */
function fixture() {
  const def = (name, title, fields) => ({ type: 'object', title, properties: { _type: { type: 'string', const: name }, ...Object.fromEntries(fields.map((f) => [f, { type: 'string' }])), _key: { type: 'string' } } });
  const page = {
    name: 'page', title: 'Page', kind: 'collection', folder: 'pages',
    schema: {
      type: 'object',
      properties: { title: { type: 'string' }, route: { type: 'string' }, sections: { type: 'array', items: { oneOf: ['hero', 'quote', 'feature', 'banner'].map((n) => ({ $ref: `#/$defs/${n}` })) } } },
      $defs: { hero: def('hero', 'Hero', ['title', 'image']), quote: def('quote', 'Quote', ['text']), feature: def('feature', 'Feature', ['title', 'body']), banner: { ...def('banner', 'Banner', ['text']), description: 'A strip of news' } },
    },
  };
  const product = { name: 'product', title: 'Product', kind: 'collection', folder: 'products', schema: { type: 'object', properties: { name: { type: 'string' } } } };
  const records = [
    { path: '/r/pages/home', model: 'page', data: { title: 'Home', route: '/', sections: [{ _type: 'hero', _key: 'sa', title: 'Hi' }, { _type: 'quote', _key: 'sb', text: 'Q' }, { _type: 'feature', _key: 'sc', title: 'F', body: 'B' }] } },
    { path: '/r/pages/about', model: 'page', data: { title: 'About', route: '/about', sections: [{ _type: 'hero', _key: 'sd', title: 'About' }] } },
    { path: '/r/products/one', model: 'product', data: { name: 'One' } },
  ];
  const bind = (route, path, field, selector) => ({ route, selector, path, field, aue: 'text' });
  const bindings = [
    bind('/', '/r/pages/home', 'sections/0/title', 'main > .hero > h1'),
    bind('/', '/r/pages/home', 'sections/0/image', 'main > .hero > img'),
    bind('/', '/r/pages/home', 'sections/1/text', 'main > .quote > p'),
    bind('/', '/r/pages/home', 'sections/2/title', 'main > .feature > h2'),
    bind('/', '/r/pages/home', 'sections/2/body', 'main > .feature > p'),
    bind('/about', '/r/pages/about', 'sections/0/title', 'main > .hero > h1'),
    bind('/about', '/r/pages/about', 'sections/0/image', 'main > .hero > img.gone'),
    bind('/', '/r/products/one', 'name', 'main > .products > h3'),
  ];
  const el = (selector, x, y, w, h) => ({ selector, box: { x, y, w, h } });
  const capture = {
    routes: [
      {
        route: '/', screenshot: 'screenshots/1.jpg', elements: [
          el('main > .hero > h1', 4, 40, 600, 80), el('main > .hero > img', 700, 30, 500, 400),
          el('main > .quote > p', 40, 500, 150, 40),
          el('main > .feature > h2', 100, 1000, 900, 60), el('main > .feature > p', 100, 1080, 900, 1500),
          el('main > .products > h3', 0, 3000, 1280, 400),
        ],
      },
      { route: '/about', screenshot: 'screenshots/2.jpg', elements: [el('main > .hero > h1', 40, 40, 1100, 300), el('footer > p', 0, 1000, 100, 20)] },
    ],
  };
  return { proposal: { site: { org: 'aemxsc', site: 'onboard-acme', root: '/r' }, models: [page, product], records, bindings, pages: [{ route: '/' }] }, capture };
}

test('blockCatalog: each section model, the union of its fields\' boxes, the best instance, padded, capped and clamped', () => {
  const { proposal, capture } = fixture();
  const blocks = blockCatalog(proposal, capture);
  assert.deepEqual(blocks.map((b) => b.name), ['hero', 'quote', 'feature', 'banner'], 'the page model\'s $defs, in order; nothing else');

  const [hero, quote, feature, banner] = blocks;
  // "/" has both of the hero's fields on the page, "/about" one (though wider): "/" is shown, title and image together
  assert.equal(hero.route, '/');
  assert.equal(hero.screenshot, 'screenshots/1.jpg');
  assert.deepEqual(hero.box, { x: 0, y: 30 - PAD, w: 1200 + PAD, h: 400 + 2 * PAD }, 'left edge clamped to the page, the others padded');
  assert.equal(hero.title, 'Hero');
  assert.equal(hero.description, 'As on /');

  assert.deepEqual(quote, { name: 'quote', title: 'Quote', description: 'As on /', route: '/' }, `smaller than ${MIN_W} × ${MIN_H}: no picture, the picker shows an icon`);
  assert.deepEqual(feature.box, { x: 100 - PAD, y: 1000 - PAD, w: 900 + 2 * PAD, h: MAX_H + 2 * PAD }, 'a tall one: its top only');
  assert.deepEqual(banner, { name: 'banner', title: 'Banner', description: 'A strip of news' }, 'on no page: its $def only');
});

test('blockCatalog: the widest wins among equally complete instances; nothing without a page model or capture', () => {
  const { proposal, capture } = fixture();
  proposal.bindings = proposal.bindings.filter((b) => b.field !== 'sections/0/image');
  const hero = blockCatalog(proposal, capture)[0];
  assert.equal(hero.route, '/about');
  assert.equal(hero.screenshot, 'screenshots/2.jpg');
  assert.deepEqual(hero.box, { x: 40 - PAD, y: 40 - PAD, w: 1100 + 2 * PAD, h: 300 + 2 * PAD });

  assert.ok(blockCatalog(proposal, null).every((b) => !b.box && !b.screenshot), 'no capture: no boxes');
  assert.deepEqual(blockCatalog({ ...proposal, models: [proposal.models[1]] }, capture), []);
});

test('catalogJson: the picker\'s { blocks } with a thumbnail only where there is one', () => {
  const { proposal, capture } = fixture();
  const json = catalogJson(blockCatalog(proposal, capture), { hero: 'https://x/api/blocks/a/b/hero.jpg' });
  assert.deepEqual(json.blocks[0], { name: 'hero', title: 'Hero', description: 'As on /', thumbnail: 'https://x/api/blocks/a/b/hero.jpg' });
  assert.deepEqual(json.blocks[1], { name: 'quote', title: 'Quote', description: 'As on /' });
});

/** Every box: big enough, at most MAX_H tall (padded), inside the page, around each of its fields on its page. */
function assertBoxes(p, capture, blocks) {
  const page = p.models.find((m) => m.name === 'page');
  assert.deepEqual(blocks.map((b) => b.name), page.schema.properties.sections.items.oneOf.map((v) => v.$ref.split('/').pop()));
  for (const b of blocks.filter((x) => x.box)) {
    const r = capture.routes.find((x) => x.route === b.route);
    assert.equal(b.screenshot, r.screenshot);
    assert.ok(b.box.w >= MIN_W && b.box.h >= MIN_H && b.box.h <= MAX_H + 2 * PAD && b.box.x >= 0 && b.box.y >= 0 && b.box.x + b.box.w <= 1280, `${b.name} ${JSON.stringify(b.box)}`);
    const record = p.records.find((x) => x.model === 'page' && x.data.route === b.route);
    const i = record.data.sections.findIndex((s) => s._type === b.name);
    assert.ok(i >= 0, `${b.name} is a section of ${b.route}`);
  }
}

test('blockCatalog (test app): the hero and the FAQ, each box around its own fields', () => {
  const capture = load(new URL('./fixtures/captures/testbed-local.json', import.meta.url));
  const { proposal: p } = assemblePages(consolidate(importDom(capture, { org: 'aemxsc', site: 'sc-onboard-testbed', root: '/ridgeline', name: 'fixture' })).proposal, { capture });
  const blocks = blockCatalog(p, capture);
  assertBoxes(p, capture, blocks);
  assert.deepEqual(blocks.map((b) => [b.name, b.route, Boolean(b.box)]), [['hero', '/', true], ['faq', '/', true]]);
  const els = new Map(capture.routes[0].elements.map((e) => [e.selector, e.box]));
  const home = p.records.find((x) => x.model === 'page' && x.data.route === '/');
  for (const b of blocks) {
    const i = home.data.sections.findIndex((s) => s._type === b.name);
    for (const x of p.bindings.filter((y) => y.path === home.path && y.field.startsWith(`sections/${i}/`) && els.get(y.selector)?.w && els.get(y.selector)?.h)) {
      assert.ok(inside(b.box, els.get(x.selector)), `${b.name}: ${x.selector} inside ${JSON.stringify(b.box)}`);
    }
  }
});

const MUX = 'c:/dev/adobe/sc-onboard/runs/mux-local5/capture.json';
test('blockCatalog (mux.com crawl, when present): every section model, most with a picture', { skip: !existsSync(MUX) && 'no mux capture here' }, () => {
  const capture = load(MUX);
  const { proposal: p } = assemblePages(consolidate(importDom(capture, { org: 'aemxsc', site: 'onboard-mux', root: '/mux', name: 'mux' })).proposal, { capture });
  const blocks = blockCatalog(p, capture);
  assertBoxes(p, capture, blocks);
  const shown = blocks.filter((b) => b.box).length;
  assert.ok(shown >= blocks.length * 0.8, `${shown} of ${blocks.length} with a picture`);
  console.log(`mux: ${blocks.length} blocks, ${shown} with a picture`);
});

test('the thumbnail route takes plain names only', () => {
  const parts = (path) => path.split('/').filter(Boolean);
  assert.equal(blockPath(parts('/api/blocks/aemxsc/onboard-mux3/5px4.jpg')), 'blocks/aemxsc/onboard-mux3/5px4.jpg');
  for (const bad of ['/api/blocks/aemxsc/onboard-mux3/hero.png', '/api/blocks/aemxsc/onboard-mux3/..%2Fx.jpg', '/api/blocks/aemxsc/../hero.jpg',
    '/api/blocks/aemxsc/Onboard/hero.jpg', '/api/blocks/aemxsc/onboard/a/hero.jpg', '/api/blocks/aemxsc/hero.jpg', '/api/blocks/aemxsc/s/.jpg', '/api/runs/aemxsc/s/hero.jpg']) {
    assert.equal(blockPath(parts(bad)), null, bad);
  }
});

/** An R2 bucket in memory. */
const bucket = (files) => ({
  files,
  get: async (k) => (k in files ? { body: files[k], json: async () => JSON.parse(files[k]), arrayBuffer: async () => files[k] } : null),
  put: async (k, v, o) => { files[k] = v; files[`${k}#meta`] = o; },
});

test('blockImage: the stored JPEG, cached a day; 404 for anything else', async () => {
  const env = { RUNS: bucket({ 'blocks/aemxsc/s/hero.jpg': 'JPEG' }) };
  const ok = await blockImage(env, ['api', 'blocks', 'aemxsc', 's', 'hero.jpg']);
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('Content-Type'), 'image/jpeg');
  assert.equal(ok.headers.get('Cache-Control'), 'public, max-age=86400');
  assert.equal(await ok.text(), 'JPEG');
  assert.equal((await blockImage(env, ['api', 'blocks', 'aemxsc', 's', 'faq.jpg'])).status, 404);
  assert.equal((await blockImage(env, ['api', 'blocks', 'aemxsc', '..', 'hero.jpg'])).status, 404);
});

test('writeBlockCatalog: a crop per block in R2, then <root>/.blocks.json as the author, the old one backed up', async () => {
  const { proposal, capture } = fixture();
  const files = { 'runs/acme/capture.json': JSON.stringify(capture), 'runs/acme/screenshots/1.jpg': new ArrayBuffer(8), 'runs/acme/screenshots/2.jpg': new ArrayBuffer(8) };
  const crops = [];
  const IMAGES = {
    input: () => ({
      transform: (t) => ({ output: async (o) => { crops.push({ ...t, ...o }); return { response: () => new Response('CROP') }; } }),
    }),
  };
  const calls = [];
  const fetchFn = async (url, init = {}) => {
    calls.push({ url, method: init.method ?? 'GET', auth: init.headers?.Authorization, body: init.body });
    return init.method === 'POST' ? new Response('{}') : new Response('{"blocks":[]}');
  };
  const env = { RUNS: bucket(files), IMAGES };
  const out = await writeBlockCatalog(env, 'acme', proposal, 'tok', { origin: 'https://api.example', fetchFn });

  assert.deepEqual(crops.map((c) => [c.trim, c.width, c.format]), [
    [{ left: 0, top: 30 - PAD, width: 1200 + PAD, height: 400 + 2 * PAD }, 640, 'image/jpeg'],
    [{ left: 100 - PAD, top: 1000 - PAD, width: 900 + 2 * PAD, height: MAX_H + 2 * PAD }, 640, 'image/jpeg'],
  ]);
  assert.ok(files['blocks/aemxsc/onboard-acme/hero.jpg'] && files['blocks/aemxsc/onboard-acme/feature.jpg']);
  assert.equal(files['blocks/aemxsc/onboard-acme/hero.jpg#meta'].httpMetadata.contentType, 'image/jpeg');

  const url = 'https://admin.da.live/source/aemxsc/onboard-acme/r/.blocks.json';
  assert.deepEqual(calls.map((c) => [c.method, c.url, c.auth]), [['GET', url, 'Bearer tok'], ['POST', url, 'Bearer tok']]);
  assert.ok(Object.keys(files).some((k) => /^runs\/acme\/blocks-backup-\d+\.json$/.test(k)), 'the catalog there before is kept');
  const blob = calls[1].body.get('data');
  assert.equal(blob.type, 'application/json');
  const written = JSON.parse(await blob.text());
  assert.deepEqual(written.blocks.map((b) => b.name), ['hero', 'quote', 'feature', 'banner']);
  assert.match(written.blocks[0].thumbnail, /^https:\/\/api\.example\/api\/blocks\/aemxsc\/onboard-acme\/hero\.jpg\?v=[a-z0-9]+$/);
  assert.equal(written.blocks[1].thumbnail, undefined);
  assert.deepEqual(out, { line: 'block catalog: 4 blocks, 2 with a thumbnail → /r/.blocks.json', blocks: 4, thumbnails: 2 });

  // EW refuses: Apply logs it (the caller catches); no Images binding: titles only
  await assert.rejects(writeBlockCatalog(env, 'acme', proposal, 'tok', { origin: 'https://api.example', fetchFn: async (u, i = {}) => new Response('', { status: i.method === 'POST' ? 403 : 404 }) }), /403/);
  const plain = await writeBlockCatalog({ RUNS: bucket({ ...files }) }, 'acme', proposal, 'tok', { origin: 'https://api.example', fetchFn });
  assert.match(plain.line, /0 with a thumbnail .*no Images binding/);
});
