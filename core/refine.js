/*
 * The judgment step's two pure halves: summarize a proposal for the model to review, and
 * apply its answer (a patch) safely. The model only proposes names, titles, a few kind changes
 * and decisions; the patch is checked here, and anything unsafe is ignored and reported.
 */
import { plural } from '../importers/infer.js';
import { NAME, slugify, validateProposal } from './proposal.js';
import { kindOf, propertyFor } from './schema-map.js';

const FIELD = /^[a-z][A-Za-z0-9]*$/;
const SAFE_KINDS = ['text', 'long-text', 'rich-text', 'url', 'enum', 'number', 'date'];

/** What the reviewer sees: models, fields with kinds and sample values, decisions. Small on purpose. `only`: these models' names. */
export function summarize(p, { samples = 3, chars = 80, only = null } = {}) {
  return {
    app: p.app.url,
    sources: p.sources.map((s) => s.label),
    models: p.models.filter((m) => !only || only.includes(m.name)).map((m) => {
      const records = p.records.filter((r) => r.model === m.name);
      const d = p.decisions.find((x) => x.model === m.name);
      return {
        name: m.name,
        ...(m.namedBy ? { namedBy: m.namedBy } : {}),
        kind: m.kind,
        records: records.length,
        decision: d?.decision,
        shownOn: d?.routes?.slice(0, 5),
        fields: Object.entries(m.schema.properties).map(([f, prop]) => ({
          name: f,
          kind: kindOf(prop),
          source: m.fieldSources?.[f] ?? 'dom',
          samples: records.map((r) => r.data[f]).filter((v) => v != null).slice(0, samples)
            .map((v) => (typeof v === 'object' ? JSON.stringify(v) : String(v)).replace(/<[^>]+>/g, ' ').slice(0, chars)),
        })),
      };
    }),
    skipped: p.decisions.filter((d) => !d.model).map((d) => d.reason),
  };
}

/** What the reviewer is told (the CLI and the API use the same words). */
export const REVIEW_SYSTEM = `You review a content model that a crawler inferred from a web app, before it is
created in Adobe Experience Workspace as structured content. Authors will edit these models.
Return a patch matching the JSON schema. For each model worth changing:
- rename it to what a person sees on the page, not what the markup is called: singular, lowercase,
  dashes (customer-logo, blog-post, hero; never main7, section2 or item)
- give it and its fields human titles ("Customer logo"); rename fields to clear camelCase (headline, ctaLabel)
- fix a field's kind only when the samples clearly show it (a price is number, a long paragraph long-text)
- set decision: "skip" for anything that isn't authored content (cookie banners, legal boilerplate
  repeated everywhere, live data such as stock, hours or prices from a store system, navigation),
  "singleton" for one-off sections, "model" for collections
- give a one-sentence reason an author understands
Leave out models and fields that are fine. Never invent fields or values. Keep the names of
models marked namedBy "stardust": a person confirmed them.
Images, when there are any, show the candidates as the page renders them: each is a crop of the page's
screenshot captioned with its model's name, or a whole page's screenshot with each model's box
(x, y, width × height in pixels) in its caption. Use them to see what each model is; the samples are
the values. A request may hold only some of the proposal's models: review those.`;

/** The JSON Schema the reviewer must answer with. */
export const PATCH_SCHEMA = {
  type: 'object',
  required: ['models'],
  properties: {
    models: {
      type: 'array',
      items: {
        type: 'object',
        required: ['name'],
        properties: {
          name: { type: 'string', description: 'the model as named now' },
          rename: { type: 'string', description: 'a better model name: lowercase, dashes, singular (product, blog-post)' },
          title: { type: 'string', description: 'a human title (Product, Blog post)' },
          decision: { enum: ['model', 'singleton', 'skip'] },
          reason: { type: 'string', description: 'one sentence an author understands' },
          fields: {
            type: 'array',
            items: {
              type: 'object',
              required: ['name'],
              properties: {
                name: { type: 'string' },
                rename: { type: 'string', description: 'camelCase (headline, ctaLabel)' },
                title: { type: 'string' },
                kind: { enum: SAFE_KINDS },
              },
            },
          },
        },
      },
    },
  },
};

