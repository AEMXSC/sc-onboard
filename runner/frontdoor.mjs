/*
 * The front door's config from a run: the app's origin, the EW site, and each page's bindings
 * (only approved records). Writes frontdoor/config.json, which frontdoor/worker.js imports.
 */
import { writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { approved } from '../core/proposal.js';
import { readJson, runDir } from './pipeline.mjs';

const FRONTDOOR = resolve(fileURLToPath(new URL('../frontdoor', import.meta.url)));

/** { origin, site, routes: { route: [{ selector, path, field, aue, label }] } } */
export function frontdoorConfig(proposal, { origin } = {}) {
  const p = approved(proposal);
  const titles = new Map(p.models.flatMap((m) => Object.entries(m.schema.properties).map(([f, prop]) => [`${m.name}.${f}`, prop.title ?? f])));
  const modelOf = new Map(p.records.map((r) => [r.path, r.model]));
  const routes = {};
  for (const b of p.bindings) {
    (routes[b.route] ??= []).push({
      // the element in the server's HTML (what the edge rewrites); else the hydrated page's selector
      selector: b.ssr ?? b.selector, path: b.path, field: b.field, aue: b.aue ?? null,
      label: titles.get(`${modelOf.get(b.path)}.${String(b.field).split('/')[0]}`) ?? b.field,
    });
  }
  return { origin: origin ?? new URL(p.app.url).origin, site: `${p.site.org}/${p.site.site}`, routes };
}

export async function writeFrontdoor(name, { origin } = {}) {
  const proposal = await readJson(join(runDir(name), 'proposal.json'));
  if (!proposal) throw new Error(`Run "${name}" has no proposal`);
  const config = frontdoorConfig(proposal, { origin });
  const file = join(FRONTDOOR, 'config.json');
  await writeFile(file, JSON.stringify(config, null, 1));
  return { file, config };
}
