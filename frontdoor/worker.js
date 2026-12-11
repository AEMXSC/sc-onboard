/*
 * SC Onboard front door: ONE Adobe-owned Cloudflare Worker for every onboarded site, the way the
 * Next.js + Edge Delivery Worker serves both on one origin. Per request it:
 *   - picks the site from the hostname (onboard-<customer>.aemxsc.com) and reads its config from KV
 *     (the hosted runner writes it on Apply); DEFAULT_HOST is the fallback (e.g. on workers.dev)
 *   - serves the site's Edge Delivery pages from its aem.live for the configured paths (and their
 *     code and media), and the customer's app, from wherever it runs, for everything else
 *   - on app pages, applies the run's bindings at the edge (HTMLRewriter): each bound element is
 *     wrapped in its record (data-content-path) and marked as a field (data-aue-*), so SC Studio
 *     edits the app in place; serves the record's published value in the HTML (?tier=preview: the
 *     previewed one), so search engines and AI crawlers read Experience Workspace content; adds the
 *     sc:site tag and SC Studio's bridge; re-applies values after the app hydrates
 *   - keeps links on the front door's domain
 *   - fails open: on any error the app's page is served as it came (X-SC-Frontdoor-Error says why,
 *     and the error is posted to the runner at RUNNER_URL); records that miss the time budget
 *     (RECORDS_BUDGET_MS, 300 ms; ?tier=preview: RECORDS_PREVIEW_BUDGET_MS, 3 s), or are past MAX_RECORDS (100) on a page, are left out, so the page
 *     shows the app's own text
 *   - caches the app's HTML for 60 s for anonymous page GETs (no Cookie, no Authorization, not
 *     ?tier=preview, not htmx/PJAX/Inertia/XHR), unless the app's Cache-Control says private,
 *     no-store or no-cache, or it has a Vary other than Accept-Encoding
 *   - keeps the copy out of search (X-Robots-Tag: noindex, nofollow) unless the site's config has
 *     indexable: true (set by a maintainer in KV, per site)
 *   - measures coverage: once marking settles, the browser posts the records and fields it marked
 *     (POST /.sc-frontdoor/coverage), kept per route in KV coverage:<host>:<route> for 7 days
 *   - on a page built from sections (config.pages[route], from page assembly), adds the page record and
 *     the page script (/.sc-frontdoor/page.js), which shows the record's sections in its order and follows
 *     SC Studio's drafts of it (Compose: add, remove, reorder) without a change to the app
 *   - personalizes a page's blocks (core/personalize.js): each section is its variant for the visitor's
 *     audiences (rules on the request; ?audience=<id> for demos) before its values go into the HTML, so
 *     there is no flicker; the page script picks the same way on each draft, for the audience the editor previews
 *   - merges the patterns a page record places (core/patterns.js: { _pattern, ...overrides }) at the edge,
 *     read from EW as one more round of records, so the app and the page script see whole blocks
 *   - resolves a page's data-bound blocks ({ source, query } fields: products from a catalog) before it embeds the
 *     record, and draws one the app has no block for (frontdoor/data.js)
 * Config: { origin, site, routes: { "/": [binding] }, eds: { origin, routes: ["/stories"] }, indexable?, pages? }.
 */
import {
  DATA, DATA_API, DATA_PATH, DATA_SRC, dataRoute, withData,
} from './data.js';
import { withPatterns } from '../core/patterns.js';
import { audiencesOf, pickVariant, visitCookie } from '../core/personalize.js';

const DA_SC = 'https://da-sc.adobeaem.workers.dev';
const RECORDS_MS = 300;
// preview is the author's view in SC Studio: never cached, so its records always come from EW, and
// showing the edited value matters more than a few hundred milliseconds (RECORDS_PREVIEW_BUDGET_MS)
const PREVIEW_MS = 3000;
const RECORDS_AT_ONCE = 6;
const MAX_RECORDS = 100; // per page view: Workers limit subrequests and open connections
const HTML_CACHE_S = 60;
const BRIDGE = 'https://main--sc-studio--aemxsc.aem.live/bridge.js';
const EDS_CODE = /^\/(scripts|styles|blocks|icons|fonts|widgets)\/|^\/media_[0-9a-f]+|^\/(nav|footer)\.plain\.html|^\/fragments\//;
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const valueAt = (data, pointer) => String(pointer).split('/').reduce((n, k) => (n == null ? n : n[k]), data);

/** The site this host serves: its config from KV, else the default host's. */
async function configFor(host, env) {
  return (await env.KV.get(`frontdoor:${host}`, 'json'))
    ?? (env.DEFAULT_HOST ? await env.KV.get(`frontdoor:${env.DEFAULT_HOST}`, 'json') : null);
}

/**
 * Which front door page shows a record: [host, config] pairs in, { host, route } out (the route
 * that binds most of the record's fields), or null. For Experience Workspace's layout view.
 */
export function whereIs(configs, site, path) {
  let best = null;
  for (const [host, c] of configs) {
    if (c?.site !== site) continue;
    for (const [route, bindings] of Object.entries(c.routes ?? {})) {
      const n = bindings.filter((b) => b.path === path).length;
      if (n && (!best || n > best.n)) best = { host, route, n };
    }
  }
  return best && { host: best.host, route: best.route };
}

/** GET /.sc-frontdoor/where?site=<org/site>&path=<record path>: { url, route } on the front door. */
async function where(url, env) {
  const answer = (body, status = 200) => Response.json(body, { status, headers: { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'public, max-age=60' } });
  const site = url.searchParams.get('site');
  const path = url.searchParams.get('path');
  if (!site || !path) return answer({ error: 'Give site and path' }, 400);
  const configs = [];
  let cursor;
  do {
    const page = await env.KV.list({ prefix: 'frontdoor:', cursor });
    for (const k of page.keys) {
      const host = k.name.slice('frontdoor:'.length);
      if (/^[a-z0-9.-]+$/.test(host)) configs.push([host, await env.KV.get(k.name, 'json')]);
    }
    cursor = page.list_complete ? null : page.cursor;
  } while (cursor);
  const hit = whereIs(configs, site, path);
  if (!hit) return answer({ error: 'No front door page shows this record' }, 404);
  // only=1: the record alone on that page (#sc-only), else the page with the record outlined (#sc-record)
  const mode = url.searchParams.get('only') === '1' ? 'only' : 'record';
  return answer({ url: `https://${hit.host}${hit.route}?tier=preview#sc-${mode}=${encodeURIComponent(path)}`, route: hit.route });
}

/** Does this path belong to Edge Delivery? A configured page, or EDS code a configured page asked for. */
export function isEds(path, referer, eds) {
  const routes = eds?.routes ?? [];
  if (!routes.length) return false;
  const under = (p) => routes.some((r) => p === r || p.startsWith(`${r.replace(/\/$/, '')}/`));
  if (under(path)) return true;
  if (!EDS_CODE.test(path)) return false;
  try { return under(new URL(referer).pathname); } catch { return false; }
}

/**
 * Waits for the promises, but no longer than ms: { values, late }. A promise that rejects gives
 * undefined; one still pending when time is up gives undefined and counts as late.
 */
export async function withBudget(promises, ms) {
  const values = new Array(promises.length);
  const settled = new Array(promises.length).fill(false);
  const all = Promise.all(promises.map((p, i) => Promise.resolve(p).then(
    (v) => { values[i] = v; settled[i] = true; },
    () => { settled[i] = true; },
  )));
  let timer;
  await Promise.race([all, new Promise((r) => { timer = setTimeout(r, ms); })]);
  clearTimeout(timer);
  return { values: promises.map((_, i) => (settled[i] ? values[i] : undefined)), late: settled.filter((s) => !s).length };
}

/**
 * The published (or previewed) records a page shows: { data: { path: data }, late, capped }. At
 * most RECORDS_AT_ONCE are fetched at a time, and MAX_RECORDS per page view; missing records, those
 * that miss the budget and those past the cap are left out.
 */
async function records(site, paths, tier, ms, ctx, origin) {
  const kept = paths.slice(0, MAX_RECORDS);
  const capped = paths.length - kept.length;
  // live: the page's records as one bundle, cached as long as each record is (RECORDS_S): a page
  // with many (a split list) is one lookup instead of a fetch per record
  const bundle = tier === 'live' && origin ? await recordsBundle(origin, site, kept) : null;
  const hit = await bundle?.get();
  if (hit) return { data: hit, late: 0, capped };
  const { data, late, fetches } = await fetchRecords(site, kept, tier, ms);
  // late ones finish after the page is sent, so the next view has them all
  if (late || bundle) {
    ctx?.waitUntil?.(Promise.allSettled(fetches).then((done) => {
      if (!bundle) return undefined;
      const all = {};
      kept.forEach((p, i) => { if (done[i].status === 'fulfilled' && done[i].value !== undefined) all[p] = done[i].value; });
      return bundle.put(all);
    }));
  }
  return { data, late, capped };
}

const RECORDS_S = 30;

