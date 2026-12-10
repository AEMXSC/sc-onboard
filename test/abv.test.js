import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  abvCode, abvFindings, abvSummary, brandVisibility, pageSubject, pageWords, publicUrl, relevant,
} from '../core/abv.js';

const topicRows = [
  { id: 't1', name: 'Live Streaming Cost and Pricing', visibility: 2, volume: 330, country: 'US' },
  { id: 't2', name: 'CDN services and pricing', visibility: 8, volume: 3427, country: 'IN' },
  { id: 't3', name: 'Conviva Competitors and Pricing', visibility: 18, volume: 436, country: 'US' },
];

const dashboard = {
  effectiveContext: { domain: 'mux.com' },
  headline: {
    date: '2026-12', visibility: 15, mentions: 1185, citedPages: 982, previousDate: '2026-11', changes: { mentions: { delta: 121, pct: 11.4 } },
  },
  activeTable: {
    rows: [
      { url: 'https://www.mux.com/pricing', promptsCount: 11, country: 'US' },
      { url: 'https://www.mux.com/pricing/video', promptsCount: 3, country: 'US' },
      { url: 'https://mux.com/pricing/', promptsCount: 3, country: 'NL' },
      { url: 'https://www.mux.com/pricing?x=1', promptsCount: 2, country: 'US' },
    ],
  },
};

test('the public URL: the front door\'s origin with the page\'s path; a channel\'s own URL; never the query', () => {
  assert.equal(publicUrl(new URL('https://onboard-mux3.aemxsc.com/pricing?tier=preview'), { origin: 'https://www.mux.com' }), 'https://www.mux.com/pricing');
  assert.equal(publicUrl(new URL('https://app.example.com/a/?tier=preview'), null), 'https://app.example.com/a/');
});

test('the page\'s subject: its last path segment as words; none for the home page', () => {
  assert.equal(pageSubject('https://www.mux.com/pricing'), 'pricing');
  assert.equal(pageSubject('https://www.mux.com/products/video-api/'), 'video api');
  assert.equal(pageSubject('https://www.mux.com/'), '');
});

test('a topic is the page\'s when half its words are on the page (plurals alike, small words aside)', () => {
  const words = pageWords('<title>Live streaming API</title><script>casino()</script><h1>Stream live video</h1><p>HLS, analytics and services.</p>');
  assert.ok(words.includes('stream') && words.includes('service') && !words.includes('casino'));
  assert.equal(relevant('HLS Live Streaming', words), true);
  assert.equal(relevant('live streaming analytics', words), true);
  assert.equal(relevant('Video Services', words), true, 'plurals alike');
  assert.equal(relevant('Venice Live Webcams', words), false);
  assert.equal(relevant('live casino online', words), false);
  assert.equal(relevant('the and for', words), false);
});

test('the lookup: the bare domain; a page\'s own URL as the search, none for the home page; topics by the page\'s subject', () => {
  assert.match(abvCode('https://www.mux.com/pricing'), /"domain":"mux\.com"/);
  assert.match(abvCode('https://www.mux.com/pricing'), /"searchQuery":"https:\/\/www\.mux\.com\/pricing"/);
  assert.match(abvCode('https://www.mux.com/pricing'), /"facet":"topics","domain":"mux\.com","limit":20,"searchQuery":"pricing"/);
  assert.doesNotMatch(abvCode('https://www.mux.com/'), /searchQuery/);
  assert.match(abvCode('https://a.test/"x'), /%22x/, 'a URL is never code');
});

test('the summary: the domain\'s month, and this page\'s prompts summed over markets (www, slash and query alike)', () => {
  const s = abvSummary(dashboard, 'https://www.mux.com/pricing');
  assert.deepEqual(s, {
    domain: 'mux.com',
    month: '2026-12',
    visibility: 15,
    mentions: 1185,
    mentionsChange: 11.4,
    citedPages: 982,
    page: { url: 'https://www.mux.com/pricing', prompts: 16, markets: ['US', 'NL'] },
    subject: 'pricing',
    topics: [],
    gap: null,
  });
  assert.equal(abvSummary({ errors: ['x'] }, 'https://www.mux.com/'), null);
});

