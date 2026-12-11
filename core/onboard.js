/*
 * One onboarding run, start to finish, wherever it runs (isomorphic):
 *   crawl → import (the pages, plus content JSON the app fetches in the browser) → consolidate → review
 *   → classify (core/classify.js) → assemble pages (only when asked: o.assemble) → proposal
 * What it runs on comes in:
 *   crawl(url, { maxRoutes, log, store })   core/crawl.js with a browser (Playwright, or Browser Rendering)
 *   store.put(name, data)                   the run's files (a folder, or R2)
 *   review(proposal, { log })               Claude: { proposal, applied, ignored, costUsd } (CLI or API)
 *   importApi(capture, site)                optional: a CMS import (local CLI only), else the browser's JSON
 * Writes run.json (status, log, timings, counts, AI readability, cost), capture.json, screenshots,
 * proposal.json.
 */
import { consolidate, modelCounts } from './consolidate.js';
import { mergeImports } from './merge.js';
import { assemblePages } from './pages.js';
import { classify, summaryLine } from './classify.js';
import { slugify, validateProposal } from './proposal.js';
import { readability } from './readability.js';
import { importDom } from '../importers/dom.js';
import { importEndpoints } from '../importers/json-api.js';

const SITE = /^([a-z0-9][a-z0-9-]*)\/([a-z0-9][a-z0-9-]*)$/;
export const RUN_NAME = /^[a-z0-9][a-z0-9-]*$/;

/**
 * A site name for an app, from its brand: "www.mazdausa.com" → "onboard-mazdausa",
 * "marketing-site.templates.contentful.com" → "onboard-contentful",
 * "main--wknd--aemxsc.aem.live" → "onboard-wknd".
 */
export function siteNameFor(appUrl) {
  const host = new URL(appUrl).hostname;
  const eds = /^[a-z0-9-]+?--([a-z0-9-]+?)--[a-z0-9-]+\.aem\.(live|page)$/.exec(host);
  if (eds) return `onboard-${slugify(eds[1], 40)}`;
  if (host === 'localhost' || /^[\d.]+$/.test(host)) return 'onboard-local';
  // on a hosting platform's domain, the app's own name is the label before it: "acme.vercel.app" → "onboard-acme"
  const hosted = /^(?:.+\.)?([a-z0-9-]+)\.(vercel\.app|netlify\.app|pages\.dev|workers\.dev|github\.io|onrender\.com|herokuapp\.com|fly\.dev|web\.app|firebaseapp\.com|azurestaticapps\.net|amplifyapp\.com)$/.exec(host);
  if (hosted) return `onboard-${slugify(hosted[1], 40)}`;
  const parts = host.split('.').filter((p) => !/^(www|com|co|org|net|io|ca|uk|au|de|fr|app|dev)$/.test(p));
  return `onboard-${slugify(parts.at(-1) ?? host, 40)}`;
}

/** Checks a run request and fills in defaults. Throws a readable error on bad input. */
export function runOptions(input, { org = 'aemxsc' } = {}) {
  let url;
  try { url = new URL(input.url); } catch { throw new Error('Give the app\'s full URL, like https://www.example.com/'); }
  if (!/^https?:$/.test(url.protocol)) throw new Error('The app URL must start with http:// or https://');
  // a public address has a dot ("mux-com" is a typo for "mux.com"); localhost and IP addresses are fine
  if (!url.hostname.includes('.') && url.hostname !== 'localhost' && !url.hostname.includes(':')) {
    const guess = url.hostname.replace(/-(?=[a-z]{2,6}$)/, '.');
    throw new Error(`"${url.hostname}" isn't a web address${guess !== url.hostname ? `: did you mean ${guess}?` : ''}`);
  }
  const siteText = input.site?.trim() || `${org}/${siteNameFor(url.href)}`;
  const site = SITE.exec(siteText);
  if (!site) throw new Error('The site is <org>/<site> in Experience Workspace, like aemxsc/onboard-acme');
  const name = input.name ? slugify(input.name) : slugify(`${url.hostname.replace(/^www\./, '')}${url.port ? `-${url.port}` : ''}`);
  if (/^[A-Za-z]:[\\/]|Program Files/.test(input.root ?? '')) {
    throw new Error('Git Bash turned the --root folder into a Windows path. Write it without the slash: --root my-app');
  }
  const root = input.root ? `/${slugify(String(input.root).replace(/^\//, ''))}` : `/${siteNameFor(url.href).replace(/^onboard-/, '')}`;
  return {
    url: url.href, org: site[1], site: site[2], name, root,
    pages: Math.min(Math.max(Number(input.pages) || 12, 1), 40),
    review: input.review !== false,
    repo: input.repo ? String(input.repo).trim() : null,
    appDir: input.appDir ? String(input.appDir).trim().replace(/^\/+/, '') : '.',
    createSite: Boolean(input.createSite),
    assemble: Boolean(input.assemble),
  };
}

/**
 * Page assembly (the `assemble` option): one page record per page, its sections in order. An assembly that
 * fails, or whose result isn't valid, is left out, as consolidation is. Returns the proposal to go on with.
 */
