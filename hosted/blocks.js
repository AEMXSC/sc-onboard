/*
 * The block catalog of EW Headless's block picker (core/blocks.js), for an applied run with page records:
 *   thumbnails   each section model's best place on the crawl's screenshot, cropped with the Images binding,
 *                kept in R2 at blocks/<org>/<site>/<model>.jpg and served by GET /api/blocks/<org>/<site>/<model>.jpg
 *   catalog      { blocks: [{ name, title, description, thumbnail? }] } at <root>/.blocks.json in
 *                Experience Workspace, written as the author (the one there before is backed up to the run)
 */
import { blockCatalog, catalogJson, clampBox } from '../core/blocks.js';
import { jpegSize } from '../core/jpeg.js';
import { cropped } from './crop.js';

const NAME = /^[a-z0-9-]+$/;
const ROOT = /^(\/[a-z0-9-]+)*$/;
const SHOT = /^screenshots\/\d+\.(jpg|png)$/;
const THUMB_WIDTH = 640;
const DA_SOURCE = 'https://admin.da.live/source';

/** The R2 key of a model's thumbnail; null unless org, site and model are plain names. */
export const blockKey = (org, site, model) => ([org, site, model].every((s) => NAME.test(s ?? '')) ? `blocks/${org}/${site}/${model}.jpg` : null);

/** The R2 key for /api/blocks/<org>/<site>/<model>.jpg (the path's steps), or null. */
export function blockPath(parts) {
  const [api, blocks, org, site, file, ...rest] = parts;
  if (api !== 'api' || blocks !== 'blocks' || rest.length || !/\.jpg$/.test(file ?? '')) return null;
  return blockKey(org, site, file.slice(0, -'.jpg'.length));
}

/**
 * GET /api/blocks/<org>/<site>/<model>.jpg. No sign-in: it's a crop of the public app's own
 * screenshot, and the picker shows it in an <img>, which sends no token.
 */
export async function blockImage(env, parts) {
  const key = blockPath(parts);
  const o = key && await env.RUNS.get(key);
  if (!o) return Response.json({ error: 'Not found' }, { status: 404, headers: { 'Cache-Control': 'no-store' } });
  return new Response(o.body, { headers: { 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=86400' } });
}

/** Each block's thumbnail in R2: { model: URL } for the ones made, and why the others weren't. */
async function thumbnails(env, runName, { org, site }, entries, origin) {
  const shots = new Map();
  const shot = (key) => {
    if (!shots.has(key)) shots.set(key, env.RUNS.get(`runs/${runName}/${key}`).then((o) => (o ? o.arrayBuffer() : null)));
    return shots.get(key);
  };
  const urls = {};
  const failed = [];
  const v = Date.now().toString(36); // a new address each time, past the day's cache
  for (const e of entries.filter((x) => x.box)) {
    const key = blockKey(org, site, e.name);
    try {
      if (!key) throw new Error('not a plain name');
      const bytes = SHOT.test(e.screenshot) ? await shot(e.screenshot) : null;
      if (!bytes) throw new Error('no screenshot');
      const size = jpegSize(new Uint8Array(bytes));
      const box = size ? clampBox(e.box, { w: size.width, h: size.height }) : e.box;
      if (!box) throw new Error('outside the screenshot');
      await env.RUNS.put(key, await cropped(env.IMAGES, bytes, box, { width: THUMB_WIDTH }), { httpMetadata: { contentType: 'image/jpeg' } });
      urls[e.name] = `${origin}/api/blocks/${org}/${site}/${e.name}.jpg?v=${v}`;
    } catch (err) {
      failed.push(`${e.name} (${err.message})`);
    }
  }
  return { urls, failed };
}

/**
 * The run's block catalog, thumbnails first, then <root>/.blocks.json written as the author.
 * Returns { line, blocks, thumbnails } (line: for the run's log); throws when the catalog can't be written.
 */
export async function writeBlockCatalog(env, runName, proposal, token, { origin, fetchFn = fetch } = {}) {
  const { org, site, root = '' } = proposal.site ?? {};
  if (!NAME.test(org ?? '') || !NAME.test(site ?? '') || !ROOT.test(root)) throw new Error(`not a site this can write to: ${org}/${site}${root}`);
  const capture = await env.RUNS.get(`runs/${runName}/capture.json`).then((o) => (o ? o.json() : null));
  const entries = blockCatalog(proposal, capture);
  if (!entries.length) return { line: 'block catalog: no page model, nothing written', blocks: 0, thumbnails: 0 };
  const { urls, failed } = env.IMAGES ? await thumbnails(env, runName, { org, site }, entries, origin) : { urls: {}, failed: [] };
  const url = `${DA_SOURCE}/${org}/${site}${root}/.blocks.json`;
  const auth = { Authorization: `Bearer ${token}` };
  const before = await fetchFn(url, { headers: auth });
  if (before.ok) await env.RUNS.put(`runs/${runName}/blocks-backup-${Date.now()}.json`, await before.text());
  const body = new FormData();
  body.append('data', new Blob([JSON.stringify(catalogJson(entries, urls), null, 1)], { type: 'application/json' }));
  const res = await fetchFn(url, { method: 'POST', headers: auth, body });
  if (!res.ok) throw new Error(`Experience Workspace answered ${res.status} for ${root}/.blocks.json`);
  const made = Object.keys(urls).length;
  const why = !env.IMAGES ? ' (no Images binding: no thumbnails)'
    : failed.length ? `; no thumbnail for ${failed.slice(0, 3).join(', ')}${failed.length > 3 ? '…' : ''}` : '';
  return { line: `block catalog: ${entries.length} blocks, ${made} with a thumbnail → ${root}/.blocks.json${why}`, blocks: entries.length, thumbnails: made };
}
