/*
 * One onboarding run, start to finish, for the CLI and the Onboard screen alike:
 *   crawl → DOM import → (CMS import + merge) → Claude review → proposal.json
 * Writes runs/<name>/: capture.json, screenshots/, proposal.json and run.json (status, timings,
 * counts, AI readability and cost: what one onboarding costs to run).
 * Credentials (a CMS token) are used in memory only and never written.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { mergeImports } from '../core/merge.js';
import { slugify, validateProposal } from '../core/proposal.js';
import { readability } from '../core/readability.js';
import { importContentful, readSpace } from '../importers/contentful.js';
import { importContentstack, readStack } from '../importers/contentstack.js';
import { importEndpoints, importSanity } from '../importers/json-api.js';
import { importDom } from '../importers/dom.js';
import { readStardust } from '../importers/stardust.js';
import { capture } from './capture.mjs';
import { refine } from './refine.mjs';

export const RUNS = resolve(process.env.SC_ONBOARD_RUNS ?? 'runs');
const SITE = /^([a-z0-9][a-z0-9-]*)\/([a-z0-9][a-z0-9-]*)$/;

export const runDir = (name) => {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(name ?? '')) throw new Error('A run name is lowercase letters, digits and dashes');
  return join(RUNS, name);
};

export async function readJson(file, fallback) {
  try { return JSON.parse(await readFile(file, 'utf8')); } catch { return fallback; }
}

/** A CMS connection, checked. Tokens and keys are kept in memory only. */
function cmsOptions(c) {
  if (!c?.kind) return null;
  const s = (v) => (v == null ? '' : String(v).trim());
  if (c.kind === 'contentful') {
    if (!s(c.space) || !s(c.token)) throw new Error('Contentful needs a space id and a delivery token');
    return { kind: 'contentful', space: s(c.space), environment: s(c.environment) || 'master', baseUrl: s(c.baseUrl) || undefined, token: s(c.token) };
  }
  if (c.kind === 'contentstack') {
    if (!s(c.apiKey) || !s(c.token) || !s(c.environment)) throw new Error('Contentstack needs the stack API key, a delivery token and the environment');
    return { kind: 'contentstack', apiKey: s(c.apiKey), token: s(c.token), environment: s(c.environment), baseUrl: s(c.baseUrl) || undefined };
  }
  if (c.kind === 'sanity') {
    if (!/^[a-z0-9]+$/.test(s(c.projectId))) throw new Error('Sanity needs its project id (lowercase letters and digits)');
    return { kind: 'sanity', projectId: s(c.projectId), dataset: s(c.dataset) || 'production', token: s(c.token) || undefined };
  }
  throw new Error(`Unknown content source "${c.kind}"`);
}

/** What a CMS connection says about itself in run.json: never its token or key. */
const cmsLabel = (c) => c && Object.fromEntries(Object.entries(c).filter(([k]) => !['token', 'apiKey'].includes(k)));

/** Checks a run request and fills in defaults. Throws a readable error on bad input. */
export function runOptions(input) {
  let url;
  try { url = new URL(input.url); } catch { throw new Error('Give the app\'s full URL, like http://localhost:3000/'); }
  if (!/^https?:$/.test(url.protocol)) throw new Error('The app URL must start with http:// or https://');
  const site = SITE.exec(input.site ?? '');
  if (!site) throw new Error('The site is <org>/<site> in Experience Workspace, like aemxsc/my-site');
  const name = input.name ? slugify(input.name) : slugify(`${url.hostname.replace(/^www\./, '')}${url.port ? `-${url.port}` : ''}`);
  if (/^[A-Za-z]:[\\/]|Program Files/.test(input.root ?? '')) {
    throw new Error('Git Bash turned the --root folder into a Windows path. Write it without the slash: --root my-app');
  }
  const root = input.root ? `/${slugify(String(input.root).replace(/^\//, ''))}` : `/${name}`;
  const cms = cmsOptions(input.cms);
  return {
    url: url.href, org: site[1], site: site[2], name, root, cms,
    pages: Math.min(Math.max(Number(input.pages) || 12, 1), 40),
    review: input.review !== false,
    stardust: input.stardust ? String(input.stardust) : null,
    repo: input.repo ? String(input.repo).trim() : null,
    appDir: input.appDir ? String(input.appDir).trim().replace(/^\/+/, '') : '.',
    model: input.model || 'sonnet',
  };
}

/** Runs one onboarding. `report(status)` is called as it goes (the screen polls run.json). */
export async function runOnboarding(input, { log = () => {} } = {}) {
  const o = runOptions(input);
  const dir = runDir(o.name);
  await mkdir(dir, { recursive: true });
  const started = Date.now();
  const run = {
    name: o.name, url: o.url, site: `${o.org}/${o.site}`, root: o.root, cms: cmsLabel(o.cms), repo: o.repo, appDir: o.appDir,
    status: 'running', step: 'crawl', startedAt: new Date(started).toISOString(), log: [], timings: {}, cost: { aiUsd: 0 },
  };
  const save = () => writeFile(join(dir, 'run.json'), JSON.stringify(run, null, 1));
  const note = async (line) => { run.log.push(line); log(line); await save(); };
  const step = async (name, fn) => {
    run.step = name; await save();
    const t = Date.now();
    const out = await fn();
    run.timings[name] = Date.now() - t;
    return out;
  };

  try {
    const stardust = o.stardust ? await readStardust(o.stardust) : null;
    if (stardust) await note(`Stardust: ${stardust.components.size} confirmed components, ${stardust.annotations.length} instances`);
    const cap = await step('crawl', () => capture(o.url, dir, { maxRoutes: o.pages, log: note, annotations: stardust?.annotations ?? [] }));
    if (!cap.routes.length) throw new Error(`No page of ${o.url} could be read`);
    const site = { org: o.org, site: o.site, root: o.root, name: o.name, url: o.url };
    let proposal = await step('import', async () => {
      const dom = importDom(cap, site, { stardust });
      await note(`page crawl: ${dom.models.length} candidates, ${dom.records.length} records`);
      let api;
      if (o.cms?.kind === 'contentful') api = importContentful(await readSpace({ ...o.cms, fetchFn: fetch }), site);
      else if (o.cms?.kind === 'contentstack') api = importContentstack(await readStack({ ...o.cms, fetchFn: fetch }), site);
      else if (o.cms?.kind === 'sanity') api = await importSanity({ ...o.cms, fetchFn: fetch }, site);
      else {
        // no CMS connected: the content JSON the app fetched in the browser, if any (no credentials)
        api = importEndpoints(cap, site);
        if (!api.models.length) return dom;
      }
      await note(`${api.sources[0].label}: ${api.models.length} types, ${api.records.length} entries`);
      return mergeImports(api, dom);
    });
    if (o.review) {
      proposal = await step('review', async () => {
        try {
          const r = await refine(proposal, { model: o.model, log: note });
          run.cost.aiUsd += r.costUsd ?? 0;
          run.review = { applied: r.applied, ignored: r.ignored };
          await note(`Claude's review: ${r.applied.length} changes, ${r.ignored.length} set aside ($${(r.costUsd ?? 0).toFixed(4)})`);
          return r.proposal;
        } catch (e) {
          await note(`Claude's review was skipped: ${e.message}`);
          return proposal;
        }
      });
    }
    const errors = validateProposal(proposal);
    if (errors.length) throw new Error(`The proposal isn't valid:\n- ${errors.join('\n- ')}`);
    await writeFile(join(dir, 'proposal.json'), JSON.stringify(proposal, null, 1));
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
