import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  findings, providerFindings, providerStatus, readableShare, visibilityScore,
} from '../core/visibility.js';
import { visibility } from '../hosted/visibility.js';

const good = `<!doctype html><html><head>
<title>Video for developers: stream, analyze, ship</title>
<meta name="description" content="Mux is video infrastructure for developers: upload, stream and measure video with one API and a few lines of code.">
<link rel="canonical" href="https://www.mux.com/">
<script type="application/ld+json">{"@type":"Organization"}</script>
</head><body><h1>Video for developers</h1><h2>Stream</h2><p>Text</p><h2>Analyze</h2><h3>Data</h3>
<img src="a.png" alt="A chart"></body></html>`;

const ids = (list) => list.map((f) => f.id);

test('a well-made page has no findings and scores 100', () => {
  const list = findings({ html: good, url: 'https://www.mux.com/' });
  assert.deepEqual(list, []);
  assert.equal(visibilityScore(list), 100);
});

test('a bare page: every check, most serious first, with fixes for the page fields', () => {
  const html = `<html><head></head><body><h2>Plans</h2><h4>Pro</h4>
<p>Everything a growing team needs to ship video, with support from people who build it every day.</p>
<img src="x.png"><img src='y.png' alt=""><img src="z.png"></body></html>`;
  const list = findings({ html, url: 'https://x.test/' });
  assert.deepEqual(ids(list), ['title-missing', 'description-missing', 'h1-missing', 'structured-data-missing', 'images-alt', 'heading-order', 'canonical-missing']);
  assert.deepEqual(list.map((f) => f.severity), ['high', 'high', 'high', 'medium', 'medium', 'low', 'low']);
  assert.deepEqual(list[0].fix, { field: 'title' }, 'no h1 to suggest a title from');
  assert.equal(list[1].fix.field, 'description');
  assert.match(list[1].fix.value, /^Everything a growing team/);
  assert.deepEqual(list[2].fix, { field: 'headline' });
  assert.equal(list[4].title, '2 images have no alt text');
  assert.match(list[5].detail, /h2 → h4 \("Pro"\)/);
  assert.equal(visibilityScore(list), 100 - 3 * 20 - 2 * 8 - 2 * 3);
});

test('title and description lengths; suggestions end on a whole word', () => {
  const long = 'Mux Video: the fastest way to add streaming video to any app, for developers and teams everywhere';
  const html = good.replace(/<title>.*<\/title>/, `<title>${long}</title>`).replace(/content="Mux is[^"]*"/, 'content="Video API"');
  const list = findings({ html, url: 'https://x.test/' });
  assert.deepEqual(ids(list), ['title-long', 'description-short']);
  const t = list[0].fix.value;
  assert.ok(t.length <= 60, t);
  assert.match(t, /\w…$/);
  assert.ok(long.startsWith(t.slice(0, -1)));
  const short = findings({ html: good.replace(/<title>.*<\/title>/, '<title>Home</title>'), url: 'https://x.test/' });
  assert.deepEqual(ids(short), ['title-short']);
  assert.deepEqual(short[0].fix, { field: 'title' });
});

test('a missing title is suggested from the h1; a missing h1 from the title', () => {
  const noTitle = findings({ html: good.replace(/<title>.*<\/title>/, ''), url: 'https://x.test/' });
  assert.deepEqual(noTitle[0].fix, { field: 'title', value: 'Video for developers' });
  const noH1 = findings({ html: good.replace('<h1>Video for developers</h1>', ''), url: 'https://x.test/' });
  assert.deepEqual(noH1.find((f) => f.id === 'h1-missing').fix, { field: 'headline', value: 'Video for developers: stream, analyze, ship' });
});

test('two h1s; headings in scripts and comments don\'t count', () => {
  const html = good.replace('<h2>Stream</h2>', '<h1>Again</h1><!-- <h1>old</h1> --><script>"<h1>x</h1>"</script>');
  const list = findings({ html, url: 'https://x.test/' });
  assert.deepEqual(ids(list), ['h1-many']);
  assert.match(list[0].detail, /"Video for developers", "Again"/);
  assert.equal(list[0].fix, undefined);
});

test('noindex from the robots meta tag or the X-Robots-Tag header', () => {
  const meta = findings({ html: good.replace('</head>', '<meta name="robots" content="noindex, follow"></head>'), url: 'https://x.test/' });
  assert.deepEqual(ids(meta), ['noindex']);
  assert.match(meta[0].detail, /robots meta tag/);
  const header = findings({ html: good, url: 'https://x.test/', robotsHeader: 'noindex' });
  assert.match(header[0].detail, /X-Robots-Tag/);
});

test('AI readability: the share of the rendered text in the HTML as served', () => {
  assert.equal(readableShare(good, ''), null);
  assert.equal(readableShare(good, 'Video for developers\nStream'), 100);
  const shell = '<html><head><title>App</title></head><body><div id="root"></div><h1>Video for developers</h1></body></html>';
  const rendered = 'Video for developers\nUpload, stream and measure video with one API. It takes a few lines of code.';
  const share = readableShare(shell, rendered);
  assert.ok(share > 0 && share < 60, String(share));
  const list = findings({ html: good, url: 'https://x.test/', renderedText: rendered });
  assert.deepEqual(ids(list), ['ai-readability']);
  assert.equal(list[0].severity, 'high');
  assert.deepEqual(findings({ html: good, url: 'https://x.test/', renderedText: 'Video for developers' }), []);
});

