/*
 * SC Onboard's hosted runner (Cloudflare Worker). The same API as the local runner
 * (runner/serve.mjs), on core/ unchanged:
 *   GET  /api/health                     up, and can it review with Claude
 *   GET  /api/settings                   what's connected (hosted: the EW session, Claude, GitHub App)
 *   POST /api/compose                    { org, site, path, prompt, blocks, page, mode }: a page's blocks
 *                                        from a sentence, for EW Headless's AI tab (hosted/compose.js)
 *   POST /api/mcp                        the EW Headless page tools as an MCP server (Streamable HTTP, JSON
 *                                        answers) for Experience Workspace's chat, Claude, Cursor (hosted/mcp.js)
 *   GET  /api/runs                       every run, newest first
 *   POST /api/runs                       { url, site?, root?, pages?, review?, repo?, appDir?, createSite?, assemble? }
 *   GET  /api/runs/:name                 run.json, with the front door's errors and coverage per page
 *   GET  /api/runs/:name/proposal        proposal.json
 *   PUT  /api/runs/:name/decisions       { id, decision }
 *   GET  /api/runs/:name/screenshots/:n  a page screenshot
 *   POST /api/runs/:name/apply           { write, assets, publish, buildIndex, schema? }, then the front door's config;
 *                                        then VerifyWorkflow measures each bound page's coverage in a browser.
 *                                        schema: "standard" | "legacy" (default: the standard, unless the site has older models)
 *   POST /api/runs/:name/pr              { repo?, appDir? }: prepare the app's code changes in a container (PrWorkflow)
 *   POST /api/runs/:name/pr/open         commit them on sc/onboard-<run> as the GitHub App and open the PR
 *   GET  /api/runs/:name/drift           drift.json: what the app changed since the import
 *   POST /api/runs/:name/drift           check an applied run for drift now (DriftWorkflow; also daily, by cron)
 *   POST /api/runs/:name/drift/take      { path, field }: write the app's text to the record, as the caller
 *   POST /api/runs/:name/drift/keep      { path, field }: keep Experience Workspace's, until the app's text changes again
 *   POST /api/runs/:name/blocks          (re)write the block picker's catalog (<root>/.blocks.json) for an applied run
 *   GET  /api/blocks/:org/:site/:model.jpg  a block's thumbnail (public: a crop of the app's own screenshot)
 *   GET|POST /api/data/:org/:site/(sources|search|resolve)  data-bound blocks: the site's sources, the picker's
 *                                        search, and resolve (public, for getPage) (hosted/data.js)
 *   POST /api/frontdoor-errors           { host, path, reason, at } from the front door when it fails open
 * Everything that reads or writes needs the caller's Experience Workspace sign-in (Authorization),
 * checked against the org: no anonymous crawls on this account, no writes as anyone but the author.
 * The front door's error reports and the block thumbnails are the exceptions: error reports are
 * accepted only for hosts that have a front door; a thumbnail is a crop of a public page.
 * The daily drift check (scheduled) has no one's sign-in: it only reads the app and published records.
 */
import { WorkflowEntrypoint } from 'cloudflare:workers';
import { Buffer } from 'node:buffer';
import { launch } from '@cloudflare/playwright';
import { applyAll, checkExisting, missingReferences, planApply, schemaFormatOf, splitWrites } from '../core/apply.js';
import { crawl } from '../core/crawl.js';
import { dueRuns } from '../core/drift.js';
import { frontdoorConfig } from '../core/frontdoor.js';
import { jpegSize } from '../core/jpeg.js';
import { blockImage, writeBlockCatalog } from './blocks.js';
import { cropped } from './crop.js';
import { ensureFrontdoorHost } from './domain.js';
import { clearTaken, keepChange, startDrift, takeChange } from './drift.js';
import { readCoverage, verifyCoverage } from './coverage.js';
import { compose } from './compose.js';
import { dataApi } from './data.js';
import { mcp } from './mcp.js';
import { frontdoorErrors, recordFrontdoorError } from './frontdoor-errors.js';
import { githubStatus, repoToken } from './github.js';
import { openPr } from './pr.js';
import { visibility } from './visibility.js';