/** The cache entry for a page's live records: { get, put }, or null when there's no cache. */
async function recordsBundle(origin, site, paths) {
  try {
    const cache = await caches.open('sc-frontdoor-records');
    const digest = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(`${site}\n${paths.join('\n')}`));
    const key = `${origin}/.sc-frontdoor/records/${[...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
    return {
      get: async () => { try { return await (await cache.match(key))?.json() ?? null; } catch { return null; } },
      put: async (data) => { try { await cache.put(key, Response.json(data, { headers: { 'Cache-Control': `max-age=${RECORDS_S}` } })); } catch (e) { console.error(`front door: caching records failed: ${e.message}`); } },
    };
  } catch {
    return null;
  }
}

/** Each record from EW, RECORDS_AT_ONCE at a time, within the budget: { data, late, fetches }. */
async function fetchRecords(site, kept, tier, ms) {
  const [org, name] = site.split('/');
  const one = async (path) => {
    const url = `${DA_SC}/${tier}/${org}/${name}${path.split('/').map(encodeURIComponent).join('/')}`;
    const res = await fetch(url, tier === 'live' ? { cf: { cacheTtl: RECORDS_S, cacheEverything: true } } : {});
    if (!res.ok) {
      // an unread answer keeps its connection open
      await res.body?.cancel();
      return undefined;
    }
    return (await res.json()).data;
  };
  // RECORDS_AT_ONCE lanes: each fetch starts once the one RECORDS_AT_ONCE before it has settled
  const fetches = [];
  kept.forEach((p, i) => { fetches[i] = (i < RECORDS_AT_ONCE ? Promise.resolve() : fetches[i - RECORDS_AT_ONCE].catch(() => {})).then(() => one(p)); });
  const { values, late } = await withBudget(fetches, ms);
  const data = {};
  kept.forEach((p, i) => { if (values[i] !== undefined) data[p] = values[i]; });
  return { data, late, fetches };
}

// Next.js's router requests ask for data, not the page; its pages vary on them (and on nothing else)
const NEXT_ROUTER = ['RSC', 'Next-Router-State-Tree', 'Next-Router-Prefetch', 'Next-Router-Segment-Prefetch', 'Next-Url'];
// a Vary on these is safe to ignore: requests that carry them never use the cache
const VARY_OK = new Set(['accept-encoding', ...NEXT_ROUTER.map((n) => n.toLowerCase())]);

/** May the app's HTML for this request come from (and go to) the cache? Only anonymous page GETs. */
export function cacheable(request) {
  if (request.method !== 'GET') return false;
  const h = request.headers;
  if (h.has('Cookie') || h.has('Authorization') || NEXT_ROUTER.some((n) => h.has(n))) return false;
  // htmx, PJAX, Inertia and fetch() ask for a fragment or data, not the page
  if (['HX-Request', 'X-Requested-With', 'X-PJAX', 'X-Inertia'].some((n) => h.has(n))) return false;
  if (h.has('Accept') && !h.get('Accept').includes('text/html')) return false;
  return new URL(request.url).searchParams.get('tier') !== 'preview';
}

/** May the cache keep the app's answer? Not when the app says not to, or when it varies on more than its encoding (and Next.js's router). */
const storable = (upstream) => !/\b(private|no-store|no-cache)\b/i.test(upstream.headers.get('Cache-Control') ?? '')
  && (upstream.headers.get('Vary') ?? '').split(',').every((v) => !v.trim() || VARY_OK.has(v.trim().toLowerCase()));

/** X-Robots-Tag for a site: a demo copy stays out of search unless a maintainer marked it indexable. */
export const robotsHeader = (config) => (config?.indexable === true ? null : 'noindex, nofollow');

/**
 * In the browser, after the app hydrates (React re-renders and drops what the edge added): marks
 * each bound element again for SC Studio (data-content-path on its parent, data-aue-* on it) and
 * puts the record's value back. An element is only touched when its text is what the crawl saw
 * (or already the record's value), so a moved layout never gets the wrong content. A hidden node
 * is added after marking so SC Studio's bridge rescans the page.
 */
const plainText = (v) => String(v).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
/** Is a record's value still what the crawl saw (its sample: the start of the text, plain)? */
export const unedited = (value, sample) => {
  const s = plainText(sample ?? '');
  return s.length > 0 && plainText(value).startsWith(s);
};

/**
 * List entries that only moved (an author reordered the list): their value is another entry's text
 * as the crawl saw it. The edge leaves those as they are; the browser moves the whole entries.
 */
export function reorderedEntries(bindings, valueOf) {
  const groups = new Map();
  for (const b of bindings) {
    const m = /^([^/]+)\/(\d+)\/(.+)$/.exec(b.field ?? '');
    if (!m) continue;
    const k = `${b.path}|${m[1]}|${m[3]}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(b);
  }
  const out = new Set();
  for (const bs of groups.values()) {
    for (const b of bs) {
      const v = valueOf(b);
      if (v == null || typeof v === 'object' || unedited(v, b.sample)) continue;
      if (bs.some((o) => o !== b && unedited(v, o.sample))) out.add(b);
    }
  }
  return out;
}

const MARK_PATH = '/.sc-frontdoor/mark.js';
const COVERAGE_PATH = '/.sc-frontdoor/coverage';
// used by aemxsc/sc-onboard-sites blocks/da-form (Experience Workspace's layout view of a record):
// keep /where's { url }, the #sc-only / #sc-record addresses and the { scRecordHeight } message as
// they are, or change that block with them (tests: test/frontdoor-production.test.js)
const WHERE_PATH = '/.sc-frontdoor/where';
const COVERAGE_MAX = 20 * 1024;
const COVERAGE_TTL = 7 * 24 * 60 * 60;
const COVERAGE_EVERY_MS = 60_000;

/**
 * One page's coverage: of the records and SC Studio fields its marks expect, how many the browser
 * marked. A field is expected when MARK marks it (a top-level field with an aue type). foundPaths:
 * the data-content-path values on the page; foundFields: [record path, field] of each data-aue-prop.
 * missing: the first 50 fields not found, as "<record path>/<field>".
 */
export function coverageOf(marks, foundPaths, foundFields) {
  const paths = new Set(foundPaths);
  const fields = new Set(foundFields.map(([p, f]) => `${p}/${f}`));
  const records = [...new Set(marks.map((m) => m.path))];
  const want = [...new Set(marks.filter((m) => m.aue && !String(m.field).includes('/')).map((m) => `${m.path}/${m.field}`))];
  const missing = want.filter((k) => !fields.has(k));
  return {
    records: { found: records.filter((p) => paths.has(p)).length, expected: records.length },
    fields: { found: want.length - missing.length, expected: want.length },
    missing: missing.slice(0, 50),
  };
}

export const coverageKey = (host, route) => `coverage:${host}:${route}`;

/** Keeps a route's latest coverage for 7 days (only its counts, the first 50 missing fields and when). */
export async function saveCoverage(kv, host, route, c) {
  const n = (x) => Math.max(0, Math.floor(Number(x) || 0));
  const count = (x) => ({ found: n(x?.found), expected: n(x?.expected) });
  const value = {
    records: count(c?.records),
    fields: count(c?.fields),
    missing: (Array.isArray(c?.missing) ? c.missing : []).slice(0, 50).map((m) => String(m).slice(0, 300)),
    at: new Date().toISOString(),
  };
  await kv.put(coverageKey(host, route), JSON.stringify(value), { expirationTtl: COVERAGE_TTL });
  return value;
}

/**
 * The browser's coverage beacon (POST from MARK: n, the number of marks it was served, and p and f,
 * the indexes of the marks whose record and whose field it marked; marks are the route's bindings, in
 * order, so the beacon stays small however big the page): counted against this host's route's
 * bindings (coverageOf), so it can't claim more than they expect; only for routes with bindings, at
 * most one write per route per COVERAGE_EVERY_MS (KV takes about one write a second per key).
 */
async function receiveCoverage(request, env, url) {
  const answer = (status) => new Response(null, { status, headers: { 'Cache-Control': 'no-store' } });
  if (request.method !== 'POST') return answer(405);
  // sendBeacon always sends a Content-Length; without one, a chunked body would be read whole
  const length = request.headers.get('Content-Length');
  if (length == null) return answer(411);
  if (Number(length) > COVERAGE_MAX) return answer(413);
  const bytes = await request.arrayBuffer();
  if (bytes.byteLength > COVERAGE_MAX) return answer(413);
  let body;
  try { body = JSON.parse(new TextDecoder().decode(bytes)); } catch { return answer(400); }
  const route = String(body?.path ?? '').replace(/\/+$/, '') || '/';
  const config = await configFor(url.host, env);
  const bindings = config?.routes?.[route];
  if (!bindings?.length) return answer(403);
  // a page served with other bindings (or a beacon of its own making): its indexes mean nothing here
  if (body.n !== bindings.length) return answer(409);
  const last = await env.KV.get(coverageKey(url.host, route), 'json');
  if (last && Date.now() - Date.parse(last.at) < COVERAGE_EVERY_MS) return answer(204);
  const at = (x) => (Array.isArray(x) ? x : []).filter((i) => Number.isInteger(i) && i >= 0 && i < bindings.length).map((i) => bindings[i]);
  await saveCoverage(env.KV, url.host, route, coverageOf(bindings, at(body.p).map((b) => b.path), at(body.f).map((b) => [b.path, b.field])));
  return answer(204);
}

