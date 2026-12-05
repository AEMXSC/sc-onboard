/*
 * The Onboard screen's local server: serves the screen and its API on this computer only
 * (127.0.0.1). Runs crawl here, with Playwright, and the review uses this person's own
 * Claude Code sign-in. Opened inside Experience Workspace, the screen calls this API too.
 *
 *   GET  /api/health                       is the runner up, and can it review with Claude
 *   GET  /api/settings                     project connections and defaults, agent permissions (never tokens)
 *   PUT  /api/settings                     save them; custom tokens are held in memory only
 *   POST /api/sites                        { org, site, helix6, codeRepo }: create a new site (needs the write permission)
 *   GET  /api/runs                         every run, newest first
 *   POST /api/runs                         start one: { url, site, name?, root?, pages?, cms? }
 *   GET  /api/runs/:name                   its run.json (status, log, timings, readability, cost)
 *   GET  /api/runs/:name/proposal          its proposal
 *   PUT  /api/runs/:name/decisions         { id, decision } a person's call on a candidate
 *   GET  /api/runs/:name/screenshots/:n    a page screenshot
 *   POST /api/runs/:name/pr                { repo, appDir }: prepare the app's changes (clone, branch, edit, build, verify)
 *   POST /api/runs/:name/pr/open           commit, push and open the PR
 *   POST /api/runs/:name/apply             { write, assets, publish, buildIndex, overwrite }
 *                                          Authorization: the author's EW sign-in (else the local one)
 * A CMS token sent with a run is used in memory and never written.
 */
import { spawnSync } from 'node:child_process';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateProposal, withDecision } from '../core/proposal.js';
import { applyRun, daToken } from './apply.mjs';
import { loadSettings, requirePermission, saveSettings, status, tokens } from './settings.mjs';
import { createSite } from './site.mjs';
import { RUNS, readJson, runDir, runOnboarding } from './pipeline.mjs';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const STATIC = { '/onboard/': 'onboard/index.html' };
const SERVED = ['onboard/', 'core/', 'importers/infer.js'];
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json' };
const ORIGINS = /^(https:\/\/([a-z0-9-]+\.)*(da\.live|aem\.live|aem\.page)|http:\/\/(localhost|127\.0\.0\.1)(:\d+)?)$/;
const running = new Set();

const claudeAvailable = () => spawnSync('claude', ['--version'], { encoding: 'utf8', windowsHide: true }).status === 0;

function cors(req, res) {
  const origin = req.headers.origin;
  if (origin && ORIGINS.test(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, OPTIONS');
    res.setHeader('Access-Control-Allow-Private-Network', 'true'); // Chrome's local network access
  }
}

const send = (res, status, body, type = 'application/json') => {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(type === 'application/json' ? JSON.stringify(body) : body);
};

async function body(req) {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 1e6) throw new Error('Request too large');
  }
  return raw ? JSON.parse(raw) : {};
}

async function listRuns() {
  const names = await readdir(RUNS).catch(() => []);
  const runs = await Promise.all(names.map((n) => readJson(join(RUNS, n, 'run.json'), null)));
  return runs.filter(Boolean)
    .map(({ log, review, ...r }) => ({ ...r, running: running.has(r.name) }))
    .sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)));
}