export { DriftWorkflow } from './drift.js';
export { PrWorkflow } from './pr.js';
export { PrBox } from './pr-box.js';
export { TakeLock } from './take-lock.js';
import { RUN_NAME, onboard, runOptions } from '../core/onboard.js';
import { danglingReferences, validateProposal, withDecision } from '../core/proposal.js';
import { reviewWithApi } from '../core/review-api.js';
import { createSite } from '../core/site.js';
import { addFrontdoorChannel, addRecordsEditorRow, layoutNote } from '../core/site-config.js';

const ORIGINS = /^(https:\/\/([a-z0-9-]+\.)*(da\.live|aem\.live|aem\.page)|http:\/\/(localhost|127\.0\.0\.1)(:\d+)?)$/;

const json = (body, status = 200, headers = {}) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store', ...headers } });

/** R2 as a run's store. */
const r2Store = (bucket, name) => ({ put: (key, data) => bucket.put(`runs/${name}/${key}`, data) });
async function readJson(bucket, key) {
  const o = await bucket.get(key);
  return o ? o.json() : null;
}

/** Every run's run.json. */
async function allRuns(env) {
  const list = await env.RUNS.list({ prefix: 'runs/', delimiter: '/' });
  return (await Promise.all(list.delimitedPrefixes.map((p) => readJson(env.RUNS, `${p}run.json`)))).filter(Boolean);
}

/** The caller's EW token, proven against the org (it can list the org in Experience Workspace). */
async function ewUser(request, org) {
  const token = /^Bearer (\S+)$/.exec(request.headers.get('Authorization') ?? '')?.[1];
  if (!token) throw Object.assign(new Error('Sign in to Experience Workspace (open SC Onboard from Experience Workspace)'), { status: 401 });
  const res = await fetch(`https://admin.da.live/list/${org}/`, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) throw Object.assign(new Error(`Your Experience Workspace sign-in has no access to ${org}`), { status: 403 });
  return token;
}

const authed = (token) => (url, init = {}) => fetch(url, {
  ...init, headers: { ...init.headers, Authorization: `Bearer ${token}`, 'x-content-source-authorization': `Bearer ${token}` },
});

/**
 * What Claude sees of the review's candidates: the crawl's screenshot (runs/<name>/<screenshot>) cropped
 * to each candidate's box with the Images binding; without it, each page's whole screenshot once, with
 * the boxes in its caption.
 */
function candidatePictures(env, name) {
  const shots = new Map();
  const shot = (key) => {
    if (!shots.has(key)) shots.set(key, env.RUNS.get(`runs/${name}/${key}`).then((o) => (o ? o.arrayBuffer() : null)));
    return shots.get(key);
  };
  const jpeg = (bytes) => ({ media_type: 'image/jpeg', data: Buffer.from(bytes).toString('base64') });
  return async (decisions) => {
    const shown = decisions.filter((d) => d.screenshot && d.box);
    const out = [];
    if (env.IMAGES) {
      for (const d of shown) {
        const bytes = await shot(d.screenshot);
        const crop = bytes && await cropped(env.IMAGES, bytes, d.box).catch(() => null);
        if (crop) out.push({ caption: `"${d.model}" on ${d.routes?.[0] ?? d.screenshot}:`, ...jpeg(crop) });
      }
      return out;
    }
    for (const page of new Set(shown.map((d) => d.screenshot))) {
      const bytes = await shot(page);
      const on = shown.filter((d) => d.screenshot === page);
      const boxes = on.map(({ model, box: b }) => `"${model}" at x ${b.x}, y ${b.y}, ${b.w} × ${b.h}`).join('; ');
      const size = bytes && jpegSize(new Uint8Array(bytes));
      // Claude refuses an image over 8000 px a side or 5 MB: say so instead of sending it
      if (size && (size.width > 8000 || size.height > 8000 || bytes.byteLength > 5e6)) out.push({ caption: `The page ${on[0].routes?.[0] ?? page} is too large to show (${size.width} × ${size.height} px). Its models: ${boxes}` });
      else if (bytes) out.push({ caption: `The whole page ${on[0].routes?.[0] ?? page}. Its models: ${boxes}`, ...jpeg(bytes) });
    }
    return out;
  };
}

