/*
 * The front door's config for a run, put where the shared front-door Worker reads it: KV key
 * frontdoor:<host> (host: <site>.aemxsc.com by default). The hosted runner does this on Apply;
 * this is the same from the CLI, through this computer's wrangler sign-in.
 */
import { spawnSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { frontdoorConfig } from '../core/frontdoor.js';
import { readJson, runDir } from './pipeline.mjs';

export { frontdoorConfig };

const FRONTDOOR = resolve(fileURLToPath(new URL('../frontdoor', import.meta.url)));
const KV_ID = '7cc94140a9034ddebe75d8d7e439ade7';
const DOMAIN = 'aemxsc.com';

export async function writeFrontdoor(name, { origin, edsRoutes = [], host } = {}) {
  const proposal = await readJson(join(runDir(name), 'proposal.json'));
  if (!proposal) throw new Error(`Run "${name}" has no proposal`);
  const config = frontdoorConfig(proposal, { origin, edsRoutes });
  const key = `frontdoor:${host ?? `${proposal.site.site}.${DOMAIN}`}`;
  const file = join(FRONTDOOR, 'config.json');
  await writeFile(file, JSON.stringify(config));
  const npx = join(process.execPath, '..', 'node_modules', 'npm', 'bin', 'npx-cli.js');
  const r = spawnSync(process.execPath, [npx, '--yes', 'wrangler@4', 'kv', 'key', 'put', '--remote', `--namespace-id=${KV_ID}`, key, '--path', file], { cwd: FRONTDOOR, encoding: 'utf8', windowsHide: true });
  if (r.status !== 0) throw new Error(`Couldn't save the front door's config to KV:\n${(r.stderr || r.stdout).slice(-600)}`);
  return { file, key, config };
}
