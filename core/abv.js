/*
 * Adobe Brand Visibility for one page, through ABV's MCP server, as the signed-in author: their
 * Experience Workspace (IMS) token, no keys. ABV's AI Visibility (Semrush's cross-web data: any domain,
 * no tracked brand needed) gives the domain's score, mentions and cited pages for the latest month; its
 * cited pages give how many AI prompts cite this page, summed over markets; its topics, those for the
 * page's subject, with the weakest one people ask about as a gap. Isomorphic, no dependencies.
 */

const finding = (id, severity, title, detail) => ({ id, severity, title, detail });
const TIMEOUT_MS = 15000;
const LIMIT = 50;
const TOPICS = 5;
const TOPICS_ASKED = 20; // before the page's own are kept
const GAP_BELOW = 10; // a topic with AI visibility under this is a gap
const num = (n) => Number(n ?? 0).toLocaleString('en-US');

/** The page as the world sees it: the front door's origin with its path, or a channel's own URL. */
export function publicUrl(url, frontdoor) {
  const u = new URL(url.pathname, frontdoor?.origin ?? url.origin);
  return u.href;
}

const domainOf = (u) => new URL(u).hostname.replace(/^www\./, '');
const samePage = (a, b) => {
  const key = (u) => { const x = new URL(u); return `${domainOf(x)}${x.pathname.replace(/\/+$/, '')}`; };
  try { return key(a) === key(b); } catch { return false; }
};

/** What the page is about, for ABV's topics: its last path segment as words; '' for the home page. */
export function pageSubject(pageUrl) {
  const last = new URL(pageUrl).pathname.split('/').filter(Boolean).pop() ?? '';
  return decodeURIComponent(last).replace(/\.[a-z0-9]+$/i, '').replace(/[-_]+/g, ' ').trim();
}

/** The page's words, for relevant(): its text without scripts or styles, lower case, plurals as singulars. */
export function pageWords(html) {
  const text = String(html ?? '').replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ').toLowerCase();
  return [...new Set(text.split(/[^a-z0-9]+/).filter((w) => w.length > 2).map((w) => w.replace(/s$/, '')))].slice(0, 3000);
}

/**
 * Is an ABV topic the page's: are half its words (small words aside) on the page? Self-contained: its
 * source runs in ABV's sandbox too.
 */
export function relevant(name, words) {
  const small = ['and', 'the', 'for', 'with', 'from', 'your', 'what', 'how', 'best', 'are', 'its', 'into', 'about', 'that', 'this'];
  const tokens = String(name).toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length > 2 && !small.includes(t)).map((t) => t.replace(/s$/, ''));
  return tokens.length > 0 && tokens.filter((t) => words.includes(t)).length / tokens.length >= 0.5;
}

/**
 * read-api's code: the AI Visibility dashboard with its cited pages searched by this page's URL, the
 * domain's topics for the page's subject (those whose words are on the page, when its words are given),
 * and the questions behind the weakest one people ask about.
 */
export function abvCode(pageUrl, words = []) {
  const u = new URL(pageUrl);
  const domain = domainOf(u);
  const subject = pageSubject(pageUrl);
  const dashboard = {
    domain, activeFacet: 'cited_pages', limit: LIMIT, ...(u.pathname === '/' ? {} : { searchQuery: `${u.origin}${u.pathname}` }),
  };
  const topics = { facet: 'topics', domain, limit: TOPICS_ASKED, ...(subject ? { searchQuery: subject } : {}) };
  return [
    'const post = async (path, body) => { const r = await aem.post(`/adobe/brand-visibility/v1/${path}`, body); return r.body ?? r; };',
    `const words = ${JSON.stringify(words)};`,
    `const relevant = ${relevant.toString()};`,
    `const [dash, t] = await Promise.all([post('get-ai-visibility-dashboard', ${JSON.stringify(dashboard)}), post('list-ai-visibility', ${JSON.stringify(topics)})]);`,
    `const topics = (t.rows ?? []).filter((x) => !words.length || relevant(x.name, words)).slice(0, ${TOPICS});`,
    `const gap = topics.filter((x) => x.visibility < ${GAP_BELOW}).sort((a, b) => b.volume - a.volume)[0];`,
    'const prompts = gap ? (await post(\'list-ai-visibility\', { facet: \'prompts\', topicIds: [gap.id], country: gap.country, limit: 6 })).rows ?? [] : [];',
    'return { ...dash, topics, gapTopicId: gap?.id ?? null, prompts };',
  ].join('\n');
}

