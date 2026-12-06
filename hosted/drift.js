/*
 * Drift in the cloud: has an applied run's app changed its own content since the import?
 *   DriftWorkflow  crawl the app again (its own URL, not the front door) over the bindings' routes,
 *                  read the published records (da-sc's live tier: no sign-in), compare
 *                  (core/drift.js), save runs/<name>/drift.json and a summary on run.drift
 *   takeChange     the person's "Take the app's text": write it to the record and preview it, with
 *                  Apply's record and publish writes (core/apply.js; publish previews and publishes),
 *                  with their own sign-in. Nothing else here writes to EW. What it wrote is the field's
 *                  baseline from then on (drift-taken/, one object per field), in place of the import value.
 *   keepChange     "Keep Experience Workspace's": hidden until the app's text changes again
 */
import { WorkflowEntrypoint } from 'cloudflare:workers';
import { launch } from '@cloudflare/playwright';
import { SC_API, runApply } from '../core/apply.js';
import { crawl } from '../core/crawl.js';
import { compareToImport, driftKey, driftReport, safeToTake, valueAt, withValue } from '../core/drift.js';
import { approved } from '../core/proposal.js';

const DA_SC = 'https://da-sc.adobeaem.workers.dev';
const ONCE = { retries: { limit: 0, delay: '1 second' }, timeout: '15 minutes' };
const BUSY_MS = 20 * 60 * 1000; // a check marked as running longer than this has stopped
const TAKE_MS = 60 * 1000; // a Take holding the run's lock longer than this has stopped

const readJson = async (bucket, key) => { const o = await bucket.get(key); return o ? o.json() : null; };
const r2Store = (bucket, prefix) => ({ put: (key, data) => bucket.put(`${prefix}/${key}`, data) });
const fail = (message, status) => Object.assign(new Error(message), { status });
// what Take wrote, one object per field: two Takes at once can't lose one
const takenFolder = (name) => `runs/${name}/drift-taken/`;
const takenKey = (name, field) => `${takenFolder(name)}${encodeURIComponent(field)}.json`;

/** The values Take wrote: { 'path|field': value }. */
export async function readTaken(env, name) {
  const prefix = takenFolder(name);
  const taken = {};
  for (let page = { truncated: true }; page.truncated;) {
    page = await env.RUNS.list({ prefix, cursor: page.cursor });
    await Promise.all(page.objects.map(async ({ key }) => { taken[decodeURIComponent(key.slice(prefix.length, -'.json'.length))] = await readJson(env.RUNS, key); }));
  }
  return taken;
}

/** The published records, by path. One that isn't published (or can't be read) is left out. */
async function liveRecords({ org, site }, paths) {
  const data = {};
  await Promise.all(paths.map(async (path) => {
    const res = await fetch(`${DA_SC}/live/${org}/${site}${path.split('/').map(encodeURIComponent).join('/')}`);
    if (res.ok) data[path] = (await res.json()).data;
  }));
  return data;
}

/** drift.json, and its counts on run.drift (the run list's badge). */
async function saveDrift(env, name, report) {
  await env.RUNS.put(`runs/${name}/drift.json`, JSON.stringify(report, null, 1));
  const run = await readJson(env.RUNS, `runs/${name}/run.json`);
  run.drift = { at: report.at, changed: report.changed.length, missing: report.missing, editedInEw: report.editedInEw };
  await env.RUNS.put(`runs/${name}/run.json`, JSON.stringify(run, null, 1));
}

export class DriftWorkflow extends WorkflowEntrypoint {
  async run(event, step) {
    const { name } = event.payload;
    const env = this.env;
    let error = null;
    try {
      await step.do('check', ONCE, async () => {
        const run = await readJson(env.RUNS, `runs/${name}/run.json`);
        const p = approved(await readJson(env.RUNS, `runs/${name}/proposal.json`));
        const bound = [...new Set(p.bindings.map((b) => b.route))];
        const now = await crawl(run.url, {
          launch: () => launch(env.BROWSER),
          store: r2Store(env.RUNS, `runs/${name}/drift`),
          routes: bound,
          maxRoutes: bound.length,
        });
        const records = await liveRecords(p.site, [...new Set(p.bindings.map((b) => b.path))]);
        const kept = (await readJson(env.RUNS, `runs/${name}/drift-kept.json`)) ?? [];
        const taken = await readTaken(env, name);
        await saveDrift(env, name, driftReport(compareToImport(p.bindings, records, now, Object.fromEntries(p.records.map((r) => [r.path, r.data])), taken), kept));
      });
    } catch (e) {
      error = e.message;
    }
    // also when the check failed or died (a timeout): the run mustn't stay "checking"
    await step.do('done', () => stopChecking(env, name, error));
  }
}