// String.raw: the script's regular expressions keep their backslashes
const MARK = String.raw`(()=>{const d=document.getElementById('sc-frontdoor');const all=JSON.parse(d.textContent);const v=all;const site=d.dataset.site;
const pos=new Map();for(const b of all){const m=b.key&&/^sections\/(\d+)\//.exec(b.field||'');if(m)pos.set(b.key,+m[1]);}
const fieldOf=(b)=>(b.key?(pos.has(b.key)?'sections/'+pos.get(b.key)+'/'+b.sub:null):b.field);
const owned=(b)=>{try{return !!b.pg&&!!document.querySelector('[data-sc-key="'+CSS.escape(b.key)+'"]:not([data-sc-loose])');}catch(e){return false;}};
const keepSite=()=>{if(site&&!document.querySelector('meta[name="sc:site"]')){const m=document.createElement('meta');m.name='sc:site';m.content=site;document.head.append(m);return true;}return false;};
const n=(t)=>String(t||'').replace(/\s+/g,' ').trim().toLowerCase();
// a crawl selector, or one whose React-generated id (useId: new on each render) is matched by its stable ends
const qd=(s)=>{let e=null;try{e=document.querySelector(s);}catch(x){}if(e)return e;const t=String(s||'').replace(/#([\w-]*?)_R_\w*?_(-[\w-]+)/g,'[id^="$1"][id$="$2"]');
if(t===s)return null;try{return document.querySelector(t);}catch(x){return null;}};
const done=new WeakSet();const want=new Map(v.filter((b)=>b.text).map((b)=>[n(b.text),b]));
const found=()=>{const out=[];if(!want.size)return out;for(const el of document.body.querySelectorAll('h1,h2,h3,h4,h5,h6,p,li,a,span,div,button,blockquote,figcaption,td')){
if(el.childElementCount>8)continue;const t=n(el.textContent);const b=want.get(t);if(!b||[...el.children].some((c)=>n(c.textContent)===t))continue;out.push([el,b]);}return out;};
const shows=(el,b)=>{const t=n(el.textContent),s=n(b.sample).slice(0,30),val=b.value==null?null:String(b.value);
return b.aue==='media'||(s&&t.startsWith(s))||(val!=null&&t===n(val.replace(/<[^>]+>/g,' ')));};
const byText=(lost)=>{const out=[];const need=lost.filter((b)=>b.aue!=='media'&&n(b.sample).length>=12);if(!need.length)return out;
const pool=[...document.body.querySelectorAll('h1,h2,h3,h4,h5,h6,p,li,a,span,button,blockquote,figcaption,td,dd,dt,label')].filter((e)=>e.childElementCount<=3).map((e)=>[e,n(e.textContent)]);
const used=new Set();for(const b of need){const s=n(b.sample).slice(0,30);
const hit=pool.find(([e,t])=>!used.has(e)&&t.startsWith(s)&&![...e.children].some((c)=>n(c.textContent).startsWith(s)));if(hit){used.add(hit[0]);out.push([hit[0],b]);}}return out;};
const LIST=/^([^/]+)\/(\d+)\/(.+)$/;const lists=new Map();
for(const b of v){const m=LIST.exec(b.field||'');if(!m||!b.dom||b.key)continue;const k=b.path+'|'+m[1];if(!lists.has(k))lists.set(k,[]);lists.get(k).push({b,i:+m[2],sub:m[3]});}
const plans=[];
for(const [k,bs] of lists){const idx=[...new Set(bs.map((x)=>x.i))].sort((a,c)=>a-c);if(idx.length<2)continue;
const subs=new Map();for(const x of bs)if(x.b.aue&&x.b.aue!=='media'&&n(x.b.sample))subs.set(x.sub,(subs.get(x.sub)||0)+1);
const sub=[...subs].sort((a,c)=>c[1]-a[1])[0]?.[0];if(!sub)continue;
const by=new Map(bs.filter((x)=>x.sub===sub).map((x)=>[x.i,x.b]));if(idx.some((i)=>!by.has(i)))continue;
const perm=idx.map((i)=>{const val=by.get(i).value;if(val==null)return i;const t=n(String(val).replace(/<[^>]+>/g,' '));
return idx.find((j)=>{const s=n(by.get(j).sample).slice(0,30);return s&&t.startsWith(s);});});
if(perm.some((j)=>j==null)||new Set(perm).size!==perm.length||perm.every((j,x)=>j===idx[x]))continue;
plans.push({k,idx,perm,by,bs});}
const skip=new Set(plans.flatMap((p)=>p.bs.map((x)=>x.b)));
const leafOf=(b)=>{const s=n(b.sample).slice(0,30);const el=qd(b.dom);if(el&&n(el.textContent).startsWith(s))return el;
return [...document.body.querySelectorAll('h1,h2,h3,h4,h5,h6,p,li,a,span,button,div,td,dd,dt,label,blockquote,figcaption')].find((e)=>n(e.textContent).startsWith(s)&&![...e.children].some((c)=>n(c.textContent).startsWith(s)))||null;};
const reorder=()=>{let moved=false;for(const p of plans){const leaves=p.idx.map((i)=>leafOf(p.by.get(i)));if(leaves.some((l)=>!l))continue;
let lca=leaves[0].parentElement;while(lca&&!leaves.every((l)=>lca.contains(l)))lca=lca.parentElement;if(!lca)continue;
const roots=leaves.map((l)=>{let e=l;while(e.parentElement!==lca)e=e.parentElement;return e;});if(new Set(roots).size!==roots.length)continue;
for(const x of p.bs){const l=leaves[p.idx.indexOf(x.i)];const r=l&&l.parentElement;if(r&&!r.getAttribute('data-content-path'))r.setAttribute('data-content-path',x.b.path);}
const want=p.perm.map((j)=>roots[p.idx.indexOf(j)]);const now=[...roots].sort((a,c)=>a.compareDocumentPosition(c)&4?-1:1);
if(want.every((r,x)=>r===now[x]))continue;const ph=now.map((r)=>{const c=document.createComment('sc');r.before(c);return c;});ph.forEach((c,x)=>c.replaceWith(want[x]));moved=true;}
return moved;};
const mark=()=>{let changed=keepSite();if(reorder())changed=true;const pairs=[],lost=[];
for(const b of v.filter((x)=>x.dom&&!skip.has(x)&&!owned(x))){const el=qd(b.dom);if(el&&shows(el,b))pairs.push([el,b]);else lost.push(b);}
pairs.push(...byText(lost),...found());
for(const [el,b] of pairs){if(!el)continue;
const t=n(el.textContent),val=b.value==null?null:String(b.value);
const root=el.parentElement;if(!root)continue;const has=root.getAttribute('data-content-path');if(has&&has!==b.path)continue;
if(!has){root.setAttribute('data-content-path',b.path);changed=true;}
const fld=fieldOf(b),top=b.key?fld!=null&&String(b.sub).indexOf('/')<0:b.top;
if(b.key&&el.getAttribute('data-sc-sec')!==b.key){el.setAttribute('data-sc-sec',b.key);el.setAttribute('data-sc-sub',b.sub);if(b.aue)el.setAttribute('data-sc-aue',b.aue);}
if(b.aue&&top&&el.getAttribute('data-aue-prop')!==fld){el.setAttribute('data-aue-prop',fld);el.setAttribute('data-aue-type',b.aue);el.setAttribute('data-aue-label',b.label||fld);changed=true;}
else if(b.key&&fld==null&&String(el.getAttribute('data-aue-prop')||'').indexOf('sections/')===0){el.removeAttribute('data-aue-prop');el.removeAttribute('data-aue-type');el.removeAttribute('data-aue-label');changed=true;}
if(val!=null&&b.aue&&!done.has(el)){done.add(el);if(b.aue==='media'){if(el.getAttribute('src')!==val){el.setAttribute('src',val);el.removeAttribute('srcset');}}
else if(t!==n(val.replace(/<[^>]+>/g,' '))){if(b.aue==='richtext'||/<[a-z][^>]*>/i.test(val))el.innerHTML=val;else el.textContent=val;}}}
if(changed){const p=document.createElement('sc-mark');p.hidden=true;document.body.append(p);setTimeout(()=>p.remove(),50);}};
const route=d.dataset.route;
const sendCoverage=()=>{try{if(!route||!navigator.sendBeacon||(location.pathname.replace(/\/+$/,'')||'/')!==route)return;const rec=(e)=>{const r=e.parentElement&&e.parentElement.closest('[data-content-path]');return r?r.getAttribute('data-content-path'):null;};
const paths=new Set([...document.querySelectorAll('[data-content-path]')].map((e)=>e.getAttribute('data-content-path'))),fields=new Set([...document.querySelectorAll('[data-aue-prop]')].map((e)=>rec(e)+'|'+e.getAttribute('data-aue-prop')));
const p=[],f=[],seen=new Set();all.forEach((b,i)=>{if(paths.has(b.path)&&!seen.has(b.path)){seen.add(b.path);p.push(i);}if(fields.has(b.path+'|'+b.field))f.push(i);});
navigator.sendBeacon('${COVERAGE_PATH}',JSON.stringify({path:route,n:all.length,p,f}));}catch(e){}};
mark();addEventListener('load',mark);const o=new MutationObserver(()=>{clearTimeout(o.t);o.t=setTimeout(mark,150);});
const showRecord=()=>{try{const m=/^#sc-(record|only)=(.+)$/.exec(location.hash||'');if(!m)return;const el=document.querySelector('[data-content-path="'+CSS.escape(decodeURIComponent(m[2]))+'"]');if(!el)return;
if(m[1]==='only'){let a=el;while(a.parentElement){for(const s of [...a.parentElement.children])if(s!==a)s.style.display='none';if(a.parentElement===document.body)break;a=a.parentElement;}
parent.postMessage({scRecordHeight:document.documentElement.scrollHeight},'*');return;}
el.style.outline='3px solid #3b63fb';el.style.outlineOffset='4px';el.style.scrollMarginTop='120px';el.scrollIntoView({block:'start'});}catch(e){}};
setTimeout(showRecord,1200);setTimeout(showRecord,4000);
const liveValues=(e)=>{try{const r=e.data&&e.data.scRecordValues;if(!r||!site)return;const [org,name]=site.split('/');
if(!new RegExp('^https://[a-z0-9-]+--'+name+'--'+org+'\\.(aem\\.(page|live)|ue\\.da\\.live)$').test(e.origin||''))return;
for(const el of document.querySelectorAll('[data-aue-prop]')){const f=el.getAttribute('data-aue-prop');const p=el.parentElement&&el.parentElement.getAttribute('data-content-path');
if(p===r.path&&el.tagName!=='IMG'&&typeof r.values[f]==='string')el.textContent=r.values[f];}
parent.postMessage({scRecordHeight:document.documentElement.scrollHeight},'*');}catch(x){}};
// SC Studio's live drafts (its README, "Live drafts"): only from Studio, its parent window, for this site
const studioDraft=(e)=>{try{const x=e.data;if(!x||x.type!=='structured-content'||e.source!==parent||!site||!x.data||typeof x.data!=='object'||typeof x.path!=='string')return;
if(!/^https:\/\/[a-z0-9-]+--(sc-studio|ew-headless)--aemxsc\.(preview\.da\.live|aem\.(page|live))$/.test(e.origin||'')||x.org+'/'+x.site!==site)return;
for(const el of document.querySelectorAll('[data-aue-prop]')){const f=el.getAttribute('data-aue-prop');const p=el.parentElement&&el.parentElement.getAttribute('data-content-path');
if(p!==x.path||f.indexOf('/')>=0||el.tagName==='IMG'||typeof x.data[f]!=='string')continue;const t=x.data[f].replace(/<[^>]+>/g,' ').replace(/\s+/g,' ').trim();if(n(el.textContent)!==n(t))el.textContent=t;}
dispatchEvent(new CustomEvent('sc:draft',{detail:{path:x.path,data:x.data,audience:x.audience}}));}catch(err){}};
addEventListener('message',(e)=>{liveValues(e);studioDraft(e);});
try{if(parent!==window)parent.postMessage({type:'structured-content-ready'},'*');}catch(e){}
addEventListener('sc:draft',(e)=>{try{const x=e&&e.detail;if(!x||!x.data||!Array.isArray(x.data.sections)||!all.some((b)=>b.key&&b.path===x.path))return;
pos.clear();x.data.sections.forEach((s,i)=>{if(s&&typeof s._key==='string')pos.set(s._key,i);});mark();}catch(err){}});
o.observe(document.documentElement,{subtree:true,childList:true});setTimeout(()=>{o.disconnect();sendCoverage();},15000);})();`;
// the script's address carries a hash of its text, so a new version reaches browsers at once (no 5-minute cache)
const MARK_SRC = `${MARK_PATH}?v=${[...MARK].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7).toString(36)}`;

