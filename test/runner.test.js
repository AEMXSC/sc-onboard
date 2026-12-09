import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createSite, siteConfig } from '../runner/site.mjs';

test('site: new sites start on Helix 6 (Source Bus); Helix 5 on request', () => {
  assert.deepEqual(siteConfig({ org: 'acme', site: 'shop', codeRepo: 'acme/web' }).content.source, { type: 'sourcebus' });
  assert.deepEqual(siteConfig({ org: 'acme', site: 'shop', helix6: false, codeRepo: 'acme/web' }).content.source, { type: 'markup', url: 'https://content.da.live/acme/shop' });
  assert.equal(siteConfig({ org: 'acme', site: 'shop', codeRepo: 'acme/web' }).code.url, undefined);
  assert.equal(siteConfig({ org: 'acme', site: 'shop', codeRepo: 'acme/web' }).code.source.url, 'https://github.com/acme/web');
  assert.throws(() => siteConfig({ org: 'acme', site: 'shop', codeRepo: 'nope' }), /owner>\/<repo/);
});

test('site: an existing site is never changed; a new one is created once', async () => {
  const calls = [];
  const exists = async (url, init = {}) => { calls.push(init.method ?? 'GET'); return new Response('{}', { status: 200 }); };
  await assert.rejects(createSite({ org: 'acme', site: 'shop', codeRepo: 'acme/web' }, exists), /already exists/);
  assert.deepEqual(calls, ['GET'], 'no write when it exists');
  const made = [];
  const fresh = async (url, init = {}) => { made.push([init.method ?? 'GET', url, init.body]); return new Response('', { status: init.method === 'PUT' ? 201 : 404 }); };
  assert.deepEqual(await createSite({ org: 'acme', site: 'shop', codeRepo: 'acme/web' }, fresh), { org: 'acme', site: 'shop', helix: 6 });
  assert.equal(made[1][0], 'PUT');
  assert.equal(made[1][1], 'https://admin.hlx.page/config/acme/sites/shop.json');
  assert.equal(JSON.parse(made[1][2]).content.source.type, 'sourcebus');
  await assert.rejects(createSite({ org: 'Acme', site: 'shop', codeRepo: 'acme/web' }, fresh), /lowercase/);
  await assert.rejects(createSite({ org: 'acme', site: 'shop', codeRepo: 'acme/web' }, async (u, i = {}) => new Response('', { status: i.method === 'PUT' ? 403 : 404 })), /org admin/);
});

test('site names come from the brand', async () => {
  const { siteNameFor } = await import('../core/onboard.js');
  assert.equal(siteNameFor('https://www.mazdausa.com/'), 'onboard-mazdausa');
  assert.equal(siteNameFor('https://marketing-site.templates.contentful.com/'), 'onboard-contentful');
  assert.equal(siteNameFor('https://main--wknd-adventures--aemxsc.aem.live/'), 'onboard-wknd-adventures');
  assert.equal(siteNameFor('http://localhost:3200/'), 'onboard-local');
  // a hosting platform's domain is not the brand
  assert.equal(siteNameFor('https://nexsanity-os.vercel.app/'), 'onboard-nexsanity-os');
  assert.equal(siteNameFor('https://acme.netlify.app/'), 'onboard-acme');
});

test('front door: Edge Delivery serves its pages, and its code only for its pages', async () => {
  const { isEds } = await import('../frontdoor/worker.js');
  const eds = { routes: ['/stories', '/campaigns/spring'] };
  assert.equal(isEds('/stories', null, eds), true);
  assert.equal(isEds('/stories/new-tractor', null, eds), true);
  assert.equal(isEds('/storiesx', null, eds), false);
  assert.equal(isEds('/', null, eds), false, 'the app keeps everything else');
  assert.equal(isEds('/scripts/aem.js', 'https://onboard-x.aemxsc.com/stories', eds), true, 'EDS code for an EDS page');
  assert.equal(isEds('/scripts/aem.js', 'https://onboard-x.aemxsc.com/', eds), false, 'an app page asking for /scripts/ gets the app');
  assert.equal(isEds('/media_123abc.jpg', 'https://onboard-x.aemxsc.com/campaigns/spring', eds), true);
  assert.equal(isEds('/stories', null, { routes: [] }), false, 'no EDS routes: all app');
});

