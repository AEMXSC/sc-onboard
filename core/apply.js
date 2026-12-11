/*
 * Writes an approved proposal to Experience Workspace: models, records, preview and publish.
 * planApply() is pure: the list of writes, so the CLI's dry run and the Onboard screen show
 * exactly what will happen. runApply() does them with a fetch you pass in (Node: a bearer
 * token; the screen: the da.live SDK's daFetch, the author's own sign-in).
 *
 * Endpoints, as AEMXSC/sc-studio and AEMXSC/wknd-next use them:
 *   models    POST https://admin.da.live/source/<org>/<site>/.da/forms/schemas/<name>.html  (form data)
 *             with schema "standard" on a Source Bus (Helix 6) site, the document schema as
 *             POST https://api.aem.live/<org>/sites/<site>/source/.da/forms/schemas/<name>.json (JSON)
 *   records   PUT  https://sc-api.adobeaem.workers.dev/source/<org>/<site><path>.json      (JSON)
 *   publish   POST the same record URL (previews and publishes it, and reindexes it)
 *   index     POST https://sc-api.adobeaem.workers.dev/<tier>/<org>/<site>/query.json   once per site, only when asked
 */
import { approved, danglingReferences, validateProposal } from './proposal.js';
import { leafKinds, valuesAt } from './schema-map.js';
import { isDocumentSchema, standardRecord, standardSchema } from './standard.js';
import { authorOrigin, damTarget, uploadToAem } from './aem-assets.js';

export const DA_ADMIN = 'https://admin.da.live';
export const SC_API = 'https://sc-api.adobeaem.workers.dev';
export const DA_CONTENT = 'https://content.da.live';

/**
 * Preview and publish on the admin API: Source Bus (Helix 6) sites take them on api.aem.live, the
 * others on admin.hlx.page (as AEMXSC/sc-studio record-helpers.js aemAdminUrl).
 */
export function aemAdminUrl(route, { org, site, path }, sourceBus) {
  return sourceBus
    ? `https://api.aem.live/${org}/sites/${site}/${route}${path}`
    : `https://admin.hlx.page/${route}/${org}/${site}/main${path}`;
}

/** A published image's public address: the media bus file its aem.live path redirects to. */
export async function publicMediaUrl({ org, site, path }, fetchPublic = fetch) {
  const live = `https://main--${site}--${org}.aem.live${path}`;
  const res = await fetchPublic(live, { method: 'HEAD', redirect: 'manual' });
  const to = res.headers.get('location');
  return to ? new URL(to, live).href : live;
}