/** Ends a check: run.drift without `checking`, and with the error when it stopped. */
async function stopChecking(env, name, error) {
  const run = await readJson(env.RUNS, `runs/${name}/run.json`);
  const { checking, ...was } = run.drift ?? {};
  run.drift = error ? { ...was, error: error.slice(0, 500), errorAt: new Date().toISOString() } : was;
  await env.RUNS.put(`runs/${name}/run.json`, JSON.stringify(run, null, 1));
}

/** Starts a drift check of an applied run (the daily cron, or POST /api/runs/:name/drift). */
export async function startDrift(env, name) {
  const key = `runs/${name}/run.json`;
  const run = await readJson(env.RUNS, key);
  if (!run) throw fail('No such run', 404);
  if (run.status !== 'applied') throw fail('Apply the run first', 400);
  if (run.drift?.checking && Date.now() - Date.parse(run.drift.checking) < BUSY_MS) throw fail('Already checking this run', 409);
  const { error, errorAt, ...was } = run.drift ?? {};
  run.drift = { ...was, checking: new Date().toISOString() };
  await env.RUNS.put(key, JSON.stringify(run, null, 1));
  try {
    await env.DRIFT.create({ id: `drift-${name}-${Date.now()}`, params: { name } });
  } catch (e) {
    await stopChecking(env, name, e.message);
    throw e;
  }
}

async function changeOf(env, name, { path, field } = {}) {
  const report = await readJson(env.RUNS, `runs/${name}/drift.json`);
  const c = report?.changed.find((x) => x.path === path && x.field === field);
  if (!c) throw fail('No such change: check for drift again', 404);
  return { report, c };
}

/** Forgets what Take wrote (Apply again: the import values are the baselines again). */
export async function clearTaken(env, name) {
  for (let page = { truncated: true }; page.truncated;) {
    page = await env.RUNS.list({ prefix: takenFolder(name), cursor: page.cursor });
    if (page.objects.length) await env.RUNS.delete(page.objects.map((o) => o.key));
  }
}

/**
 * Writes the app's text to the record, previews and publishes it, as the signed-in person
 * (fetchFn). One Take at a time per run (TakeLock): two on one record would each write back the
 * other's old value.
 */
export async function takeChange(env, name, fetchFn, input) {
  const lock = env.TAKE_LOCK?.get(env.TAKE_LOCK.idFromName(name));
  if (lock && !(await lock.acquire(TAKE_MS))) throw fail('Another Take on this run is running: try again in a moment', 409);
  try {
    return await take(env, name, fetchFn, input);
  } finally {
    await lock?.release();
  }
}

async function take(env, name, fetchFn, input) {
  const { report, c } = await changeOf(env, name, input);
  const { site, records } = await readJson(env.RUNS, `runs/${name}/proposal.json`);
  const url = `${SC_API}/source/${site.org}/${site.site}${c.path}.json`;
  const res = await fetchFn(url, { cache: 'no-store' });
  if (!res.ok) throw fail(`Reading ${c.path} returned HTTP ${res.status}`, res.status === 401 ? 401 : 400);
  const text = await res.text();
  const doc = JSON.parse(text);
  if (!doc?.metadata || !doc.data) throw fail(`${c.path} isn't a structured content record`, 400);
  const key = takenKey(name, `${c.path}|${c.field}`);
  const current = valueAt(doc.data, c.field);
  // already written (a Take whose publish failed): only publish
  const written = current != null && safeToTake(current, c.now);
  if (!written && !safeToTake(current, (await readJson(env.RUNS, key)) ?? valueAt(records.find((r) => r.path === c.path)?.data, c.field))) throw fail('Edited in Experience Workspace since the check: open it there', 409);
  const log = [];
  const ops = [{ op: 'publish', label: `publish ${c.path}`, url }];
  if (!written) {
    await env.RUNS.put(`runs/${name}/backup-${Date.now()}.json`, JSON.stringify({ [url]: text }));
    ops.unshift({ op: 'record', label: `record ${c.path}`, url, doc: { metadata: doc.metadata, data: withValue(doc.data, c.field, c.now) } });
  }
  const results = await runApply(ops, fetchFn, { log: (l) => log.push(l) });
  // the baseline as soon as the record holds the text, so a failed publish can be retried
  if (written || results[0]?.ok) await env.RUNS.put(key, JSON.stringify(c.now));
  if (results.length !== ops.length || results.some((r) => !r.ok)) throw fail(`The write stopped: ${log.at(-1) ?? 'no answer'}`, 400);
  await saveDrift(env, name, { ...report, changed: report.changed.filter((x) => x !== c) });
  return { ok: true, log };
}

/** Keeps Experience Workspace's value: this change stays hidden until the app shows another text. */
export async function keepChange(env, name, input) {
  const { report, c } = await changeOf(env, name, input);
  const kept = (await readJson(env.RUNS, `runs/${name}/drift-kept.json`)) ?? [];
  await env.RUNS.put(`runs/${name}/drift-kept.json`, JSON.stringify([...kept, driftKey(c)]));
  await saveDrift(env, name, { ...report, changed: report.changed.filter((x) => x !== c) });
  return { ok: true };
}
