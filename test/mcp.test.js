import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SC_API, modelToHtml } from '../core/apply.js';
import { PROTOCOL_VERSIONS, TOOLS } from '../core/mcp.js';
import { checkPath } from '../core/page-tools.js';
import { standardSchema } from '../core/standard.js';
import { mcp } from '../hosted/mcp.js';
import { pageData, pageModel } from './fixtures/page-model.js';

const ORIGINS = /^https:\/\/([a-z0-9-]+\.)*da\.live$/;
const HOME = `${SC_API}/source/aemxsc/onboard-mux3/mux/pages/home.json`;
const PRICING = `${SC_API}/source/aemxsc/onboard-mux3/mux/pages/pricing.json`;
const LIST = 'https://admin.da.live/list/aemxsc/onboard-mux3';
const CATALOG = 'https://catalog.test/graphql';

/** Experience Workspace, the SC API, AEM admin, Claude and a catalog, faked; every call recorded. */
function fakeWorld({
  sourceBus = false, versions = true, claude = { sections: [] }, config, sources, standard = false,
} = {}) {
  const calls = [];
  const model = standard
    ? ['https://api.aem.live/aemxsc/sites/onboard-mux3/source/.da/forms/schemas/page.json', JSON.stringify(standardSchema({ name: 'page', title: 'Page', schema: pageModel }))]
    : ['https://admin.da.live/source/aemxsc/onboard-mux3/.da/forms/schemas/page.html', modelToHtml(pageModel)];
  const store = new Map([
    [HOME, JSON.stringify({ metadata: { schemaName: 'page', title: 'Home' }, data: pageData() })],
    [PRICING, JSON.stringify({ metadata: { schemaName: 'page', title: 'Pricing' }, data: { title: 'Pricing', route: '/pricing', sections: [] } })],
    model,
    ['https://admin.da.live/source/aemxsc/onboard-mux3/mux/.blocks.json', JSON.stringify({ blocks: [{ name: 'hero', title: 'Hero', thumbnail: 'https://sc-onboard-api.test/api/blocks/aemxsc/onboard-mux3/hero.jpg' }] })],
  ]);
  const fetchFn = async (input, init = {}) => {
    const url = String(input);
    const method = init.method ?? 'GET';
    calls.push({
      url, method, headers: { ...(init.headers ?? {}) }, body: init.body,
    });
    if (url === 'https://api.anthropic.com/v1/messages') return Response.json({ content: [{ type: 'text', text: JSON.stringify(claude) }], usage: { input_tokens: 1 } });
    if (url === CATALOG) {
      return Response.json({
        data: {
          productSearch: {
            total_count: 2,
            items: [
              { productView: { sku: 'MUX-1', name: 'Mux Player', price: { final: { amount: { value: 10, currency: 'USD' } } }, images: [] } },
              { productView: { sku: 'MUX-2', name: 'Mux Data', images: [] } },
            ],
            facets: [{ attribute: 'categories', buckets: [{ title: 'Video', path: 'video', count: 2 }] }],
          },
        },
      });
    }
    if (url.startsWith('https://admin.hlx.page/ping/')) return new Response('', { headers: sourceBus ? { 'x-api-upgrade-available': 'true' } : {} });
    if (url.startsWith('https://admin.da.live/versionsource/') || url.includes('/.versions')) return new Response('{}', { status: versions ? 201 : 404 });
    if (url === `${LIST}/` || url === LIST) return Response.json([{ name: 'mux', path: '/aemxsc/onboard-mux3/mux' }, { name: 'media', path: '/aemxsc/onboard-mux3/media' }, { name: 'index', ext: 'html' }]);
    if (url === `${LIST}/mux/pages`) return Response.json([{ name: 'home', ext: 'html' }, { name: 'pricing', ext: 'html' }, { name: 'notes', ext: 'json' }]);
    if (method === 'PUT') {
      store.set(url, init.body);
      return new Response('{}', { status: 201 });
    }
    if (method === 'GET' && store.has(url)) return new Response(store.get(url));
    return new Response('Not found', { status: 404 });
  };
  const kv = new Map([
    ['frontdoor:onboard-mux3.aemxsc.com', config ?? { pages: { '/': { path: '/mux/pages/home', types: { saaaaaaa: 'hero' }, templates: { hero: {} } } } }],
    ['data-sources:aemxsc/onboard-mux3', sources ?? { sources: [{ id: 'catalog', kind: 'aco', title: 'Mux store', endpoint: CATALOG, headers: { 'AC-View-ID': 'v1' } }] }],
  ]);
  const env = {
    ORG: 'aemxsc', FRONTDOOR_DOMAIN: 'aemxsc.com', ANTHROPIC_API_KEY: 'test-key', KV: { get: async (k) => kv.get(k) ?? null },
  };
  const writes = () => calls.filter((c) => c.method === 'PUT');
  const record = () => JSON.parse(store.get(HOME));
  return {
    calls, fetchFn, env, writes, record,
  };
}