/** The onboarding run, as a Workflow: it outlives the request that started it. */
export class OnboardWorkflow extends WorkflowEntrypoint {
  async run(event, step) {
    const o = event.payload;
    await step.do('onboard', { retries: { limit: 0, delay: '1 second' }, timeout: '15 minutes' }, async () => {
      const store = r2Store(this.env.RUNS, o.name);
      await onboard(o, {
        crawl: (url, opts) => crawl(url, { ...opts, launch: () => launch(this.env.BROWSER) }),
        store,
        review: (proposal, { log }) => reviewWithApi(proposal, { apiKey: this.env.ANTHROPIC_API_KEY, log, images: candidatePictures(this.env, o.name) }),
        extra: { hosted: true },
      }).catch(() => {}); // a failure is recorded in run.json
      return { name: o.name };
    });
  }
}

/** After Apply: each bound page of the front door in a browser; coverage saved, and logged into run.applied.log. */
export class VerifyWorkflow extends WorkflowEntrypoint {
  async run(event, step) {
    const { name, host } = event.payload;
    // Apply has just written the config: KV takes about 60 s to reach the other locations
    await step.sleep('wait for the config to spread', '60 seconds');
    await step.do('verify', { retries: { limit: 0, delay: '1 second' }, timeout: '10 minutes' }, async () => {
      const config = await this.env.KV.get(`frontdoor:${host}`, 'json');
      const lines = await verifyCoverage(host, config?.routes ?? {}, { launch: () => launch(this.env.BROWSER), kv: this.env.KV })
        .catch((e) => [`coverage: the front door couldn't be checked: ${e.message}`]);
      const key = `runs/${name}/run.json`;
      const run = await readJson(this.env.RUNS, key);
      if (run?.applied) {
        run.applied.log = [...(run.applied.log ?? []), ...lines];
        await this.env.RUNS.put(key, JSON.stringify(run, null, 1));
      }
      return { lines };
    });
  }
}