/** Model names in groups of at most `size`, to review side by side: a page's models together where they fit. */
export function groupCandidates(p, size = 12) {
  const pages = new Map();
  for (const m of p.models) {
    const d = p.decisions.find((x) => x.model === m.name);
    const page = d?.screenshot ?? d?.routes?.[0] ?? '';
    pages.set(page, [...(pages.get(page) ?? []), m.name]);
  }
  const groups = [];
  for (const names of pages.values()) {
    for (let i = 0; i < names.length; i += size) {
      const chunk = names.slice(i, i + size);
      const last = groups.at(-1);
      if (last && last.length + chunk.length <= size) last.push(...chunk);
      else groups.push(chunk);
    }
  }
  return groups;
}

/** A patch whose model renames clash neither with `taken` names nor with each other: name, name-2, name-3. */
export function dedupeRenames(patch, taken) {
  const used = new Set(taken);
  return {
    ...patch,
    models: (patch?.models ?? []).map((mp) => {
      if (!mp.rename || mp.rename === mp.name) return mp;
      let name = mp.rename;
      for (let i = 2; used.has(name); i += 1) name = `${mp.rename}-${i}`;
      used.add(name);
      return { ...mp, rename: name };
    }),
  };
}

/** Can every value of a field become this kind? Returns the converted values' mapper, or null. */
function converter(kind, values) {
  if (kind === 'text' || kind === 'long-text' || kind === 'rich-text') return values.every((v) => typeof v === 'string') ? (v) => v : null;
  if (kind === 'url') return values.every((v) => /^https?:\/\//.test(v)) ? (v) => v : null;
  if (kind === 'number') return values.every((v) => !Number.isNaN(Number(String(v).replace(/[$€£,\s]/g, '')))) ? (v) => Number(String(v).replace(/[$€£,\s]/g, '')) : null;
  if (kind === 'date') return values.every((v) => !Number.isNaN(Date.parse(v))) ? (v) => new Date(v).toISOString().slice(0, 10) : null;
  if (kind === 'enum') return values.every((v) => typeof v === 'string' && v.length <= 40) ? (v) => slugify(v) : null;
  return null;
}

/** Applies a reviewer's patch. Returns { proposal, applied: [text], ignored: [text] }. */
export function applyPatch(original, patch) {
  let p = structuredClone(original);
  const applied = []; const ignored = [];

  for (const mp of patch?.models ?? []) {
    const m = p.models.find((x) => x.name === mp.name);
    if (!m) { ignored.push(`model ${mp.name}: not in the proposal`); continue; }
    const records = p.records.filter((r) => r.model === m.name);
    const d = p.decisions.find((x) => x.model === m.name);

    for (const fp of mp.fields ?? []) {
      const prop = m.schema.properties[fp.name];
      if (!prop) { ignored.push(`${m.name}.${fp.name}: no such field`); continue; }
      if (fp.kind && fp.kind !== kindOf(prop)) {
        const values = records.map((r) => r.data[fp.name]).filter((v) => v != null);
        const convert = ['list', 'reference', 'image'].includes(kindOf(prop)) ? null : converter(fp.kind, values);
        if (!convert) ignored.push(`${m.name}.${fp.name}: can't become ${fp.kind}`);
        else {
          records.forEach((r) => { if (r.data[fp.name] != null) r.data[fp.name] = convert(r.data[fp.name]); });
          const enumValues = [...new Set(records.map((r) => r.data[fp.name]).filter((v) => v != null))];
          m.schema.properties[fp.name] = propertyFor(fp.kind, { title: prop.title, values: enumValues });
          applied.push(`${m.name}.${fp.name}: ${kindOf(prop)} → ${fp.kind}`);
        }
      }
      if (fp.title) m.schema.properties[fp.name].title = fp.title;
      if (fp.rename && fp.rename !== fp.name) {
        if (!FIELD.test(fp.rename) || m.schema.properties[fp.rename]) { ignored.push(`${m.name}.${fp.name}: can't rename to "${fp.rename}"`); continue; }
        m.schema.properties = Object.fromEntries(Object.entries(m.schema.properties).map(([k, v]) => [k === fp.name ? fp.rename : k, v]));
        if (m.schema.required) m.schema.required = m.schema.required.map((k) => (k === fp.name ? fp.rename : k));
        if (m.fieldSources?.[fp.name]) { m.fieldSources[fp.rename] = m.fieldSources[fp.name]; delete m.fieldSources[fp.name]; }
        records.forEach((r) => { r.data = Object.fromEntries(Object.entries(r.data).map(([k, v]) => [k === fp.name ? fp.rename : k, v])); });
        const paths = new Set(records.map((r) => r.path));
        p.bindings.forEach((b) => {
          if (paths.has(b.path) && (b.field === fp.name || b.field.startsWith(`${fp.name}/`))) b.field = fp.rename + b.field.slice(fp.name.length);
        });
        applied.push(`${m.name}.${fp.name} → ${fp.rename}`);
      }
    }

    if (mp.title) m.title = mp.title;
    if (mp.decision && d && mp.decision !== d.decision) {
      if (mp.decision === 'singleton' && records.length > 1) ignored.push(`${m.name}: can't be a singleton with ${records.length} records`);
      else { applied.push(`${m.name}: ${d.decision} → ${mp.decision}`); d.decision = mp.decision; }
    }
    if (mp.reason && d) d.reason = mp.reason;
    if (mp.rename && mp.rename !== m.name && m.namedBy === 'stardust') ignored.push(`${m.name}: named in Stardust, kept`);
    else if (mp.rename && mp.rename !== m.name) {
      if (!NAME.test(mp.rename) || p.models.some((x) => x.name === mp.rename || (x.name !== m.name && x.folder === plural(mp.rename)))) { ignored.push(`${m.name}: can't rename to "${mp.rename}"`); continue; }
      p = renameModel(p, m.name, mp.rename);
      applied.push(`model ${mp.name} → ${mp.rename}`);
    }
  }
  const errors = validateProposal(p);
  if (errors.length) return { proposal: original, applied: [], ignored: [...ignored, ...errors.map((e) => `rejected, the result was invalid: ${e}`)] };
  return { proposal: p, applied, ignored };
}

/** A model renamed everywhere: its folder, record paths, bindings, decisions and references to it. */
export function renameModel(p, from, to) {
  const m = p.models.find((x) => x.name === from);
  const oldFolder = `${p.site.root}/${m.folder}/`;
  const newFolder = `${p.site.root}/${plural(to)}/`;
  const move = (path) => (typeof path === 'string' && path.startsWith(oldFolder) ? newFolder + path.slice(oldFolder.length) : path);
  const relink = (v) => (Array.isArray(v) ? v.map(relink) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, relink(x)])) : move(v));
  const fixRefs = (schema) => JSON.parse(JSON.stringify(schema), (k, v) => (k === 'schemas' && Array.isArray(v) ? v.map((s) => (s === from ? to : s)) : v));
  return {
    ...p,
    models: p.models.map((x) => (x.name === from ? { ...x, name: to, folder: plural(to), schema: fixRefs(x.schema) } : { ...x, schema: fixRefs(x.schema) })),
    records: p.records.map((r) => ({ ...r, model: r.model === from ? to : r.model, path: move(r.path), data: relink(r.data) })),
    bindings: p.bindings.map((b) => ({ ...b, path: move(b.path) })),
    decisions: p.decisions.map((d) => (d.model === from ? { ...d, id: d.id === from ? to : d.id, model: to } : d)).map((d) => (d.follows === from ? { ...d, follows: to } : d)),
  };
}
