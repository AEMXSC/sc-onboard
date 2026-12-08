/*
 * The app's changes, as a branch and then (only when asked) a PR:
 *   prepareChanges  clone the app's repo (GitHub with this machine's `gh` sign-in, or a local
 *                   folder), branch sc/onboard-<run>, add templates/sc.ts, let Claude Code
 *                   rewire the components (read/edit files and run the build, nothing else),
 *                   build and start the changed app, verify it, save the diff
 *   openPr          commit, push and open the PR, with the verify report in its description
 * No token is pasted anywhere: GitHub access is the machine's `gh auth login`.
 */
import { spawn } from 'node:child_process';
import { cp, mkdir, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { brief } from '../core/pr-brief.js';
import { readJson, runDir } from './pipeline.mjs';
import { formatVerify, verifyRun } from './verify.mjs';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const GITHUB = /^(?:https:\/\/github\.com\/)?([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/;

/** Runs a command; resolves { code, out }. Never through a shell: arguments stay as given. */
function run(cmd, args, { cwd, env, timeoutMs = 600000, input } = {}) {
  return new Promise((done, fail) => {
    const child = spawn(cmd, args, { cwd, env: { ...process.env, ...env }, windowsHide: true, shell: false });
    let out = '';
    const timer = setTimeout(() => { child.kill(); fail(new Error(`${cmd} took too long`)); }, timeoutMs);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.on('error', (e) => { clearTimeout(timer); fail(new Error(`Couldn't run ${cmd}: ${e.message}`)); });
    child.on('close', (code) => { clearTimeout(timer); done({ code, out }); });
    if (input != null) child.stdin.end(input); else child.stdin.end();
  });
}
const must = async (cmd, args, opts, what) => {
  const r = await run(cmd, args, opts);
  if (r.code !== 0) throw new Error(`${what} failed:\n${r.out.slice(-1500)}`);
  return r.out;
};
// npm and npx are .cmd files on Windows: run them through node's own npm
const npm = (args, opts, what) => must(process.execPath, [join(process.execPath, '..', 'node_modules', 'npm', 'bin', 'npm-cli.js'), ...args], opts, what);

const freePort = () => new Promise((done) => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => done(port)); }); });

/** Clone, branch, change, build, verify. Returns a summary; saves runs/<name>/pr.json and pr.diff. */
export async function prepareChanges(name, { repo, appDir = '.', model = 'sonnet', startArgs, gitToken = null, log = () => {} } = {}) {
  const gitEnv = gitToken ? { GH_TOKEN: gitToken, GITHUB_TOKEN: gitToken } : {};
  const dir = runDir(name);
  const proposal = await readJson(join(dir, 'proposal.json'));
  const runInfo = await readJson(join(dir, 'run.json'), {});
  if (!proposal) throw new Error(`Run "${name}" has no proposal`);
  if (!runInfo.applied?.ok) log('note: this run has not been applied to Experience Workspace yet; the app will find no records until it is');
  const work = join(dir, 'repo');
  await rm(work, { recursive: true, force: true });
  const gh = GITHUB.exec(repo ?? '');
  if (repo && existsSync(repo)) await must('git', ['clone', '--quiet', resolve(repo), work], {}, 'Cloning the app');
  else if (gh) await must('gh', ['repo', 'clone', `${gh[1]}/${gh[2]}`, work, '--', '--quiet'], { env: gitEnv }, 'Cloning the app with gh (is `gh auth login` done?)');
  else throw new Error('Give the app\'s repository: a GitHub URL (owner/repo) or a local folder');
  const branch = `sc/onboard-${name}`;
  await must('git', ['checkout', '-q', '-b', branch], { cwd: work }, 'Creating the branch');
  const app = join(work, appDir);
  const lib = existsSync(join(app, 'src')) ? join('src', 'lib') : 'lib';
  await mkdir(join(app, lib), { recursive: true });
  await cp(join(ROOT, 'templates', 'sc.ts'), join(app, lib, 'sc.ts'));
  log(`cloned to ${work}, branch ${branch}, added ${lib}/sc.ts`);

  log('the coding agent is changing the app…');
  const ai = await run('claude', [
    '-p', '--model', model, '--permission-mode', 'acceptEdits', '--output-format', 'json',
    '--allowedTools', 'Read,Edit,Write,Glob,Grep,Bash(npm run build:*),Bash(npm run lint:*),Bash(npx tsc:*)',
    '--strict-mcp-config', '--setting-sources', '', '--no-session-persistence', // no MCP, and none of this machine's hooks in the app's clone
  ], { cwd: app, input: brief(proposal, { libPath: `${lib}/sc.ts`.replace(/\\/g, '/') }), timeoutMs: 1800000 });
  let aiResult = {};
  try { aiResult = JSON.parse(ai.out.slice(ai.out.indexOf('{'))); } catch { /* reported below */ }
  if (aiResult.is_error || ai.code !== 0) throw new Error(`The coding agent couldn't finish the changes: ${String(aiResult.result ?? ai.out).slice(0, 600)}`);
  log(`coding agent done ($${(aiResult.total_cost_usd ?? 0).toFixed(3)}, ${aiResult.num_turns ?? '?'} turns)`);

  log('building the changed app…');
  await npm(['install', '--no-audit', '--no-fund'], { cwd: app }, 'npm install');
  await npm(['run', 'build'], { cwd: app }, 'The build');
  const port = await freePort();
  const url = `http://localhost:${port}/`;
  const server = spawn(process.execPath, [join(process.execPath, '..', 'node_modules', 'npm', 'bin', 'npx-cli.js'), ...(startArgs ?? ['next', 'start', '-p', String(port)])], { cwd: app, windowsHide: true, env: { ...process.env, PORT: String(port) } });
  let verify;
  try {
    for (let i = 0; i < 60; i += 1) {
      const up = await fetch(url).then((r) => r.ok).catch(() => false);
      if (up) break;
      await new Promise((r) => { setTimeout(r, 1000); });
    }
    log(`verifying ${url}…`);
    verify = await verifyRun(name, url, { log: () => {} });
  } finally {
    server.kill();
  }
  const stat = await must('git', ['diff', '--stat'], { cwd: work }, 'git diff');
  const diff = await must('git', ['diff'], { cwd: work }, 'git diff');
  const added = (await must('git', ['status', '--porcelain'], { cwd: work }, 'git status')).split('\n').filter((l) => l.startsWith('??')).map((l) => l.slice(3));
  await writeFile(join(dir, 'pr.diff'), diff);
  const summary = { at: new Date().toISOString(), repo, appDir, branch, work, stat, added, verify, ai: { usd: aiResult.total_cost_usd ?? 0, turns: aiResult.num_turns ?? null }, ready: verify.parity === 100 && verify.recordsMarked > 0 };
  await writeFile(join(dir, 'pr.json'), JSON.stringify(summary, null, 1));
  const r = await readJson(join(dir, 'run.json'), {});
  r.pr = { ...summary, verify: undefined };
  r.cost = { ...r.cost, codeUsd: summary.ai.usd };
  await writeFile(join(dir, 'run.json'), JSON.stringify(r, null, 1));
  log(formatVerify(verify, runInfo.readability?.before));
  return summary;
}