async function assemble(proposal, cap, { run, note }) {
  try {
    const a = assemblePages(proposal, { capture: cap });
    const errors = validateProposal(a.proposal);
    if (errors.length) throw new Error(errors[0]);
    const pages = (a.proposal.pages ?? []).map((x) => ({ route: x.route, path: x.path, sections: a.proposal.records.find((r) => r.path === x.path).data.sections.length }));
    run.assembly = { pages, changes: a.changes };
    await note(`Assembled ${pages.length} pages, ${pages.reduce((n, x) => n + x.sections, 0)} sections embedded`);
    return a.proposal;
  } catch (e) {
    await note(`Page assembly skipped: ${e.message}`);
    return proposal;
  }
}

/** Runs one onboarding. Returns { run, proposal }; run.json is saved as it goes (screens poll it). */
export async function onboard(o, { crawl, store, review = null, importApi = null, log = () => {}, extra = {}, consolidateFn = consolidate }) {
  const started = Date.now();
  const { domOptions = {}, ...meta } = extra; // options for the importers stay out of run.json
  const run = {
    name: o.name, url: o.url, site: `${o.org}/${o.site}`, root: o.root, repo: o.repo, appDir: o.appDir, ...meta,
    status: 'running', step: 'crawl', startedAt: new Date(started).toISOString(), log: [], timings: {}, cost: { aiUsd: 0 },
  };
  const save = () => store.put('run.json', JSON.stringify(run, null, 1));
  const note = async (line) => { run.log.push(line); log(line); await save(); };
  const step = async (name, fn) => {
    run.step = name; await save();
    const t = Date.now();
    const out = await fn();
    run.timings[name] = Date.now() - t;
    return out;
  };
  try {
    await save();
    const cap = await step('crawl', () => crawl(o.url, { maxRoutes: o.pages, log: note, store }));
    if (!cap.routes.length) {
      const refused = run.log.some((l) => /HTTP (403|429|503)\b/.test(l));
      throw new Error(refused
        ? `${new URL(o.url).host} refused the cloud browser (${run.log.find((l) => /HTTP (403|429|503)\b/.test(l)).split(': ').pop()}): its bot protection blocks Cloudflare's Browser Rendering, which SC Onboard reads pages with. The site's owner can allow it (Cloudflare lists it as a verified bot); SC Onboard doesn't get around a site's bot protection.`
        : `No page of ${o.url} could be read`);
    }
    const site = { org: o.org, site: o.site, root: o.root, name: o.name, url: o.url };
    let proposal = await step('import', async () => {
      const dom = importDom(cap, site, domOptions);
      await note(`page crawl: ${dom.models.length} candidates, ${dom.records.length} records`);
      const api = importApi ? await importApi(cap, site) : importEndpoints(cap, site);
      if (!api?.models.length) return dom;
      await note(`${api.sources[0].label}: ${api.models.length} types, ${api.records.length} entries`);
      return mergeImports(api, dom);
    });
    // one type per kind of section, list items in their section, one collection per entity
    const before = modelCounts(proposal);
    // a consolidation that fails, or whose result isn't valid, is left out: the import goes on as it is
    let consolidated = null;
    try {
      consolidated = consolidateFn(proposal);
      const errors = validateProposal(consolidated.proposal);
      if (errors.length) throw new Error(errors[0]);
    } catch (e) {
      consolidated = null;
      await note(`Consolidation skipped: ${e.message}`);
    }
    if (consolidated) {
      proposal = consolidated.proposal;
      run.consolidation = { before, after: modelCounts(proposal), pages: cap.routes.length, changes: consolidated.changes };
      await note(`Consolidated: ${before.types} → ${run.consolidation.after.types} content types, ${before.records} → ${run.consolidation.after.records} records`);
    }
    if (o.review && review) {
      proposal = await step('review', async () => {
        try {
          const r = await review(proposal, { log: note });
          run.cost.aiUsd += r.costUsd ?? 0;
          run.review = { applied: r.applied, ignored: r.ignored };
          await note(`AI review: ${r.applied.length} changes passed the checks, ${r.ignored.length} set aside ($${(r.costUsd ?? 0).toFixed(4)})`);
          return r.proposal;
        } catch (e) {
          await note(`AI review was skipped: ${e.message}`);
          return proposal;
        }
      });
    }
    // what each candidate is (Stardust decide's verdicts); page assembly follows them, otherwise they're the report
    try {
      const c = classify(proposal);
      proposal = c.proposal;
      run.classification = c.summary;
      await note(summaryLine(c.summary));
    } catch (e) {
      await note(`Classification skipped: ${e.message}`);
    }
    if (o.assemble) proposal = await assemble(proposal, cap, { run, note });
    const errors = validateProposal(proposal);
    if (errors.length) throw new Error(`The proposal isn't valid:\n- ${errors.join('\n- ')}`);
    await store.put('proposal.json', JSON.stringify(proposal, null, 1));
    run.readability = { before: readability(cap, proposal) };
    run.counts = {
      pages: cap.routes.length,
      elements: cap.routes.reduce((n, r) => n + r.elements.length, 0),
      models: proposal.models.length,
      records: proposal.records.length,
      bindings: proposal.bindings.length,
    };
    run.status = 'proposed';
    run.step = 'review';
    run.finishedAt = new Date().toISOString();
    run.timings.total = Date.now() - started;
    await note(`proposal ready: ${proposal.models.length} models, ${proposal.records.length} records, ${proposal.bindings.length} bindings in ${(run.timings.total / 1000).toFixed(0)}s`);
    return { run, proposal };
  } catch (e) {
    run.status = 'failed';
    run.error = e.message;
    run.timings.total = Date.now() - started;
    await save();
    throw e;
  }
}
