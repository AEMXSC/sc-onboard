/*
 * EW Headless page tools: what hosted/mcp.js serves over MCP, so a chat (Experience Workspace's, Claude,
 * Cursor) builds pages of a site onboarded with SC Onboard, checked as EW Headless's AI tab checks them.
 * Isomorphic; I/O is passed in:
 *   org          the only org served (env.ORG)
 *   daFetch      fetch signed in as the caller: Experience Workspace (admin.da.live), the SC API, AEM admin
 *   fetchFn      fetch with no sign-in: Claude (through compose) and a site's catalog
 *   kv           { get(key, 'json') }: the front door's config (frontdoor:<site>.<frontdoorDomain>), data sources
 *   compose      (input) => core/compose.js composePage's answer
 *
 *   records      read and written as JSON through the SC API (as Apply and drift's Take: the SC API turns them
 *                into Experience Workspace's structured content HTML and back), the model from a Helix 6 site's
 *                /.da/forms/schemas/<schemaName>.json (the standard) or its .html, the block catalog from <root>/.blocks.json
 *   writes       one per call: the record read fresh, changed, saved as a version first (when the site's
 *                versions API takes it), written once. Nothing is previewed or published.
 * Each tool returns { summary, data } (a one-line sentence and compact JSON) or throws with a status.
 */
import { SC_API, DA_ADMIN, modelFromHtml, runApply } from './apply.js';
import { composeInput } from './compose.js';
import { dataSchemaOf } from './standard.js';
import {
  parseSources, searchCatalog, sourcesKey,
} from './data-sources.js';
import {
  addBlock, fieldsOf, insertSections, missingNotes, moveBlock, pageBlocks, removeBlock, sectionsView, shownOn, updateBlock,
} from './page-edit.js';
import { saveVersion } from './versions.js';

export const EW_HEADLESS = 'https://da.live/app/aemxsc/ew-headless/workspace';
const SITE = /^[a-z0-9][a-z0-9-]*$/;
const NAME = /^[a-z0-9][a-z0-9-]*$/;
const PAGE_PATH = /^((?:\/[a-z0-9][a-z0-9-]*)*)\/pages\/[a-z0-9][a-z0-9-]*$/;
const MAX_ROOTS = 20;
const MAX_READS = 40;
const DRAFT = 'Saved as a draft in Experience Workspace: nothing was previewed or published.';

const fail = (message, status = 400) => Object.assign(new Error(message), { status });

/** The site an argument names, in the one org served. */
export function checkSite(args, org) {
  if (args?.org !== undefined && args.org !== org) throw fail(`Pages are built here for sites in ${org}`, 403);
  if (!SITE.test(args?.site ?? '')) throw fail('Give the site\'s name, e.g. "onboard-mux3"');
  return args.site;
}

/**
 * A page record's path from what an agent gives: "/mux/pages/home", with or without "/<org>/<site>" in front,
 * ".html" or ".json" after, or EW Headless's link. Only page records (<root>/pages/<name>).
 */
export function checkPath(raw, org, site) {
  let p = String(raw ?? '').trim();
  if (p.includes('#')) p = p.slice(p.indexOf('#') + 1);
  p = p.replace(/\.(html|json)$/, '').replace(/\/+$/, '');
  if (p.startsWith(`/${org}/${site}/`)) p = p.slice(org.length + site.length + 2);
  if (!PAGE_PATH.test(p)) throw fail(`Give a page record's path on ${site}, like "/mux/pages/home" (list_pages lists them)`);
  return p;
}

export const rootOf = (path) => path.slice(0, path.lastIndexOf('/pages/'));
export const workspaceLink = (org, site, path) => `${EW_HEADLESS}#/${org}/${site}${path}`;
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Runs jobs at most `limit` at a time, in order. */
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next;
      next += 1;
      out[i] = await fn(items[i]);
    }
  }));
  return out;
}

