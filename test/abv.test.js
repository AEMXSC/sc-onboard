import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  abvCode, abvFindings, abvSummary, brandVisibility, publicUrl,
} from '../core/abv.js';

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

test('the lookup: the bare domain; a page\'s own URL as the search, none for the home page', () => {
  assert.match(abvCode('https://www.mux.com/pricing'), /"domain":"mux\.com"/);
  assert.match(abvCode('https://www.mux.com/pricing'), /"searchQuery":"https:\/\/www\.mux\.com\/pricing"/);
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
  });
  assert.equal(abvSummary({ errors: ['x'] }, 'https://www.mux.com/'), null);
});

test('findings: a page AI answers don\'t cite is one to fix; a cited page has none', () => {
  assert.deepEqual(abvFindings(abvSummary(dashboard, 'https://www.mux.com/pricing')), []);
  const none = abvFindings(abvSummary(dashboard, 'https://www.mux.com/robots'));
  assert.deepEqual(none.map((f) => [f.id, f.severity]), [['brand-visibility-not-cited', 'medium']]);
  assert.match(none[0].detail, /982 pages on mux\.com are/);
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