let counter = 0;
const random = () => { counter = (counter + 7) % 36; return counter / 36; };

async function post(world, body, { token = 'ims-token', headers = {}, signedIn = async () => {} } = {}) {
  const request = new Request('https://sc-onboard-api.test/api/mcp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  const res = await mcp(request, world.env, {
    signedIn, origins: ORIGINS, fetchFn: world.fetchFn, random,
  });
  return { res, json: res.status === 202 ? null : await res.json() };
}

async function tool(world, name, args) {
  const { res, json } = await post(world, {
    jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name, arguments: args },
  });
  assert.equal(res.status, 200);
  const [text] = json.result.content;
  assert.equal(text.type, 'text');
  const [summary, ...rest] = text.text.split('\n');
  return { summary, data: rest.length ? JSON.parse(rest.join('\n')) : null, isError: json.result.isError === true };
}

const site = 'onboard-mux3';
const path = '/mux/pages/home';

test('mcp: initialize, version negotiation, ping, tools/list and notifications', async () => {
  const world = fakeWorld();
  const init = (protocolVersion) => post(world, {
    jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion, capabilities: {}, clientInfo: { name: 'test', version: '1' } },
  });
  const { res, json } = await init('2025-06-18');
  assert.equal(res.headers.get('Content-Type'), 'application/json');
  assert.equal(json.id, 1);
  assert.equal(json.result.protocolVersion, '2025-06-18');
  assert.equal(json.result.serverInfo.name, 'ew-headless');
  assert.deepEqual(json.result.capabilities, { tools: { listChanged: false } });
  assert.match(json.result.instructions, /nothing is previewed or published/);
  assert.equal((await init('2025-03-26')).json.result.protocolVersion, '2025-03-26');
  assert.equal((await init('2099-01-01')).json.result.protocolVersion, PROTOCOL_VERSIONS[0]);
  const note = await post(world, { jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.equal(note.res.status, 202);
  assert.equal(await note.res.text(), '');
  assert.deepEqual((await post(world, { jsonrpc: '2.0', id: 2, method: 'ping' })).json, { jsonrpc: '2.0', id: 2, result: {} });
  const { json: listed } = await post(world, { jsonrpc: '2.0', id: 3, method: 'tools/list' });
  assert.deepEqual(listed.result.tools.map((t) => t.name), ['list_pages', 'list_blocks', 'get_page', 'build_page', 'add_block', 'update_block', 'remove_block', 'move_block', 'search_products']);
  for (const t of listed.result.tools) {
    assert.equal(t.inputSchema.type, 'object', t.name);
    assert.ok(t.inputSchema.required.includes('site'), t.name);
    assert.ok(t.description.length > 60, t.name);
  }
  assert.equal(TOOLS.find((t) => t.name === 'remove_block').annotations.destructiveHint, true);
  assert.equal((await post(world, { jsonrpc: '2.0', id: 4, method: 'resources/list' })).json.error.code, -32601);
  assert.equal((await post(world, { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'publish' } })).json.error.code, -32602);
  assert.equal(world.calls.filter((c) => !c.url.startsWith('https://admin.da.live/list')).length, 0, 'nothing but the sign-in is read');
});