/**
 * A page built from sections (core/pages.js): what to do to the page's section roots so they show a list
 * of entries ({ k: key, t: model }), given the keys the page has, in document order. As text, for the page
 * script (exported for tests): hide what the list dropped, add what the page doesn't have (after the entry
 * before it, else before the one after it), and whether what stays is out of order.
 */
export const PAGE_PLAN = String.raw`(dom,list)=>{const has=new Set(dom),want=new Set(list.map((e)=>e.k)),add=[];
list.forEach((e,i)=>{if(!has.has(e.k))add.push({k:e.k,t:e.t,after:i?list[i-1].k:null,before:i<list.length-1?list[i+1].k:null});});
const now=dom.filter((k)=>want.has(k)),then=list.map((e)=>e.k).filter((k)=>has.has(k));
return {hide:dom.filter((k)=>!want.has(k)),add,order:list.map((e)=>e.k),moved:now.some((k,i)=>k!==then[i])};}`;
// the page script picks a block's variant as the edge does: the same function, as text
const PICK = pickVariant.toString();

/**
 * In the browser, on a page with a page record (config.pages[route]): makes its section roots show the
 * record's sections, on load (the published or previewed record, embedded by the edge) and on each SC
 * Studio draft of it (the window's sc:draft event): hides a removed section, copies this page's instance of
 * a model for a new one (fields as text, images as src), puts them in the list's order (each into another's
 * slot), and marks each section for SC Studio at its current index (data-content-path on the root,
 * data-aue-prop sections/<i>/<field>), by its own selectors (a copy: its model's template's). A section whose
 * crawl selectors don't match the live page is found from the fields MARK found by text (data-sc-sec, its
 * key): their common ancestor, up to 3 levels while no other record's field is inside (data-sc-loose); its
 * fields go by MARK's labels (data-sc-sub, data-sc-aue). Runs again at 1.5, 4 and 8 s (a React re-render
 * drops the marks). Never throws; no named functions.
 */