async function api(request, env, parts) {
  const [, , name, sub, file] = parts;
  if (parts[1] === 'health') return json({ ok: true, hosted: true, claude: Boolean(env.ANTHROPIC_API_KEY) });
  if (parts[1] === 'compose' && request.method === 'POST') {
    await ewUser(request, env.ORG);
    return compose(request, env);
  }
  if (parts[1] === 'mcp' && parts.length === 2) return mcp(request, env, { signedIn: () => ewUser(request, env.ORG), origins: ORIGINS });
  if (parts[1] === 'settings') {
    return json({
      hosted: true,
      permissions: { write: true, git: false },
      defaults: { site: '', helix6: true, codeRepo: env.CODE_REPO, aemRepo: '' },
      status: {
        github: await githubStatus(env).catch((e) => ({ connected: false, note: `GitHub: ${e.message}` })),
        ew: { session: true },
        claude: { available: Boolean(env.ANTHROPIC_API_KEY), version: 'Claude API' },
        aem: { token: false },
      },
    });
  }
  if (parts[1] === 'visibility' && request.method === 'POST') {
    const token = await ewUser(request, env.ORG);
    return visibility(request, env, { token });
  }
  if (parts[1] === 'data') return dataApi(request, env, parts, { signedIn: () => ewUser(request, env.ORG) });
  if (parts[1] === 'frontdoor-errors' && request.method === 'POST') return recordFrontdoorError(request, env);
  if (parts[1] === 'blocks' && request.method === 'GET') return blockImage(env, parts);
  if (parts[1] !== 'runs') return json({ error: 'Not found' }, 404);
  const token = await ewUser(request, env.ORG);

  if (!name && request.method === 'GET') {
    const runs = await allRuns(env);
    return json(runs.map(({ log, review, ...r }) => r).sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt))));
  }
  if (!name && request.method === 'POST') {
    const input = await request.json();
    const o = runOptions(input, { org: env.ORG });
    if (o.org !== env.ORG) return json({ error: `Sites are made in ${env.ORG}` }, 400);
    let existing = await readJson(env.RUNS, `runs/${o.name}/run.json`);
    if (existing?.status === 'running') return json({ error: `"${o.name}" is already running` }, 409);
    // an applied run, or one for another site, is kept: this run gets its own name (mux-com-2)
    for (let i = 2, base = o.name; existing && (existing.status === 'applied' || existing.site !== `${o.org}/${o.site}`); i += 1) {
      o.name = `${base}-${i}`;
      existing = await readJson(env.RUNS, `runs/${o.name}/run.json`);
    }
    if (o.createSite) {
      const found = await authed(token)(`https://admin.hlx.page/config/${o.org}/sites/${o.site}.json`);
      if (found.status === 404) await createSite({ org: o.org, site: o.site, helix6: true, codeRepo: env.CODE_REPO }, authed(token));
    }
    await env.RUNS.put(`runs/${o.name}/run.json`, JSON.stringify({ name: o.name, url: o.url, site: `${o.org}/${o.site}`, status: 'running', step: 'crawl', startedAt: new Date().toISOString(), log: ['queued'] }));
    await env.ONBOARD.create({ id: `${o.name}-${Date.now()}`, params: o });
    return json({ name: o.name, site: `${o.org}/${o.site}` }, 202);
  }
  if (!RUN_NAME.test(name ?? '')) return json({ error: 'Not found' }, 404);
  const key = (k) => `runs/${name}/${k}`;
  if (!sub && request.method === 'GET') {
    const run = await readJson(env.RUNS, key('run.json'));
    if (!run) return json({ error: 'No such run' }, 404);
    if (run.frontdoor) {
      const host = new URL(run.frontdoor).host;
      run.frontdoorErrors = await frontdoorErrors(env, host).catch((e) => {
        console.error(`front door errors for ${name}: ${e.message}`);
        return null;
      });
      run.coverage = await readCoverage(env.KV, host).catch((e) => {
        console.error(`front door coverage for ${name}: ${e.message}`);
        return null;
      });
    }
    return json({ ...run, running: run.status === 'running' });
  }
  if (sub === 'proposal' && request.method === 'GET') {
    const p = await readJson(env.RUNS, key('proposal.json'));
    return p ? json(p) : json({ error: 'No proposal yet' }, 404);
  }
  if (sub === 'decisions' && request.method === 'PUT') {
    const { id, decision } = await request.json();
    const p = withDecision(await readJson(env.RUNS, key('proposal.json')), id, decision);
    const errors = validateProposal(p);
    if (errors.length) return json({ error: errors.join('; ') }, 400);
    await env.RUNS.put(key('proposal.json'), JSON.stringify(p, null, 1));
    return json({ ok: true });
  }
  if (sub === 'screenshots' && request.method === 'GET' && /^\d+\.(png|jpg)$/.test(file ?? '')) {
    const o = await env.RUNS.get(key(`screenshots/${file}`));
    return o ? new Response(o.body, { headers: { 'Content-Type': file.endsWith('.jpg') ? 'image/jpeg' : 'image/png', 'Cache-Control': 'private, max-age=3600' } }) : json({ error: 'Not found' }, 404);
  }
  if (sub === 'apply' && request.method === 'POST') return apply(request, env, name, token);
  if (sub === 'apply-shard' && request.method === 'POST') return applyShard(request, env, name, token);
  // the block picker's catalog again, for a run applied before it was made (or after a new crawl)
  if (sub === 'blocks' && request.method === 'POST') {
    const run = await readJson(env.RUNS, key('run.json'));
    if (run?.status !== 'applied') return json({ error: 'Apply the run first' }, 400);
    const proposal = await readJson(env.RUNS, key('proposal.json'));
    if (!proposal?.pages?.length) return json({ error: 'This run has no page records' }, 400);
    return json(await writeBlockCatalog(env, name, proposal, token, { origin: new URL(request.url).origin }));
  }
  // set the site's address up again (after Apply), without writing anything to Experience Workspace
  if (sub === 'address' && request.method === 'POST') {
    const run = await readJson(env.RUNS, key('run.json'));
    if (!run?.frontdoor) return json({ error: 'Apply the run first' }, 400);
    const line = await makeAddress(env, new URL(run.frontdoor).host);
    run.address = { at: new Date().toISOString(), line };
    await env.RUNS.put(key('run.json'), JSON.stringify(run, null, 1));
    return json({ line });
  }
  if (sub === 'pr' && request.method === 'POST' && file === 'open') {
    try {
      return json({ url: await openPr(env, name) });
    } catch (e) {
      return json({ error: e.message }, 400);
    }
  }
  if (sub === 'pr' && request.method === 'POST' && !file) {
    const run = await readJson(env.RUNS, key('run.json'));
    if (!run) return json({ error: 'No such run' }, 404);
    const o = await request.json().catch(() => ({}));
    const repo = String(o.repo || run.repo || '').replace(/^https:\/\/github\.com\//, '').replace(/\.git$|\/$/g, '');
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) return json({ error: 'Give the app\'s GitHub repository (owner/name)' }, 400);
    if (run.preparing) return json({ error: 'Already preparing the changes' }, 409);
    // fails fast when the SC Onboard GitHub App isn't installed on the repository
    try { await repoToken(env, repo); } catch (e) { return json({ error: e.message }, 400); }
    const appDir = String(o.appDir || run.appDir || '.');
    run.repo = repo; run.appDir = appDir; run.preparing = true;
    run.pr = { status: 'preparing', step: 'download', repo, appDir, startedAt: new Date().toISOString(), log: [] };
    delete run.verify;
    await env.RUNS.put(key('run.json'), JSON.stringify(run, null, 1));
    await env.PR.create({ id: `pr-${name}-${Date.now()}`, params: { name, repo, appDir } });
    return json({ ok: true, preparing: true });
  }
  if (sub === 'drift' && request.method === 'GET' && !file) {
    const d = await readJson(env.RUNS, key('drift.json'));
    return d ? json(d) : json({ error: 'No drift check yet' }, 404);
  }
  if (sub === 'drift' && request.method === 'POST' && !file) {
    await startDrift(env, name);
    return json({ ok: true, checking: true }, 202);
  }
  if (sub === 'drift' && request.method === 'POST' && file === 'take') return json(await takeChange(env, name, authed(token), await request.json()));
  if (sub === 'drift' && request.method === 'POST' && file === 'keep') return json(await keepChange(env, name, await request.json()));
  return json({ error: 'Not found' }, 404);
}

