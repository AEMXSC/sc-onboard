/*
 * Front door coverage for the run report: what each bound page of a front door shows marked for
 * SC Studio. Read from KV (the browser's beacon, frontdoor/worker.js), and measured after Apply by
 * loading each bound page of the public front door in Browser Rendering (no sign-in needed).
 */
import { coverageKey, coverageOf, saveCoverage } from '../frontdoor/worker.js';

const WAIT_MS = 15000; // marking is given this long to settle
const EVERY_MS = 1000;

/** The latest coverage of each bound route of a front door: { route: { records, fields, at, missing } }. */
export async function readCoverage(kv, host) {
  const config = await kv.get(`frontdoor:${host}`, 'json');
  const routes = Object.keys(config?.routes ?? {});
  const found = await Promise.all(routes.map((r) => kv.get(coverageKey(host, r), 'json')));
  return Object.fromEntries(routes.map((r, i) => [r, found[i]]).filter(([, c]) => c));
}

// in the page
const markedCount = () => document.querySelectorAll('[data-content-path]').length;
const marked = () => ({
  paths: [...document.querySelectorAll('[data-content-path]')].map((e) => e.getAttribute('data-content-path')),
  fields: [...document.querySelectorAll('[data-aue-prop]')].map((e) => [e.parentElement?.closest('[data-content-path]')?.getAttribute('data-content-path') ?? null, e.getAttribute('data-aue-prop')]),
});

/**
 * Loads each route with bindings ({ route: bindings }) of https://<host>, waits until its marks stop
 * growing (WAIT_MS at most), and saves its coverage as the beacon would. Returns a log line per route.
 */
export async function verifyCoverage(host, routes, { launch, kv }) {
  const browser = await launch();
  const lines = [];
  try {
    for (const [route, bindings] of Object.entries(routes)) {
      if (!bindings.length) continue;
      const page = await browser.newPage();
      try {
        const res = await page.goto(`https://${host}${route}`, { waitUntil: 'load', timeout: 30000 });
        // not served (no config yet, an error) or served as it came after an error: nothing to measure
        if (!res?.ok() || res.headers()['x-sc-frontdoor-error']) {
          lines.push(`coverage ${route}: couldn't check (HTTP ${res?.status() ?? 'no response'})`);
          continue;
        }
        await page.waitForLoadState('networkidle', { timeout: 3000 }).catch(() => {});
        // marking is done when the marks stop growing; none yet (a page rendered in the browser) is not done
        for (let last = -1, end = Date.now() + WAIT_MS; Date.now() < end;) {
          const n = await page.evaluate(markedCount);
          if (n === last && n > 0) break;
          last = n;
          await page.waitForTimeout(EVERY_MS);
        }
        const { paths, fields } = await page.evaluate(marked);
        const c = await saveCoverage(kv, host, route, coverageOf(bindings, paths, fields));
        lines.push(`coverage ${route}: ${c.records.found}/${c.records.expected} records`);
      } catch (e) {
        lines.push(`coverage ${route}: couldn't check (${String(e.message).split('\n')[0]})`);
      } finally {
        await page.close().catch(() => {});
      }
    }
  } finally {
    await browser.close();
  }
  return lines;
}
