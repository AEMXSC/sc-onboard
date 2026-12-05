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
 * Config: { origin, site, routes: { "/": [binding] }, eds: { origin, routes: ["/stories"] } }.
 */
const DA_SC = 'https://da-sc.adobeaem.workers.dev';
const BRIDGE = 'https://main--sc-studio--aemxsc.aem.live/bridge.js';
const EDS_CODE = /^\/(scripts|styles|blocks|icons|fonts|widgets)\/|^\/media_[0-9a-f]+|^\/(nav|footer)\.plain\.html|^\/fragments\//;
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const valueAt = (data, pointer) => String(pointer).split('/').reduce((n, k) => (n == null ? n : n[k]), data);

/** The site this host serves: its config from KV, else the default host's. */
async function configFor(host, env) {
  return (await env.KV.get(`frontdoor:${host}`, 'json'))
    ?? (env.DEFAULT_HOST ? await env.KV.get(`frontdoor:${env.DEFAULT_HOST}`, 'json') : null);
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

/** The published (or previewed) records a page shows: { path: data }. Missing records are left out. */
async function records(site, paths, tier) {
  const [org, name] = site.split('/');
  const out = {};
  await Promise.all(paths.map(async (path) => {
    const url = `${DA_SC}/${tier}/${org}/${name}${path.split('/').map(encodeURIComponent).join('/')}`;
    const res = await fetch(url, tier === 'live' ? { cf: { cacheTtl: 30, cacheEverything: true } } : {});
    if (res.ok) out[path] = (await res.json()).data;
  }));
  return out;
}

/** Re-applies values after the app hydrates (its own JS would put the old copy back). */
const REAPPLY = `(()=>{const v=JSON.parse(document.getElementById('sc-frontdoor').textContent);
const put=()=>{for(const [sel,kind,val] of v){const el=document.querySelector(sel);if(!el)continue;
if(kind==='media'){if(el.getAttribute('src')!==val){el.setAttribute('src',val);el.removeAttribute('srcset');}}
else if(kind==='richtext'){if(el.innerHTML!==val)el.innerHTML=val;}else if(el.textContent!==val)el.textContent=val;}};
if(window.self!==window.top)return;put();const o=new MutationObserver(put);o.observe(document.body,{subtree:true,childList:true,characterData:true});
setTimeout(()=>o.disconnect(),8000);})();`;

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

async function proxy(request, target) {
  const headers = new Headers(request.headers);
  headers.set('Host', new URL(target).host);
  headers.delete('Accept-Encoding'); // rewrite plain text; Cloudflare compresses the answer
  return fetch(target, { method: request.method, headers, body: ['GET', 'HEAD'].includes(request.method) ? undefined : request.body, redirect: 'manual' });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const config = await configFor(url.host, env);
    if (!config) return new Response('This front door has no site yet. Apply an onboarding run in SC Onboard.', { status: 404 });
    const eds = isEds(url.pathname, request.headers.get('Referer'), config.eds);
    const origin = new URL(eds ? config.eds.origin : config.origin);
    const upstream = await proxy(request, new URL(url.pathname + url.search, origin));

    const res = new Response(upstream.body, upstream);
    res.headers.set('X-Robots-Tag', 'noindex, nofollow'); // a demo copy of someone's site stays out of search
    res.headers.set('X-SC-Frontdoor', `${config.site}; ${eds ? 'edge delivery' : 'app'}`);
    const location = res.headers.get('Location');
    if (location) res.headers.set('Location', location.replace(origin.origin, url.origin));
    if (!(res.headers.get('Content-Type') ?? '').includes('text/html')) return res;

    let rewriter = keepLinksHere(new HTMLRewriter(), [new URL(config.origin).origin, config.eds?.origin].filter(Boolean), url.origin);
    if (eds) return rewriter.transform(res); // EDS pages are edited in Experience Workspace's own editor

    const route = url.pathname.replace(/\/+$/, '') || '/';
    const bindings = config.routes[route] ?? [];
    const tier = url.searchParams.get('tier') === 'preview' ? 'preview' : 'live';
    const data = await records(config.site, [...new Set(bindings.map((b) => b.path))], tier);
    const reapply = [];
    rewriter = rewriter.on('head', {
      element(head) {
        head.append(`<meta name="sc:site" content="${esc(config.site)}"><script src="${BRIDGE}" defer></script>`, { html: true });
      },
    });
    for (const b of bindings) {
      const value = data[b.path] ? valueAt(data[b.path], b.field) : undefined;
      const top = !String(b.field).includes('/');
      if (value != null && b.aue && typeof value !== 'object') reapply.push([b.selector, b.aue, String(value)]);
      rewriter = rewriter.on(b.selector, {
        element(el) {
          el.before(`<sc-record data-content-path="${esc(b.path)}" style="display:contents">`, { html: true });
          el.after('</sc-record>', { html: true });
          if (b.aue && top) {
            el.setAttribute('data-aue-prop', b.field);
            el.setAttribute('data-aue-type', b.aue);
            el.setAttribute('data-aue-label', b.label ?? b.field);
          }
          if (value == null || !b.aue || typeof value === 'object') return; // enums, prices, links keep the app's formatting
          if (b.aue === 'media') { el.setAttribute('src', String(value)); el.removeAttribute('srcset'); }
          else if (b.aue === 'richtext') el.setInnerContent(String(value), { html: true });
          else el.setInnerContent(String(value));
        },
      });
    }
    rewriter = rewriter.on('body', {
      element(body) {
        if (!reapply.length) return;
        body.append(`<script type="application/json" id="sc-frontdoor">${JSON.stringify(reapply).replace(/</g, '\\u003c')}</script><script>${REAPPLY}</script>`, { html: true });
      },
    });
    res.headers.set('X-SC-Frontdoor', `${config.site}; app; ${bindings.length} bindings; ${Object.keys(data).length} records (${tier})`);
    res.headers.set('Cache-Control', 'no-store');
    res.headers.delete('Content-Length');
    return rewriter.transform(res);
  },
};