/** The domain's month, this page's prompts, its topics and the gap among them; null without AI visibility. */
export function abvSummary(body, pageUrl) {
  const h = body?.headline;
  if (!h || h.visibility == null) return null;
  const rows = (body.activeTable?.rows ?? []).filter((r) => samePage(r.url, pageUrl));
  const topic = (t) => ({ name: t.name, visibility: t.visibility, volume: t.volume });
  const gap = (body.topics ?? []).find((t) => body.gapTopicId && t.id === body.gapTopicId);
  // ABV lists a question once per engine, and sometimes the topic's own name as one
  const asked = (g) => [...new Set((body.prompts ?? []).map((p) => p?.prompt).filter((p) => p && p.toLowerCase() !== g.name.toLowerCase()))].slice(0, 3);
  return {
    domain: body.effectiveContext?.domain ?? domainOf(pageUrl),
    month: h.date,
    visibility: h.visibility,
    mentions: h.mentions,
    mentionsChange: h.changes?.mentions?.pct ?? null,
    citedPages: h.citedPages,
    page: { url: pageUrl, prompts: rows.reduce((n, r) => n + (Number(r.promptsCount) || 0), 0), markets: [...new Set(rows.map((r) => r.country).filter(Boolean))] },
    subject: pageSubject(pageUrl),
    topics: (body.topics ?? []).map(topic),
    gap: gap ? { ...topic(gap), prompts: asked(gap) } : null,
  };
}

/** A page AI answers don't cite, and a topic of the page's they rarely name the brand for; the numbers are the summary's. */
export function abvFindings(s) {
  const out = [];
  if (!s.page.prompts) out.push(finding('brand-visibility-not-cited', 'medium', 'AI answers don\'t cite this page', `Adobe Brand Visibility finds no AI answer citing ${s.page.url} in ${s.month}; ${s.citedPages} pages on ${s.domain} are.`));
  if (s.gap) {
    const asked = s.gap.prompts[0] ? ` People ask: "${s.gap.prompts[0]}"` : '';
    out.push(finding('brand-visibility-topic-gap', 'medium', `AI answers rarely name ${s.domain} for "${s.gap.name}"`, `A topic with search volume ${num(s.gap.volume)} where ${s.domain}'s AI visibility is ${s.gap.visibility} / 100.${asked}`));
  }
  return out;
}

/** One JSON-RPC message from a JSON or an event-stream answer. */
function message(text) {
  const data = text.trimStart().startsWith('{') ? text : text.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5)).join('');
  return JSON.parse(data);
}

async function rpc(endpoint, token, fetchFn, body, session) {
  const res = await fetchFn(endpoint, {
    method: 'POST',
    signal: AbortSignal.timeout(TIMEOUT_MS),
    headers: {
      Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...(session ? { 'mcp-session-id': session } : {}),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, ...body }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return { session: res.headers.get('mcp-session-id'), msg: message(await res.text()) };
}

/** The page's summary from ABV, as the author. Throws a sentence when ABV refuses or has no data. */
export async function brandVisibility(pageUrl, {
  endpoint, token, words = [], fetchFn = fetch,
}) {
  const { session } = await rpc(endpoint, token, fetchFn, { method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'sc-onboard-visibility', version: '1' } } });
  const { msg } = await rpc(endpoint, token, fetchFn, { method: 'tools/call', params: { name: 'read-api', arguments: { code: abvCode(pageUrl, words) } } }, session);
  const text = msg.result?.content?.find((c) => c.type === 'text')?.text ?? '';
  if (msg.error || msg.result?.isError) throw new Error(msg.error?.message ?? text.slice(0, 200));
  const summary = abvSummary(JSON.parse(text), pageUrl);
  if (!summary) throw new Error(`ABV has no AI visibility data for ${domainOf(pageUrl)}`);
  return summary;
}