test('topics: the page\'s, with the weakest one people ask about as a gap and its questions', () => {
  const s = abvSummary({
    ...dashboard, topics: topicRows, gapTopicId: 't2', prompts: [{ prompt: 'Which CDN is cheapest for video?' }, { prompt: '' }, { prompt: 'Which CDN is cheapest for video?' }, { prompt: 'CDN services and pricing' }],
  }, 'https://www.mux.com/pricing');
  assert.deepEqual(s.topics.map((t) => [t.name, t.visibility, t.volume]), [
    ['Live Streaming Cost and Pricing', 2, 330], ['CDN services and pricing', 8, 3427], ['Conviva Competitors and Pricing', 18, 436],
  ]);
  assert.deepEqual(s.gap, { name: 'CDN services and pricing', visibility: 8, volume: 3427, prompts: ['Which CDN is cheapest for video?'] });
  const gap = abvFindings(s);
  assert.deepEqual(gap.map((f) => [f.id, f.severity]), [['brand-visibility-topic-gap', 'medium']]);
  assert.equal(gap[0].title, 'AI answers rarely name mux.com for "CDN services and pricing"');
  assert.match(gap[0].detail, /search volume 3,427.*8 \/ 100.*"Which CDN is cheapest for video\?"/);
});

test('findings: a page AI answers don\'t cite is one to fix; a cited page has none', () => {
  assert.deepEqual(abvFindings(abvSummary(dashboard, 'https://www.mux.com/pricing')), []);
  const none = abvFindings(abvSummary(dashboard, 'https://www.mux.com/robots'));
  assert.deepEqual(none.map((f) => [f.id, f.severity]), [['brand-visibility-not-cited', 'medium']]);
  assert.match(none[0].detail, /982 pages on mux\.com are/);
});

test('the sandbox keeps the page\'s topics and picks the gap as the summary names it: the highest volume under visibility 10', async () => {
  const code = abvCode('https://www.mux.com/pricing', pageWords('<h1>Pricing</h1><p>Live streaming cost, CDN services, Conviva.</p>'));
  const asked = [];
  const aem = {
    post: async (path, body) => {
      asked.push([path.split('/').pop(), body.facet ?? null, body.topicIds ?? null, body.country ?? null]);
      if (body.facet === 'topics') return { status: 200, body: { rows: [...topicRows, { id: 't4', name: 'DatoCMS Platform and Pricing', visibility: 0, volume: 9999 }] } };
      if (body.facet === 'prompts') return { status: 200, body: { rows: [{ prompt: 'q' }] } };
      return { status: 200, body: dashboard };
    },
  };
  // eslint-disable-next-line no-new-func
  const out = await new Function('aem', `return (async () => { ${code} })();`)(aem);
  assert.deepEqual(out.topics.map((t) => t.id), ['t1', 't2', 't3'], 'DatoCMS isn\'t on the page');
  assert.equal(out.gapTopicId, 't2');
  assert.deepEqual(asked.at(-1), ['list-ai-visibility', 'prompts', ['t2'], 'IN']);
  assert.equal(abvSummary(out, 'https://www.mux.com/pricing').gap.prompts[0], 'q');
});

const mcp = (handler) => {
  const calls = [];
  const fetchFn = async (u, init) => {
    const body = JSON.parse(init.body);
    calls.push({ u, auth: init.headers.Authorization, session: init.headers['mcp-session-id'], method: body.method, params: body.params });
    return handler(body);
  };
  return { calls, fetchFn };
};

test('brandVisibility: a session, then read-api as the author; the dashboard summarized', async () => {
  const { calls, fetchFn } = mcp((body) => (body.method === 'initialize'
    ? Response.json({ result: {} }, { headers: { 'mcp-session-id': 's1' } })
    : new Response(`event: message\ndata: ${JSON.stringify({ result: { content: [{ type: 'text', text: JSON.stringify(dashboard) }] } })}\n\n`, { headers: { 'Content-Type': 'text/event-stream' } })));
  const s = await brandVisibility('https://www.mux.com/pricing', { endpoint: 'https://abv.test/mcp', token: 't', fetchFn });
  assert.equal(s.page.prompts, 16);
  assert.deepEqual(calls.map((c) => [c.u, c.auth, c.method, c.session ?? null]), [
    ['https://abv.test/mcp', 'Bearer t', 'initialize', null],
    ['https://abv.test/mcp', 'Bearer t', 'tools/call', 's1'],
  ]);
  assert.equal(calls[1].params.name, 'read-api');
});

test('brandVisibility: a refusal, a tool error or no data is an error the author can read', async () => {
  const run = (handler) => brandVisibility('https://www.mux.com/', { endpoint: 'https://abv.test/mcp', token: 't', fetchFn: mcp(handler).fetchFn });
  await assert.rejects(run(() => new Response('no', { status: 401 })), /HTTP 401/);
  const tool = (result) => (body) => (body.method === 'initialize' ? Response.json({ result: {} }, { headers: { 'mcp-session-id': 's' } }) : Response.json({ result }));
  await assert.rejects(run(tool({ isError: true, content: [{ type: 'text', text: 'ABV_ACCESS_DENIED' }] })), /ABV_ACCESS_DENIED/);
  await assert.rejects(run(tool({ content: [{ type: 'text', text: '{"errors":["no data"]}' }] })), /no AI visibility data for mux\.com/);
});