const PAGE = String.raw`(()=>{try{const d=document.getElementById('sc-page');if(!d)return;const cfg=JSON.parse(d.textContent);const path=cfg.path;
const keys=cfg.keys||{},types=cfg.types||{},tpl=cfg.templates||{},own=cfg.own||{};const plan=${PAGE_PLAN};
// personalize: each block as the audience sees it (the edge's, or the one the editor previews)
const pick=${PICK};let aud=cfg.audience==null?null:cfg.audience;
const at=(o,p)=>String(p).split('/').reduce((n,k)=>(n==null?n:n[k]),o);
const plain=(v)=>String(v==null?'':v).replace(/<\/?(p|div|br|li|ul|ol|h[1-6]|tr|td|blockquote)\b[^>]*>/gi,' ').replace(/<[^>]+>/g,'')
.replace(/&nbsp;/g,' ').replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&quot;/g,'"').replace(/&#39;/g,"'").replace(/&amp;/g,'&').replace(/\s+/g,' ').trim();
const same=(a,b)=>plain(a).replace(/\s/g,'')===plain(b).replace(/\s/g,'');
const q=(s)=>{try{return s?document.querySelector(s):null;}catch(e){return null;}};
const tagged=(k)=>q('[data-sc-key="'+CSS.escape(k)+'"]');
const sub=(root,rel)=>{if(!rel)return root;try{return root.querySelector(':scope > '+rel);}catch(e){return null;}};
const cmp=(a,b)=>(a.compareDocumentPosition(b)&4?-1:1);
const unmark=(root)=>{for(const el of [root,...root.querySelectorAll('[data-aue-prop]')]){const f=el.getAttribute('data-aue-prop');
if(f&&f.indexOf('sections/')===0){el.removeAttribute('data-aue-prop');el.removeAttribute('data-aue-type');el.removeAttribute('data-aue-label');}}};
const other=(e,k,strict=true)=>[...e.querySelectorAll('[data-sc-sec]')].some((x)=>x.getAttribute('data-sc-sec')!==k)||[...e.querySelectorAll('[data-sc-key]')].some((x)=>x.getAttribute('data-sc-key')!==k)
||(strict&&[...e.querySelectorAll('[data-content-path]')].some((x)=>x.getAttribute('data-content-path')!==path));
const big=(e)=>!e||e===document.body||e.parentElement===document.body||e.tagName==='MAIN'||['main','header','footer','nav'].some((t)=>e.querySelector(t));
const loose=(k)=>{const fs=[...document.querySelectorAll('[data-sc-sec="'+CSS.escape(k)+'"]')].filter((e)=>!e.closest('[data-sc-clone]'));if(!fs.length)return null;
// the fields' own container may hold another record's binding (a CTA record in a hero); climbing over one, never
const ok=(e)=>!big(e)&&!e.getAttribute('data-sc-key')&&!other(e,k,false)&&fs.every((f)=>e.contains(f));
// as deep as the crawl saw it: each field's path inside its section (own), when they all agree
const rel=(own[k]&&own[k].fields)||{};let deep=null,agree=true;
for(const f of fs){const r=rel[f.getAttribute('data-sc-sub')];if(typeof r!=='string')continue;let e=f;for(let s=r?r.split(' > ').length:0;s>0&&e;s-=1)e=e.parentElement;if(!e||(deep&&deep!==e)){agree=false;break;}deep=e;}
if(agree&&deep&&ok(deep))return deep;
let a=fs[0];while(a&&!fs.every((f)=>a.contains(f)))a=a.parentElement;if(!a||!ok(a))return null;
// up through wrappers whose other children are decoration (no text): never over content of its own
for(let up=0;up<3;up+=1){const pa=a.parentElement;if(big(pa)||pa.getAttribute('data-sc-key')||other(pa,k)||[...pa.children].some((c)=>c!==a&&String(c.textContent||'').trim()!==''))break;a=pa;}return a;};
const fill=(fe,f,ty,x,i,clone)=>{const v=at(x.e,f);const has=typeof v==='string'||typeof v==='number';
if(fe.tagName==='IMG'){if(ty==='media'){if(has&&fe.getAttribute('src')!==String(v)){fe.setAttribute('src',String(v));fe.removeAttribute('srcset');}}
else{if((has||clone)&&fe.getAttribute('alt')!==(has?String(v):''))fe.setAttribute('alt',has?String(v):'');return;}}
else if(has||clone){const s=has?plain(v):'';if(!same(fe.textContent,s))fe.textContent=s;}
fe.setAttribute('data-aue-prop','sections/'+i+'/'+f);fe.setAttribute('data-aue-type',ty);fe.setAttribute('data-aue-label',f.split('/').pop());};
const find=()=>{const els=new Map();for(const k of Object.keys(types)){let el=tagged(k);if(!el&&keys[k]){el=q(keys[k]);if(el&&el.getAttribute('data-sc-key'))el=null;if(el)el.setAttribute('data-sc-key',k);}if(el)els.set(k,el);}
for(const k of Object.keys(types)){if(els.has(k))continue;const el=loose(k);if(el){el.setAttribute('data-sc-key',k);el.setAttribute('data-sc-loose','');els.set(k,el);}}
for(const el of document.querySelectorAll('[data-sc-clone]'))els.set(el.getAttribute('data-sc-key'),el);return els;};
const apply=(raw)=>{if(!Array.isArray(raw))return;const sections=raw.map((e)=>pick(e,aud)),seen=new Set();
const list=sections.map((e,i)=>{let k=e&&typeof e._key==='string'&&e._key?e._key:'sc-new-'+i;if(seen.has(k))k=k+'~'+i;seen.add(k);
return {k,t:(e&&e._type)||types[k]||null,e:e&&typeof e==='object'?e:{}};});order=list.map((x)=>x.k);
const els=find();
for(const x of list){const el=els.get(x.k);if(el&&el.hasAttribute('data-sc-clone')&&el.getAttribute('data-sc-type')!==String(x.t)){el.remove();els.delete(x.k);}}
const p=plan([...els.keys()].sort((a,b)=>cmp(els.get(a),els.get(b))),list);
for(const k of p.hide){const el=els.get(k);els.delete(k);if(el.hasAttribute('data-sc-clone')){el.remove();continue;}
if(!el.hasAttribute('data-sc-hidden')){el.setAttribute('data-sc-hidden','');el.style.display='none';}el.removeAttribute('data-content-path');unmark(el);}
for(const x of list){const el=els.get(x.k);if(!el)continue;
// Hide in the page builder: out of sight, but in its place and at its index
if(x.e._hidden===true){if(!el.hasAttribute('data-sc-hidden')){el.setAttribute('data-sc-hidden','');el.style.display='none';}}
else if(el.hasAttribute('data-sc-hidden')){el.removeAttribute('data-sc-hidden');el.style.display='';}}
for(const a of p.add){if(types[a.k])continue;const t=tpl[a.t];let src=t&&(tagged(t.key)||q(t.root));
if(!src)for(const [k,e] of els)if(types[k]===a.t&&!e.hasAttribute('data-sc-clone')){src=e;break;}
if(!src){src=window.scBlocks&&window.scBlocks.make(a.t,(list.find((y)=>y.k===a.k)||{}).e);if(!src){console.debug('sc page: no '+a.t+' section on this page to copy');continue;}}
const c=src.cloneNode(true);for(const e of [c,...c.querySelectorAll('[data-sc-sec]')])e.removeAttribute('data-sc-sec');c.removeAttribute('data-sc-loose');
// a copy of a section found by text is filled by MARK's labels; any other by its template (labels dropped)
if(src.hasAttribute('data-sc-loose'))c.setAttribute('data-sc-loose-copy','');else for(const e of [c,...c.querySelectorAll('[data-sc-sub]')]){e.removeAttribute('data-sc-sub');e.removeAttribute('data-sc-aue');}
c.removeAttribute('data-sc-hidden');c.style.display='';c.setAttribute('data-sc-key',a.k);c.setAttribute('data-sc-clone','');c.setAttribute('data-sc-type',String(a.t));
const prev=a.after&&els.get(a.after),next=a.before&&els.get(a.before);if(prev)prev.after(c);else if(next)next.before(c);else if(src.parentElement)src.after(c);else (q('main')||document.body).append(c);els.set(a.k,c);}
const rs=list.map((x)=>els.get(x.k)).filter(Boolean);const now=[...rs].sort(cmp);
if(rs.some((r,i)=>r!==now[i])){if(!rs.some((r)=>rs.some((o)=>o!==r&&o.contains(r)))){slide(rs,()=>{const ph=now.map((r)=>{const c=document.createComment('sc');r.before(c);return c;});ph.forEach((c,i)=>c.replaceWith(rs[i]));});}
else console.debug('sc page: one section is inside another; their order is left as it is');}
list.forEach((x,i)=>{const el=els.get(x.k);if(!el)return;const clone=el.hasAttribute('data-sc-clone');
el.setAttribute('data-content-path',path);unmark(el);
if(el.hasAttribute('data-sc-data')&&window.scBlocks){window.scBlocks.fill(el,x.e,i);return;}
// found by text (MARK labelled its fields), or a copy of such a section: its fields by those labels
if(el.hasAttribute('data-sc-loose')||el.hasAttribute('data-sc-loose-copy')){for(const fe of [el,...el.querySelectorAll('[data-sc-sub]')]){const f=fe.getAttribute('data-sc-sub'),ty=fe.getAttribute('data-sc-aue');if(f&&ty)fill(fe,f,ty,x,i,clone);}return;}
const t=(!clone&&own[x.k])||tpl[x.t];if(!t)return;
for(const f of Object.keys(t.fields||{})){const fe=sub(el,t.fields[f]),ty=t.aue&&t.aue[f];if(fe&&ty)fill(fe,f,ty,x,i,clone);}});
if(cur)show(cur);busy=false;empty();offer();
const m=document.createElement('sc-mark');m.hidden=true;document.body.append(m);setTimeout(()=>m.remove(),50);};
// the block toolbar, for an editor (SC Studio or EW Headless) that framed this page and spoke to it
let order=[],editor=null,cur=null,ui=null,busy=false,notes=[],mode='edit';
const EDITOR=/^https:\/\/[a-z0-9-]+--(sc-studio|ew-headless)--aemxsc\.(preview\.da\.live|aem\.(page|live))$/;
// an action waits for the editor's next draft (or 2 s): a second press would act on a stale index
const post=(m)=>{try{if(!editor||busy)return;if(m.type==='structured-content-action'){busy=true;setTimeout(()=>{busy=false;},2000);}parent.postMessage(Object.assign({path,pointer:'/data/sections'},m),editor);}catch(e){}};
const css=(el,o)=>{for(const k of Object.keys(o))el.style[k]=o[k];return el;};
const nameOf=(t)=>{const s=String(t||'Block').replace(/[-_]+/g,' ');return s.charAt(0).toUpperCase()+s.slice(1);};
const btn=(text,aria,fn,disabled)=>{const b=document.createElement('button');b.type='button';b.textContent=text;b.title=aria;b.setAttribute('aria-label',aria);b.disabled=!!disabled;
css(b,{all:'unset',cursor:disabled?'default':'pointer',opacity:disabled?'0.45':'1',padding:'0 6px',borderRadius:'4px',font:'600 12px/22px system-ui,sans-serif',color:'#fff'});
// pointerdown: SC Studio's bridge stops every click in edit mode
b.addEventListener('pointerdown',(e)=>{try{e.preventDefault();e.stopPropagation();if(!b.disabled)fn();}catch(x){}});return b;};
const slide=(rs,move)=>{let tops=null;try{if(editor)tops=rs.map((r)=>r.getBoundingClientRect().top);}catch(e){}move();if(!tops)return;
try{rs.forEach((r,i)=>{const dy=tops[i]-r.getBoundingClientRect().top;if(!dy)return;const was=r.style.transform||'',wasT=r.style.transition||'';css(r,{transition:'none',transform:('translateY('+dy+'px) '+was).trim()});
requestAnimationFrame(()=>requestAnimationFrame(()=>{css(r,{transition:'transform .25s ease',transform:was});setTimeout(()=>{r.style.transition=wasT;},300);}));});}catch(e){}};
const hide=()=>{cur=null;if(ui)ui.style.display='none';};
// a page with no blocks, in EW Headless: a place to add the first one
let blank=null;
const empty=()=>{try{if(order.length||mode==='preview'||!/--ew-headless--/.test(editor||'')){if(blank){blank.remove();blank=null;}return;}if(blank)return;
blank=css(btn('+ Add a block','Add a block',()=>post({type:'structured-content-action',action:'insert',to:0})),{position:'fixed',left:'50%',top:'40%',transform:'translateX(-50%)',zIndex:'2147483646',background:'#3b63fb',padding:'10px 18px',borderRadius:'8px',boxShadow:'0 2px 12px rgb(0 0 0 / 25%)'});
blank.setAttribute('data-sc-ui','');document.body.append(blank);}catch(e){}};
// which blocks this page can show (one of it is here to copy): the editor offers only those to its AI
let offered='';
const offer=()=>{try{if(!editor)return;const ok=new Set();for(const [k,el] of find())if(types[k]&&!el.hasAttribute('data-sc-clone'))ok.add(types[k]);
for(const t of Object.keys(tpl))if(tpl[t]&&(tagged(tpl[t].key)||q(tpl[t].root)))ok.add(t);for(const t of (window.scBlocks&&window.scBlocks.types)||[])ok.add(t);const list=[...ok].sort();if(list.join()===offered)return;offered=list.join();
parent.postMessage({type:'structured-content-blocks',path,pointer:'/data/sections',types:list},editor);}catch(e){}};
const place=()=>{try{const r=cur.getBoundingClientRect();css(ui,{top:r.top+'px',left:r.left+'px',width:r.width+'px',height:r.height+'px',display:''});
// the bar sits above the block, or inside its top edge when that's above the viewport
const bar=ui.children[0];if(bar)bar.style.top=r.top<28?(Math.min(r.height-28,-r.top)+2)+'px':'-28px';}catch(e){hide();}};
const show=(root)=>{try{const k=root&&!root.hasAttribute('data-sc-hidden')&&root.getAttribute('data-sc-key');const i=k?order.indexOf(k):-1;if(i<0){hide();return;}
cur=root;if(!ui){ui=css(document.createElement('div'),{position:'fixed',zIndex:'2147483646',pointerEvents:'none',border:'2px solid #3b63fb',borderRadius:'4px',boxSizing:'border-box'});ui.setAttribute('data-sc-ui','');document.body.append(ui);}
const full=/--ew-headless--/.test(editor),n=order.length,name=nameOf(root.getAttribute('data-sc-type')||types[k]||(last[i]&&last[i]._type));
const bar=css(document.createElement('div'),{position:'absolute',top:'-28px',left:'-2px',display:'flex',alignItems:'center',gap:'1px',pointerEvents:'auto',background:'#3b63fb',borderRadius:'6px 6px 6px 0',padding:'1px 3px',boxShadow:'0 2px 8px rgb(0 0 0 / 20%)'});
bar.append(css(btn('⠿','Drag to move',()=>{drag={from:i};}),{cursor:'grab'}),btn(name,'Select '+name,()=>post({type:'structured-content-select',index:i})),btn('↑','Move up',()=>post({type:'structured-content-action',action:'move',from:i,to:i-1}),i===0),
btn('↓','Move down',()=>post({type:'structured-content-action',action:'move',from:i,to:i+1}),i===n-1));
if(full)bar.append(btn('⧉','Duplicate',()=>post({type:'structured-content-action',action:'duplicate',from:i})),btn('◌','Hide',()=>post({type:'structured-content-action',action:'hide',from:i})),btn('◎','Personalize',()=>post({type:'structured-content-action',action:'personalize',from:i})));
// patterns (EW Headless): keep this block as a pattern for other pages, or a placed one as a plain block again
if(full){const pt=!!(last[i]&&last[i]._pattern);bar.append(btn('◇',pt?'Detach pattern':'Save as pattern',()=>post({type:'structured-content-action',action:pt?'detach':'pattern',from:i})));}
if(full){const c=notes[i]||0;bar.append(btn(c?'\u{1F4AC} '+c:'\u{1F4AC}',c?'Comments: '+c+' open':'Comment on this block',()=>post({type:'structured-content-comments-open',index:i})));}
bar.append(btn('✕','Delete',()=>post({type:'structured-content-action',action:'remove',from:i})));ui.textContent='';ui.append(bar);
if(full){const plus=btn('+','Add a block below',()=>post({type:'structured-content-action',action:'insert',to:i+1}));
css(plus,{position:'absolute',left:'50%',bottom:'-13px',transform:'translateX(-50%)',pointerEvents:'auto',background:'#3b63fb',borderRadius:'50%',width:'24px',height:'24px',lineHeight:'24px',textAlign:'center',padding:'0',boxShadow:'0 2px 8px rgb(0 0 0 / 20%)'});ui.append(plus);}
place();}catch(e){}};
// hover intent: moving to another block waits a moment, so the pointer can reach this block's toolbar
let pend=0;
document.addEventListener('mouseover',(e)=>{try{const t=e.target;if(!editor||mode==='preview'||!t||!t.closest)return;clearTimeout(pend);if(t.closest('[data-sc-ui]'))return;
const root=t.closest('[data-sc-key]');if(root===cur)return;if(!cur){show(root);return;}pend=setTimeout(()=>show(root),180);}catch(x){}});
addEventListener('scroll',()=>{if(cur&&ui)place();},{passive:true,capture:true});addEventListener('resize',()=>{if(cur&&ui)place();});
// EW Headless's Edit mode: a click selects its block (the app's links and menus wait); Alt-click uses the page
document.addEventListener('click',(e)=>{try{const t=e.target;if(mode!=='edit'||e.altKey||!/--ew-headless--/.test(editor||'')||!t||!t.closest||t.closest('[data-sc-ui]'))return;const root=t.closest('[data-sc-key]');
const k=root&&!root.hasAttribute('data-sc-hidden')&&root.getAttribute('data-sc-key');const i=k?order.indexOf(k):-1;if(i<0)return;e.preventDefault();e.stopPropagation();post({type:'structured-content-select',index:i});}catch(x){}},true);
// right-click a block (EW Headless): its actions in a menu at the pointer
let menu=null;
const shut=()=>{try{if(menu){menu.remove();menu=null;}}catch(e){}};
const item=(text,aria,fn,disabled)=>{const b=css(btn(text,aria,()=>{shut();fn();},disabled),{display:'block',width:'100%',boxSizing:'border-box',padding:'2px 10px',textAlign:'left'});b.setAttribute('role','menuitem');return b;};
document.addEventListener('contextmenu',(e)=>{try{shut();const t=e.target;if(mode==='preview'||!/--ew-headless--/.test(editor||'')||!t||!t.closest||t.closest('[data-sc-ui]'))return;const root=t.closest('[data-sc-key]');
const k=root&&!root.hasAttribute('data-sc-hidden')&&root.getAttribute('data-sc-key');const i=k?order.indexOf(k):-1;if(i<0)return;e.preventDefault();
const n=order.length,name=nameOf(root.getAttribute('data-sc-type')||types[k]||(last[i]&&last[i]._type)),act=(a,o)=>()=>post(Object.assign({type:'structured-content-action',action:a},o));
menu=css(document.createElement('div'),{position:'fixed',left:Math.min(e.clientX,(window.innerWidth||1e5)-190)+'px',top:Math.min(e.clientY,(window.innerHeight||1e5)-230)+'px',zIndex:'2147483647',background:'#3b63fb',borderRadius:'6px',padding:'4px',minWidth:'180px',boxShadow:'0 4px 16px rgb(0 0 0 / 25%)'});
menu.setAttribute('role','menu');menu.setAttribute('data-sc-ui','');
menu.append(item(name,'Select '+name,()=>post({type:'structured-content-select',index:i})),item('↑  Move up','Move up',act('move',{from:i,to:i-1}),i===0),item('↓  Move down','Move down',act('move',{from:i,to:i+1}),i===n-1),
item('⧉  Duplicate','Duplicate',act('duplicate',{from:i})),item('◌  Hide','Hide',act('hide',{from:i})),item('+  Add a block above','Add a block above',act('insert',{to:i})),
item('+  Add a block below','Add a block below',act('insert',{to:i+1})),item('✕  Delete','Delete',act('remove',{from:i})));document.body.append(menu);}catch(x){}});
// drag a block by its toolbar's handle: a line shows where it lands
let drag=null,line=null;
const gap=(y)=>{let best=null;order.forEach((k,i)=>{const el=typeof k==='string'?tagged(k):null;if(!el||el.hasAttribute('data-sc-hidden'))return;const r=el.getBoundingClientRect();
// the block under the pointer (or the nearest): an app's grid can place blocks out of their order
const d=y<r.top?r.top-y:y>r.bottom?y-r.bottom:0;if(!best||d<best.d)best={d,i,r};});if(!best)return {g:-1,at:null};
const up=y<best.r.top+best.r.height/2;return {g:up?best.i:best.i+1,at:{r:best.r,top:up}};};
const drop=()=>{drag=null;if(line)line.style.display='none';};
document.addEventListener('pointermove',(e)=>{try{if(!drag)return;const {at}=gap(e.clientY);if(!at)return;
if(!line){line=css(document.createElement('div'),{position:'fixed',height:'4px',background:'#3b63fb',borderRadius:'2px',zIndex:'2147483647',pointerEvents:'none'});line.setAttribute('data-sc-ui','');line.setAttribute('data-sc-drop','');document.body.append(line);}
css(line,{display:'',left:at.r.left+'px',width:at.r.width+'px',top:((at.top?at.r.top:at.r.bottom)-2)+'px'});}catch(x){}});
document.addEventListener('pointerup',(e)=>{try{if(!drag)return;const from=drag.from,{g}=gap(e.clientY);drop();if(g<0)return;const to=g>from?g-1:g;if(to!==from)post({type:'structured-content-action',action:'move',from,to});}catch(x){}});
document.addEventListener('pointerdown',(e)=>{try{if(menu&&!(e.target&&menu.contains(e.target)))shut();}catch(x){}});
document.addEventListener('keydown',(e)=>{try{if(e.key==='Escape'){shut();drop();}}catch(x){}});
addEventListener('message',(e)=>{try{const x=e&&e.data;if(!x||e.source!==parent||!EDITOR.test(e.origin||''))return;
if(x.type==='structured-content-comments'){if(x.path===path&&Array.isArray(x.counts)){notes=x.counts.map((n)=>(Number.isInteger(n)&&n>0?n:0));if(cur)show(cur);}return;}
// the editor's Edit | Preview: in Preview, no toolbar, outline, menu or "Add a block" (it sticks across drafts)
if(x.type==='structured-content-mode'){mode=x.mode==='preview'?'preview':'edit';if(mode==='preview'){hide();shut();drop();}empty();return;}
if(x.type!=='structured-content'&&x.type!=='structured-content-focus')return;editor=e.origin;empty();offer();
if(x.type!=='structured-content-focus'||x.path!==path||mode==='preview')return;const k=order[x.index];const el=typeof k==='string'?tagged(k):null;if(!el)return;el.scrollIntoView({block:'center',behavior:'smooth'});show(el);}catch(err){}});
// an editor whose form wasn't ready at the first hello: ask again for its draft (it turns the toolbar on)
for(const ms of [1500,4000])setTimeout(()=>{try{if(!editor&&parent!==window)parent.postMessage({type:'structured-content-ready'},'*');}catch(e){}},ms);
const run=(s)=>{try{apply(s);}catch(e){try{console.debug('sc page: '+(e&&e.message));}catch(x){}}};
let last=Array.isArray(cfg.sections)?cfg.sections:Object.keys(types).map((k)=>({_key:k,_type:types[k]}));
run(last);addEventListener('load',()=>run(last));for(const ms of [1500,4000,8000])setTimeout(()=>run(last),ms);
addEventListener('sc:draft',(e)=>{const x=e&&e.detail;if(!x||x.path!==path||!x.data)return;if(x.audience!==undefined)aud=x.audience;last=x.data.sections;run(last);});}catch(e){}})();`;
const PAGE_PATH = '/.sc-frontdoor/page.js';
const PAGE_SRC = `${PAGE_PATH}?v=${[...PAGE].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7).toString(36)}`;