test('providers are off without their env vars and never fetch', async () => {
  assert.deepEqual(providerStatus({}).map((p) => [p.id, p.on]), [['semrush', false]]);
  const list = await providerFindings('https://x.test/', {}, () => { throw new Error('no fetch'); });
  assert.deepEqual(list, []);
});

test('Semrush: the page\'s top keywords; an error is one low finding', async () => {
  const env = { SEMRUSH_API_KEY: 'k' };
  assert.equal(providerStatus(env).find((p) => p.id === 'semrush').on, true);
  let asked;
  const ok = await providerFindings('https://x.test/', env, async (u) => {
    asked = new URL(u);
    return new Response('Keyword;Position;Search Volume\r\nvideo api;3;5400\r\nmux;1;9900\r\n');
  });
  assert.equal(asked.searchParams.get('type'), 'url_organic');
  assert.equal(asked.searchParams.get('url'), 'https://x.test/');
  assert.deepEqual(ids(ok), ['semrush-keywords']);
  assert.match(ok[0].title, /"video api" \(#3\), "mux" \(#1\)/);
  const none = await providerFindings('https://x.test/', env, async () => new Response('ERROR 50 :: NOTHING FOUND'));
  assert.deepEqual(ids(none), ['semrush-no-keywords']);
  const bad = await providerFindings('https://x.test/', env, async () => new Response('ERROR 120 :: WRONG KEY', { status: 403 }));
  assert.deepEqual(bad.map((f) => [f.id, f.severity]), [['semrush-error', 'low']]);
});

// ---- hosted/visibility.js: POST /api/visibility ----

const memBucket = (files) => ({
  async list({ prefix }) {
    const dirs = new Set(Object.keys(files).filter((k) => k.startsWith(prefix)).map((k) => `${prefix}${k.slice(prefix.length).split('/')[0]}/`));
    return { delimitedPrefixes: [...dirs] };
  },
  async get(key) { return key in files ? { json: async () => files[key] } : null; },
});

const hostedEnv = (extra = {}) => ({
  ORG: 'aemxsc',
  KV: { get: async (k) => (k === 'frontdoor:onboard-mux3.sc.test' ? '{"routes":{}}' : null) },
  RUNS: memBucket({
    'runs/old/run.json': { site: 'aemxsc/onboard-mux3', startedAt: '2026-01-01T00:00:00Z' },
    'runs/old/capture.json': { routes: [{ route: '/', elements: [{ kind: 'text', text: 'Old' }] }] },
    'runs/mux/run.json': { site: 'aemxsc/onboard-mux3', startedAt: '2026-06-01T00:00:00Z' },
    'runs/mux/capture.json': { routes: [{ route: '/', elements: [{ kind: 'text', text: 'Video for developers' }, { kind: 'image', src: 'a.png' }, { kind: 'text', text: 'Upload, stream and measure video with one API and a few lines of code.' }] }] },
    'runs/other/run.json': { site: 'aemxsc/other', startedAt: '2026-12-01T00:00:00Z' },
  }),
  ...extra,
});

const post = (body) => new Request('https://onboard.test/api/visibility', { method: 'POST', body: JSON.stringify(body) });
const page = '<html><head><title>Video for developers: stream, analyze, ship</title></head><body><h1>Video for developers</h1></body></html>';

test('POST /api/visibility: the page\'s findings, score and AI readability from the newest run\'s capture', async () => {
  const asked = [];
  const fetchFn = async (u, init = {}) => {
    asked.push([u, init.headers?.Authorization]);
    if (u.startsWith('https://admin.da.live/')) return Response.json({});
    return new Response(page, { headers: { 'X-Robots-Tag': 'noindex' } });
  };
  const res = await visibility(post({ org: 'aemxsc', site: 'onboard-mux3', path: '/mux/pages/home', url: 'https://onboard-mux3.sc.test/?tier=preview' }), hostedEnv(), { token: 't', fetchFn });
  const out = await res.json();
  assert.equal(out.url, 'https://onboard-mux3.sc.test/?tier=preview');
  assert.deepEqual(ids(out.findings), ['description-missing', 'noindex', 'ai-readability', 'structured-data-missing', 'canonical-missing']);
  assert.ok(out.readability < 60);
  assert.equal(out.score, visibilityScore(out.findings));
  assert.deepEqual(out.providers.map((p) => p.on), [false, false]);
  assert.deepEqual(asked, [['https://onboard-mux3.sc.test/?tier=preview', undefined]], 'a front door host needs no config read; the page is fetched without the token');
});

test('POST /api/visibility: the front door\'s own noindex (it keeps its preview copy out of search) isn\'t the page\'s', async () => {
  const fetchFn = async () => new Response(page, { headers: { 'X-Robots-Tag': 'noindex, nofollow', 'X-SC-Frontdoor': 'aemxsc/onboard-mux3; app' } });
  const res = await visibility(post({ org: 'aemxsc', site: 'onboard-mux3', path: '/mux/pages/home', url: 'https://onboard-mux3.sc.test/?tier=preview' }), hostedEnv(), { token: 't', fetchFn });
  assert.ok(!ids((await res.json()).findings).includes('noindex'));
});

test('POST /api/visibility: a channel host is the site\'s; another host, org or a plain http URL is refused', async () => {
  const config = { channels: { data: [{ url: 'https://app.example.com/?tier={tier}' }] } };
  const fetchFn = async (u, init = {}) => {
    if (u === 'https://admin.da.live/config/aemxsc/onboard-mux3/') {
      assert.equal(init.headers.Authorization, 'Bearer t');
      return Response.json(config);
    }
    return new Response(page);
  };
  const ok = await visibility(post({ org: 'aemxsc', site: 'onboard-mux3', path: '/p', url: 'https://app.example.com/pricing' }), hostedEnv(), { token: 't', fetchFn });
  assert.equal(ok.status, 200);
  const refused = (body) => visibility(post(body), hostedEnv(), { token: 't', fetchFn }).then(() => null, (e) => e.status);
  assert.equal(await refused({ org: 'aemxsc', site: 'onboard-mux3', path: '/p', url: 'https://evil.test/' }), 403);
  assert.equal(await refused({ org: 'acme', site: 'onboard-mux3', path: '/p', url: 'https://app.example.com/' }), 403);
  assert.equal(await refused({ org: 'aemxsc', site: 'onboard-mux3', path: '/p', url: 'http://app.example.com/' }), 400);
  assert.equal(await refused({ org: 'aemxsc', site: 'onboard-mux3', url: 'https://app.example.com/' }), 400);
});

test('POST /api/visibility: a page that fails or times out is a 502 or 504; no capture means no readability', async () => {
  const body = { org: 'aemxsc', site: 'onboard-mux3', path: '/p', url: 'https://onboard-mux3.sc.test/pricing' };
  const status = (fetchFn) => visibility(post(body), hostedEnv(), { token: 't', fetchFn }).then(() => null, (e) => e.status);
  assert.equal(await status(async () => new Response('no', { status: 500 })), 502);
  assert.equal(await status(async () => { throw Object.assign(new Error('timed out'), { name: 'TimeoutError' }); }), 504);
  const res = await visibility(post(body), hostedEnv(), { token: 't', fetchFn: async () => new Response(page) });
  const out = await res.json();
  assert.equal(out.readability, null);
  assert.ok(!ids(out.findings).includes('ai-readability'));
});

test('POST /api/visibility: Adobe Brand Visibility as the author, for the front door\'s public URL; its failure is one low finding', async () => {
  const env = hostedEnv({
    ABV_MCP_URL: 'https://abv.test/mcp',
    KV: { get: async (k) => (k === 'frontdoor:onboard-mux3.sc.test' ? '{"origin":"https://www.mux.com","routes":{}}' : null) },
  });
  const dashboard = { effectiveContext: { domain: 'mux.com' }, headline: { date: '2026-12', visibility: 15, mentions: 1185, citedPages: 982 }, activeTable: { rows: [{ url: 'https://www.mux.com/pricing', promptsCount: 11, country: 'US' }] } };
  let code;
  const abv = (answer) => async (u, init = {}) => {
    if (u !== 'https://abv.test/mcp') return new Response(page);
    assert.equal(init.headers.Authorization, 'Bearer t');
    const rpc = JSON.parse(init.body);
    if (rpc.method === 'initialize') return Response.json({ result: {} }, { headers: { 'mcp-session-id': 's' } });
    code = rpc.params.arguments.code;
    return answer();
  };
  const body = { org: 'aemxsc', site: 'onboard-mux3', path: '/mux/pages/pricing', url: 'https://onboard-mux3.sc.test/pricing?tier=preview' };
  const out = await (await visibility(post(body), env, { token: 't', fetchFn: abv(() => Response.json({ result: { content: [{ type: 'text', text: JSON.stringify(dashboard) }] } })) })).json();
  assert.match(code, /"searchQuery":"https:\/\/www\.mux\.com\/pricing"/);
  assert.equal(out.brand.page.prompts, 11);
  assert.deepEqual(out.providers.map((p) => [p.id, p.on]), [['brand-visibility', true], ['semrush', false]]);
  assert.equal(out.score, visibilityScore(out.findings.filter((f) => !f.id.startsWith('brand-'))), 'outside data never moves the score');
  const down = await (await visibility(post(body), env, { token: 't', fetchFn: abv(() => new Response('', { status: 503 })) })).json();
  assert.equal(down.brand, null);
  assert.deepEqual(down.findings.filter((f) => f.id.startsWith('brand-')).map((f) => [f.id, f.severity]), [['brand-visibility-error', 'low']]);
});
