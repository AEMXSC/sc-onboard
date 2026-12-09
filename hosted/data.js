/*
 * Data-bound blocks' API (core/data-sources.js), over the site's sources in KV (data-sources:<org>/<site>):
 *   GET  /api/data/:org/:site/sources   signed in   { sources: [{ id, kind, title, queries }] } (no endpoints, no headers)
 *   POST /api/data/:org/:site/search    signed in   { source, phrase?, category?, limit? } → { items, total, categories }
 *   POST /api/data/:org/:site/resolve   public      { fields: [{ source, query }] } (at most 20) → { results: [{ items, stale?, error? }] }
 * resolve is getPage's (an app's server, no sign-in): read-only, only the site's own sources, cached 5 minutes (in
 * memory and the Cache API), and a source's last value while it fails. The picker in EW Headless uses all three.
 */
import {
  createResolver, memoryCache, parseSources, publicSources, resolveValue, responseCache, searchCatalog, sourcesKey, tieredCache,
} from '../core/data-sources.js';

const SITE = /^[a-z0-9][a-z0-9-]*$/;
const MAX_FIELDS = 20;
const MAX_BODY = 64 * 1024;
const memory = memoryCache();

const fail = (message, status) => Object.assign(new Error(message), { status });
const reply = (body, cache = 'no-store') => Response.json(body, { headers: { 'Cache-Control': cache } });

async function readBody(request) {
  const text = await request.text();
  if (text.length > MAX_BODY) throw fail('The request is too large', 413);
  try {
    return JSON.parse(text || '{}');
  } catch {
    throw fail('Send the request as JSON', 400);
  }
}

async function sourcesOf(env, org, site) {
  const { sources, problems } = parseSources(await env.KV.get(sourcesKey(`${org}/${site}`), 'json'));
  if (problems.length) console.warn(`data ${org}/${site}: sources left out: ${problems.join('; ')}`);
  return sources;
}

const resolverFor = (org, site, fetchFn) => createResolver({
  fetchFn,
  cache: globalThis.caches?.default ? tieredCache(memory, responseCache(globalThis.caches.default, `https://sc-data.internal/${org}/${site}`)) : memory,
});

/** parts: ['api', 'data', org, site, action]; signedIn() proves the caller's EW sign-in (worker.js's ewUser). */
export async function dataApi(request, env, parts, { signedIn, fetchFn = fetch }) {
  const [, , org, site, action] = parts;
  if (org !== env.ORG || !SITE.test(site ?? '')) throw fail(`Data sources are read here for sites in ${env.ORG}`, 403);
  const route = `${request.method} ${action}`;
  if (route === 'GET sources') {
    await signedIn();
    return reply({ sources: publicSources(await sourcesOf(env, org, site)) });
  }
  if (route === 'POST search') {
    await signedIn();
    const body = await readBody(request);
    const source = (await sourcesOf(env, org, site)).find((s) => s.id === body.source);
    if (!source) throw fail(`No data source "${body.source}" on ${org}/${site}`, 404);
    return reply(await searchCatalog(source, body, fetchFn));
  }
  if (route === 'POST resolve') {
    const { fields } = await readBody(request);
    if (!Array.isArray(fields) || fields.length > MAX_FIELDS) throw fail(`Send fields: [{ source, query }], at most ${MAX_FIELDS}`, 400);
    const sources = await sourcesOf(env, org, site);
    const { resolve } = resolverFor(org, site, fetchFn);
    const results = await Promise.all(fields.map(async (f) => {
      const { items, stale, error } = await resolveValue({ source: String(f?.source ?? ''), query: f?.query ?? {} }, sources, resolve);
      return { items, ...(stale ? { stale } : {}), ...(error ? { error } : {}) };
    }));
    console.log(`data ${org}/${site}: ${fields.length} fields, ${results.filter((r) => r.error).length} with an error`);
    return reply({ results }, 'public, max-age=60');
  }
  throw fail('Not found', 404);
}
