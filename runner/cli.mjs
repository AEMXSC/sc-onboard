#!/usr/bin/env node
/*
 * sc-onboard: point it at a running app; get structured content models, records and the
 * bindings that make the app editable in Experience Workspace with SC Studio.
 *
 *   sc-onboard run <app url> --site <org>/<site> [--name n] [--root /folder] [--pages 12]
 *              [--contentful-space <id> [--contentful-env master] [--contentful-url <cda base>]]   (token: CONTENTFUL_TOKEN)
 *              [--contentstack-env <env>]   (CONTENTSTACK_API_KEY, CONTENTSTACK_TOKEN)
 *              [--sanity-project <id> [--sanity-dataset production]]   (SANITY_TOKEN only for a private dataset)
 *              With no CMS, the content JSON the app fetches in the browser is read automatically.
 *              [--stardust <folder>]   names from a Stardust run (/stardust:extract --prep, /stardust:direct --prep) in <folder>
 *              [--no-review] [--model sonnet] [--assemble]   (page builder: one page record per page, its sections in order)
 *   sc-onboard score <run> --key <answer-key.json>
 *   sc-onboard apply <run> [--write] [--assets ew|aem|keep] [--aem-repo author-pX-eY.adobeaemcloud.com] [--no-publish] [--build-index] [--overwrite]
 *              [--schema legacy|standard]   default: the standard (docs/schema-standard.md), unless the site has older models
 *              (AEM Assets: AEM_TOKEN, and the repository from --aem-repo or the site's aem.repositoryId)
 *   sc-onboard verify <run> [--url <changed app>]   after the PR: parity, SC Studio markup, AI readability after
 *   sc-onboard pr <run> --repo <github owner/repo | local folder> [--app-dir examples/testbed]   prepare the app's changes
 *   sc-onboard pr <run> --open             commit, push and open the PR (after you've looked at the diff)
 *   sc-onboard frontdoor <run> [--origin <app origin>] [--eds-routes stories,campaigns] [--host <host>]
 *              the shared front door's config for the run's site (KV frontdoor:<site>.aemxsc.com)
 *   sc-onboard serve [--port 4300]          the Onboard screen and its local API
 */
import { join } from 'node:path';
import { formatReadability } from '../core/readability.js';
import { formatScore, score } from '../core/score.js';
import { applyRun } from './apply.mjs';
import { readJson, runDir, runOnboarding } from './pipeline.mjs';

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(`--${name}`);
const opt = (name, fallback) => (argv.includes(`--${name}`) ? argv[argv.indexOf(`--${name}`) + 1] : fallback);
const [command, target] = argv;

async function main() {
  if (command === 'run') {
    const env = process.env;
    let cms = null;
    if (opt('contentful-space')) cms = { kind: 'contentful', space: opt('contentful-space'), environment: opt('contentful-env'), baseUrl: opt('contentful-url'), token: env.CONTENTFUL_TOKEN };
    else if (opt('contentstack-env')) cms = { kind: 'contentstack', environment: opt('contentstack-env'), apiKey: env.CONTENTSTACK_API_KEY, token: env.CONTENTSTACK_TOKEN, baseUrl: opt('contentstack-url') };
    else if (opt('sanity-project')) cms = { kind: 'sanity', projectId: opt('sanity-project'), dataset: opt('sanity-dataset'), token: env.SANITY_TOKEN };
    const { run } = await runOnboarding({
      url: target, site: opt('site'), name: opt('name'), root: opt('root'), pages: opt('pages'), cms, review: !flag('no-review'), model: opt('model'), stardust: opt('stardust'), assemble: flag('assemble'),
    }, { log: (l) => console.log(l) });
    console.log(`\n${formatReadability(run.readability.before)}`);
    console.log(`\nAI cost: $${run.cost.aiUsd.toFixed(4)} · ${(run.timings.total / 1000).toFixed(0)}s · ${run.counts.pages} pages`);
    console.log(`Proposal: ${join(runDir(run.name), 'proposal.json')}\nNext: review it (sc-onboard serve), then sc-onboard apply ${run.name}`);
  } else if (command === 'score') {
    const proposal = await readJson(join(runDir(target), 'proposal.json'));
    const key = await readJson(opt('key'));
    if (!proposal || !key) throw new Error('Needs a run with a proposal and --key <answer-key.json>');
    console.log(formatScore(score(proposal, key)));
  } else if (command === 'apply') {
    const r = await applyRun(target, {
      write: flag('write'), assets: opt('assets', 'ew'), aemRepo: opt('aem-repo'), publish: !flag('no-publish'), buildIndex: flag('build-index'), overwrite: flag('overwrite'), schema: opt('schema', 'auto'), log: (l) => console.log(l),
    });
    if (r.dryRun) {
      r.ops.forEach((o) => console.log(`  ${o.op.padEnd(7)} ${o.label}`));
      console.log('\nDry run: nothing written. Add --write to do it.');
    } else console.log(r.ok ? '\nDone.' : '\nStopped at the first failure (see above).');
    console.log(`\nThen route the folders to SC Studio and list the app as a channel, from AEMXSC/sc-studio:\n  ${r.setupSite}`);
  } else if (command === 'verify') {
    const { verifyRun, formatVerify } = await import('./verify.mjs');
    const run = await readJson(join(runDir(target), 'run.json'));
    const v = await verifyRun(target, opt('url'), { log: () => {} });
    console.log(formatVerify(v, run?.readability?.before));
  } else if (command === 'pr') {
    const { openPr, prepareChanges } = await import('./pr.mjs');
    if (flag('open')) console.log(await openPr(target, { log: (l) => console.log(l) }));
    else {
      const s = await prepareChanges(target, { repo: opt('repo'), appDir: opt('app-dir', '.'), model: opt('model', 'sonnet'), log: (l) => console.log(l) });
      console.log(`
${s.stat}
Diff: ${join(runDir(target), 'pr.diff')}
${s.ready ? `Ready. Open the PR with: sc-onboard pr ${target} --open` : 'Not ready: fix what verify reports first.'}`);
    }
  } else if (command === 'frontdoor') {
    const { writeFrontdoor } = await import('./frontdoor.mjs');
    const edsRoutes = (opt('eds-routes') ?? '').split(',').map((s) => s.trim()).filter(Boolean).map((s) => (s.startsWith('/') ? s : `/${s}`));
    const { key, config } = await writeFrontdoor(target, { origin: opt('origin'), edsRoutes, host: opt('host') });
    const n = Object.values(config.routes).reduce((k, b) => k + b.length, 0);
    console.log(`${key}: ${config.origin} → ${config.site}, ${n} bindings on ${Object.keys(config.routes).length} pages; Edge Delivery: ${edsRoutes.join(', ') || 'none'}`);
  } else if (command === 'serve') {
    const { serve } = await import('./serve.mjs');
    await serve({ port: Number(opt('port', 4300)) });
  } else {
    console.log('Usage: sc-onboard run <url> --site <org>/<site> | score <run> --key <file> | apply <run> [--write] | verify <run> [--url <url>] | serve');
    process.exitCode = command ? 1 : 0;
  }
}

main().catch((e) => {
  console.error(e.message);
  process.exitCode = 1;
});