const escapeHtml = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** A model as its Experience Workspace page (as SC Model Editor and sc-studio's scripts save it). */
export function modelToHtml(schema) {
  return `<body><header></header><main><div><pre><code>${escapeHtml(JSON.stringify(schema, null, 2))}</code></pre></div></main><footer></footer></body>`;
}

/** A model's JSON from its page, or null. */
export function modelFromHtml(html) {
  const code = /<code>([\s\S]*?)<\/code>/.exec(html ?? '')?.[1];
  if (!code) return null;
  return JSON.parse(code.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&'));
}

/**
 * The shape to write a site's models in: "standard" (core/standard.js), unless the site already has
 * models in the older one (data schemas), which it keeps, so one site never mixes the two. A Helix 6
 * site's standard models are .json; elsewhere both are .html, so one is read to tell them apart.
 */
export async function schemaFormatOf({ org, site }, fetchFn, sourceBus) {
  const folder = '.da/forms/schemas';
  const res = await fetchFn(sourceBus ? `https://api.aem.live/${org}/sites/${site}/source/${folder}/` : `${DA_ADMIN}/list/${org}/${site}/${folder}`, { cache: 'no-store' });
  if (res.status === 404) return 'standard'; // no models yet
  if (!res.ok) throw new Error(`Listing the site's models returned HTTP ${res.status}`);
  const files = (await res.json()).map((i) => (i.ext ? `${i.name}.${i.ext}` : i.name));
  const html = files.filter((f) => f.endsWith('.html'));
  if (!html.length || (sourceBus && files.some((f) => f.endsWith('.json')))) return 'standard';
  if (sourceBus) return 'legacy';
  const page = await fetchFn(`${DA_ADMIN}/source/${org}/${site}/${folder}/${html[0]}`, { cache: 'no-store' });
  if (!page.ok) throw new Error(`Reading the site's model ${html[0]} returned HTTP ${page.status}`);
  return isDocumentSchema(modelFromHtml(await page.text())) ? 'standard' : 'legacy';
}

/** The image values of a record: [pointer, url] for image fields, list items included. */
export function imageValues(model, data) {
  return leafKinds(model.schema).filter(([, kind]) => kind === 'image').flatMap(([leaf]) => valuesAt(data, leaf))
    .filter(([, url]) => typeof url === 'string' && /^https?:\/\//.test(url));
}

/** A file name for an image URL: its last segment, or its path as a slug, with an extension. */
export function assetFileName(url) {
  const u = new URL(url);
  const last = u.pathname.split('/').filter(Boolean).at(-1) ?? 'image';
  if (/\.(jpe?g|png|gif|webp|avif|svg)$/i.test(last)) return last.toLowerCase();
  return `${u.pathname.split('/').filter(Boolean).join('-').toLowerCase().replace(/[^a-z0-9-]+/g, '-') || 'image'}.jpg`;
}

/** Copies of a record's images into its own media folder (<folder>/.<record>/<file>), as EW's form stores uploads. */
function assetOps(p, r, assets, aemRepo, publishImages) {
  const model = p.models.find((m) => m.name === r.model);
  const parent = r.path.slice(0, r.path.lastIndexOf('/'));
  const record = r.path.slice(parent.length + 1);
  const seen = new Set();
  return imageValues(model, r.data).filter(([, url]) => !seen.has(url) && seen.add(url)).map(([, url]) => {
    if (assets === 'aem') {
      const t = damTarget(p, r, assetFileName(url));
      return { op: 'aem-asset', label: `AEM Assets ${t.path}`, from: url, author: authorOrigin(aemRepo), folder: t.folder, file: t.file, url: `${authorOrigin(aemRepo)}${t.path}`, record: r.path };
    }
    return {
      op: 'asset',
      label: `image ${parent}/.${record}/${assetFileName(url)}`,
      from: url,
      url: `${DA_ADMIN}/source/${p.site.org}/${p.site.site}${parent}/.${record}/${assetFileName(url)}`,
      record: r.path,
      ...(publishImages ? { web: { org: p.site.org, site: p.site.site, path: `${parent}/.${record}/${assetFileName(url)}` } } : {}),
    };
  });
}

/**
 * The writes for a proposal, in order. Options:
 *   publish (default true), buildIndex (default false),
 *   assets: "ew" (default: copy images into Experience Workspace) | "aem" (AEM Assets: needs aemRepo,
 *           the author repository) | "keep" (keep the original URLs)
 *   schema: "legacy" (default: data schemas, as SC Studio's image cards and the front door read them) |
 *           "standard" (the SC SDK's document schemas and { src, alt } images: core/standard.js)
 *   sourceBus: the site is on Helix 6 (a standard model is then its .json on the Source Bus)
 */
export function planApply(proposal, { publish = true, buildIndex = false, assets = 'ew', aemRepo = null, schema = 'legacy', sourceBus = false } = {}) {
  if (!['ew', 'aem', 'keep'].includes(assets)) throw new Error('assets must be "ew", "aem" or "keep"');
  if (!['legacy', 'standard'].includes(schema)) throw new Error('schema must be "legacy" or "standard"');
  if (assets === 'aem') authorOrigin(aemRepo); // a readable error before anything is planned
  const errors = validateProposal(proposal);
  if (errors.length) throw new Error(`The proposal isn't valid:\n- ${errors.join('\n- ')}`);
  const p = approved(proposal);
  const { org, site } = p.site;
  const standard = schema === 'standard';
  const ops = p.models.map((m) => ({
    op: 'model',
    label: `model ${m.name}`,
    ...(standard && sourceBus
      ? { url: `https://api.aem.live/${org}/sites/${site}/source/.da/forms/schemas/${m.name}.json`, format: 'json' }
      : { url: `${DA_ADMIN}/source/${org}/${site}/.da/forms/schemas/${m.name}.html` }),
    schema: standard ? standardSchema(m) : { title: m.title, ...m.schema },
  }));
  const models = new Map(p.models.map((m) => [m.name, m]));
  for (const r of p.records) {
    const url = `${SC_API}/source/${org}/${site}${r.path}.json`;
    if (assets !== 'keep') ops.push(...assetOps(p, r, assets, aemRepo, publish));
    const data = standard ? standardRecord(models.get(r.model), r.data) : r.data;
    ops.push({ op: 'record', label: `record ${r.path}`, url, doc: { metadata: { schemaName: r.model, title: r.title }, data } });
    if (publish) ops.push({ op: 'publish', label: `publish ${r.path}`, url });
  }
  if (buildIndex) {
    for (const tier of ['preview', 'live']) {
      ops.push({ op: 'index', label: `build ${tier} index`, url: `${SC_API}/${tier}/${org}/${site}/query.json` });
    }
  }
  return ops;
}

/** An image left at the app's URL (not copied): written as is, and said so. */
function keptImage(o, status, log, why) {
  log(`kept ${status} ${o.label}: ${why}; the record keeps the app's URL`);
  return { label: o.label, status, ok: true, kept: o.from };
}

/**
 * The records Apply's writes would reference that it doesn't write and that aren't in Experience
 * Workspace either: [{ from, to }]. Apply refuses those (a reference to nothing); a reference to a
 * record already there is fine.
 */
export async function missingReferences(proposal, fetchFn, { timeoutMs = 15000 } = {}) {
  const { org, site } = proposal.site;
  const dangling = danglingReferences(proposal);
  const there = new Map();
  for (const to of new Set(dangling.map((d) => d.to))) {
    // GET: the source API answers HEAD with 405
    const res = await fetchFn(`${SC_API}/source/${org}/${site}${to}.json`, { cache: 'no-store', signal: AbortSignal.timeout(timeoutMs) });
    await res.body?.cancel();
    if (res.status !== 404 && !res.ok) throw new Error(`Checking the referenced record ${to} returned HTTP ${res.status}`);
    there.set(to, res.ok);
  }
  return dangling.filter((d) => !there.get(d.to));
}

const sameJson = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/**
 * What already exists where the plan writes: { backups: { url: text }, conflicts: [label] }.
 * A conflict is an existing model with a different schema: apply stops unless overwrite is set.
 */
export async function checkExisting(ops, fetchFn, { concurrency = 8, timeoutMs = 15000, onProgress = () => {} } = {}) {
  const backups = {};
  const conflicts = [];
  const todo = ops.filter((x) => x.op === 'model' || x.op === 'record');
  let done = 0;
  const check = async (o) => {
    const res = await fetchFn(o.url, { cache: 'no-store', signal: AbortSignal.timeout(timeoutMs) })
      .catch((e) => { throw new Error(`${o.label}: reading what's there ${e.name === 'TimeoutError' ? 'took too long' : `failed (${e.message})`}`); });
    done += 1;
    await onProgress({ done, total: todo.length });
    if (res.status === 404) return;
    if (!res.ok) throw new Error(`${o.label}: reading what's there returned HTTP ${res.status}`);
    const text = await res.text();
    backups[o.url] = text;
    if (o.op === 'model' && !sameJson(o.format === 'json' ? JSON.parse(text) : modelFromHtml(text), o.schema)) conflicts.push(o.label);
  };
  for (let i = 0; i < todo.length; i += concurrency) await Promise.all(todo.slice(i, i + concurrency).map(check));
  return { backups, conflicts };
}

/** A copy of data with every string equal to a key of `moved` replaced by its value. */
function relink(value, moved) {
  if (typeof value === 'string') return moved.get(value) ?? value;
  if (Array.isArray(value)) return value.map((v) => relink(v, moved));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, relink(v, moved)]));
  return value;
}

