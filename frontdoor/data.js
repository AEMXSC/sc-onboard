/*
 * The front door's data-bound blocks (core/data-sources.js): a block field { source, query } becomes items.
 *   - at the edge: a page record's data fields are resolved before it is embedded (script#sc-page), within the
 *     page's budget; a late one is left for the browser
 *   - GET /.sc-frontdoor/data?source=<id>&query=<json>: one field's items (the page script asks for a draft's)
 *   - /.sc-frontdoor/data.js, loaded before the page script: window.scBlocks, which the page script asks to make a
 *     block the page has no instance of to copy (a block with a data field: a product grid in the app's own type
 *     and colors) and to fill it (heading marked for SC Studio; items from the record, else from the route above)
 * Sources are the site's, in KV at data-sources:<org>/<site>; values are cached 5 minutes, and a source that fails
 * gives its last value. Fails open: no sources, a slow or failing source, and the page shows what it can.
 */
import {
  createResolver, hasData, memoryCache, parseSources, resolveData, resolveValue, responseCache, sourcesKey, tieredCache,
} from '../core/data-sources.js';

export const DATA_API = '/.sc-frontdoor/data';
export const DATA_PATH = '/.sc-frontdoor/data.js';
const memory = memoryCache();

const resolverFor = (site) => createResolver({
  fetchFn: (u, i) => fetch(u, i),
  cache: globalThis.caches?.default ? tieredCache(memory, responseCache(globalThis.caches.default, `https://sc-data.internal/${site}`)) : memory,
});

async function sourcesOf(env, site) {
  const { sources, problems } = parseSources(await env.KV.get(sourcesKey(site), 'json'));
  if (problems.length) console.warn(`front door: ${site} data sources left out: ${problems.join('; ')}`);
  return sources;
}

