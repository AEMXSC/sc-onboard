/*
 * Adobe Brand Visibility for one page, through ABV's MCP server, as the signed-in author: their
 * Experience Workspace (IMS) token, no keys. ABV's AI Visibility (cross-web, any domain) gives the
 * domain's score, mentions and cited pages for the latest month, and the cited pages give how many AI
 * prompts cite this page, summed over markets. Isomorphic, no dependencies.
 */

const finding = (id, severity, title, detail) => ({ id, severity, title, detail });
const TIMEOUT_MS = 15000;
const LIMIT = 50;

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

/** read-api's code: the AI Visibility dashboard with its cited pages, searched by this page's URL. */
export function abvCode(pageUrl) {
  const u = new URL(pageUrl);
  const req = {
    domain: domainOf(u), activeFacet: 'cited_pages', limit: LIMIT, ...(u.pathname === '/' ? {} : { searchQuery: `${u.origin}${u.pathname}` }),
  };
  return `const r = await aem.post('/adobe/brand-visibility/v1/get-ai-visibility-dashboard', ${JSON.stringify(req)}); return r.body ?? r;`;
}

/** The domain's month and this page's prompts; null when ABV has no AI visibility for the domain. */
export function abvSummary(body, pageUrl) {
  const h = body?.headline;
  if (!h || h.visibility == null) return null;
  const rows = (body.activeTable?.rows ?? []).filter((r) => samePage(r.url, pageUrl));
  return {
    domain: body.effectiveContext?.domain ?? domainOf(pageUrl),
    month: h.date,
    visibility: h.visibility,
    mentions: h.mentions,
    mentionsChange: h.changes?.mentions?.pct ?? null,
    citedPages: h.citedPages,
    page: { url: pageUrl, prompts: rows.reduce((n, r) => n + (Number(r.promptsCount) || 0), 0), markets: [...new Set(rows.map((r) => r.country).filter(Boolean))] },
  };
}

/** A page AI answers don't cite is a finding; the numbers themselves are the summary's. */
export function abvFindings(s) {
  if (s.page.prompts) return [];
  return [finding('brand-visibility-not-cited', 'medium', 'AI answers don\'t cite this page', `Adobe Brand Visibility finds no AI answer citing ${s.page.url} in ${s.month}; ${s.citedPages} pages on ${s.domain} are.`)];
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
export async function brandVisibility(pageUrl, { endpoint, token, fetchFn = fetch }) {
  const { session } = await rpc(endpoint, token, fetchFn, { method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'sc-onboard-visibility', version: '1' } } });
  const { msg } = await rpc(endpoint, token, fetchFn, { method: 'tools/call', params: { name: 'read-api', arguments: { code: abvCode(pageUrl) } } }, session);
  const text = msg.result?.content?.find((c) => c.type === 'text')?.text ?? '';
  if (msg.error || msg.result?.isError) throw new Error(msg.error?.message ?? text.slice(0, 200));
  const summary = abvSummary(JSON.parse(text), pageUrl);
  if (!summary) throw new Error(`ABV has no AI visibility data for ${domainOf(pageUrl)}`);
  return summary;
}