test('site config: the front door is added as a channel, add only', async () => {
  const { addSiteSettings, addFrontdoorChannel } = await import('../core/site-config.js');
  const existing = { ':type': 'multi-sheet', ':names': ['data', 'channels'], data: { data: [{ key: 'x', value: '1' }] }, channels: { data: [{ schema: 'hero', label: 'Kiosk', url: 'https://k.test/', device: 'kiosk' }] } };
  const { cfg, changes } = addSiteSettings(existing, [{ schema: '', label: 'App', url: 'https://onboard-x.aemxsc.com/?tier={tier}', device: 'desktop' }]);
  assert.equal(cfg.channels.data.length, 2, 'the existing channel is kept');
  assert.ok(cfg.data.data.some((r) => r.key === 'x'), 'other rows kept');
  assert.ok(cfg.data.data.some((r) => r.key === 'sc-studio.form' && r.value === 'live'));
  assert.equal(changes.length, 2);
  assert.equal(addSiteSettings(cfg, [{ schema: '', label: 'App', url: 'https://onboard-x.aemxsc.com/?tier={tier}', device: 'desktop' }]).changes.length, 0, 'idempotent');
  let posted = null;
  const fetchFn = async (url, init = {}) => {
    if (init.method === 'POST') { posted = JSON.parse(init.body.get('config')); return new Response('', { status: 200 }); }
    return new Response('', { status: 404 });
  };
  const r = await addFrontdoorChannel({ org: 'aemxsc', site: 'onboard-x', url: 'https://onboard-x.aemxsc.com/' }, fetchFn);
  assert.equal(r.backup, null);
  assert.equal(posted.channels.data[0].url, 'https://onboard-x.aemxsc.com/?tier={tier}');
});