/**
 * Does the writes. Stops at the first failure; returns [{ label, status, ok }].
 * `fetchFn` writes to Experience Workspace (signed in); `download` reads the app's images (no sign-in).
 * A copied image's new address replaces the original in its record before the record is written.
 */
export async function runApply(ops, fetchFn, { log = () => {}, download = fetch, aemFetch = null, putFetch = fetch, sourceBus = false } = {}) {
  const results = [];
  const moved = new Map(); // record path → Map(original URL → EW URL)
  for (const o of ops) {
    let init;
    let doc = o.doc;
    if (o.op === 'aem-asset') {
      if (!aemFetch) throw new Error('AEM Assets needs an AEM token (AEM_TOKEN)');
      try {
        const src = await download(o.from);
        if (!src.ok) throw new Error(`downloading ${o.from} returned HTTP ${src.status}`);
        const href = await uploadToAem({ author: o.author, folder: o.folder, file: o.file, bytes: new Uint8Array(await src.arrayBuffer()), mimeType: src.headers.get('content-type') ?? 'image/jpeg' }, aemFetch, { putFetch });
        if (!moved.has(o.record)) moved.set(o.record, new Map());
        moved.get(o.record).set(o.from, href);
        results.push({ label: o.label, status: 201, ok: true });
        log(`ok   201 ${o.label}`);
        continue;
      } catch (e) {
        results.push({ label: o.label, status: 0, ok: false });
        log(`FAIL ${o.label}: ${e.message}`);
        break;
      }
    }
    if (o.op === 'asset') {
      const src = await download(o.from);
      if (!src.ok) {
        results.push(keptImage(o, src.status, log, `the app answered ${src.status}`));
        continue;
      }
      const body = new FormData();
      body.append('data', new Blob([await src.arrayBuffer()], { type: src.headers.get('content-type') ?? 'image/jpeg' }));
      init = { method: 'POST', body };
    } else if (o.op === 'model' && o.format === 'json') {
      // the Source Bus takes the document itself
      init = { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(o.schema, null, 2) };
    } else if (o.op === 'model') {
      const body = new FormData();
      body.append('data', new Blob([modelToHtml(o.schema)], { type: 'text/html' }));
      init = { method: 'POST', body };
    } else if (o.op === 'record') {
      const path = o.label.replace(/^record /, '');
      doc = moved.has(path) ? { ...o.doc, data: relink(o.doc.data, moved.get(path)) } : o.doc;
      init = { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(doc) };
    } else {
      init = { method: 'POST' };
    }
    const res = await fetchFn(o.url, init);
    // an image EW won't take (an SVG, a type it refuses): the record keeps the app's URL
    if (o.op === 'asset' && res.status >= 400 && res.status < 500 && ![401, 403].includes(res.status)) {
      results.push(keptImage(o, res.status, log, `Experience Workspace answered ${res.status}`));
      continue;
    }
    if (o.op === 'asset' && res.ok) {
      // EW's own address needs a sign-in (an org with access control answers 401). Publishing the
      // image puts it on the public media bus; the record holds that address.
      let href = (await res.json().catch(() => null))?.source?.contentUrl ?? o.url.replace(`${DA_ADMIN}/source/`, `${DA_CONTENT}/`);
      if (o.web) {
        for (const tier of ['preview', 'live']) {
          const pub = await fetchFn(aemAdminUrl(tier, o.web, sourceBus), { method: 'POST' });
          if (!pub.ok) {
            results.push({ label: `${tier} ${o.label}`, status: pub.status, ok: false });
            log(`FAIL ${pub.status} ${tier} ${o.label}`);
            return results;
          }
        }
        href = await publicMediaUrl(o.web, download);
      }
      if (!moved.has(o.record)) moved.set(o.record, new Map());
      moved.get(o.record).set(o.from, href);
    }
    const result = { label: o.label, status: res.status, ok: res.ok };
    results.push(result);
    log(`${res.ok ? 'ok  ' : 'FAIL'} ${res.status} ${o.label}`);
    if (res.status === 401) throw new Error('401: the sign-in expired. Sign in again and rerun.');
    if (!res.ok) break;
  }
  return results;
}