/** Absolute links to either origin point back at the front door. */
function keepLinksHere(rewriter, origins, here) {
  const fix = (attr) => ({
    element(el) {
      const v = el.getAttribute(attr);
      const hit = v && origins.find((o) => v.startsWith(o));
      if (hit) el.setAttribute(attr, here + v.slice(hit.length));
    },
  });
  return rewriter.on('a[href]', fix('href')).on('form[action]', fix('action'));
}

// Experience Workspace and SC Studio frame the app to edit it
const EDITORS = "'self' https://da.live https://*.da.live https://*.aem.live https://*.aem.page";

// what SC Studio's bridge loads and talks to: its script (aem.live), Experience Workspace's APIs and media
const EDITOR_SOURCES = 'https://*.aem.live https://*.aem.page https://da.live https://*.da.live https://*.adobeaem.workers.dev';
const OPENED = ['script-src', 'script-src-elem', 'connect-src', 'img-src'];

/**
 * The front door decides who may frame its pages (the editors) and lets SC Studio's bridge run in
 * them. The app's own frame-ancestors (often only its old CMS's editor) is replaced; its script,
 * connect and image sources gain the editors' origins (written out from default-src when the app
 * only has that); the rest of its Content-Security-Policy is kept as it is.
 */
export function allowEditorFraming(headers) {
  headers.delete('X-Frame-Options');
  for (const name of ['Content-Security-Policy', 'Content-Security-Policy-Report-Only']) {
    const csp = headers.get(name);
    if (!csp) continue;
    const directives = csp.split(';').map((d) => d.trim()).filter((d) => d && !/^frame-ancestors\b/i.test(d));
    const find = (n) => directives.findIndex((d) => d.toLowerCase().split(/\s+/)[0] === n);
    const fallback = directives[find('default-src')]?.split(/\s+/).slice(1).join(' ');
    for (const n of OPENED) {
      const i = find(n);
      const sources = i >= 0 ? directives[i].split(/\s+/).slice(1) : null;
      if (sources?.includes('*')) continue;
      if (i >= 0) directives[i] = `${directives[i]} ${EDITOR_SOURCES}`;
      else if (fallback != null && !(n === 'script-src-elem')) directives.push(`${n} ${fallback} ${EDITOR_SOURCES}`);
    }
    headers.set(name, [...directives, `frame-ancestors ${EDITORS}`].join('; '));
  }
}