/** The site's own address (DNS name + route to the front door), made once. Returns a line for the log. */
async function makeAddress(env, host) {
  try {
    const d = await ensureFrontdoorHost(host, env);
    return d.skipped ?? (d.changes.length ? `address ${host}: ${d.changes.join('; ')}` : `address ${host}: already set up`);
  } catch (e) {
    console.error(`address ${host}: ${e.message}`);
    return `The address ${host} couldn't be made: ${e.message}`;
  }
}

// a Worker request has 6 connections open at most: the records are written by this many requests side by side
const WRITERS = 4;
const shardKey = (name, i) => `runs/${name}/applying-${i}.json`;

/** The writes: models here, the records' chains in WRITERS groups (each its own request), then the index. */
async function writeAll(env, name, token, ops, { fetchFn, sourceBus, log, progress }) {
  const { models, shards, index } = splitWrites(ops, env.SELF ? WRITERS : 1);
  const total = ops.length;
  let base = 0;
  let last = 0;
  const tick = async (done, label) => { if (Date.now() - last > 1000 || done === total) { last = Date.now(); await progress({ done, total, label }); } };
  const results = await applyAll(models, fetchFn, { log: (l) => log.push(l), sourceBus, onProgress: (p) => tick(p.done, p.label) });
  base = results.length;
  if (results.some((r) => !r.ok)) return results;
  if (!env.SELF) {
    results.push(...await applyAll(shards.flat(), fetchFn, { log: (l) => log.push(l), sourceBus, onProgress: (p) => tick(base + p.done, p.label) }));
  } else {
    await Promise.all(shards.map((_, i) => env.RUNS.delete(shardKey(name, i))));
    const call = (s, i) => env.SELF.fetch(`https://self/api/runs/${encodeURIComponent(name)}/apply-shard`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ shard: i, ops: s, sourceBus }),
    }).then(async (r) => {
      const body = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(`writer ${i + 1}: ${body.error ?? `HTTP ${r.status}`}`);
      return body;
    });
    const work = Promise.allSettled(shards.map(call));
    let finished = false;
    work.then(() => { finished = true; });
    while (!finished) {
      await Promise.race([work, new Promise((r) => { setTimeout(r, 1500); })]);
      const states = await Promise.all(shards.map((_, i) => readJson(env.RUNS, shardKey(name, i))));
      await tick(base + states.reduce((n, s) => n + (s?.done ?? 0), 0), states.find((s) => s?.label)?.label ?? 'writing');
    }
    for (const [i, s] of (await work).entries()) {
      if (s.status === 'fulfilled') { results.push(...s.value.results); log.push(...s.value.log); }
      else { log.push(`FAIL ${s.reason.message}`); results.push(...shards[i].map((o) => ({ label: o.label, status: 0, ok: false }))); }
    }
    await Promise.all(shards.map((_, i) => env.RUNS.delete(shardKey(name, i))));
  }
  if (results.some((r) => !r.ok) || !index.length) return results;
  const n = results.length;
  results.push(...await applyAll(index, fetchFn, { log: (l) => log.push(l), sourceBus, onProgress: (p) => tick(n + p.done, p.label) }));
  return results;
}

