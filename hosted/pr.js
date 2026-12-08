/*
 * The PR step in the cloud, as the computer does it (runner/pr.mjs), in two parts:
 *   PrWorkflow  prepare: download the repo (as the SC Onboard GitHub App), unpack it in a PrBox,
 *               install, keep a copy as "before", add sc.ts, let Claude change the app, build
 *               both, serve both, crawl both with Browser Rendering (through the Worker, never
 *               public), compare, and save the changed files and the report. Nothing is pushed.
 *   openPr      when the person says so: commit the saved files on sc/onboard-<run> through
 *               GitHub's API, and open the PR with the report.
 */
import { WorkflowEntrypoint } from 'cloudflare:workers';
import { launch } from '@cloudflare/playwright';
import { crawl } from '../core/crawl.js';
import { brief } from '../core/pr-brief.js';
import { compare, formatVerify } from '../core/verify.js';
import { changeApp } from './pr-agent.js';
import { DIFF_SCRIPT } from './pr-diff.js';
import { repoToken } from './github.js';

const SC_TS = 'https://raw.githubusercontent.com/AEMXSC/sc-onboard/main/templates/sc.ts';
const W = '/w'; // orig: as downloaded; before: installed, unchanged; app: changed
const PORTS = { before: 3001, after: 3002 };
const NPM_ENV = { NEXT_TELEMETRY_DISABLED: '1', CI: '1', npm_config_audit: 'false', npm_config_fund: 'false' };
const ONCE = { retries: { limit: 0, delay: '1 second' }, timeout: '30 minutes' };

const gh = async (token, path, init = {}) => {
  const res = await fetch(`https://api.github.com${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'User-Agent': 'sc-onboard', 'X-GitHub-Api-Version': '2022-11-28', ...init.headers },
  });
  const body = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, body };
};
const must = async (what, p) => {
  const r = await p;
  if (!r.ok) throw new Error(`${what} returned HTTP ${r.status}: ${r.body.message ?? 'no detail'}`);
  return r.body;
};
const sh = async (box, what, line, opts) => {
  const r = await box.sh(line, opts);
  if (r.code !== 0) throw new Error(`${what} failed${r.timedOut ? ' (took too long)' : ''}:\n${r.out.slice(-1500)}`);
  return r.out;
};
const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

/** Browser Rendering, with http://before.local and http://after.local answered by the box's servers. */
function launchThrough(env, box) {
  return async () => {
    const browser = await launch(env.BROWSER);
    const newContext = browser.newContext.bind(browser);
    browser.newContext = async (opts) => {
      const ctx = await newContext(opts);
      await ctx.route(/^http:\/\/(before|after)\.local\//, async (route) => {
        const req = route.request();
        const u = new URL(req.url());
        const port = PORTS[u.hostname.split('.')[0]];
        const r = await box.fetchPort(port, `http://localhost:${port}${u.pathname}${u.search}`, { method: req.method(), headers: req.headers(), body: req.postDataBuffer() ?? undefined });
        const headers = Object.fromEntries(r.headers.filter(([k]) => !['content-encoding', 'content-length', 'transfer-encoding'].includes(k.toLowerCase())));
        await route.fulfill({ status: r.status, headers, body: Buffer.from(r.body) });
      });
      return ctx;
    };
    return browser;
  };
}

/** fetch() for the crawl's no-JavaScript pass: before.local and after.local are the box's servers. */
const fetchThrough = (box) => async (url, init = {}) => {
  const u = new URL(url);
  const port = PORTS[u.hostname.split('.')[0]];
  if (!u.hostname.endsWith('.local') || !port) return fetch(url, init);
  const r = await box.fetchPort(port, `http://localhost:${port}${u.pathname}${u.search}`, { headers: init.headers ?? {} });
  return new Response(r.body, { status: r.status, headers: r.headers.filter(([k]) => !['content-encoding', 'content-length'].includes(k.toLowerCase())) });
};

const r2Store = (bucket, prefix) => ({ put: (key, data) => bucket.put(`${prefix}/${key}`, data) });
const readJson = async (bucket, key) => { const o = await bucket.get(key); return o ? o.json() : null; };