async function proxy(request, target) {
  const headers = new Headers(request.headers);
  headers.set('Host', new URL(target).host);
  headers.delete('Accept-Encoding'); // rewrite plain text; Cloudflare compresses the answer
  return fetch(target, { method: request.method, headers, body: ['GET', 'HEAD'].includes(request.method) ? undefined : request.body, redirect: 'manual' });
}

/** A rewriter whose handlers never throw: a failure is noted in problems, and the page goes out as it came. */
function guarded(rewriter, problems) {
  const safe = {
    on(selector, handlers) {
      const wrapped = {};
      for (const [k, fn] of Object.entries(handlers)) {
        wrapped[k] = (x) => {
          try { return fn(x); } catch (e) { problems.push(`${selector}: ${e.message}`); return undefined; }
        };
      }
      rewriter = rewriter.on(selector, wrapped);
      return safe;
    },
    transform: (res) => rewriter.transform(res),
  };
  return safe;
}

// the cache keeps the app's page for HTML_CACHE_S; the app's own Cache-Control is set aside and put back
const UPSTREAM_CC = 'X-SC-Upstream-Cache-Control';
function forCache(bytes, upstream) {
  const headers = new Headers(upstream.headers);
  headers.set(UPSTREAM_CC, upstream.headers.get('Cache-Control') ?? '');
  headers.set('Cache-Control', `public, max-age=${HTML_CACHE_S}`);
  return new Response(bytes, { status: upstream.status, statusText: upstream.statusText, headers });
}
function fromCache(hit) {
  const headers = new Headers(hit.headers);
  const cc = headers.get(UPSTREAM_CC);
  headers.delete(UPSTREAM_CC);
  if (cc) headers.set('Cache-Control', cc);
  else headers.delete('Cache-Control');
  return new Response(hit.body, { status: hit.status, statusText: hit.statusText, headers });
}

/** A short, header-safe reason. */
const reasonOf = (e) => String(e?.message ?? e).replace(/[^\x20-\x7e]+/g, ' ').trim().slice(0, 120) || 'error';

/**
 * Tells the runner (RUNNER_URL) about an error, after the response: through the RUNNER service
 * binding when there is one (a Worker can't always fetch another of the account's workers.dev
 * addresses), else over the public address.
 */
function report(env, ctx, url, reason) {
  if (!env.RUNNER_URL || !ctx?.waitUntil) return;
  const send = env.RUNNER ? (u, init) => env.RUNNER.fetch(u, init) : fetch;
  ctx.waitUntil(send(`${String(env.RUNNER_URL).replace(/\/+$/, '')}/api/frontdoor-errors`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ host: url.host, path: url.pathname, reason, at: new Date().toISOString() }),
  }).catch((e) => console.error(`front door: reporting "${reason}" failed: ${e.message}`)));
}

/**
 * A locale's address, from the site config's locales (EW Headless's locale picker; set by a maintainer
 * in KV): rows { prefix: '/fr', location?: '/fr' (the prefix), code?, path?: '{location}{path}', app?:
 * 'prefixed' when the app serves the prefixed routes itself }. Null when the path is in none. route is
 * the app's route without the prefix (the page's key in config.routes and config.pages); record(path)
 * is the locale's record for a source record path, as EW Headless lays it out.
 */
