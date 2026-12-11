/*
 * Applies a run's approved proposal to Experience Workspace (core/apply.js does the writes).
 * Dry run unless `write` is set. Before writing it reads what's already there, backs it up to
 * runs/<name>/backup-<time>/, and stops if an existing model would change, unless `overwrite`.
 * The token: the one passed in (the Onboard screen sends the author's own sign-in), else
 * DA_TOKEN, else ~/.aem/da-token.json. It is never written or logged.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { applyAll, checkExisting, missingReferences, planApply, schemaFormatOf } from '../core/apply.js';
import { approved } from '../core/proposal.js';
import { readJson, runDir } from './pipeline.mjs';

/** fetch signed in to Experience Workspace (admin.hlx.page also needs the content source's sign-in). */
const authorized = (bearer) => (url, init = {}) => fetch(url, { ...init, headers: { ...init.headers, Authorization: `Bearer ${bearer}`, 'x-content-source-authorization': `Bearer ${bearer}` } });

export async function daToken(given) {
  if (given) return given;
  if (process.env.DA_TOKEN) return process.env.DA_TOKEN;
  const cached = JSON.parse(await readFile(join(homedir(), '.aem/da-token.json'), 'utf8').catch(() => '{}'));
  const token = cached.access_token || cached.token;
  if (!token) throw new Error('No Experience Workspace sign-in. Set DA_TOKEN or run: npx github:adobe-rnd/da-auth-helper token');
  return token;
}

/** The command that adds the site's channels row and editor.path, with AEMXSC/sc-studio's script. */
export function setupSiteCommand(proposal) {
  const folders = [...new Set(approved(proposal).models.map((m) => `${proposal.site.root.slice(1)}/${m.folder}`))].join(',');
  const url = `${proposal.app.url.replace(/\/$/, '')}/?tier={tier}`;
  return `node scripts/setup-site.mjs --site ${proposal.site.org}/${proposal.site.site} --folders ${folders} --channel "|${proposal.app.name}|${url}|desktop"`;
}

/** The site's AEM Assets repository (aem.repositoryId), as SC Studio's Assets picker reads it: site, then org config. */
async function aemRepository(proposal, bearer) {
  for (const path of [`${proposal.site.org}/${proposal.site.site}`, proposal.site.org]) {
    const res = await fetch(`https://admin.da.live/config/${path}`, { headers: { Authorization: `Bearer ${bearer}` } });
    if (!res.ok) continue;
    const c = await res.json();
    const rows = (c[':names'] ?? ['data']).flatMap((n) => c[n]?.data ?? []);
    const id = rows.find((r) => r.key === 'aem.repositoryId')?.value;
    if (id) return id;
  }
  return null;
}

export async function applyRun(name, { write = false, assets = 'ew', aemRepo = null, aemToken = null, publish = true, buildIndex = false, overwrite = false, schema = 'auto', token, log = () => {} } = {}) {
  const dir = runDir(name);
  const proposal = await readJson(join(dir, 'proposal.json'));
  if (!proposal) throw new Error(`No proposal for run "${name}"`);
  let repo = aemRepo;
  if (assets === 'aem' && !repo) {
    repo = await aemRepository(proposal, await daToken(token));
    if (repo) log(`AEM Assets repository from the site's config: ${repo}`);
  }
  // Source Bus (Helix 6) sites answer the admin ping with x-api-upgrade-available
  const ping = await fetch(`https://admin.hlx.page/ping/${proposal.site.org}/${proposal.site.site}`).catch(() => null);
  const sourceBus = ping?.headers.has('x-api-upgrade-available') ?? false;
  // the standard, unless the site already has models in the older shape (or --schema says which)
  let format = schema;
  if (format === 'auto') {
    // a dry run needs no sign-in: without one, the plan assumes the standard
    const bearer = await daToken(token).catch((e) => { if (write) throw e; return null; });
    format = bearer ? await schemaFormatOf(proposal.site, authorized(bearer), sourceBus) : 'standard';
    if (!bearer) log('No Experience Workspace sign-in: the plan assumes the standard shape (the site\'s models are checked on --write)');
    if (format === 'legacy') log('The site has models in the older shape: writing that shape (--schema standard to change it)');
  }
  const ops = planApply(proposal, { publish, buildIndex, assets, aemRepo: repo, schema: format, sourceBus });
  const summary = ['asset', 'aem-asset', 'model', 'record', 'publish', 'index'].map((op) => [op, ops.filter((o) => o.op === op).length]).filter(([, n]) => n);
  const NOUN = { asset: 'images', 'aem-asset': 'images to AEM Assets', model: 'models', record: 'records', publish: 'publishes', index: 'index builds' };
  log(`plan: ${summary.map(([op, n]) => `${n} ${NOUN[op]}`).join(', ')} → ${proposal.site.org}/${proposal.site.site}${proposal.site.root}`);
  if (!write) return { dryRun: true, ops: ops.map(({ op, label, url }) => ({ op, label, url })), setupSite: setupSiteCommand(proposal) };

  const bearer = await daToken(token);
  // admin.hlx.page also needs the content source's sign-in for EW sites
  const fetchFn = authorized(bearer);
  if (sourceBus) log('Source Bus (Helix 6) site: publishing through api.aem.live');
  const { backups, conflicts } = await checkExisting(ops, fetchFn);
  if (conflicts.length && !overwrite) {
    throw new Error(`These models already exist with a different shape: ${conflicts.join(', ')}. Review them, then apply with overwrite.`);
  }
  const missing = await missingReferences(proposal, fetchFn);
  if (missing.length) {
    throw new Error(`These records reference records that aren't written and aren't in Experience Workspace (keep their models): ${missing.slice(0, 10).map((d) => `${d.from} → ${d.to}`).join(', ')}`);
  }
  let backupDir = null;
  if (Object.keys(backups).length) {
    backupDir = join(dir, `backup-${new Date().toISOString().replace(/[:.]/g, '-')}`);
    await mkdir(backupDir, { recursive: true });
    await writeFile(join(backupDir, 'backups.json'), JSON.stringify(backups, null, 1));
    log(`backed up ${Object.keys(backups).length} existing items to ${backupDir}`);
  }
  // AEM Assets takes its own token (AEM_TOKEN): never the Experience Workspace sign-in
  let aemFetch = null;
  if (assets === 'aem') {
    const aem = aemToken ?? process.env.AEM_TOKEN;
    if (!aem) throw new Error('AEM Assets needs an AEM token for that author (Settings, or AEM_TOKEN; e.g. its Developer Console local development token)');
    aemFetch = (url, init = {}) => fetch(url, { ...init, headers: { ...init.headers, Authorization: `Bearer ${aem}` } });
  }
  const results = await applyAll(ops, fetchFn, { log, aemFetch, sourceBus });
  const ok = results.every((r) => r.ok) && results.length === ops.length;
  const run = await readJson(join(dir, 'run.json'), {});
  run.applied = { at: new Date().toISOString(), ok, writes: results.length, failed: results.filter((r) => !r.ok).map((r) => `${r.status} ${r.label}`), backupDir };
  if (ok) run.status = 'applied';
  await writeFile(join(dir, 'run.json'), JSON.stringify(run, null, 1));
  return { dryRun: false, ok, results, backupDir, setupSite: setupSiteCommand(proposal) };
}