export class PrWorkflow extends WorkflowEntrypoint {
  async run(event, step) {
    const { name, repo, appDir = '.' } = event.payload;
    const env = this.env;
    const runKey = `runs/${name}/run.json`;
    const note = async (line, patch = {}) => {
      const r = await readJson(env.RUNS, runKey);
      r.pr = { ...r.pr, ...patch, log: [...(r.pr?.log ?? []), `${new Date().toISOString().slice(11, 19)} ${line}`].slice(-80) };
      await env.RUNS.put(runKey, JSON.stringify(r, null, 1));
    };
    const box = env.PR_BOX.get(env.PR_BOX.idFromName(`pr-${name}`));
    const appIn = (root) => (appDir === '.' ? root : `${root}/${appDir.replace(/^\.?\/+|\/+$/g, '')}`);
    try {
      const base = await step.do('download', ONCE, async () => {
        const token = await repoToken(env, repo);
        const info = await must('Reading the repository', gh(token, `/repos/${repo}`));
        const head = await must('Reading its default branch', gh(token, `/repos/${repo}/commits/${info.default_branch}`));
        await box.start();
        await box.untar(`https://api.github.com/repos/${repo}/tarball/${head.sha}`, { Authorization: `Bearer ${token}`, 'User-Agent': 'sc-onboard' }, `${W}/orig`);
        await note(`downloaded ${repo} at ${head.sha.slice(0, 7)} (${info.default_branch})`, { status: 'preparing', step: 'install' });
        return { sha: head.sha, tree: head.commit.tree.sha, branch: info.default_branch };
      });

      const lib = await step.do('install', ONCE, async () => {
        await box.start();
        await sh(box, 'Copying the app', `rm -rf ${W}/app ${W}/before && cp -a ${W}/orig ${W}/app`);
        await sh(box, 'npm install', `npm install --no-audit --no-fund 2>&1 | tail -20`, { cwd: appIn(`${W}/app`), env: NPM_ENV, seconds: 900 });
        await sh(box, 'Keeping the app as it was', `cp -a ${W}/app ${W}/before`, { seconds: 300 });
        const hasSrc = (await box.sh(`test -d ${q(`${appIn(`${W}/app`)}/src`)}`)).code === 0;
        const libPath = `${hasSrc ? 'src/lib' : 'lib'}/sc.ts`;
        const sc = await fetch(SC_TS);
        if (!sc.ok) throw new Error(`Fetching templates/sc.ts returned HTTP ${sc.status}`);
        await box.writeFile(`${appIn(`${W}/app`)}/${libPath}`, await sc.text());
        await note(`installed; added ${libPath}`, { step: 'change' });
        return libPath;
      });

      const ai = await step.do('change', ONCE, async () => {
        await box.start();
        const proposal = await readJson(env.RUNS, `runs/${name}/proposal.json`);
        const r = await changeApp({ box, app: appIn(`${W}/app`), brief: brief(proposal, { libPath: lib }), apiKey: env.ANTHROPIC_API_KEY, log: () => {} });
        await note(`The coding agent changed the app in ${r.turns} turns ($${r.usd.toFixed(3)})${r.built ? '; its build passed' : ''}`, { step: 'build' });
        return r;
      });

      await step.do('build and serve', ONCE, async () => {
        await box.start();
        for (const [which, port] of Object.entries(PORTS)) {
          const dir = appIn(`${W}/${which === 'before' ? 'before' : 'app'}`);
          await sh(box, `Building the app (${which})`, 'npm run build 2>&1 | tail -40; exit ${PIPESTATUS[0]}', { cwd: dir, env: NPM_ENV, seconds: 900 });
          await box.sh(`setsid nohup npm start -- -p ${port} > ${W}/${which}.log 2>&1 &`, { cwd: dir, env: { ...NPM_ENV, PORT: String(port) }, seconds: 20 });
        }
        for (const [which, port] of Object.entries(PORTS)) {
          let up = false;
          for (let i = 0; i < 60 && !up; i += 1) {
            up = await box.fetchPort(port, `http://localhost:${port}/`).then((r) => r.status < 500).catch(() => false);
            if (!up) await new Promise((r) => { setTimeout(r, 1000); });
          }
          if (!up) throw new Error(`The app (${which}) didn't start:\n${(await box.readFile(`${W}/${which}.log`))?.slice(-1500) ?? ''}`);
        }
        await note('built and started the app, before and after', { step: 'verify' });
      });

      const verify = await step.do('verify', ONCE, async () => {
        await box.start();
        const proposal = await readJson(env.RUNS, `runs/${name}/proposal.json`);
        const routes = new Set(proposal.bindings.map((b) => b.route)).size;
        const opts = (which) => ({ launch: launchThrough(env, box), fetchFn: fetchThrough(box), store: r2Store(env.RUNS, `runs/${name}/pr/${which}`), maxRoutes: Math.max(routes + 4, 6) });
        const before = await crawl('http://before.local/', opts('before'));
        const after = await crawl('http://after.local/', opts('after'));
        const v = { at: new Date().toISOString(), url: 'the changed app, built in the cloud', ...compare(before, after, proposal) };
        await note(formatVerify(v).split('\n').slice(0, 3).join(' · '));
        return v;
      });

      await step.do('save', ONCE, async () => {
        await box.start();
        // to a file: the list (with the files' contents) is longer than run() keeps of a command's output
        const r = await box.sh(`node -e ${q(DIFF_SCRIPT)} ${W}/orig ${W}/app > ${W}/changes.json`, { seconds: 120 });
        if (r.code !== 0) throw new Error(`Listing the changes: ${r.out.slice(-800)}`);
        const files = JSON.parse(await box.readFile(`${W}/changes.json`));
        await env.RUNS.put(`runs/${name}/pr-changes.json`, JSON.stringify({ repo, base, files }));
        const run = await readJson(env.RUNS, runKey);
        run.verify = verify;
        run.readability = { ...run.readability, after: verify.readabilityAfter };
        run.preparing = false;
        run.cost = { ...run.cost, codeUsd: ai.usd };
        run.pr = {
          ...run.pr, status: 'prepared', step: null, at: new Date().toISOString(), repo, appDir, branch: `sc/onboard-${name}`, base: base.sha,
          stat: files.map((f) => `${f.status === 'added' ? 'A' : f.status === 'deleted' ? 'D' : 'M'} ${f.path}  +${f.plus} -${f.minus}`).join('\n'),
          ai: { usd: ai.usd, turns: ai.turns, summary: ai.summary }, ready: verify.parity === 100 && verify.recordsMarked > 0 && files.length > 0,
        };
        await env.RUNS.put(runKey, JSON.stringify(run, null, 1));
      });
    } catch (e) {
      const run = await readJson(env.RUNS, runKey);
      run.preparing = false;
      run.pr = { ...run.pr, status: 'failed', error: e.message.slice(0, 2000) };
      await env.RUNS.put(runKey, JSON.stringify(run, null, 1));
    } finally {
      await box.destroy().catch(() => {});
    }
  }
}