/** Runs async jobs, at most `limit` at a time. Stops starting new ones once `stop()` is true. */
async function pool(jobs, limit, stop) {
  const queue = [...jobs];
  const workers = Array.from({ length: Math.min(limit, queue.length) }, async () => {
    while (queue.length && !stop()) await queue.shift()();
  });
  await Promise.all(workers);
}

/**
 * The writes in the order they must run, for writers working side by side: the models (first), the
 * records' own chains (an image, its record, its publish stay together) dealt into `groups`, and the
 * index (last). Each group can run in its own Worker request.
 */
export function splitWrites(ops, groups) {
  const chains = new Map();
  for (const o of ops.filter((x) => x.op !== 'model' && x.op !== 'index')) {
    const key = o.record ?? o.label.replace(/^\S+ /, '');
    if (!chains.has(key)) chains.set(key, []);
    chains.get(key).push(o);
  }
  const shards = Array.from({ length: Math.max(1, Math.min(groups, chains.size)) }, () => []);
  [...chains.values()].forEach((c, i) => shards[i % shards.length].push(...c));
  return { models: ops.filter((o) => o.op === 'model'), shards: shards.filter((s) => s.length), index: ops.filter((o) => o.op === 'index') };
}

/** fetch that tries again after a wait on "not there yet" answers (a site made seconds ago isn't indexed at once). */
export const retrying = (fetchFn, waits = [3000, 8000, 15000]) => async (url, init) => {
  let res = await fetchFn(url, init);
  for (const wait of waits) {
    if (res.ok || ![404, 429, 500, 502, 503].includes(res.status)) return res;
    await new Promise((r) => { setTimeout(r, wait); });
    res = await fetchFn(url, init);
  }
  return res;
};

