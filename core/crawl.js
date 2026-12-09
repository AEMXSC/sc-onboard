/*
 * Crawls a running app and records what SC Onboard needs to propose models, records and
 * bindings. Facts only; no judgment. Per route:
 *   - elements: every visible element carrying text, an image, a date or a rich-text block,
 *     with a unique selector, its section (the landmark child it sits in) and, when it sits in
 *     a run of look-alike siblings (cards, list items), its item group and position
 *   - endpoints: the JSON the page fetches in the browser (an API or CMS behind the app)
 *   - rawText: the page's text WITHOUT JavaScript, as AI crawlers (GPTBot, ClaudeBot) read it
 *   - a full-page screenshot, for the review screen
 * Consent banners are accepted before a page is read, and their text is never read. Each page is
 * read twice, REREAD_MS apart: an element whose text changed in between is marked `changing`
 * (live or personalized content).
 * Approach credit: paolomoz/stardust-lite content-dump (visible-content walk, phrasing-aware text).
 */
// Isomorphic: the browser and the storage come in (runner/capture.mjs on a PC; hosted/ in a Worker
// with Cloudflare Browser Rendering and R2).

const MAX_ROUTES = 12;
const IDLE_MS = 3000; // how long to wait for a loaded page to go quiet
const PARALLEL = 3; // pages read at once
const BUSY_WAITS = [5000, 15000]; // waits before trying a 429/503 page again
const SETTLE_MS = 800;
const REREAD_MS = 3000; // the second read, to tell live or personalized text from content

/** Consent banners' accept buttons (OneTrust, CookieYes, Osano, Cookiebot, Didomi), clicked before a page is read. */
export const CONSENT_ACCEPT = ['#onetrust-accept-btn-handler', '.cky-btn-accept', '.osano-cm-accept-all', '#CybotCookiebotDialogBodyLevelButtonLevelOptinAllowAll', '#didomi-notice-agree-button'];
/** The same banners' containers: nothing inside them is content. */
export const CONSENT_BANNERS = ['#onetrust-consent-sdk', '.cky-consent-container', '.osano-cm-window', '#CybotCookiebotDialog', '#didomi-host'];

/**
 * Runs in the page: the content inventory. `annotations` (optional, from Stardust): component
 * instances on this page, { selector, component, parts: [{ part, selector }] }; every element
 * inside one is tagged with its component and part. `banners`: selectors of containers to ignore.
 */
