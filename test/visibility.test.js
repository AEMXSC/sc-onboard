import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  findings, providerFindings, providerStatus, readableShare, visibilityScore,
} from '../core/visibility.js';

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
  assert.deepEqual(providerStatus({}).map((p) => [p.id, p.on]), [['brand-visibility', false], ['semrush', false]]);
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

test('brand visibility: findings from the configured endpoint, checked', async () => {
  const env = { LLMO_API_URL: 'https://llmo.test/page/', LLMO_API_KEY: 'k' };
  let req;
  const list = await providerFindings('https://x.test/a', env, async (u, init) => {
    req = { u, auth: init.headers.Authorization };
    return Response.json({ findings: [{ id: 'cited', severity: 'medium', title: 'Rarely cited by AI answers', detail: '2 of 40 prompts' }, { severity: 'bogus', title: 'x' }] });
  });
  assert.equal(req.u, 'https://llmo.test/page?url=https%3A%2F%2Fx.test%2Fa');
  assert.equal(req.auth, 'Bearer k');
  assert.deepEqual(list, [{ id: 'brand-visibility-cited', severity: 'medium', title: 'Rarely cited by AI answers', detail: '2 of 40 prompts' }]);
});
