/*
 * After the app's PR: crawls the changed app and checks it against the run.
 *   parity          every text the app showed before is still shown (per page)
 *   instrumented    records and fields carrying SC Studio's markup, the site tag and the bridge
 *   readability     AI readability after (content now read on the server is in the HTML)
 * Saves runs/<name>/after/ and adds "verify" to run.json.
 */
import { join } from 'node:path';
import { writeFile } from 'node:fs/promises';
import { compare } from '../core/verify.js';
import { capture } from './capture.mjs';
import { readJson, runDir } from './pipeline.mjs';

export async function verifyRun(name, url, { log = () => {} } = {}) {
  const dir = runDir(name);
  const [run, proposal, before] = await Promise.all([readJson(join(dir, 'run.json')), readJson(join(dir, 'proposal.json')), readJson(join(dir, 'capture.json'))]);
  if (!proposal || !before) throw new Error(`Run "${name}" has no proposal yet`);
  const after = await capture(url ?? run.url, join(dir, 'after'), { maxRoutes: before.routes.length + 4, log });
  const result = { at: new Date().toISOString(), url: url ?? run.url, ...compare(before, after, proposal) };
  run.verify = result;
  run.readability = { ...run.readability, after: result.readabilityAfter };
  await writeFile(join(dir, 'run.json'), JSON.stringify(run, null, 1));
  return result;
}

export { compare, formatVerify } from '../core/verify.js';