export function pageTools({
  org, frontdoorDomain, daFetch, fetchFn = fetch, kv, compose, random = Math.random,
}) {
  /** JSON from Experience Workspace as the caller; null on 404. */
  async function readJson(url, what) {
    const res = await daFetch(url, { cache: 'no-store' });
    if (res.status === 404) return null;
    if (res.status === 401) throw fail('Your Experience Workspace sign-in expired: sign in again', 401);
    if (res.status === 403) throw fail(`Your Experience Workspace sign-in can't read ${what}`, 403);
    if (!res.ok) throw fail(`Experience Workspace answered ${res.status} for ${what}`, 502);
    return res.json();
  }

  const recordUrl = (site, path) => `${SC_API}/source/${org}/${site}${path}.json`;
  const list = async (site, folder) => {
    const items = await readJson(`${DA_ADMIN}/list/${org}/${site}${folder}`, `${folder || '/'}`).catch((e) => {
      if (e.status === 401) throw e;
      return [];
    });
    return Array.isArray(items) ? items : [];
  };
  const frontdoor = (site) => (kv && frontdoorDomain ? kv.get(`frontdoor:${site}.${frontdoorDomain}`, 'json').catch(() => null) : null);
  const siteSources = async (site) => parseSources(kv ? await kv.get(sourcesKey(`${org}/${site}`), 'json').catch(() => null) : null).sources;

  /** The page record, its model and blocks, read fresh. */
  async function loadPage(args) {
    const site = checkSite(args, org);
    const path = checkPath(args.path, org, site);
    const doc = await readJson(recordUrl(site, path), path);
    if (!doc) throw fail(`No page record at ${path} on ${site}: list_pages lists the site's pages`, 404);
    if (!doc.metadata || !doc.data || typeof doc.data !== 'object') throw fail(`${path} isn't a structured content record`);
    const schemaName = doc.metadata.schemaName ?? 'page';
    if (!NAME.test(schemaName)) throw fail(`${path} has a model name this can't read: ${schemaName}`);
    const model = await readModel(site, schemaName);
    return {
      site, path, doc, data: doc.data, schemaName, blocks: pageBlocks(model),
    };
  }

  /**
   * A model as a data schema: a Helix 6 site's .json on the Source Bus (the Structured Content standard,
   * unwrapped), else its .html page.
   */
  async function readModel(site, name) {
    const json = await daFetch(`https://api.aem.live/${org}/sites/${site}/source/.da/forms/schemas/${name}.json`, { cache: 'no-store' }).catch(() => null);
    if (json?.status === 401) throw fail('Your Experience Workspace sign-in expired: sign in again', 401);
    if (json?.ok) {
      const model = await json.json().catch(() => null);
      if (!model) throw fail(`The page's model (${name}) isn't readable JSON`, 502);
      return dataSchemaOf(model);
    }
    const res = await daFetch(`${DA_ADMIN}/source/${org}/${site}/.da/forms/schemas/${name}.html`, { cache: 'no-store' });
    if (!res.ok) throw fail(`The page's model (${name}) couldn't be read: Experience Workspace answered ${res.status}`, res.status === 401 ? 401 : 502);
    let model;
    try {
      model = modelFromHtml(await res.text());
    } catch {
      model = null;
    }
    if (!model) throw fail(`The page's model (${name}) isn't readable JSON`, 502);
    return model;
  }

  /** Writes the changed record once, after saving a version of it. */
  async function save(page, data, label) {
    const version = await saveVersion({
      org, site: page.site, path: page.path, label,
    }, daFetch);
    const log = [];
    const results = await runApply([{
      op: 'record', label: `record ${page.path}`, url: recordUrl(page.site, page.path), doc: { metadata: page.doc.metadata, data },
    }], daFetch, { log: (l) => log.push(l) });
    if (!results[0]?.ok) throw fail(`Experience Workspace answered ${results[0]?.status ?? 'nothing'} when saving ${page.path}: nothing was changed`, 502);
    return version;
  }

  /** What every write answers. */
  const written = (page, before, data, version, extra) => ({
    path: page.path,
    before: before.length,
    after: data.sections.length,
    ...extra,
    version: version ? 'saved before the change (Experience Workspace › History)' : 'not saved: this site\'s versions API didn\'t take it',
    published: false,
    note: DRAFT,
    link: workspaceLink(org, page.site, page.path),
  });
  const counts = (before, after) => `${before.length} → ${after.sections.length} blocks`;
  const finish = (page) => `${DRAFT.replace(/:.*/, '')}, not published; finish it in EW Headless: ${workspaceLink(org, page.site, page.path)}`;

  return {
    async list_pages(args) {
      const site = checkSite(args, org);
      const top = await list(site, '');
      const folders = top.filter((e) => !e.ext && NAME.test(e.name ?? ''));
      const roots = [...(folders.some((f) => f.name === 'pages') ? [''] : []), ...folders.filter((f) => f.name !== 'pages').slice(0, MAX_ROOTS).map((f) => `/${f.name}`)];
      const found = (await Promise.all(roots.map(async (root) => (await list(site, `${root}/pages`))
        .filter((e) => e.ext === 'html' && NAME.test(e.name ?? '')).map((e) => `${root}/pages/${e.name}`)))).flat();
      const config = await frontdoor(site);
      const routes = new Map(Object.entries(config?.pages ?? {}).map(([route, p]) => [p?.path, route]));
      const pages = await mapLimit(found, 6, async (path) => {
        const doc = found.indexOf(path) < MAX_READS ? await readJson(recordUrl(site, path), path).catch(() => null) : null;
        return {
          path, title: doc?.data?.title ?? doc?.metadata?.title ?? '', route: doc?.data?.route ?? routes.get(path) ?? '',
        };
      });
      const summary = pages.length
        ? `${plural(pages.length, 'page record')} on ${org}/${site}: ${pages.slice(0, 6).map((p) => p.path).join(', ')}${pages.length > 6 ? '…' : ''}`
        : `No page records on ${org}/${site} (pages live at <root>/pages/<name>; the site needs SC Onboard's page builder)`;
      return { summary, data: { site: `${org}/${site}`, pages } };
    },

    async list_blocks(args) {
      const page = await loadPage(args);
      const shown = shownOn(await frontdoor(page.site), { path: page.path, route: page.data.route });
      const catalog = await readJson(`${DA_ADMIN}/source/${org}/${page.site}${rootOf(page.path)}/.blocks.json`, '.blocks.json').catch(() => null);
      const entries = Array.isArray(catalog) ? catalog : (catalog?.blocks ?? catalog?.data ?? []);
      const thumb = (name) => {
        const t = (Array.isArray(entries) ? entries : []).find((e) => e?.name === name)?.thumbnail;
        return typeof t === 'string' && /^https:\/\//.test(t) ? t : null;
      };
      const onPage = sectionsView(page.data);
      const blocks = page.blocks.map((b) => ({
        name: b.name,
        title: b.title,
        fields: fieldsOf(b.def),
        shown: shown.known ? shown.types.includes(b.name) : null,
        onPage: onPage.filter((s) => s._type === b.name).length,
        thumbnail: thumb(b.name),
      }));
      const hidden = blocks.filter((b) => b.shown === false).map((b) => b.name);
      const notes = [
        ...(shown.note ? [shown.note] : []),
        ...(hidden.length && shown.types?.length ? [`The app won't show ${hidden.join(', ')} on ${page.data.route || page.path} until it has one of each on this page (EW Headless shows the same)`] : []),
      ];
      const ok = blocks.filter((b) => b.shown).length;
      const summary = `${plural(blocks.length, 'block')} on ${page.path}${shown.known ? `: the app shows ${ok} of them there` : ''}${hidden.length && shown.types?.length ? ` (not ${hidden.join(', ')})` : ''}`;
      return {
        summary,
        data: {
          path: page.path, route: page.data.route ?? '', model: page.schemaName, blocks, ...(notes.length ? { notes } : {}),
        },
      };
    },

    async get_page(args) {
      const page = await loadPage(args);
      const sections = sectionsView(page.data);
      const { sections: _, ...rest } = page.data; // eslint-disable-line no-unused-vars
      return {
        summary: `${page.path} (${page.data.title || 'untitled'}, ${page.data.route || 'no route'}): ${plural(sections.length, 'block')}${sections.length ? `: ${sections.map((s) => s._type).join(', ')}` : ''}`,
        data: {
          path: page.path, model: page.schemaName, ...rest, sections, link: workspaceLink(org, page.site, page.path),
        },
      };
    },

    async build_page(args) {
      const page = await loadPage(args);
      const mode = args.mode === 'replace' ? 'replace' : 'add';
      const shown = shownOn(await frontdoor(page.site), { path: page.path, route: page.data.route });
      const preferred = shown.known ? page.blocks.filter((b) => shown.types.includes(b.name)) : [];
      const use = preferred.length ? preferred : page.blocks;
      const input = composeInput({
        org,
        site: page.site,
        path: page.path,
        prompt: args.prompt,
        blocks: use.map((b) => ({ name: b.name, title: b.title, schema: b.def })),
        page: { title: page.data.title, route: page.data.route },
        mode,
      });
      const answer = await compose(input);
      if (!answer.sections.length) throw fail(`The AI suggested none of this page's blocks; nothing was changed${answer.dropped.length ? ` (left out: ${answer.dropped.join('; ')})` : ''}. Try describing the section differently.`, 422);
      const before = page.data.sections ?? [];
      const { data, added } = insertSections(page.data, answer.sections, { mode, after: args.after_index, random });
      const notes = [
        ...answer.dropped.map((d) => `left out: ${d}`),
        ...missingNotes(page.blocks, data.sections, added),
        ...(!preferred.length && shown.known ? [`The app shows none of this page's blocks on ${page.data.route || page.path} yet: ${shown.note ?? 'add one of each in EW Headless first'}`] : []),
        ...(shown.known && preferred.length < page.blocks.length ? [`Built only from the blocks the app shows here; not used: ${page.blocks.filter((b) => !preferred.includes(b)).map((b) => b.name).join(', ')}`] : []),
        ...(mode === 'replace' && before.length ? [`Replaced the page's ${plural(before.length, 'block')}; the version saved before has them`] : []),
      ];
      const version = await save(page, data, `Before build_page (${mode})`);
      const blocks = added.map((i) => ({ index: i, _type: data.sections[i]._type, _key: data.sections[i]._key }));
      return {
        summary: `${mode === 'replace' ? 'Replaced the blocks of' : 'Added to'} ${page.path}: ${blocks.map((b) => b._type).join(', ')} (${counts(before, data)}). ${finish(page)}`,
        data: written(page, before, data, version, { mode, added: blocks, ...(notes.length ? { notes } : {}) }),
      };
    },

    async add_block(args) {
      const page = await loadPage(args);
      const before = page.data.sections ?? [];
      const needsSources = page.blocks.find((b) => b.name === args.type && fieldsOf(b.def).some((f) => f.type === 'data'));
      const { data, index, notes } = addBlock(page.data, page.blocks, { type: args.type, fields: args.fields ?? {}, at: args.at }, {
        random, sources: needsSources ? await siteSources(page.site) : undefined,
      });
      const shown = shownOn(await frontdoor(page.site), { path: page.path, route: page.data.route });
      if (shown.known && !shown.types.includes(args.type)) notes.push(`The app doesn't show ${args.type} on ${page.data.route || page.path} until it has one there to copy (list_blocks says which it shows)`);
      const version = await save(page, data, `Before add_block ${args.type}`);
      const { _key: key } = data.sections[index];
      return {
        summary: `Added ${args.type} at ${index} on ${page.path} (${counts(before, data)}). ${finish(page)}`,
        data: written(page, before, data, version, { added: { index, _type: args.type, _key: key }, ...(notes.length ? { notes } : {}) }),
      };
    },

    async update_block(args) {
      const page = await loadPage(args);
      const before = page.data.sections ?? [];
      const current = before[args.index] ?? before.find((s) => s?._key === args.key);
      const needsSources = page.blocks.find((b) => b.name === current?._type && fieldsOf(b.def).some((f) => f.type === 'data'));
      const { data, index, notes } = updateBlock(page.data, page.blocks, { index: args.index, key: args.key, fields: args.fields }, {
        sources: needsSources ? await siteSources(page.site) : undefined,
      });
      const version = await save(page, data, `Before update_block ${index}`);
      const s = data.sections[index];
      return {
        summary: `Changed ${s._type} at ${index} on ${page.path} (${counts(before, data)}). ${finish(page)}`,
        data: written(page, before, data, version, { updated: { index, _type: s._type, _key: s._key ?? null }, ...(notes.length ? { notes } : {}) }),
      };
    },

    async remove_block(args) {
      const page = await loadPage(args);
      const before = page.data.sections ?? [];
      const { data, removed } = removeBlock(page.data, { index: args.index, key: args.key });
      const version = await save(page, data, `Before remove_block ${removed.index}`);
      return {
        summary: `Removed ${removed._type} at ${removed.index} from ${page.path} (${counts(before, data)}). ${finish(page)}`,
        data: written(page, before, data, version, { removed }),
      };
    },

    async move_block(args) {
      const page = await loadPage(args);
      const before = page.data.sections ?? [];
      const { data, from, to } = moveBlock(page.data, { index: args.index, key: args.key, to: args.to });
      const version = await save(page, data, `Before move_block ${from} → ${to}`);
      return {
        summary: `Moved ${data.sections[to]._type} from ${from} to ${to} on ${page.path} (${counts(before, data)}). ${finish(page)}`,
        data: written(page, before, data, version, { moved: { from, to, _key: data.sections[to]._key ?? null } }),
      };
    },

    async search_products(args) {
      const site = checkSite(args, org);
      const sources = await siteSources(site);
      const catalogs = sources.filter((s) => s.kind === 'aco');
      const source = args.source ? sources.find((s) => s.id === args.source) : catalogs[0];
      if (!source) {
        throw fail(sources.length
          ? `No catalog "${args.source}" on ${site}: ${catalogs.map((s) => s.id).join(', ') || 'it has none to search'}`
          : `${site} has no data sources: an admin adds them (docs/data-sources.md)`, 404);
      }
      const r = await searchCatalog(source, { phrase: args.phrase, category: args.category, limit: args.limit }, fetchFn);
      const skus = r.items.map((i) => i.sku).filter(Boolean);
      return {
        summary: `${plural(r.items.length, 'product')} of ${r.total} from ${source.title}${skus.length ? `; to show them, set a featured-products block's products field to data.value` : ''}`,
        data: {
          source: source.id,
          total: r.total,
          items: r.items,
          categories: r.categories.slice(0, 20),
          ...(skus.length ? { value: { source: source.id, query: { skus } } } : {}),
        },
      };
    },
  };
}