test('front door: editors may frame the page; the rest of the policy is kept', async () => {
  const { allowEditorFraming } = await import('../frontdoor/worker.js');
  const h = new Headers({ 'Content-Security-Policy': "default-src 'self'; frame-ancestors 'self' https://app.contentful.com; img-src *", 'X-Frame-Options': 'DENY' });
  allowEditorFraming(h);
  assert.equal(h.get('X-Frame-Options'), null);
  const csp = h.get('Content-Security-Policy');
  assert.match(csp, /default-src 'self'/);
  assert.match(csp, /img-src \*/);
  assert.match(csp, /frame-ancestors 'self' https:\/\/da\.live/);
  assert.doesNotMatch(csp, /contentful/);
  // only default-src: script and connect sources are written out from it, with SC Studio's origins
  assert.match(csp, /script-src 'self' https:\/\/\*\.aem\.live/);
  assert.match(csp, /connect-src 'self' https:\/\/\*\.aem\.live/);
  // an app's own script-src keeps its sources and gains the editors' (NexSanity's policy)
  const n = new Headers({ 'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; connect-src 'self' https://*.api.sanity.io; img-src 'self' https://cdn.sanity.io" });
  allowEditorFraming(n);
  const c = n.get('Content-Security-Policy');
  assert.match(c, /script-src 'self' 'unsafe-inline' https:\/\/\*\.aem\.live/);
  assert.match(c, /connect-src 'self' https:\/\/\*\.api\.sanity\.io https:\/\/\*\.aem\.live/);
  assert.match(c, /img-src 'self' https:\/\/cdn\.sanity\.io https:\/\/\*\.aem\.live/);
  assert.equal(c.match(/script-src/g).length, 1);
});

test('runOptions: an address without a dot is a typo, with a guess', async () => {
  const { runOptions } = await import('../core/onboard.js');
  assert.throws(() => runOptions({ url: 'https://mux-com/' }), /"mux-com" isn't a web address: did you mean mux\.com\?/);
  assert.doesNotThrow(() => runOptions({ url: 'http://localhost:3200/' }));
  assert.doesNotThrow(() => runOptions({ url: 'https://www.mux.com/' }));
});

test('front door: a value still as the crawl saw it is left in the app\'s own markup', async () => {
  const { unedited } = await import('../frontdoor/worker.js');
  assert.ok(unedited('<p>Start building today</p>', 'Start building'));
  assert.ok(unedited('Start   building', 'start building'));
  assert.ok(!unedited('Start shipping', 'Start building'));
  assert.ok(!unedited('Anything', ''));
});

test('front door: a reordered list is a move, not an edit', async () => {
  const { reorderedEntries } = await import('../frontdoor/worker.js');
  const b = (i, sample) => ({ path: '/r/hero', field: `lines/${i}/label`, sample });
  const bindings = [b(0, 'Thoughtful websites'), b(1, 'built to grow with you')];
  const swapped = { 'lines/0/label': 'built to grow with you', 'lines/1/label': 'Thoughtful websites' };
  assert.equal(reorderedEntries(bindings, (x) => swapped[x.field]).size, 2);
  const edited = { 'lines/0/label': 'Brand new words', 'lines/1/label': 'built to grow with you' };
  assert.equal(reorderedEntries(bindings, (x) => edited[x.field]).size, 0);
});

test('site config: records open in SC Studio, add only, a covering row is enough', async () => {
  const { addRecordsEditor, addRecordsEditorRow } = await import('../core/site-config.js');
  const org = { ':type': 'multi-sheet', ':names': ['data', 'permissions'], data: { data: [{ key: 'editor.path', value: '/aemxsc/citizens/sc=/app/aemxsc/sc-studio/studio#' }] }, permissions: { data: [{ path: '/ + **', groups: 'a@adobe.com', actions: 'write' }] } };
  const { cfg, changes } = addRecordsEditor(org, '/aemxsc/onboard-sanity/sanity');
  assert.deepEqual(changes, ['site data: records in /aemxsc/onboard-sanity/sanity open in SC Studio']);
  assert.ok(cfg.data.data.some((r) => r.value === '/aemxsc/onboard-sanity/sanity=/app/aemxsc/sc-studio/studio#'));
  assert.equal(cfg.data.data.length, 2, 'the existing row is kept');
  assert.deepEqual(cfg.permissions, org.permissions, 'other sheets are kept');
  assert.equal(addRecordsEditor(cfg, '/aemxsc/onboard-sanity/sanity').changes.length, 0, 'idempotent');
  assert.equal(addRecordsEditor(org, '/aemxsc/citizens/sc/products').changes.length, 0, 'a row for a parent folder already covers it');
  assert.equal(addRecordsEditor(org, '/aemxsc/citizens/scx').changes.length, 1, 'a name that only starts the same is not covered');
  const posts = [];
  const fetchFn = async (url, init = {}) => {
    if (init.method === 'POST') { posts.push([url, JSON.parse(init.body.get('config'))]); return new Response('', { status: 201 }); }
    return Response.json(org);
  };
  const r = await addRecordsEditorRow({ org: 'aemxsc', site: 'onboard-mux2', root: '/mux' }, fetchFn);
  assert.equal(posts[0][0], 'https://admin.da.live/config/aemxsc/onboard-mux2/', 'the site\'s config: Helix 6 sites read only theirs');
  assert.ok(posts[0][1].data.data.some((x) => x.value === '/aemxsc/onboard-mux2/mux=/app/aemxsc/sc-studio/studio#'));
  assert.equal(posts[0][1][':names'][0], 'data', 'Experience Workspace reads a config\'s first sheet only');
  assert.deepEqual(r.backup, org);
  assert.ok(!posts[0][1].data.data.some((x) => x.value.includes('ew-headless')), 'no page records: no workspace row');
});

test('site config: page records open in the EW Headless workspace (the longest folder wins in Experience Workspace)', async () => {
  const { addRecordsEditor, addRecordsEditorRow, WORKSPACE_EDITOR } = await import('../core/site-config.js');
  const org = { ':type': 'multi-sheet', ':names': ['data'], data: { data: [{ key: 'editor.path', value: '/aemxsc/onboard-mux3/mux=/app/aemxsc/sc-studio/studio#' }] } };
  const { cfg, changes } = addRecordsEditor(org, '/aemxsc/onboard-mux3/mux/pages', WORKSPACE_EDITOR, { exact: true });
  assert.deepEqual(changes, ['site data: records in /aemxsc/onboard-mux3/mux/pages open in EW Headless']);
  assert.ok(cfg.data.data.some((r) => r.value === '/aemxsc/onboard-mux3/mux/pages=/app/aemxsc/ew-headless/workspace#'));
  assert.equal(addRecordsEditor(cfg, '/aemxsc/onboard-mux3/mux/pages', WORKSPACE_EDITOR, { exact: true }).changes.length, 0, 'idempotent');
  const site = { ':type': 'multi-sheet', ':names': ['channels', 'data'], channels: { data: [{ label: 'App', url: 'https://x/?tier={tier}' }] }, data: { data: [{ key: 'sc-studio.form', value: 'live' }, { key: 'editor.path', value: '/aemxsc/onboard-mux3/mux=/app/aemxsc/sc-studio/studio#' }] } };
  const posts = [];
  const fetchFn = async (url, init = {}) => {
    if (init.method === 'POST') { posts.push(JSON.parse(init.body.get('config'))); return new Response('', { status: 201 }); }
    return Response.json(site);
  };
  const r = await addRecordsEditorRow({ org: 'aemxsc', site: 'onboard-mux3', root: '/mux', pages: true }, fetchFn);
  assert.deepEqual(r.changes, ['site data: records in /aemxsc/onboard-mux3/mux/pages open in EW Headless'], 'the folder row exists: only the pages row');
  assert.equal(posts.length, 1, 'one save for both');
  assert.ok(posts[0].data.data.some((x) => x.value === '/aemxsc/onboard-mux3/mux/pages=/app/aemxsc/ew-headless/workspace#'));
  assert.deepEqual(posts[0][':names'], ['data', 'channels'], 'data first; the channels kept');
  assert.deepEqual(posts[0].channels, site.channels);
});

test('layoutNote: a site not on the shared code says its records will not show in the app in Layout', async () => {
  const { layoutNote } = await import('../core/site-config.js');
  const on = (url) => ({ code: { owner: 'x', repo: 'y', source: { type: 'github', url } } });
  assert.equal(layoutNote(on('https://github.com/aemxsc/sc-onboard-sites'), 'aemxsc/sc-onboard-sites'), null);
  assert.equal(layoutNote(on('https://github.com/AEMXSC/sc-onboard-sites.git'), 'aemxsc/sc-onboard-sites'), null, 'case and .git do not matter');
  assert.match(layoutNote(on('https://github.com/aemxsc/wknd-adventures'), 'aemxsc/sc-onboard-sites'), /aemxsc\/wknd-adventures.*da-form.*aemxsc\/sc-onboard-sites/);
  assert.equal(layoutNote(null, 'aemxsc/sc-onboard-sites'), null, 'no config read: nothing to say');
});