/** Commit, push and open the PR. Only when a person says so. */
export async function openPr(name, { gitToken = null, log = () => {} } = {}) {
  const env = gitToken ? { GH_TOKEN: gitToken, GITHUB_TOKEN: gitToken } : {};
  const dir = runDir(name);
  const pr = await readJson(join(dir, 'pr.json'));
  const run = await readJson(join(dir, 'run.json'), {});
  if (!pr) throw new Error('Prepare the changes first');
  const v = pr.verify;
  const body = `Reads the app's content from Adobe Experience Workspace structured content, on the server, and makes it editable in SC Studio. Prepared by SC Onboard (run \`${name}\`).

**Verify** (crawl of the changed app)
- Parity: ${v.parity}% (every text shown before is still shown)
- Records marked for SC Studio: ${v.recordsMarked} of ${v.recordsExpected}
- AI readability (content in the HTML before scripts run): ${run.readability?.before?.overall.pct ?? '?'}% → ${v.readabilityAfter.overall.pct}%

**Cost**: Claude review $${(run.cost?.aiUsd ?? 0).toFixed(3)}, code changes $${(pr.ai.usd ?? 0).toFixed(3)}

Edit it: https://da.live/app/aemxsc/sc-studio/studio?app=<this app's URL>${pr.note ? `

> ${pr.note}` : ''}

🤖 Generated with [Claude Code](https://claude.com/claude-code)`;
  await must('git', ['add', '-A'], { cwd: pr.work }, 'git add');
  await must('git', ['commit', '-q', '-m', 'feat: read content from Experience Workspace (SC Onboard)\n\nCo-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>'], { cwd: pr.work }, 'git commit');
  await must('git', ['push', '-q', '-u', 'origin', pr.branch], { cwd: pr.work, env }, 'git push');
  const out = await must('gh', ['pr', 'create', '--title', 'Read content from Experience Workspace (SC Onboard)', '--body', body, '--head', pr.branch], { cwd: pr.work, env }, 'gh pr create');
  const url = out.trim().split('\n').find((l) => l.startsWith('https://')) ?? out.trim();
  log(`PR: ${url}`);
  run.pr = { ...run.pr, url, openedAt: new Date().toISOString() };
  await writeFile(join(dir, 'run.json'), JSON.stringify(run, null, 1));
  return url;
}