/**
 * Does the writes in parallel where they don't depend on each other: models first, then each
 * record's own chain (its images, the record, its publish) beside the others, then the index once
 * everything else worked. `onProgress({ done, total, label, ok })` after every write.
 */
export async function applyAll(ops, fetchFn, { concurrency = 6, onProgress = () => {}, log = () => {}, ...opts } = {}) {
  const total = ops.length;
  const results = [];
  let done = 0;
  let failed = false;
  const tracked = (line) => {
    log(line);
    const m = /^(ok {2}|FAIL) ?\S* (.*)$/.exec(line);
    if (m) { done += 1; onProgress({ done, total, label: m[2], ok: m[1].startsWith('ok') }); }
  };
  const chain = async (part, f = fetchFn) => {
    const rs = await runApply(part, f, { ...opts, log: tracked });
    results.push(...rs);
    if (rs.length !== part.length || rs.some((r) => !r.ok)) failed = true;
  };
  const models = ops.filter((o) => o.op === 'model');
  const index = ops.filter((o) => o.op === 'index');
  const chains = new Map();
  for (const o of ops.filter((x) => x.op !== 'model' && x.op !== 'index')) {
    const key = o.record ?? o.label.replace(/^\S+ /, '');
    if (!chains.has(key)) chains.set(key, []);
    chains.get(key).push(o);
  }
  await pool(models.map((m) => () => chain([m])), concurrency, () => failed);
  if (!failed) await pool([...chains.values()].map((c) => () => chain(c)), concurrency, () => failed);
  if (!failed && index.length) await chain(index, retrying(fetchFn, opts.retryWaits));
  return results;
}