/** A page record with its data fields resolved, or as it came when it has none or they take longer than ms. */
export async function withData(record, site, env, ms) {
  if (!record || !hasData(record)) return record;
  let timer;
  const late = new Promise((resolve) => { timer = setTimeout(() => resolve(record), ms); });
  const done = sourcesOf(env, site).then((sources) => resolveData(record, sources, resolverFor(site).resolve)).catch((e) => {
    console.error(`front door: ${site} data fields not resolved: ${e.message}`);
    return record;
  });
  try {
    return await Promise.race([done, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** GET /.sc-frontdoor/data?source=&query=: { items, stale?, error? }; a bad request is a 400, a failing source is not an error. */
export async function dataRoute(url, env, config) {
  const headers = { 'Cache-Control': 'public, max-age=60' };
  const source = url.searchParams.get('source') ?? '';
  const raw = url.searchParams.get('query') ?? '';
  let query;
  try {
    query = raw.length <= 2000 ? JSON.parse(raw) : null;
  } catch {
    query = null;
  }
  if (!config || !source || !query || typeof query !== 'object') return Response.json({ error: 'Send source and query (JSON)' }, { status: 400, headers });
  const { items, stale, error } = await resolveValue({ source, query }, await sourcesOf(env, config.site), resolverFor(config.site).resolve);
  return Response.json({ items, ...(stale ? { stale } : {}), ...(error ? { error } : {}) }, { headers });
}

/**
 * In the browser (before the page script): window.scBlocks = { types, make(type, entry), fill(el, entry, index) }.
 * make: a block with a data field and nothing on the page to copy gets a section of its own (data-sc-data); fill:
 * its heading (marked sections/<i>/<heading>) and a grid of the items: the record's, else /.sc-frontdoor/data's
 * (asked once per query). Inherits the app's font and colors. Never throws; no named functions.
 */
export const DATA = String.raw`(()=>{try{const W=window,got=new Map();
const isData=(v)=>!!v&&typeof v==='object'&&!Array.isArray(v)&&typeof v.source==='string'&&v.source!==''&&!!v.query&&typeof v.query==='object';
const fieldOf=(e)=>{for(const k of Object.keys(e||{}))if(k.charAt(0)!=='_'&&isData(e[k]))return k;return null;};
const headOf=(e)=>(typeof (e||{}).heading==='string'?'heading':Object.keys(e||{}).find((k)=>k.charAt(0)!=='_'&&typeof e[k]==='string')||null);
const css=(el,o)=>{for(const k of Object.keys(o))el.style[k]=o[k];return el;};
const mk=(t,s,txt)=>{const el=css(document.createElement(t),s||{});if(txt!=null)el.textContent=String(txt);return el;};
const money=(p,c)=>{if(typeof p!=='number')return '';try{return new Intl.NumberFormat(undefined,{style:'currency',currency:c||'USD'}).format(p);}catch(e){return (c?c+' ':'')+p;}};
const ask=(v,sig)=>{if(got.has(sig))return;got.set(sig,null);
fetch('/.sc-frontdoor/data?source='+encodeURIComponent(v.source)+'&query='+encodeURIComponent(JSON.stringify(v.query))).then((r)=>r.json())
.then((j)=>{got.set(sig,Array.isArray(j.items)?j.items:[]);}).catch(()=>{got.set(sig,[]);})
.then(()=>{for(const el of document.querySelectorAll('[data-sc-data]'))if(el.__sig===sig)W.scBlocks.fill(el,el.__e,el.__i);});};
const draw=(el,e,i,h,items)=>{el.textContent='';
if(h&&e[h])el.append(mk('h2',{font:'inherit',fontSize:'clamp(24px,3vw,36px)',fontWeight:'600',lineHeight:'1.2',margin:'0 0 24px'},e[h]));
if(!items){el.append(mk('p',{opacity:'0.7',margin:'0'},'Loading products…'));return;}
if(!items.length){el.append(mk('p',{opacity:'0.7',margin:'0'},'No products to show'));return;}
const ul=mk('ul',{display:'grid',gridTemplateColumns:'repeat(auto-fill,minmax(200px,1fr))',gap:'24px',listStyle:'none',padding:'0',margin:'0'});
for(const p of items){const li=mk('li',{border:'1px solid rgb(127 127 127 / 30%)',borderRadius:'12px',overflow:'hidden',background:'rgb(127 127 127 / 6%)'});
const a=mk(p.url?'a':'div',{display:'grid',gap:'6px',paddingBottom:'16px',color:'inherit',textDecoration:'none'});if(p.url)a.setAttribute('href',p.url);
if(p.image){const img=mk('img',{width:'100%',aspectRatio:'1',objectFit:'contain',background:'#fff',display:'block'});img.setAttribute('src',p.image);img.setAttribute('alt',p.name||'');img.setAttribute('loading','lazy');a.append(img);}
a.append(mk('span',{padding:'8px 16px 0',fontWeight:'600'},p.name||p.sku||''));const pr=money(p.price,p.currency);if(pr)a.append(mk('span',{padding:'0 16px',opacity:'0.8'},pr));
li.append(a);ul.append(li);}el.append(ul);};
W.scBlocks={types:['featured-products'],
make:(t,e)=>{if(!fieldOf(e))return null;const el=mk('section',{boxSizing:'border-box',maxWidth:'1200px',margin:'48px auto',padding:'0 24px',font:'inherit',color:'inherit'});el.setAttribute('data-sc-data','');return el;},
fill:(el,e,i)=>{try{const f=fieldOf(e),h=headOf(e);if(!f)return;const v=e[f],sig=JSON.stringify([v.source,v.query]);el.__sig=sig;el.__e=e;el.__i=i;
if(Array.isArray(v.items))got.set(sig,v.items);else ask(v,sig);const items=got.get(sig)||null;
const r=JSON.stringify([h&&e[h],items]);if(el.__r!==r){el.__r=r;draw(el,e,i,h,items);}
const he=el.querySelector('h2');if(he&&h){he.setAttribute('data-aue-prop','sections/'+i+'/'+h);he.setAttribute('data-aue-type','text');he.setAttribute('data-aue-label',h);}}catch(x){}}};
}catch(e){}})();`;
export const DATA_SRC = `${DATA_PATH}?v=${[...DATA].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7).toString(36)}`;
