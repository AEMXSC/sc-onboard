/*
 * Stardust (adobe/skills, v0.55+) as an optional naming source. When someone has run
 * `/stardust:extract <url> --prep` and `/stardust:direct --prep` on the app, Stardust holds
 * components a person confirmed and named, each with an anatomy (part → selector) and author
 * fields (properties, each filling a part). SC Onboard's crawl evaluates those selectors in the
 * live page and tags every element with its component and part; the DOM importer then names
 * models and fields after them. Structure and values still come from the crawl.
 *
 * Reads, under <dir>/stardust/:
 *   migration.json                     modules[]: { id|name, instances: [{ slug, selector }] }
 *   current/design/components/*.json   { name, title, anatomy: [{ part, selector }], properties: [{ name, type, part, options }] }
 *   current/pages/<slug>.json          { url }
 */
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

const KIND = { text: 'text', richtext: 'rich-text', image: 'image', link: 'url', select: 'enum', number: 'number', date: 'date', boolean: 'boolean', list: 'list' };

async function json(file, what) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch (e) {
    throw new Error(`Stardust: couldn't read ${what} (${file}): ${e.message}`);
  }
}

/** The components and where they are: { components: Map, annotations: [{ route, selector, component, parts }] }. */
export async function readStardust(dir) {
  const root = join(dir, 'stardust');
  const migration = await json(join(root, 'migration.json'), 'migration.json');
  if (!Array.isArray(migration.modules)) throw new Error('Stardust: migration.json has no modules[] (run /stardust:extract --prep first)');
  const compDir = join(root, 'current', 'design', 'components');
  const files = (await readdir(compDir).catch(() => [])).filter((f) => f.endsWith('.json'));
  if (!files.length) throw new Error(`Stardust: no confirmed components in ${compDir} (run /stardust:direct --prep to name them)`);
  const components = new Map();
  for (const f of files) {
    const c = await json(join(compDir, f), f);
    if (!c.name) throw new Error(`Stardust: ${f} has no name`);
    components.set(c.name, {
      name: c.name,
      title: c.title ?? c.name,
      anatomy: (c.anatomy ?? []).filter((a) => a.part && a.selector),
      properties: (c.properties ?? []).map((p) => ({ ...p, kind: KIND[p.type] ?? null })),
    });
  }
  const routes = new Map();
  const routeOf = async (slug) => {
    if (!routes.has(slug)) {
      const page = await json(join(root, 'current', 'pages', `${slug}.json`), `page ${slug}`).catch(() => null);
      routes.set(slug, page?.url ? new URL(page.url).pathname.replace(/\/+$/, '') || '/' : (slug === 'home' ? '/' : null));
    }
    return routes.get(slug);
  };
  const annotations = [];
  for (const m of migration.modules) {
    const c = components.get(m.name ?? m.id);
    if (!c) continue; // a candidate nobody confirmed
    for (const i of m.instances ?? []) {
      const route = await routeOf(i.slug);
      if (route && i.selector) annotations.push({ route, selector: i.selector, component: c.name, parts: c.anatomy });
    }
  }
  if (!annotations.length) throw new Error('Stardust: no confirmed component has instances on a page (check migration.json modules[].instances)');
  return { components, annotations };
}

/** The author field a part fills, if Stardust names one. */
export function propertyFor(components, component, part) {
  return components.get(component)?.properties.find((p) => p.part === part) ?? null;
}