export function localeOf(config, pathname) {
  for (const l of Array.isArray(config?.locales) ? config.locales : []) {
    const prefix = String(l?.prefix ?? '').replace(/\/+$/, '');
    if (!/^(\/[a-z0-9][a-z0-9_.-]*)+$/i.test(prefix) || (pathname !== prefix && !pathname.startsWith(`${prefix}/`))) continue;
    const location = l.location === undefined ? prefix : String(l.location).replace(/\/+$/, '');
    const template = typeof l.path === 'string' && /\{(path|page)\}/.test(l.path) ? l.path : '{location}{path}';
    const record = (base) => {
      const i = base.indexOf('/pages/');
      const v = {
        location, code: String(l.code ?? ''), root: i >= 0 ? base.slice(0, i) : '', page: i >= 0 ? base.slice(i + 7) : base.replace(/^\//, ''), path: base,
      };
      return template.replace(/\{(location|code|root|page|path)\}/g, (_, k) => v[k]).replace(/\/{2,}/g, '/');
    };
    return {
      prefix, route: pathname.slice(prefix.length) || '/', upstream: l.app === 'prefixed' ? pathname : (pathname.slice(prefix.length) || '/'), record,
    };
  }
  return null;
}

/** An app page: its records' values at the edge, and the marks for SC Studio, added in the browser. */
async function markApp(rewriter, { config, url, env, ctx, headers, request }) {
  // a locale's route (/fr/...): the source route's bindings and page, with the locale's page record
  const loc = localeOf(config, url.pathname);
  const route = (loc ? loc.route : url.pathname).replace(/\/+$/, '') || '/';
  const source = config.pages?.[route] ?? null;
  const page = source && loc ? { ...source, path: loc.record(source.path) } : source;
  const bindings = (config.routes?.[route] ?? []).map((b) => (source && loc && b.path === source.path ? { ...b, path: page.path } : b));
  const tier = url.searchParams.get('tier') === 'preview' ? 'preview' : 'live';
  const budget = tier === 'preview' ? Number(env.RECORDS_PREVIEW_BUDGET_MS) || PREVIEW_MS : Number(env.RECORDS_BUDGET_MS) || RECORDS_MS;
  const { data, late, capped } = await records(config.site, [...new Set([...bindings.map((b) => b.path), ...(page ? [page.path] : [])])], tier, budget, ctx, url.origin);
  if (page && data[page.path]) data[page.path] = await withPatterns(data[page.path], async (paths) => (await records(config.site, paths, tier, budget, ctx, url.origin)).data);
  // personalize: each block as the visitor's audiences see it, before its values go into the HTML (no flicker)
  const audience = page && request ? audiencesOf(request, config.audiences) : null;
  if (audience && Array.isArray(data[page.path]?.sections)) {
    const cookie = visitCookie(request, data[page.path].sections, config.audiences);
    if (cookie) headers.append('Set-Cookie', cookie);
    data[page.path] = { ...data[page.path], sections: data[page.path].sections.map((s) => pickVariant(s, audience)) };
  }
  if (page && data[page.path]) data[page.path] = await withData(data[page.path], config.site, env, budget);
  const marks = [];
  rewriter = rewriter.on('head', {
    element(head) {
      head.append(`<meta name="sc:site" content="${esc(config.site)}"><script src="${BRIDGE}" defer></script>`, { html: true });
    },
  });
  // a page's section field is found by its section's key: an author may have moved the section.
  // An image in the Structured Content standard is { src, alt }: its binding shows the src.
  const valueOf = (b) => {
    if (!data[b.path]) return undefined;
    const sections = b.key ? data[b.path].sections : null;
    const entry = b.key ? (Array.isArray(sections) ? sections.find((s) => s?._key === b.key) : null) : data[b.path];
    const v = entry ? valueAt(entry, b.key ? b.sub : b.field) : undefined;
    return b.aue === 'media' && typeof v?.src === 'string' ? v.src : v;
  };
  const moved = reorderedEntries(bindings.filter((b) => !b.key), valueOf);
  // a section field is marked at its section's index in the record now; a section no longer in it (or a
  // record that didn't arrive) isn't marked, never onto another entry
  const fieldOf = (b) => {
    if (!b.key) return b.field;
    const sections = data[b.path]?.sections;
    const i = Array.isArray(sections) ? sections.findIndex((s) => s?._key === b.key) : -1;
    return i < 0 ? null : `sections/${i}/${b.sub}`;
  };
  for (const b of bindings) {
    const value = moved.has(b) ? undefined : valueOf(b);
    const shown = valueOf(b);
    const field = fieldOf(b);
    const top = field != null && !String(b.key ? b.sub : field).includes('/');
    marks.push({ dom: b.dom ?? b.selector, path: b.path, field, top, aue: b.aue, label: b.label, sample: b.sample, value: shown != null && typeof shown !== 'object' ? String(shown) : null, ...(b.key ? { key: b.key, sub: b.sub } : {}), ...(b.pg ? { pg: true } : {}) });
    // At the edge, only the values: in the HTML for crawlers. The markup for SC Studio is added in
    // the browser (MARK), because a React app re-renders and drops anything the edge adds; adding
    // none keeps an unchanged page hydrating cleanly.
    rewriter = rewriter.on(b.selector, {
      element(el) {
        if (value == null || !b.aue || typeof value === 'object') return; // enums, prices, links keep the app's formatting
        // unchanged since the crawl: leave the app's own markup (its classes, its children) as it is
        if (b.aue !== 'media' && unedited(value, b.sample)) return;
        if (b.aue === 'media') { el.setAttribute('src', String(value)); el.removeAttribute('srcset'); }
        else if (b.aue === 'richtext' || /<[a-z][^>]*>/i.test(String(value))) el.setInnerContent(String(value), { html: true });
        else el.setInnerContent(String(value));
      },
    });
  }
  // a page the crawl didn't read: records are found in the browser by their exact text
  if (!bindings.length) marks.push(...(config.known ?? []).map((k) => ({ ...k, top: true, value: null })));
  rewriter = rewriter.on('body', {
    element(body) {
      // always, even with nothing to mark: the script also keeps the sc:site tag, which a React re-render drops
      const sections = page && Array.isArray(data[page.path]?.sections) ? data[page.path].sections : null;
      const pageScript = page ? `<script type="application/json" id="sc-page">${JSON.stringify({ ...page, sections, audience }).replace(/</g, '\\u003c')}</script><script src="${DATA_SRC}"></script><script src="${PAGE_SRC}"></script>` : '';
      body.append(`<script type="application/json" id="sc-frontdoor" data-site="${esc(config.site)}"${bindings.length ? ` data-route="${esc(route)}"` : ''}>${JSON.stringify(marks).replace(/</g, '\\u003c')}</script><script src="${MARK_SRC}"></script>${pageScript}`, { html: true });
    },
  });
  headers.set('X-SC-Frontdoor', `${config.site}; app; ${bindings.length ? `${bindings.length} bindings` : `${marks.length} known texts`}; ${Object.keys(data).length} records (${tier})${late ? `; ${late} records late` : ''}${capped ? `; ${capped} records capped` : ''}`);
  headers.set('Cache-Control', 'no-store');
  return rewriter;
}

/** The front door's headers on the app's (or Edge Delivery's) response: also on a page served as it came. */
function baseHeaders(upstream, { url, config, eds, origin }) {
  const headers = new Headers(upstream.headers);
  const robots = robotsHeader(config);
  if (robots) headers.set('X-Robots-Tag', robots);
  allowEditorFraming(headers);
  headers.set('X-SC-Frontdoor', `${config.site}; ${eds ? 'edge delivery' : 'app'}`);
  const location = headers.get('Location');
  // only a redirect to the app itself; its origin inside another URL (a login's redirect_uri), or a host
  // that only starts like it, is left alone
  let to = null;
  try { to = location && /^https?:\/\//i.test(location) ? new URL(location) : null; } catch { to = null; }
  if (to?.origin === origin.origin) headers.set('Location', url.origin + to.pathname + to.search + to.hash);
  return headers;
}

/** The app's (or Edge Delivery's) response as the front door serves it. bytes: the HTML, read whole. */
async function present({ env, ctx, url, config, eds, origin, upstream, bytes, hit, request }) {
  const headers = baseHeaders(upstream, { url, config, eds, origin });
  const init = { status: upstream.status, statusText: upstream.statusText, headers };
  if (bytes == null) return new Response(upstream.body, init);

  const problems = [];
  let rewriter = keepLinksHere(guarded(new HTMLRewriter(), problems), [new URL(config.origin).origin, config.eds?.origin].filter(Boolean), url.origin);
  // EDS pages are edited in Experience Workspace's own editor
  if (!eds) rewriter = await markApp(rewriter, { config, url, env, ctx, headers, request });
  if (hit) headers.set('X-SC-Frontdoor', `${headers.get('X-SC-Frontdoor')}; cached`);
  headers.delete('Content-Length');
  const out = await rewriter.transform(new Response(bytes, init)).arrayBuffer();
  if (problems.length) throw new Error(problems[0]);
  return new Response(out, init);
}

const NO_BODY = [101, 204, 205, 304];

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    // the marking script, from the app's own origin: script-src 'self' allows it where inline scripts aren't
    if (url.pathname === MARK_PATH) return new Response(MARK, { headers: { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'public, max-age=300' } });
    if (url.pathname === PAGE_PATH) return new Response(PAGE, { headers: { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'public, max-age=300' } });
    if (url.pathname === DATA_PATH) return new Response(DATA, { headers: { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'public, max-age=300' } });
    // a data-bound block's items (the page script asks for a draft's); a failing source is never a page's failure
    if (url.pathname === DATA_API) {
      try {
        return await dataRoute(url, env, await configFor(url.host, env));
      } catch (e) {
        console.error(`front door: data for ${url.host} failed: ${e.message}`);
        return Response.json({ items: [], error: 'Lookup failed' }, { status: 500, headers: { 'Cache-Control': 'no-store' } });
      }
    }
    // which page shows a record (Experience Workspace's layout view shows it there); never touches a page
    if (url.pathname === WHERE_PATH) {
      try {
        return await where(url, env);
      } catch (e) {
        console.error(`front door: where failed: ${e.message}`);
        return Response.json({ error: 'Lookup failed' }, { status: 500, headers: { 'Access-Control-Allow-Origin': '*' } });
      }
    }
    // the browser's coverage beacon: its own route, never proxied or cached; its failure never touches a page
    if (url.pathname === COVERAGE_PATH) {
      try {
        return await receiveCoverage(request, env, url);
      } catch (e) {
        console.error(`front door: coverage for ${url.host} failed: ${e.message}`);
        return new Response(null, { status: 500, headers: { 'Cache-Control': 'no-store' } });
      }
    }
    let config;
    let eds;
    let origin;
    let cache;
    let cacheKey;
    let hit;
    let upstream;
    try {
      config = await configFor(url.host, env);
      if (!config) return new Response('This front door has no site yet. Apply an onboarding run in SC Onboard.', { status: 404 });
      eds = isEds(url.pathname, request.headers.get('Referer'), config.eds);
      origin = new URL(eds ? config.eds.origin : config.origin);
      cache = cacheable(request) ? globalThis.caches?.default : undefined;
      // the same path can come from the app or Edge Delivery (by Referer): one copy each
      cacheKey = `${url.origin}/.sc-frontdoor/cache/${eds ? 'eds' : 'app'}${url.pathname}${url.search}`;
      // a cache that fails is no cache: the page comes from the app
      try { hit = cache ? await cache.match(cacheKey) : undefined; } catch (e) { console.error(`front door: cache for ${url.pathname} failed: ${e.message}`); }
      // a locale's route comes from the app's route without its prefix (unless the app serves it)
      const loc = eds ? null : localeOf(config, url.pathname);
      upstream = hit ? fromCache(hit) : await proxy(request, new URL((loc ? loc.upstream : url.pathname) + url.search, origin));
    } catch (e) {
      const reason = reasonOf(e);
      report(env, ctx, url, reason);
      return new Response("The front door couldn't reach the app.", { status: 502, headers: { 'X-SC-Frontdoor-Error': reason } });
    }
    // an HTML page is read whole, so that whatever fails while rewriting it, the app's page goes out as it came
    const html = request.method !== 'HEAD' && !NO_BODY.includes(upstream.status) && (upstream.headers.get('Content-Type') ?? '').includes('text/html');
    let bytes = null;
    try {
      if (html) bytes = await upstream.arrayBuffer();
      if (cache && !hit && html && upstream.status === 200 && !upstream.headers.has('Set-Cookie') && storable(upstream)) {
        ctx?.waitUntil?.(Promise.resolve().then(() => cache.put(cacheKey, forCache(bytes, upstream))).catch((e) => console.error(`front door: caching ${url.pathname} failed: ${e.message}`)));
      }
      return await present({ env, ctx, url, config, eds, origin, upstream, bytes, hit: Boolean(hit), request });
    } catch (e) {
      const reason = reasonOf(e);
      report(env, ctx, url, reason);
      if (html && bytes == null) return new Response("The front door couldn't read the app's page.", { status: 502, headers: { 'X-SC-Frontdoor-Error': reason } });
      let headers;
      try { headers = baseHeaders(upstream, { url, config, eds, origin }); } catch { headers = new Headers(upstream.headers); }
      headers.set('X-SC-Frontdoor-Error', reason);
      return new Response(bytes ?? upstream.body, { status: upstream.status, statusText: upstream.statusText, headers });
    }
  },
};
