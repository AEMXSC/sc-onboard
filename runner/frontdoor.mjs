/*
 * The front door's config from a run: the app's origin, the EW site, and each page's bindings
 * (only approved records). Writes frontdoor/config.json, which frontdoor/worker.js imports.
 */
import { writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { frontdoorConfig } from '../core/frontdoor.js';

export { frontdoorConfig };
import { readJson, runDir } from './pipeline.mjs';

const FRONTDOOR = resolve(fileURLToPath(new URL('../frontdoor', import.meta.url)));

export async function writeFrontdoor(name, { origin } = {}) {
  const proposal = await readJson(join(runDir(name), 'proposal.json'));
  if (!proposal) throw new Error(`Run "${name}" has no proposal`);
  const config = frontdoorConfig(proposal, { origin });
  const file = join(FRONTDOOR, 'config.json');
  await writeFile(file, JSON.stringify(config, null, 1));
  return { file, config };
}