async function api(req, res, parts) {
  const [, , name, sub, file] = parts;
  if (parts[1] === 'health') return send(res, 200, { ok: true, claude: claudeAvailable(), runs: RUNS });
  if (parts[1] === 'settings' && req.method === 'GET') return send(res, 200, { ...(await loadSettings()), status: status() });
  if (parts[1] === 'settings' && req.method === 'PUT') return send(res, 200, { ...(await saveSettings(await body(req))), status: status() });
  if (parts[1] === 'sites' && req.method === 'POST') {
    await requirePermission('write');
    const o = await body(req);
    const bearer = await daToken(/^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1] ?? tokens().imsToken);
    const fetchFn = (url, init = {}) => fetch(url, { ...init, headers: { ...init.headers, Authorization: `Bearer ${bearer}` } });
    const d = (await loadSettings()).defaults;
    return send(res, 201, await createSite({ org: o.org, site: o.site, helix6: o.helix6 ?? d.helix6, codeRepo: o.codeRepo || d.codeRepo }, fetchFn));
  }
  if (parts[1] !== 'runs') return send(res, 404, { error: 'Not found' });
  if (!name && req.method === 'GET') return send(res, 200, await listRuns());
  if (!name && req.method === 'POST') {
    const input = await body(req);
    const { runOptions } = await import('./pipeline.mjs');
    const o = runOptions(input); // checks input before answering
    if (running.has(o.name)) return send(res, 409, { error: `"${o.name}" is already running` });
    if (o.createSite) {
      const bearer = await daToken(tokens().imsToken);
      const fetchFn = (url, init = {}) => fetch(url, { ...init, headers: { ...init.headers, Authorization: `Bearer ${bearer}` } });
      const found = await fetchFn(`https://admin.hlx.page/config/${o.org}/sites/${o.site}.json`);
      if (found.status === 404) {
        await requirePermission('write');
        const d = (await loadSettings()).defaults;
        await createSite({ org: o.org, site: o.site, helix6: d.helix6, codeRepo: d.codeRepo }, fetchFn);
      }
    }
    running.add(o.name);
    runOnboarding(input).catch(() => {}).finally(() => running.delete(o.name));
    return send(res, 202, { name: o.name });
  }
  const dir = runDir(name);
  if (!sub && req.method === 'GET') {
    const run = await readJson(join(dir, 'run.json'), null);
    return run ? send(res, 200, { ...run, running: running.has(name), preparing: running.has(`pr:${name}`) }) : send(res, 404, { error: 'No such run' });
  }
  if (sub === 'proposal' && req.method === 'GET') {
    const p = await readJson(join(dir, 'proposal.json'), null);
    return p ? send(res, 200, p) : send(res, 404, { error: 'No proposal yet' });
  }
  if (sub === 'decisions' && req.method === 'PUT') {
    const { id, decision } = await body(req);
    const p = withDecision(await readJson(join(dir, 'proposal.json')), id, decision);
    const errors = validateProposal(p);
    if (errors.length) return send(res, 400, { error: errors.join('; ') });
    await writeFile(join(dir, 'proposal.json'), JSON.stringify(p, null, 1));
    return send(res, 200, { ok: true });
  }
  if (sub === 'screenshots' && req.method === 'GET' && /^\d+\.(png|jpg)$/.test(file ?? '')) {
    return send(res, 200, await readFile(join(dir, 'screenshots', file)), file.endsWith('.jpg') ? 'image/jpeg' : 'image/png');
  }
  if (sub === 'pr' && req.method === 'POST') {
    const { openPr, prepareChanges } = await import('./pr.mjs');
    await requirePermission('git');
    if (file === 'open') return send(res, 200, { url: await openPr(name, { gitToken: tokens().gitToken }) });
    const o = await body(req);
    if (running.has(`pr:${name}`)) return send(res, 409, { error: 'Already preparing the changes' });
    running.add(`pr:${name}`);
    prepareChanges(name, { repo: o.repo, appDir: o.appDir || '.', gitToken: tokens().gitToken }).catch(async (e) => {
      const r = await readJson(join(dir, 'run.json'), {});
      r.pr = { error: e.message, at: new Date().toISOString() };
      await writeFile(join(dir, 'run.json'), JSON.stringify(r, null, 1));
    }).finally(() => running.delete(`pr:${name}`));
    return send(res, 202, { preparing: true });
  }
  if (sub === 'apply' && req.method === 'POST') {
    const o = await body(req);
    if (o.write) await requirePermission('write');
    const token = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1] ?? tokens().imsToken ?? undefined;
    const lines = [];
    const r = await applyRun(name, { write: Boolean(o.write), assets: o.assets, aemRepo: o.aemRepo || (await loadSettings()).defaults.aemRepo || null, aemToken: tokens().aemToken, publish: o.publish !== false, buildIndex: Boolean(o.buildIndex), overwrite: Boolean(o.overwrite), token, log: (l) => lines.push(l) });
    return send(res, 200, { ...r, log: lines });
  }
  return send(res, 404, { error: 'Not found' });
}

async function staticFile(res, path) {
  const rel = STATIC[path] ?? path.replace(/^\//, '');
  const file = normalize(join(ROOT, rel));
  if (!file.startsWith(ROOT) || !SERVED.some((s) => rel.startsWith(s))) return send(res, 404, 'Not found', 'text/plain');
  try {
    return send(res, 200, await readFile(file), TYPES[extname(file)] ?? 'application/octet-stream');
  } catch {
    return send(res, 404, 'Not found', 'text/plain');
  }
}

export function serve({ port = 4300 } = {}) {
  const server = createServer(async (req, res) => {
    cors(req, res);
    if (req.method === 'OPTIONS') return send(res, 204, '', 'text/plain');
    const path = new URL(req.url, 'http://localhost').pathname;
    try {
      if (path.startsWith('/api/')) return await api(req, res, path.split('/').filter(Boolean));
      if (path === '/' || path === '/onboard') {
        res.writeHead(302, { Location: '/onboard/' });
        return res.end();
      }
      return await staticFile(res, path);
    } catch (e) {
      return send(res, 400, { error: e.message });
    }
  });
  return new Promise((done) => server.listen(port, '127.0.0.1', () => {
    console.log(`SC Onboard: http://localhost:${port}/  (runs in ${RUNS})`);
    done(server);
  }));
}