test('mcp: sign-in, methods, origins, batches and size are checked before any tool runs', async () => {
  const world = fakeWorld();
  const body = { jsonrpc: '2.0', id: 9, method: 'tools/list' };
  const none = await post(world, body, { token: null });
  assert.equal(none.res.status, 401);
  assert.match(none.res.headers.get('WWW-Authenticate'), /^Bearer realm=/);
  assert.equal(none.json.id, 9);
  assert.equal(none.json.error.code, -32001);
  const other = await post(world, body, { signedIn: async () => { throw Object.assign(new Error('Your Experience Workspace sign-in has no access to aemxsc'), { status: 403 }); } });
  assert.equal(other.res.status, 403);
  assert.match(other.json.error.message, /no access to aemxsc/);
  const get = await mcp(new Request('https://sc-onboard-api.test/api/mcp'), world.env, { signedIn: async () => {} });
  assert.equal(get.status, 405);
  assert.equal(get.headers.get('Allow'), 'POST');
  assert.equal((await post(world, body, { headers: { Origin: 'https://evil.example' } })).res.status, 403);
  assert.equal((await post(world, body, { headers: { Origin: 'https://da.live' } })).res.status, 200);
  const batch = await post(world, [body, body]);
  assert.equal(batch.res.status, 400);
  assert.equal(batch.json.error.code, -32600);
  assert.equal((await post(world, '{not json')).json.error.code, -32700);
  const big = await post(world, { ...body, params: { pad: 'x'.repeat(256 * 1024) } });
  assert.equal(big.res.status, 413);
  assert.equal(world.calls.length, 0);
});

test('mcp: list_pages finds the site\'s page records with their titles and routes', async () => {
  const world = fakeWorld();
  const { summary, data } = await tool(world, 'list_pages', { site });
  assert.match(summary, /2 page records on aemxsc\/onboard-mux3/);
  assert.deepEqual(data.pages, [
    { path: '/mux/pages/home', title: 'Home', route: '/' },
    { path: '/mux/pages/pricing', title: 'Pricing', route: '/pricing' },
  ]);
  // every read as the caller
  assert.ok(world.calls.every((c) => c.headers.Authorization === 'Bearer ims-token'));
  assert.equal(world.writes().length, 0);
});

