/*
 * SC Onboard front door: an Adobe-owned Cloudflare Worker in front of an app that stays where it
 * runs. No change to the app's code. For each page it:
 *   - proxies the app (ORIGIN)
 *   - applies the onboarding run's bindings at the edge (HTMLRewriter): each bound element is
 *     wrapped in its record (data-content-path) and marked as a field (data-aue-*), so SC Studio
 *     can edit the app in place
 *   - serves the record's published value in the HTML (?tier=preview: the previewed value), so
 *     search engines and AI crawlers read Experience Workspace content
 *   - adds the sc:site tag and SC Studio's bridge, and re-applies values after the app hydrates
 *     (a React app re-renders its own data in the browser)
 * config.json comes from `sc-onboard frontdoor <run>`: { origin, site, routes: { "/": [binding] } }.
 * Same pattern as the Next.js + Edge Delivery Worker: one domain, Adobe owns the edge.
 */
import config from './config.json';

const DA_SC = 'https://da-sc.adobeaem.workers.dev';
const BRIDGE = 'https://main--sc-studio--aemxsc.aem.live/bridge.js';
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const valueAt = (data, pointer) => String(pointer).split('/').reduce((n, k) => (n == null ? n : n[k]), data);

/** The published (or previewed) records a page shows: { path: data }. Missing records are left out. */
async function records(paths, tier, ctx) {
  const [org, site] = config.site.split('/');
  const out = {};
  await Promise.all(paths.map(async (path) => {
    const url = `${DA_SC}/${tier}/${org}/${site}${path.split('/').map(encodeURIComponent).join('/')}`;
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

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const origin = new URL(config.origin);
    const target = new URL(url.pathname + url.search, origin);
    const headers = new Headers(request.headers);
    headers.set('Host', origin.host);
    headers.delete('Accept-Encoding'); // rewrite plain text; Cloudflare compresses the answer
    const upstream = await fetch(target, { method: request.method, headers, body: ['GET', 'HEAD'].includes(request.method) ? undefined : request.body, redirect: 'manual' });

    const res = new Response(upstream.body, upstream);
    res.headers.set('X-Robots-Tag', 'noindex, nofollow'); // a demo copy of someone's site stays out of search
    const location = res.headers.get('Location');
    if (location) res.headers.set('Location', location.replace(origin.origin, url.origin));
    if (!(res.headers.get('Content-Type') ?? '').includes('text/html')) return res;

    const route = url.pathname.replace(/\/+$/, '') || '/';
    const bindings = config.routes[route] ?? [];
    const tier = url.searchParams.get('tier') === 'preview' ? 'preview' : 'live';
    const data = await records([...new Set(bindings.map((b) => b.path))], tier, ctx);
    const reapply = [];

    let rewriter = new HTMLRewriter().on('head', {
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
          if (value == null || !b.aue || typeof value === 'object') return; // enums, prices, links keep the app's own formatting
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
    res.headers.set('X-SC-Frontdoor', `${config.site}; ${bindings.length} bindings; ${Object.keys(data).length} records (${tier})`);
    res.headers.set('Cache-Control', 'no-store');
    res.headers.delete('Content-Length');
    return rewriter.transform(res);
  },
};
