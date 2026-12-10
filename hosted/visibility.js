/*
 * POST /api/visibility: a page's SEO and AI visibility, for EW Headless's Visibility tab. The caller is
 * signed in with Experience Workspace (worker.js checks it against the org).
 *   body     { org, site, path, url }   url: the page in the app, on the site's front door or one of its channels
 *   200      { url, findings: [{ id, severity, title, detail, fix? }], score, readability, brand, providers: [{ id, name, on }] }
 *            brand: Adobe Brand Visibility's summary for the page's public URL (core/abv.js), or null
 *   errors   { error } with 400 (the request), 403 (another org, or a host that isn't the site's),
 *            502 (the page didn't answer), 504 (no answer in 10 s)
 * The page is read as served (no JavaScript); its rendered text comes from the site's newest onboarding
 * run when that crawled the route. Nothing is stored.
 */
import {
  findings as pageFindings, providerFindings, providerStatus, readableShare, renderedTextOf, visibilityScore,
} from '../core/visibility.js';
import {
  abvFindings, brandVisibility, pageWords, publicUrl,
} from '../core/abv.js';

const NAME = /^[a-z0-9][a-z0-9-]*$/;
const TIMEOUT_MS = 10000;
const MAX_HTML = 3 * 1024 * 1024;

const fail = (message, status) => Object.assign(new Error(message), { status });

export function visibilityInput(body, env) {
  const { org, site, path, url } = body ?? {};
  if (!NAME.test(org ?? '') || !NAME.test(site ?? '')) throw fail('Send the page\'s org and site', 400);
  if (org !== env.ORG) throw fail(`Pages are checked here for sites in ${env.ORG}`, 403);
  if (typeof path !== 'string' || !path.startsWith('/')) throw fail('Send the page record\'s path', 400);
  let u;
  try { u = new URL(url); } catch { throw fail('Send the page\'s full URL in the app', 400); }
  if (u.protocol !== 'https:') throw fail('The page\'s URL must start with https://', 400);
  return { org, site, path, url: u };
}

/** The hosts of the site's channels (Experience Workspace's site config: channels or previews). */
async function channelHosts(org, site, fetchFn) {
  const res = await fetchFn(`https://admin.da.live/config/${org}/${site}/`);
  if (!res.ok) return [];
  const cfg = await res.json().catch(() => null);
  const rows = [...(cfg?.channels?.data ?? []), ...(cfg?.previews?.data ?? [])];
  return rows.flatMap((r) => {
    try { return [new URL(String(r.url ?? '').replace(/\{[^}]*\}/g, 'x')).hostname]; } catch { return []; }
  });
}

/** The site's front door config for the host, or {} for one of its channels; null when the host isn't the site's. */
async function siteHost(env, { org, site, url }, fetchFn) {
  const frontdoor = await env.KV.get(`frontdoor:${url.hostname}`);
  if (frontdoor) {
    try { return JSON.parse(frontdoor); } catch { return {}; }
  }
  return (await channelHosts(org, site, fetchFn)).includes(url.hostname) ? {} : null;
}

/** The route's text after scripts ran, from the site's newest run that crawled it; '' when none did. */
export async function capturedText(bucket, site, route) {
  const list = await bucket.list({ prefix: 'runs/', delimiter: '/' });
  const runs = (await Promise.all(list.delimitedPrefixes.map(async (p) => {
    const o = await bucket.get(`${p}run.json`);
    const run = o ? await o.json().catch(() => null) : null;
    return run?.site === site ? { prefix: p, startedAt: String(run.startedAt ?? '') } : null;
  }))).filter(Boolean).sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  const same = (r) => (r.replace(/\/+$/, '') || '/') === (route.replace(/\/+$/, '') || '/');
  for (const run of runs) {
    const o = await bucket.get(`${run.prefix}capture.json`);
    const capture = o ? await o.json().catch(() => null) : null;
    const hit = capture?.routes?.find((r) => same(String(r.route ?? '')));
    if (hit) return renderedTextOf(hit);
  }
  return '';
}

async function readHtml(url, fetchFn) {
  let res;
  try {
    res = await fetchFn(url.href, {
      redirect: 'follow',
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; SC-Onboard-Visibility/1.0)', Accept: 'text/html' },
    });
  } catch (e) {
    if (e.name === 'TimeoutError' || e.name === 'AbortError') throw fail(`${url.href} didn't answer in ${TIMEOUT_MS / 1000} s`, 504);
    throw fail(`${url.href} couldn't be read: ${e.message}`, 502);
  }
  if (!res.ok) throw fail(`${url.href} answered HTTP ${res.status}`, 502);
  const html = (await res.text()).slice(0, MAX_HTML);
  // the front door's own noindex keeps its preview copy out of search: not the page's
  const robotsHeader = res.headers.has('X-SC-Frontdoor') ? '' : res.headers.get('X-Robots-Tag') ?? '';
  return { html, robotsHeader };
}

/**
 * Adobe Brand Visibility for the page's public URL, as the author (on when ABV_MCP_URL is set): its
 * summary and findings, or its error as one low finding.
 */
async function brandFindings(env, url, token, fetchFn, words) {
  if (!env.ABV_MCP_URL) return { brand: null, list: [] };
  try {
    const brand = await brandVisibility(url, {
      endpoint: env.ABV_MCP_URL, token, words, fetchFn,
    });
    return { brand, list: abvFindings(brand) };
  } catch (e) {
    return { brand: null, list: [{ id: 'brand-visibility-error', severity: 'low', title: 'Adobe Brand Visibility didn\'t answer', detail: e.message }] };
  }
}

/** `fetchFn` reads the site's config as the caller (their EW token); the page itself is fetched plainly. */
export async function visibility(request, env, { token, fetchFn = fetch }) {
  let body;
  try { body = await request.json(); } catch { throw fail('Send the request as JSON', 400); }
  const input = visibilityInput(body, env);
  const asUser = (u, init = {}) => fetchFn(u, { ...init, headers: { ...init.headers, Authorization: `Bearer ${token}` } });
  const frontdoor = await siteHost(env, input, asUser);
  if (!frontdoor) throw fail(`${input.url.hostname} isn't ${input.site}'s front door or one of its channels`, 403);
  const started = Date.now();
  const [{ html, robotsHeader }, renderedText] = await Promise.all([
    readHtml(input.url, fetchFn),
    capturedText(env.RUNS, `${input.org}/${input.site}`, input.url.pathname).catch(() => ''),
  ]);
  // ABV's topics are kept to the page's: it needs the page's words first
  const abv = await brandFindings(env, publicUrl(input.url, frontdoor), token, fetchFn, pageWords(`${html} ${renderedText}`));
  const own = pageFindings({ html, url: input.url.href, renderedText, robotsHeader });
  const outside = [...abv.list, ...await providerFindings(input.url.href, env, fetchFn)];
  console.log(`visibility ${input.org}/${input.site}${input.path}: ${own.length} findings, ${outside.length} from providers, ${Date.now() - started} ms`);
  return Response.json({
    url: input.url.href,
    findings: [...own, ...outside],
    score: visibilityScore(own),
    readability: readableShare(html, renderedText),
    brand: abv.brand,
    providers: [
      { id: 'brand-visibility', name: 'Adobe Brand Visibility', on: Boolean(env.ABV_MCP_URL) },
      ...providerStatus(env).map(({ id, name, on }) => ({ id, name, on })),
    ],
  }, { headers: { 'Cache-Control': 'no-store' } });
}