test('mcp: list_blocks: fields, thumbnails, and which blocks the app shows on the route', async () => {
  const world = fakeWorld();
  const { summary, data } = await tool(world, 'list_blocks', { site, path });
  assert.match(summary, /3 blocks on \/mux\/pages\/home: the app shows 2 of them there \(not feature-grid\)/);
  const hero = data.blocks.find((b) => b.name === 'hero');
  assert.equal(hero.shown, true);
  assert.equal(hero.onPage, 2);
  assert.equal(hero.thumbnail, 'https://sc-onboard-api.test/api/blocks/aemxsc/onboard-mux3/hero.jpg');
  assert.deepEqual(hero.fields[0], {
    name: 'heading', type: 'text', required: true, title: 'Heading',
  });
  assert.equal(data.blocks.find((b) => b.name === 'feature-grid').shown, false);
  assert.equal(data.blocks.find((b) => b.name === 'featured-products').shown, true);
  assert.match(data.notes.join(), /won't show feature-grid on \//);
  // with no front door: unknown, said so
  const bare = fakeWorld({ config: null });
  bare.env.KV = { get: async () => null };
  const unknown = await tool(bare, 'list_blocks', { site, path });
  assert.ok(unknown.data.blocks.every((b) => b.shown === null));
  assert.match(unknown.data.notes[0], /No front door/);
});

test('mcp: a Helix 6 site\'s page model in the Structured Content standard (.json on the Source Bus) is read as the .html one', async () => {
  const { summary } = await tool(fakeWorld({ standard: true }), 'get_page', { site, path });
  assert.match(summary, /^\/mux\/pages\/home \(Home, \/\): 3 blocks: hero, feature-grid, hero$/);
});

test('mcp: get_page reads the record; paths are checked and normalized; another org is refused', async () => {
  const world = fakeWorld();
  const { summary, data } = await tool(world, 'get_page', { site, path: '/aemxsc/onboard-mux3/mux/pages/home.html' });
  assert.match(summary, /^\/mux\/pages\/home \(Home, \/\): 3 blocks: hero, feature-grid, hero$/);
  assert.equal(data.sections[1]._key, 'sbbbbbbb');
  assert.deepEqual(data.sections[1].fields, { heading: 'Why Mux', items: [{ title: 'Fast', text: 'Very' }] });
  assert.equal(data.link, 'https://da.live/app/aemxsc/ew-headless/workspace#/aemxsc/onboard-mux3/mux/pages/home');
  assert.equal(checkPath('https://da.live/app/aemxsc/ew-headless/workspace#/aemxsc/onboard-mux3/mux/pages/home', 'aemxsc', site), path);
  assert.match((await tool(world, 'get_page', { site, path: '/mux/products/x' })).summary, /Give a page record's path/);
  assert.match((await tool(world, 'get_page', { site: '../x', path })).summary, /Give the site's name/);
  const other = await tool(world, 'get_page', { org: 'adobe', site, path });
  assert.equal(other.isError, true);
  assert.match(other.summary, /sites in aemxsc/);
  const missing = await tool(world, 'get_page', { site, path: '/mux/pages/nope' });
  assert.equal(missing.isError, true);
  assert.match(missing.summary, /No page record at \/mux\/pages\/nope/);
});

test('mcp: build_page composes from the blocks the app shows, checks the answer, saves a version, writes once', async () => {
  const world = fakeWorld({
    claude: {
      sections: [
        { _type: 'hero', heading: 'Spring video sale', body: '<p>Save 20%</p>', image: 'https://x.test/a.jpg' },
        { _type: 'feature-grid', heading: 'Not shown here' },
        { _type: 'carousel', heading: 'Not a block' },
      ],
    },
  });
  const { summary, data, isError } = await tool(world, 'build_page', {
    site, path, prompt: 'A hero for our spring sale', mode: 'add', after_index: 0,
  });
  assert.equal(isError, false);
  assert.match(summary, /^Added to \/mux\/pages\/home: hero \(3 → 4 blocks\)\. Saved as a draft in Experience Workspace, not published; finish it in EW Headless: https:\/\/da\.live\/app\/aemxsc\/ew-headless\/workspace#\/aemxsc\/onboard-mux3\/mux\/pages\/home$/);
  assert.equal(data.before, 3);
  assert.equal(data.after, 4);
  assert.equal(data.published, false);
  assert.match(data.version, /saved before the change/);
  assert.deepEqual(data.added.map((b) => [b.index, b._type]), [[1, 'hero']]);
  assert.match(data.notes.join('\n'), /feature-grid.*not one of this page's blocks/);
  assert.match(data.notes.join('\n'), /images are left for the author/);
  assert.match(data.notes.join('\n'), /not used: feature-grid/);
  // Claude saw only the blocks the app shows, and never the caller's token
  const ai = world.calls.find((c) => c.url === 'https://api.anthropic.com/v1/messages');
  assert.equal(ai.headers.Authorization, undefined);
  assert.equal(ai.headers['x-api-key'], 'test-key');
  const { system } = JSON.parse(ai.body);
  assert.match(system, /"hero"/);
  assert.doesNotMatch(system, /"feature-grid"/);
  // the version first, then one write, as the caller
  const version = world.calls.findIndex((c) => c.url === 'https://admin.da.live/versionsource/aemxsc/onboard-mux3/mux/pages/home.html');
  const put = world.calls.findIndex((c) => c.method === 'PUT');
  assert.ok(version >= 0 && version < put);
  assert.equal(world.writes().length, 1);
  assert.equal(world.writes()[0].headers.Authorization, 'Bearer ims-token');
  const saved = world.record();
  assert.deepEqual(saved.metadata, { schemaName: 'page', title: 'Home' });
  assert.deepEqual(saved.data.sections.map((s) => s.heading), ['Video, made simple', 'Spring video sale', 'Why Mux', '']);
  assert.match(saved.data.sections[1]._key, /^s[a-z0-9]{7}$/);
  assert.equal(saved.data.sections[1].image, undefined);
  const published = (c) => c.method === 'POST' && (/admin\.hlx\.page\/(preview|live)\//.test(c.url) || /api\.aem\.live\/.*\/(preview|live)\//.test(c.url) || c.url.startsWith(SC_API));
  assert.equal(world.calls.filter(published).length, 0, 'nothing previewed or published');
});

test('mcp: build_page replace says what it replaced; no usable blocks writes nothing', async () => {
  const world = fakeWorld({ versions: false, claude: { sections: [{ _type: 'hero', heading: 'New home' }] } });
  const { data } = await tool(world, 'build_page', {
    site, path, prompt: 'A new home page', mode: 'replace',
  });
  assert.equal(data.after, 1);
  assert.match(data.version, /not saved/);
  assert.match(data.notes.join(), /Replaced the page's 3 blocks/);
  const none = fakeWorld({ claude: { sections: [{ _type: 'carousel' }] } });
  const r = await tool(none, 'build_page', { site, path, prompt: 'Something' });
  assert.equal(r.isError, true);
  assert.match(r.summary, /none of this page's blocks; nothing was changed/);
  assert.equal(none.writes().length, 0);
  const empty = await tool(none, 'build_page', { site, path, prompt: ' ' });
  assert.match(empty.summary, /Describe the page/);
});

test('mcp: search_products then add_block fills a featured-products block; bad blocks write nothing', async () => {
  const world = fakeWorld();
  const found = await tool(world, 'search_products', { site, phrase: 'player', limit: 2 });
  assert.match(found.summary, /2 products of 2 from Mux store/);
  assert.deepEqual(found.data.value, { source: 'catalog', query: { skus: ['MUX-1', 'MUX-2'] } });
  assert.equal(world.calls.find((c) => c.url === CATALOG).headers.Authorization, undefined);
  const { summary, data } = await tool(world, 'add_block', {
    site, path, type: 'featured-products', fields: { heading: 'Our players', products: found.data.value, colour: 'red' }, at: 0,
  });
  assert.match(summary, /^Added featured-products at 0 on \/mux\/pages\/home \(3 → 4 blocks\)/);
  assert.equal(data.added._type, 'featured-products');
  assert.match(data.notes.join(), /colour: not a field/);
  const saved = world.record().data.sections[0];
  assert.deepEqual(saved.products, { source: 'catalog', query: { skus: ['MUX-1', 'MUX-2'] } });
  assert.equal(saved._key, data.added._key);
  assert.equal(world.writes().length, 1);
  const bad = await tool(world, 'add_block', { site, path, type: 'hero', fields: { body: 'no heading' } });
  assert.equal(bad.isError, true);
  assert.match(bad.summary, /hero needs heading/);
  assert.equal(world.writes().length, 1);
  const unshown = await tool(world, 'add_block', { site, path, type: 'feature-grid', fields: { heading: 'Grid' } });
  assert.match(unshown.data.notes.join(), /doesn't show feature-grid/);
});

test('mcp: update, remove and move each read the record fresh and write it once', async () => {
  const world = fakeWorld({ sourceBus: true });
  const up = await tool(world, 'update_block', { site, path, key: 'sbbbbbbb', fields: { heading: 'Why teams pick Mux', items: null } });
  assert.match(up.summary, /^Changed feature-grid at 1 on \/mux\/pages\/home \(3 → 3 blocks\)/);
  assert.deepEqual(world.record().data.sections[1], { _type: 'feature-grid', _key: 'sbbbbbbb', heading: 'Why teams pick Mux' });
  // a Helix 6 site keeps its versions in the Source Bus
  assert.ok(world.calls.some((c) => c.method === 'POST' && c.url.startsWith('https://api.aem.live/aemxsc/sites/onboard-mux3/source/mux/pages/home.html/.versions')));
  const mv = await tool(world, 'move_block', { site, path, index: 0, to: 2 });
  assert.deepEqual(mv.data.moved, { from: 0, to: 2, _key: 'saaaaaaa' });
  assert.deepEqual(world.record().data.sections.map((s) => s._key), ['sbbbbbbb', 'sccccccc', 'saaaaaaa']);
  const rm = await tool(world, 'remove_block', { site, path, key: 'sccccccc' });
  assert.equal(rm.data.after, 2);
  assert.deepEqual(world.record().data.sections.map((s) => s._key), ['sbbbbbbb', 'saaaaaaa']);
  assert.equal(world.writes().length, 3);
  const stale = await tool(world, 'remove_block', { site, path, index: 0, key: 'saaaaaaa' });
  assert.equal(stale.isError, true);
  assert.match(stale.summary, /get_page shows the page as it is now/);
  assert.equal(world.writes().length, 3);
});
