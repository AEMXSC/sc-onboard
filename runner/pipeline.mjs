/*
 * One onboarding run on this computer: core/onboard.js with Playwright, the run's folder under
 * runs/, and Claude Code's CLI for the review. Local extras the hosted runner doesn't offer: a
 * CMS connection (Contentful, Contentstack, Sanity) for a customer who gives access, and Stardust
 * names. Credentials (a CMS token) are used in memory only and never written.
 */
import { mkdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { onboard, runOptions as coreOptions } from '../core/onboard.js';
import { importContentful, readSpace } from '../importers/contentful.js';
import { importContentstack, readStack } from '../importers/contentstack.js';
import { importEndpoints, importSanity } from '../importers/json-api.js';
import { readStardust } from '../importers/stardust.js';
import { capture, folderStore } from './capture.mjs';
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
  return { ...coreOptions(input), cms: cmsOptions(input.cms), stardust: input.stardust ? String(input.stardust) : null, model: input.model || 'sonnet' };
}

/** Runs one onboarding here. Writes runs/<name>/ as it goes. */
export async function runOnboarding(input, { log = () => {} } = {}) {
  const o = runOptions(input);
  const dir = runDir(o.name);
  await mkdir(dir, { recursive: true });
  const stardust = o.stardust ? await readStardust(o.stardust) : null;
  if (stardust) log(`Stardust: ${stardust.components.size} confirmed components, ${stardust.annotations.length} instances`);
  const importApi = async (cap, site) => {
    if (o.cms?.kind === 'contentful') return importContentful(await readSpace({ ...o.cms, fetchFn: fetch }), site);
    if (o.cms?.kind === 'contentstack') return importContentstack(await readStack({ ...o.cms, fetchFn: fetch }), site);
    if (o.cms?.kind === 'sanity') return importSanity({ ...o.cms, fetchFn: fetch }, site);
    return importEndpoints(cap, site); // no CMS connected: the content JSON the app fetched in the browser
  };
  return onboard(o, {
    crawl: (url, opts) => capture(url, dir, { ...opts, annotations: stardust?.annotations ?? [] }),
    store: folderStore(dir),
    review: (proposal, { log: note }) => refine(proposal, { model: o.model, log: note }),
    importApi,
    log,
    extra: { cms: cmsLabel(o.cms), domOptions: { stardust } },
  });
}