export function inventory({ annotations = [], banners = [] } = {}) {
  const PHRASING = new Set(['A', 'B', 'STRONG', 'EM', 'I', 'SPAN', 'CODE', 'SMALL', 'BR', 'SUB', 'SUP', 'MARK', 'ABBR']);
  const TEXT_TAGS = new Set(['H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'P', 'SPAN', 'A', 'LI', 'SUMMARY', 'TIME', 'BUTTON', 'FIGCAPTION', 'BLOCKQUOTE', 'DT', 'DD', 'TD', 'TH', 'LABEL', 'STRONG', 'SMALL']);
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    return (r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none') || el.closest('details');
  };
  // A class a person chose (not CSS-in-JS, hashed or utility): stable between the server's HTML and
  // the hydrated page, where positions can shift (a placeholder that becomes a section)
  const named = (c) => /^[A-Za-z][\w-]*$/.test(c) && !/^(Mui|css-|jss|sc-|emotion-|chakra-|svelte-|astro-)|[_-][a-zA-Z0-9]{5,}$|\d{3,}/.test(c);
  // an id a person chose; not one a framework generated (React's useId, Radix, Headless UI, React Aria)
  const ownId = (id) => /^[A-Za-z][\w-]*$/.test(id) && !/_R_|^(radix|headlessui|react-aria|mui)-|\d{3,}/i.test(id);
  const step = (el) => {
    if (el.id && ownId(el.id)) return `#${el.id}`;
    const tag = el.tagName.toLowerCase();
    const same = [...el.parentElement.children].filter((c) => c.tagName === el.tagName);
    const cls = [...el.classList].find((c) => named(c) && same.filter((s) => s.classList.contains(c)).length === 1);
    if (cls) return `${tag}.${cls}`;
    return same.length > 1 ? `${tag}:nth-of-type(${same.indexOf(el) + 1})` : tag;
  };
  const selector = (el, stop = document.body) => {
    const parts = [];
    for (let n = el; n && n !== stop && n !== document.documentElement; n = n.parentElement) {
      parts.unshift(step(n));
      if (parts[0].startsWith('#')) break;
    }
    return parts.join(' > ');
  };
  const signature = (el) => `${el.tagName.toLowerCase()}.${[...el.classList].filter((c) => !/^(is-|has-|active|selected)/.test(c)).sort().join('.')}`;
  const landmarkOf = (el) => (el.closest('header, footer, nav, [role=banner], [role=navigation], [role=contentinfo]')
    ? (el.closest('footer, [role=contentinfo]') ? 'footer' : 'header') : 'main');
  // the component an element belongs to: its nearest sectioning element (a card nested in an
  // article is its own component), else the landmark's direct child
  // Without sectioning markup (div soup), a section is one heading group: climb from the element
  // until the next ancestor would bring in another section's heading. A run of look-alike
  // siblings (a card grid) climbs as one.
  const headings = (n) => n.querySelectorAll('h1, h2, h3, h4, h5, h6, [role="heading"]').length + (/^H[1-6]$/.test(n.tagName) ? 1 : 0);
  const repeated = (n) => n.parentElement && [...n.parentElement.children].filter((c) => signature(c) === signature(n)).length >= 2;
  const STOP = new Set(['MAIN', 'HEADER', 'FOOTER', 'BODY']);
  const sectionOf = (el) => {
    const sectioning = el.parentElement?.closest('section, article, aside, nav, figure, header, footer');
    if (sectioning && sectioning !== document.body) return sectioning;
    let n = el;
    while (n.parentElement && !STOP.has(n.parentElement.tagName)) {
      const p = n.parentElement;
      const fits = headings(p) <= 1 || headings(p) === headings(n) || repeated(n);
      if (!fits) break;
      n = p;
    }
    return n;
  };
  const itemOf = (el, section) => {
    for (let n = el; n && n !== section.parentElement; n = n.parentElement) {
      const sibs = n.parentElement ? [...n.parentElement.children].filter((c) => signature(c) === signature(n)) : [];
      if (sibs.length >= 2) return { node: n, index: sibs.indexOf(n), container: n.parentElement };
    }
    return null;
  };
  // every descendant is inline text markup: an element whose whole text is one value
  const onlyPhrasing = (el) => [...el.querySelectorAll('*')].every((c) => PHRASING.has(c.tagName));
  // the DOM text, not innerText: innerText applies text-transform and drops closed <details> content
  const textOf = (el) => el.textContent.replace(/\s+/g, ' ').trim();
  const richBlock = (el) => {
    if (['BODY', 'MAIN', 'HEADER', 'FOOTER', 'NAV', 'ASIDE'].includes(el.tagName)) return false;
    const kids = [...el.children];
    // prose: unclassed paragraphs (styled slots such as p.author-name carry classes)
    return kids.length >= 2 && kids.every((c) => ['P', 'UL', 'OL', 'H2', 'H3', 'H4', 'BLOCKQUOTE'].includes(c.tagName) && !c.classList.length)
      && kids.filter((c) => c.tagName === 'P').length >= 2;
  };

  const tags = new Map();
  const unmatched = [];
  const all = (root, sel) => { try { return [...root.querySelectorAll(sel)]; } catch { return []; } };
  for (const a of annotations) {
    const roots = all(document, a.selector);
    if (!roots.length) unmatched.push(a.selector);
    for (const root of roots) {
      [root, ...root.querySelectorAll('*')].forEach((n) => { if (!tags.has(n)) tags.set(n, { component: a.component, part: null }); });
      for (const p of a.parts ?? []) {
        all(root, p.selector).forEach((hit) => [hit, ...hit.querySelectorAll('*')].forEach((n) => tags.set(n, { component: a.component, part: p.part })));
      }
    }
  }
  const out = [];
  const seen = new Set();
  const consider = (el) => {
    if (seen.has(el) || !visible(el)) return;
    const section = sectionOf(el);
    const item = itemOf(el, section);
    const r = el.getBoundingClientRect();
    const rec = {
      selector: selector(el),
      tag: el.tagName.toLowerCase(),
      cls: [...el.classList].join(' '),
      landmark: landmarkOf(el),
      section: { selector: selector(section), signature: signature(section) },
      item: item ? { container: selector(item.container), signature: signature(item.node), index: item.index, rel: selector(el, item.node) || '.' } : null,
      rel: selector(el, section) || '.',
      box: { x: Math.round(r.x + scrollX), y: Math.round(r.y + scrollY), w: Math.round(r.width), h: Math.round(r.height) },
    };
    if (el.tagName === 'IMG') {
      Object.assign(rec, { kind: 'image', src: el.currentSrc || el.src, alt: el.alt || '' });
    } else if (richBlock(el)) {
      Object.assign(rec, { kind: 'rich', html: el.innerHTML.trim(), text: textOf(el) });
      el.querySelectorAll('*').forEach((c) => seen.add(c));
    } else {
      const text = textOf(el);
      if (!text) return;
      Object.assign(rec, { kind: 'text', text });
      if (el.tagName === 'TIME' && el.dateTime) rec.datetime = el.dateTime;
      if (!onlyPhrasing(el)) return; // a container: its children are read instead
      if (el.children.length && [...el.children].some((c) => c.tagName !== 'BR')) rec.html = el.innerHTML.trim();
      el.querySelectorAll('*').forEach((c) => seen.add(c));
    }
    if (tags.has(el)) rec.stardust = tags.get(el);
    const link = el.closest('a[href]');
    if (link) rec.href = link.href; // the element's own link, or the card link wrapping it
    seen.add(el);
    out.push(rec);
  };
  const banner = banners.join(', ');
  document.querySelectorAll('body *').forEach((el) => {
    if (['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG'].includes(el.tagName.toUpperCase())) return;
    if (banner && el.closest(banner)) return;
    if (el.tagName === 'IMG' || richBlock(el)) consider(el);
    else if (TEXT_TAGS.has(el.tagName) && onlyPhrasing(el)) consider(el);
  });
  const links = [...document.querySelectorAll('a[href]')].map((a) => a.href);
  // SC Studio's markup, once an app is instrumented: records shown and fields bound
  const sc = {
    site: document.querySelector('meta[name="sc:site"]')?.content ?? null,
    bridge: Boolean([...document.scripts].find((s) => /\/bridge\.js(\?|$)/.test(s.src))),
    records: [...new Set([...document.querySelectorAll('[data-content-path]')].map((e) => e.dataset.contentPath))],
    fields: [...document.querySelectorAll('[data-content-path] [data-aue-prop], [data-content-path][data-aue-prop]')].length,
  };
  return { title: document.title, elements: out, links, sc, unmatched };
}

/**
 * Runs in the page as the server sends it (JavaScript off): for each element found with JavaScript
 * on, the selector of the same element here (same tag, same text or image), or null. The front
 * door rewrites the server's HTML at the edge, so it needs these.
 */
function locate(items) {
  const named = (c) => /^[A-Za-z][w-]*$/.test(c) && !/^(Mui|css-|jss|sc-|emotion-|chakra-|svelte-|astro-)|[_-][a-zA-Z0-9]{5,}$|d{3,}/.test(c);
  const step = (el) => {
    if (el.id && /^[A-Za-z][w-]*$/.test(el.id)) return `#${el.id}`;
    const tag = el.tagName.toLowerCase();
    const same = [...el.parentElement.children].filter((c) => c.tagName === el.tagName);
    const cls = [...el.classList].find((c) => named(c) && same.filter((x) => x.classList.contains(c)).length === 1);
    if (cls) return `${tag}.${cls}`;
    return same.length > 1 ? `${tag}:nth-of-type(${same.indexOf(el) + 1})` : tag;
  };
  const selector = (el) => {
    const parts = [];
    for (let n = el; n && n !== document.body && n !== document.documentElement; n = n.parentElement) {
      parts.unshift(step(n));
      if (parts[0].startsWith('#')) break;
    }
    return parts.join(' > ');
  };
  const norm = (t) => (t ?? '').replace(/s+/g, ' ').trim();
  const used = new Set();
  return items.map(({ tag, text, src }) => {
    const candidates = [...document.querySelectorAll(tag)].filter((el) => !used.has(el) && (src
      ? (el.getAttribute('src') ?? '').split('?')[0] === src.split('?')[0] || el.currentSrc === src || el.src === src
      : norm(el.textContent) === norm(text)));
    if (!candidates.length) return null;
    used.add(candidates[0]);
    const sel = selector(candidates[0]);
    // the selector must find this element first in the server's HTML, as HTMLRewriter would
    return document.querySelector(sel) === candidates[0] || document.querySelectorAll(sel).length === 1 ? sel : null;
  });
}

/** The page's visible text without JavaScript: what a non-rendering crawler reads. */
export function textWithoutJs(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<img\b[^>]*\balt="([^"]*)"[^>]*>/gi, ' $1 ') // crawlers read alt text
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&').replace(/&#x27;|&#39;/g, "'").replace(/&quot;/g, '"').replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Same-origin page routes worth visiting, shortest first. */
export function nextRoutes(links, origin, known) {
  return [...new Set(links
    .map((href) => { try { return new URL(href); } catch { return null; } })
    .filter((u) => u && u.origin === origin && !/\.(png|jpe?g|svg|pdf|zip|json|xml)$/i.test(u.pathname) && !u.pathname.startsWith('/api/'))
    .map((u) => u.pathname.replace(/\/+$/, '') || '/'))]
    .filter((p) => !known.has(p))
    // shallow pages first, else in the page's own order: the header's navigation comes before the footer's links
    .sort((a, b) => a.split('/').length - b.split('/').length);
}

/**
 * Where a crawl starts, and whether it follows links: given routes (a recheck of known pages) are
 * visited as they are and only them; else the start page, then the pages it links to.
 */
export const crawlPlan = (start, routes) => (routes
  ? { queue: [...new Set(routes)], follow: false }
  : { queue: [start.pathname.replace(/\/+$/, '') || '/'], follow: true });

/**
 * The first read's elements, those whose text changed by the second read marked `changing`: the
 * element at the same selector shows other text, and the first text is nowhere on the page any
 * more (text that only moved, when something was inserted above it, is not changing).
 */
export function markChanging(first, second) {
  const at = new Map(second.map((e) => [e.selector, e.text]));
  const texts = new Set(second.map((e) => e.text));
  return first.map((e) => (at.has(e.selector) && at.get(e.selector) !== e.text && !texts.has(e.text) ? { ...e, changing: true } : e));
}

/** Clicks the first consent banner's accept button that shows, if any. */
async function acceptConsent(page) {
  for (const sel of CONSENT_ACCEPT) {
    const button = page.locator(sel).first();
    if (!(await button.isVisible().catch(() => false))) continue;
    await button.click({ timeout: 2000 }).catch(() => {});
    return;
  }
}

/**
 * In the page, before its screenshot: hides consent banners still showing (one with no accept button, such
 * as a US privacy notice) and fixed overlays that read like one. Returns how many it hid.
 */
export function hideBanners(banners = []) {
  const NOTICE = /\b(cookies?|consent|do not sell|ad targeting|your privacy)\b/i;
  const out = new Set(banners.length ? document.querySelectorAll(banners.join(', ')) : []);
  for (const el of document.body.querySelectorAll('*')) {
    if (out.has(el) || getComputedStyle(el).position !== 'fixed') continue;
    const text = el.textContent ?? '';
    if (text.length < 2000 && NOTICE.test(text)) out.add(el);
  }
  out.forEach((el) => el.style.setProperty('display', 'none', 'important'));
  return out.size;
}

/**
 * Crawls `url` (and same-origin pages it links to, up to maxRoutes) into `outDir`:
 * capture.json and screenshots/<n>.png. Returns the capture.
 */
/**
 * Crawls `url` (and same-origin pages it links to, up to maxRoutes). `launch()` returns a Playwright
 * browser; `store.put(name, data)` saves capture.json and screenshots/<n>.png. Returns the capture.
 * `routes`: visit exactly these paths instead, following no links.
 */
export async function crawl(url, { launch, store, maxRoutes = MAX_ROUTES, log = () => {}, annotations = [], fetchFn = fetch, routes: only }) {
  const start = new URL(url);
  const browser = await launch();
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const noJs = await browser.newContext({ viewport: { width: 1280, height: 900 }, javaScriptEnabled: false });
  const routes = [];
  const endpoints = new Map();
  const { queue, follow } = crawlPlan(start, only);
  const known = new Set(queue);
  /** One page: read it, with JavaScript and without. Returns what it found, or null (skipped). */
  const readPage = async (route) => {
    const target = new URL(route, start.origin).href;
    const page = await context.newPage();
    try {
      page.on('response', async (res) => {
        const type = res.headers()['content-type'] ?? '';
        const req = res.request();
        if (!['fetch', 'xhr'].includes(req.resourceType()) || !type.includes('json')) return;
        const u = new URL(res.url());
        const key = `${u.origin}${u.pathname}`;
        let sample = null;
        try { sample = JSON.stringify(await res.json()).slice(0, 20000); } catch { /* not JSON after all */ }
        const prev = endpoints.get(key) ?? { url: key, method: req.method(), status: res.status(), routes: [], sample };
        if (!prev.routes.includes(route)) prev.routes.push(route);
        endpoints.set(key, prev);
      });
      // loaded, then quiet if it gets quiet: live previews, analytics and sockets keep some apps busy for good
      let res;
      try {
        // a busy or rate-limited site (429, 503): wait what it asks (else 5 s, then 15 s) and try again
        for (const wait of [...BUSY_WAITS, null]) {
          res = await page.goto(target, { waitUntil: 'load', timeout: 45000 });
          if (!res || ![429, 503].includes(res.status()) || wait == null) break;
          const asked = Number(res.headers()['retry-after']);
          await log(`${route}: the site answered ${res.status()}, trying again shortly`);
          await page.waitForTimeout(Number.isFinite(asked) && asked > 0 ? Math.min(asked * 1000, 30000) : wait);
        }
        await page.waitForLoadState('networkidle', { timeout: IDLE_MS }).catch(() => {});
      } catch (e) {
        await log(`skip ${route}: ${String(e.message).split('\n')[0]}`);
        return null;
      }
      if (!res || !res.ok()) {
        await log(`skip ${route}: HTTP ${res?.status() ?? 'no response'}`);
        return null;
      }
      await acceptConsent(page);
      await page.waitForTimeout(SETTLE_MS);
      const read = async () => {
        const inv = await page.evaluate(inventory, { annotations: annotations.filter((a) => a.route === route), banners: CONSENT_BANNERS });
        if (inv.unmatched.length) log(`stardust: on ${route}, no element matches ${inv.unmatched.join(', ')}`);
        await page.waitForTimeout(REREAD_MS);
        inv.elements = markChanging(inv.elements, (await page.evaluate(inventory, { banners: CONSENT_BANNERS })).elements);
        // the same elements in the server's HTML (JavaScript off), for the front door
        const plain = await noJs.newPage();
        await plain.goto(target, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => null);
        const ssr = await plain.evaluate(locate, inv.elements.map((e) => ({ tag: e.tag, text: e.kind === 'image' ? null : e.text, src: e.kind === 'image' ? e.src : null }))).catch(() => []);
        await plain.close();
        inv.elements.forEach((e, i) => { if (ssr[i]) e.ssrSelector = ssr[i]; });
        await page.evaluate(hideBanners, CONSENT_BANNERS).catch(() => {});
        const picture = await page.screenshot({ fullPage: true, type: 'jpeg', quality: 70 });
        const raw = await (await fetchFn(target, { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; SC-Onboard-NoJS/1.0)' } })).text();
        return { route, inv, picture, rawText: textWithoutJs(raw) };
      };
      // a consent banner can reload the page under the read: wait for the load and read once more, else skip the page
      try {
        return await read();
      } catch {
        try {
          await page.waitForLoadState('load');
          return await read();
        } catch (e) {
          await log(`skip ${route}: ${String(e.message).split('\n')[0]}`);
          return null;
        }
      }
    } finally {
      await page.close().catch(() => {});
    }
  };
  try {
    // a few pages at a time; results are kept in link order, so page numbers and screenshots stay stable
    while (queue.length && routes.length < maxRoutes) {
      const wave = queue.splice(0, Math.min(PARALLEL, maxRoutes - routes.length));
      const read = await Promise.all(wave.map(readPage));
      for (const p of read) {
        if (!p || routes.length >= maxRoutes) continue;
        const shot = `screenshots/${routes.length + 1}.jpg`;
        await store.put(shot, p.picture);
        routes.push({ route: p.route, title: p.inv.title, screenshot: shot, elements: p.inv.elements, sc: p.inv.sc, rawText: p.rawText });
        await log(`read ${p.route}: ${p.inv.elements.length} elements`);
        if (follow) for (const r of nextRoutes(p.inv.links, start.origin, known)) { known.add(r); queue.push(r); }
      }
    }
  } finally {
    await browser.close();
  }
  const result = { version: 1, url: start.href, capturedAt: new Date().toISOString(), routes, endpoints: [...endpoints.values()] };
  await store.put('capture.json', JSON.stringify(result, null, 1));
  return result;
}