/** One writer: a group of record chains, with its progress where the main Apply reads it. */
async function applyShard(request, env, name, token) {
  const { shard, ops, sourceBus } = await request.json();
  if (!Number.isInteger(shard) || !Array.isArray(ops) || ops.some((o) => !['asset', 'record', 'publish'].includes(o.op))) return json({ error: 'Not a group of record writes' }, 400);
  const log = [];
  let last = 0;
  const results = await applyAll(ops, authed(token), {
    log: (l) => log.push(l),
    sourceBus,
    onProgress: async (p) => { if (Date.now() - last > 800 || p.done === p.total) { last = Date.now(); await env.RUNS.put(shardKey(name, shard), JSON.stringify(p)); } },
  });
  return json({ results, log });
}

async function apply(request, env, name, token) {
  const o = await request.json();
  const proposal = await readJson(env.RUNS, `runs/${name}/proposal.json`);
  if (!proposal) return json({ error: 'No proposal yet' }, 404);
  if (o.assets === 'aem') return json({ error: 'AEM Assets needs an AEM token: use EW media here, or the local runner' }, 400);
  // Source Bus (Helix 6) sites answer the admin ping with x-api-upgrade-available; a site not made yet will be (createSite)
  const ping = await fetch(`https://admin.hlx.page/ping/${proposal.site.org}/${proposal.site.site}`).catch(() => null);
  const sourceBus = ping?.status === 404 || (ping?.headers.has('x-api-upgrade-available') ?? false);
  // the Structured Content standard, unless the site already has models in the older shape
  const schema = ['legacy', 'standard'].includes(o.schema) ? o.schema : await schemaFormatOf(proposal.site, authed(token), sourceBus);
  const ops = planApply(proposal, { publish: o.publish !== false, buildIndex: Boolean(o.buildIndex), assets: o.assets === 'keep' ? 'keep' : 'ew', schema, sourceBus });
  const log = [`plan: ${ops.length} writes → ${proposal.site.org}/${proposal.site.site}${proposal.site.root}${schema === 'legacy' ? ' (the site\'s models are in the older shape: kept)' : ''}`];
  const dangling = danglingReferences(proposal);
  if (dangling.length) log.push(`note: ${dangling.length} references to set-aside records (${dangling.slice(0, 3).map((d) => d.to).join(', ')}${dangling.length > 3 ? '…' : ''}): Write stops unless those records are already in Experience Workspace. Keep their models, or set aside the records that reference them.`);
  if (!o.write) return json({ dryRun: true, log, ops: ops.map(({ op, label, url }) => ({ op, label, url })), setupSite: `On Write, the front door is also added to the site's channels, and the org's config gets a row so records in /${proposal.site.org}/${proposal.site.site}${proposal.site.root} open in SC Studio instead of the document editor (add only, backed up first).${proposal.pages?.length ? ` With page records, the block picker's catalog is written to ${proposal.site.root}/.blocks.json, with thumbnails from the crawl's screenshots.` : ''}` });
  // one write at a time per run: a second press while one runs is refused
  const runKey = `runs/${name}/run.json`;
  const before = await readJson(env.RUNS, runKey);
  if (before?.applying && Date.now() - Date.parse(before.applying.at) < 10 * 60 * 1000) return json({ error: 'This run is already being written' }, 409);
  const progress = async (p) => {
    const r = await readJson(env.RUNS, runKey);
    await env.RUNS.put(runKey, JSON.stringify({ ...r, applying: { at: before.applying?.at ?? new Date().toISOString(), ...p } }, null, 1));
  };
  before.applying = { at: new Date().toISOString(), done: 0, total: ops.length, label: 'checking what is there' };
  await env.RUNS.put(runKey, JSON.stringify(before, null, 1));
  try {
    return await writing();
  } catch (e) {
    // a write that stopped doesn't keep the run "being written" (a retry would be refused for 10 minutes)
    const r = await readJson(env.RUNS, runKey);
    if (r?.applying?.at === before.applying.at) {
      delete r.applying;
      await env.RUNS.put(runKey, JSON.stringify(r, null, 1));
    }
    throw e;
  }

  async function writing() {
  const fetchFn = authed(token);
  // a run started without "Create the site" still needs one to be written to: made here, on Helix 6
  const found = await fetchFn(`https://admin.hlx.page/config/${proposal.site.org}/sites/${proposal.site.site}.json`);
  if (found.status === 404) {
    await progress({ done: 0, total: ops.length, label: 'creating the site' });
    await createSite({ org: proposal.site.org, site: proposal.site.site, helix6: true, codeRepo: env.CODE_REPO }, fetchFn);
    log.push(`created the site ${proposal.site.org}/${proposal.site.site} (Helix 6)`);
  } else {
    const note = layoutNote(await found.json().catch(() => null), env.CODE_REPO);
    if (note) log.push(note);
  }
  let lastCheck = 0;
  const { backups, conflicts } = await checkExisting(ops, fetchFn, {
    onProgress: async (p) => { if (Date.now() - lastCheck > 1000 || p.done === p.total) { lastCheck = Date.now(); await progress({ done: 0, total: ops.length, label: `checking what is there (${p.done} of ${p.total})` }); } },
  });
  // a kept record can reference a set-aside one only when that record is already in Experience Workspace
  const missing = await missingReferences(proposal, fetchFn);
  if ((conflicts.length && !o.overwrite) || missing.length) {
    delete before.applying;
    await env.RUNS.put(runKey, JSON.stringify(before, null, 1));
    if (missing.length) return json({ error: `These records reference records that aren't written and aren't in Experience Workspace (keep their models): ${missing.slice(0, 10).map((d) => `${d.from} → ${d.to}`).join(', ')}` }, 409);
    return json({ error: `These models already exist with a different shape: ${conflicts.join(', ')}` }, 409);
  }
  if (Object.keys(backups).length) await env.RUNS.put(`runs/${name}/backup-${Date.now()}.json`, JSON.stringify(backups));
  const results = await writeAll(env, name, token, ops, { fetchFn, sourceBus, log, progress });
  // the query index is for the app's lists; without it, the records, the front door and SC Studio still work
  const indexOps = new Set(ops.filter((o) => o.op === 'index').map((o) => o.label));
  const needed = ops.filter((o) => !indexOps.has(o.label)).length;
  const ok = results.filter((r) => !indexOps.has(r.label)).length === needed && results.filter((r) => !indexOps.has(r.label)).every((r) => r.ok);
  const warnings = [
    ...results.filter((r) => indexOps.has(r.label) && !r.ok).map((r) => `${r.status} ${r.label}: try Write again later; the records, the front door and SC Studio work without it`),
    ...results.filter((r) => r.kept).map((r) => `${r.status} ${r.label}: not copied, the record keeps the app's URL`),
  ];
  // the front door: this site's app and its Edge Delivery pages on one domain, editable in SC Studio
  const host = `${proposal.site.site}.${env.FRONTDOOR_DOMAIN}`;
  if (ok) {
    await env.KV.put(`frontdoor:${host}`, JSON.stringify(frontdoorConfig(proposal)));
    log.push(await makeAddress(env, host));
    // the front door as a channel of the site, so SC Studio edits it (add only; backed up first)
    try {
      const ch = await addFrontdoorChannel({ org: proposal.site.org, site: proposal.site.site, url: `https://${host}` }, authed(token));
      if (ch.changes.length) await env.RUNS.put(`runs/${name}/site-config-backup-${Date.now()}.json`, JSON.stringify(ch.backup));
      log.push(...ch.changes);
    } catch (e) {
      log.push(`The front door couldn't be listed as a channel: ${e.message}`);
    }
    // the records open in SC Studio, not in Canvas, and page records in the EW Headless workspace
    // (site editor.path rows; add only, backed up first)
    try {
      const ed = await addRecordsEditorRow({
        org: proposal.site.org, site: proposal.site.site, root: proposal.site.root, pages: Boolean(proposal.pages?.length),
      }, authed(token));
      if (ed.changes.length) await env.RUNS.put(`runs/${name}/site-config-backup-${Date.now()}.json`, JSON.stringify(ed.backup));
      log.push(...ed.changes);
    } catch (e) {
      log.push(`The records couldn't be set to open in SC Studio: ${e.message}`);
    }
    // the block picker's catalog: a thumbnail per section model (never fails Apply)
    if (proposal.pages?.length) {
      try {
        log.push((await writeBlockCatalog(env, name, proposal, token, { origin: new URL(request.url).origin })).line);
      } catch (e) {
        log.push(`The block catalog couldn't be written: ${e.message}`);
      }
    }
  }
  const run = await readJson(env.RUNS, runKey);
  delete run.applying;
  run.applied = { at: new Date().toISOString(), ok, writes: results.length, failed: results.filter((r) => !r.ok && !indexOps.has(r.label)).map((r) => `${r.status} ${r.label}`), warnings, log: log.slice(-40) };
  run.frontdoor = ok ? `https://${host}/` : null;
  if (ok) run.status = 'applied';
  await env.RUNS.put(`runs/${name}/run.json`, JSON.stringify(run, null, 1));
  // the records hold the import values again: drift compares with them, not with earlier Takes
  if (ok) await clearTaken(env, name);
  // the front door's coverage, measured in a browser after this answer (a Workflow: it can take minutes)
  if (ok) {
    try {
      await env.VERIFY.create({ id: `verify-${name}-${Date.now()}`, params: { name, host } });
    } catch (e) {
      console.error(`verify ${name}: ${e.message}`);
    }
  }
  return json({ dryRun: false, ok, results, warnings, log, frontdoor: run.frontdoor });
  }
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin');
    const cors = origin && ORIGINS.test(origin) ? {
      'Access-Control-Allow-Origin': origin, Vary: 'Origin', 'Access-Control-Allow-Headers': 'Content-Type, Authorization, Mcp-Protocol-Version, Mcp-Session-Id', 'Access-Control-Allow-Methods': 'GET, POST, PUT, OPTIONS', 'Access-Control-Expose-Headers': 'WWW-Authenticate',
    } : {};
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    const path = new URL(request.url).pathname;
    let res;
    try {
      res = path.startsWith('/api/') ? await api(request, env, path.split('/').filter(Boolean)) : json({ error: 'Not found' }, 404);
    } catch (e) {
      res = json({ error: e.message }, e.status ?? 400);
    }
    const out = new Response(res.body, res);
    Object.entries(cors).forEach(([k, v]) => out.headers.set(k, v));
    return out;
  },
  // the daily drift check ([triggers] in wrangler.toml): applied runs, at most 20 a day
  async scheduled(controller, env) {
    for (const r of dueRuns(await allRuns(env))) {
      await startDrift(env, r.name).catch((e) => console.error(`drift ${r.name}: ${e.message}`));
    }
  },
};