/** Commits the prepared files on sc/onboard-<run> (as the App) and opens the PR. Returns its URL. */
export async function openPr(env, name) {
  const runKey = `runs/${name}/run.json`;
  const run = await readJson(env.RUNS, runKey);
  const changes = await readJson(env.RUNS, `runs/${name}/pr-changes.json`);
  if (!run?.pr || run.pr.status !== 'prepared' || !changes) throw new Error('Prepare the changes first');
  if (run.pr.url) return run.pr.url;
  const { repo, base, files } = changes;
  const token = await repoToken(env, repo);
  const api = (path, body, method = 'POST') => gh(token, `/repos/${repo}${path}`, { method, body: JSON.stringify(body) });
  const tree = [];
  for (const f of files) {
    if (f.status === 'deleted') { tree.push({ path: f.path, mode: '100644', type: 'blob', sha: null }); continue; }
    if (f.content == null) continue; // binary files are left out
    const blob = await must(`Saving ${f.path}`, api('/git/blobs', { content: f.content, encoding: 'utf-8' }));
    tree.push({ path: f.path, mode: '100644', type: 'blob', sha: blob.sha });
  }
  const t = await must('Building the tree', api('/git/trees', { base_tree: base.tree, tree }));
  const commit = await must('Committing', api('/git/commits', {
    message: 'feat: read content from Experience Workspace (SC Onboard)\n\nCo-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>',
    tree: t.sha, parents: [base.sha],
  }));
  const branch = run.pr.branch;
  const made = await api('/git/refs', { ref: `refs/heads/${branch}`, sha: commit.sha });
  if (!made.ok) await must('Updating the branch', api(`/git/refs/heads/${branch}`, { sha: commit.sha, force: true }, 'PATCH'));
  const v = run.verify;
  const body = `Reads the app's content from Adobe Experience Workspace structured content, on the server, and makes it editable in SC Studio. Prepared in the cloud by SC Onboard (run \`${name}\`).

**Verify** (the app built before and after, crawled with Browser Rendering)
- Parity: ${v.parity}% (every text shown before is still shown)
- Records marked for SC Studio: ${v.recordsMarked} of ${v.recordsExpected}
- AI readability (content in the HTML before scripts run): ${run.readability?.before?.overall.pct ?? '?'}% → ${v.readabilityAfter.overall.pct}%

**What changed** (Claude's summary)
${run.pr.ai?.summary ?? ''}

**Cost**: Claude review $${(run.cost?.aiUsd ?? 0).toFixed(3)}, code changes $${(run.pr.ai?.usd ?? 0).toFixed(3)}

🤖 Generated with [Claude Code](https://claude.com/claude-code)`;
  const pr = await must('Opening the PR', api('/pulls', { title: 'Read content from Experience Workspace (SC Onboard)', head: branch, base: base.branch, body }));
  run.pr = { ...run.pr, url: pr.html_url, openedAt: new Date().toISOString() };
  await env.RUNS.put(runKey, JSON.stringify(run, null, 1));
  return pr.html_url;
}
