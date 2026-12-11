/*
 * The judgment step's two pure halves: summarize a proposal for the model to review, and
 * apply its answer (a patch) safely. The model only proposes names, titles, a few kind changes,
 * decisions and merges of models that hold the same kind of content; the patch is checked here,
 * and anything unsafe is ignored and reported.
 */
import { plural } from '../importers/infer.js';
import { fillRate, mergeModels, role, titleOf } from './merge-models.js';
import { NAME, ROLES, danglingReferences, decisionOf, slugify, validateProposal } from './proposal.js';
import { kindOf, propertyFor } from './schema-map.js';

const FIELD = /^[a-z][A-Za-z0-9]*$/;
const SAFE_KINDS = ['text', 'long-text', 'rich-text', 'url', 'enum', 'number', 'date'];

/** The models the review looks at: those kept (a skipped candidate keeps its reason; a person can still flip it). */
export function reviewable(p) {
  return p.models.filter((m) => {
    const d = p.decisions.find((x) => x.model === m.name);
    return !d || decisionOf(p, d) !== 'skip';
  }).map((m) => m.name);
}

/** A value as the reviewer reads it: a list as its items' text, an image by its alt text or file name. */
function sampleOf(m, f, prop, record, chars) {
  const v = record.data[f];
  const plain = (x) => String(x).replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
  if (kindOf(prop) === 'list' && Array.isArray(v)) {
    return v.flatMap((item) => Object.values(item ?? {}).filter((x) => typeof x === 'string' && !/^(https?:|\/)/.test(x)).map(plain)).filter(Boolean).join(' · ').slice(0, chars);
  }
  if (kindOf(prop) === 'image') {
    const alts = Object.entries(m.schema.properties).filter(([g, x]) => role(g, x) === 'alt').map(([g]) => g);
    const alt = record.data[`${f}Alt`] ?? record.data[alts[0]];
    return `image: ${plain(alt ?? String(v).split('?')[0].split('/').at(-1))}`.slice(0, chars);
  }
  return (typeof v === 'object' ? JSON.stringify(v) : plain(v)).slice(0, chars);
}

/**
 * What the reviewer sees: models, fields with kinds and sample values, decisions. Small on purpose. `only`:
 * these models' names; the other kept models are listed by name and fields, so a group can merge across pages.
 */
export function summarize(p, { samples = 3, chars = 80, only = null } = {}) {
  const others = only ? reviewable(p).filter((n) => !only.includes(n)) : [];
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
          samples: records.filter((r) => r.data[f] != null).slice(0, samples).map((r) => sampleOf(m, f, prop, r, chars)),
        })),
      };
    }),
    ...(others.length ? { others: others.map((n) => `${n}: ${Object.keys(p.models.find((m) => m.name === n).schema.properties).join(', ')}`) } : {}),
    skipped: p.decisions.filter((d) => !d.model).map((d) => d.reason),
  };
}

/** A name made from markup, not one a content team would use: "main13s", "5px29", "55", "page-j-jv-yyw-snap", "set-border-ctx-gray". */
const MACHINE = /^(main|section|item|text|label|title|image|link|url|page|set|div|5px)?[-\d]*\w{0,3}\d*$/;
const SHORT_WORDS = /^(cta|faq|job|tag|map|app|page)$/; // real names the pattern would catch ("page": the per-page headings)
export const machineName = (name) => (MACHINE.test(name) && !SHORT_WORDS.test(name)) || /page-j-|set-border-|set-bg-|-copy\d/.test(name) || /^\d+$/.test(name);

/** The kept models that still have a machine-made name. */
export const unnamed = (p) => reviewable(p).filter(machineName);

/**
 * The merge pass's view: every kept model in a line or two (decision, records, pages, fields with kinds, two
 * short samples; `unnamed` when its name is machine-made), so one request sees the whole catalog. No images.
 */
export function catalog(p, { chars = 50, only = null } = {}) {
  const names = reviewable(p).filter((n) => !only || only.includes(n));
  return {
    app: p.app.url,
    pages: new Set(p.bindings.map((b) => b.route)).size,
    types: names.length,
    models: names.map((n) => {
      const m = p.models.find((x) => x.name === n);
      const records = p.records.filter((r) => r.model === n);
      const paths = new Set(records.map((r) => r.path));
      const d = p.decisions.find((x) => x.model === n);
      const samples = records.slice(0, 2).map((r) => Object.entries(m.schema.properties)
        .filter(([f, x]) => r.data[f] != null && !['url', 'reference', 'enum'].includes(kindOf(x)) && role(f, x) !== 'alt')
        .map(([f, x]) => sampleOf(m, f, x, r, chars)).filter(Boolean).slice(0, 2).join(' | '));
      return {
        name: n,
        decision: d?.decision,
        records: records.length,
        pages: [...new Set(p.bindings.filter((b) => paths.has(b.path)).map((b) => b.route))].slice(0, 4),
        fields: Object.entries(m.schema.properties).map(([f, x]) => `${f}:${kindOf(x)}`).join(', '),
        samples,
        ...(machineName(n) ? { unnamed: true } : {}),
      };
    }),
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
- give every model its role, including models that are otherwise fine (list them with their name and role):
  "thing" for something people find, list or reuse on its own (a product, post, person, customer logo, plan,
  testimonial, case study, event), "layout" for a section of a page (hero, intro, feature tiles, steps, call to
  action, pricing explainer), "navigation", or "live" for data another system supplies
- give a one-sentence reason an author understands
Then merge (in "merges") models that are the same kind of content on different pages: the heroes of
several pages, their calls to action, their testimonials, their intros. Name the merged model with "into"
(hero, cta, testimonial) and, where the automatic mapping would get it wrong, say which field goes where
("fieldMap"); fields are otherwise matched by name, then by role. Keep different kinds of content apart even
when they look alike (a plan card is not a header link; a demo's output is not a testimonial). Keep
entities as collections of their own (blog posts, customers and their logos, testimonials, case studies,
plans). Don't rename a model you merge: name the result. Aim for a model a content team would recognize:
typically 10 to 20 types for a marketing site.
List every model (a fine one with only its name and role); leave out fields that are fine. Never invent fields or values. Keep the names of
models marked namedBy "stardust": a person confirmed them.
Images, when there are any, show the candidates as the page renders them: each is a crop of the page's
screenshot captioned with its model's name, or a whole page's screenshot with each model's box
(x, y, width × height in pixels) in its caption. Use them to see what each model is; the samples are
the values. A request may hold only some of the proposal's models: review those ("others" lists the rest
by name and fields, so you can merge with them).`;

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
          role: { enum: ['thing', 'layout', 'navigation', 'live'], description: 'thing: something people find, list or reuse on its own; layout: a section of a page; navigation; live: data another system supplies' },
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
    merges: {
      type: 'array',
      description: 'models holding the same kind of content, each set as one model',
      items: {
        type: 'object',
        required: ['merge', 'into'],
        properties: {
          merge: { type: 'array', items: { type: 'string' }, description: 'the models, as named now' },
          into: { type: 'string', description: 'the merged model\'s name: lowercase, dashes, singular (hero, testimonial)' },
          title: { type: 'string', description: 'a human title (Hero)' },
          reason: { type: 'string', description: 'one sentence an author understands' },
          fieldMap: {
            type: 'array',
            items: {
              type: 'object',
              required: ['model', 'field', 'to'],
              properties: {
                model: { type: 'string' },
                field: { type: 'string' },
                to: { type: 'string', description: 'the merged model\'s field (camelCase) that holds it' },
              },
            },
          },
        },
      },
    },
  },
};

/** What the merge pass is told: the whole catalog at once, merges and names only. */
export const MERGE_SYSTEM = `You consolidate a content model that a crawler inferred from a web app into the content types a
content team would recognize, before they are created in Adobe Experience Workspace. You get every kept model at
once: its name, decision, record count, pages, fields with kinds, and a sample or two. Answer with merges (and new
names for models that need one) matching the JSON schema:
- aim for typically 10 to 20 types for a marketing site
- one-off sections of the same kind share one type, a record each: intros and heroes, calls to action and banners,
  callouts and notes, link cards
- keep entities as collections of their own: customers and their logos, testimonials, blog posts, authors and
  categories, case studies, plans, products
- keep different kinds of content apart even when they look alike (a plan card is not a header link; a demo's
  output is not a testimonial)
- one-off sections that are the same kind share one type with a variant, a record each: feature explainers, steps,
  options, pricing explainers; aim for 20 types or fewer for a site of about 12 pages
- name a merged model singular, lowercase, with dashes (hero, cta, intro); give "fieldMap" only where matching fields
  by name, then by role, would put a value in the wrong field
- give every kept model a name a content team would use: each model marked "unnamed" (its name came from the
  markup) that you don't merge gets one in "renames" (pricing-explainer, live-step, framework-list)
Use the names as given. Leave out what is fine. Never invent models or fields.`;

/** The JSON Schema the merge pass answers with: merges, and renames. */
export const MERGE_SCHEMA = {
  type: 'object',
  required: ['merges', 'renames'],
  properties: {
    merges: PATCH_SCHEMA.properties.merges,
    renames: {
      type: 'array',
      items: {
        type: 'object',
        required: ['name'],
        properties: {
          name: { type: 'string', description: 'the model as named now' },
          rename: { type: 'string', description: 'a better model name: lowercase, dashes, singular' },
          title: { type: 'string', description: 'a human title' },
        },
      },
    },
  },
};

/** What the naming request is told: models still named from the markup, names only. */
export const NAME_SYSTEM = `You name content types that a crawler inferred from a web app, before they are created in Adobe Experience
Workspace. Each model here still has a name taken from the page's markup (main13s, 5px29). Give each one, in
"renames", the name a content team would use for what its fields and samples hold: singular, lowercase, with dashes
(pricing-explainer, live-step, framework-list), and a human title. Use the names as given; never invent models.`;

/** The JSON Schema the naming request answers with. */
export const NAME_SCHEMA = { type: 'object', required: ['renames'], properties: { renames: MERGE_SCHEMA.properties.renames } };

/** The merge pass's answer ({ merges, renames }) applied as a patch. Returns { proposal, applied, ignored }. */
export function applyMergePass(p, answer) {
  return applyPatch(p, dedupeRenames({ merges: answer?.merges ?? [], models: answer?.renames ?? [] }, p.models.map((m) => m.name)));
}

/** What the end of a review reports about names: the kept models still named from markup, so they're seen. */
export function stillUnnamed(p) {
  const left = unnamed(p);
  return left.length ? [`still unnamed: ${left.join(', ')}`] : [];
}

/** The kept models' names in groups of at most `size`, to review side by side: a page's models together where they fit. */
export function groupCandidates(p, size = 12) {
  const pages = new Map();
  const kept = new Set(reviewable(p));
  for (const m of p.models.filter((x) => kept.has(x.name))) {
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

  // the patch names models and fields as the proposal had them: merges, done last, follow the renames
  const now = new Map();
  const fieldNow = new Map();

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
        fieldNow.set(`${mp.name}.${fp.name}`, fp.rename);
        applied.push(`${m.name}.${fp.name} → ${fp.rename}`);
      }
    }

    if (mp.title) m.title = mp.title;
    if (mp.decision && d && mp.decision !== d.decision) {
      if (mp.decision === 'singleton' && records.length > 1) ignored.push(`${m.name}: can't be a singleton with ${records.length} records`);
      else { applied.push(`${m.name}: ${d.decision} → ${mp.decision}`); d.decision = mp.decision; }
    }
    if (mp.reason && d) d.reason = mp.reason;
    if (mp.role && d) {
      if (ROLES.includes(mp.role)) d.role = mp.role;
      else ignored.push(`${m.name}: role "${mp.role}" isn't thing, layout, navigation or live`);
    }
    // renamed to the name a merge in this patch gives it: the merge does that
    const merged = (patch?.merges ?? []).some((mg) => mg.into === mp.rename && (mg.merge ?? []).includes(mp.name));
    if (mp.rename && mp.rename !== m.name && m.namedBy === 'stardust') ignored.push(`${m.name}: named in Stardust, kept`);
    else if (mp.rename && mp.rename !== m.name && !merged) {
      if (!NAME.test(mp.rename) || p.models.some((x) => x.name === mp.rename || (x.name !== m.name && x.folder === plural(mp.rename)))) { ignored.push(`${m.name}: can't rename to "${mp.rename}"`); continue; }
      p = renameModel(p, m.name, mp.rename);
      now.set(mp.name, mp.rename);
      applied.push(`model ${mp.name} → ${mp.rename}`);
    }
  }

  for (const mg of patch?.merges ?? []) {
    const label = `merge ${(mg.merge ?? []).join(', ')}`;
    const named = [...new Set(mg.merge ?? [])];
    const unknown = named.filter((n) => !p.models.some((m) => m.name === (now.get(n) ?? n)));
    if (unknown.length) ignored.push(`${label}: no model ${unknown.join(', ')}, left out`);
    const merge = named.filter((n) => !unknown.includes(n)).map((n) => now.get(n) ?? n);
    if (merge.length < 2) continue; // one model is no merge
    const fieldMap = (mg.fieldMap ?? []).filter((x) => !unknown.includes(x.model)).map((x) => ({ ...x, model: now.get(x.model) ?? x.model, field: fieldNow.get(`${x.model}.${x.field}`) ?? x.field }));
    try {
      const r = mergeFromReview(p, { ...mg, merge, fieldMap });
      p = r.proposal;
      applied.push(`${label} → ${r.name} (${r.records} record${r.records === 1 ? '' : 's'})`);
    } catch (e) {
      ignored.push(`${label}: ${e.message}`);
    }
  }
  const errors = validateProposal(p);
  if (errors.length) return { proposal: original, applied: [], ignored: [...ignored, ...errors.map((e) => `rejected, the result was invalid: ${e}`)] };
  return { proposal: p, applied, ignored };
}

/**
 * Schema alignment: a merged model must fill at least ALIGNED of its fields on average, unless it is no more
 * than EMPTIER below its members apart (weighted by records): those were as sparse already. Low on purpose:
 * it stops a junk drawer (14 sections in one 32-field type, 11% filled), not the review's ordinary merges,
 * whose variants fill different fields (a 12-page site keeps to about 15 types).
 */
const ALIGNED = 0.25;
const EMPTIER = 0.1;

/**
 * One of the review's merges, checked: two models or more, none a split list's items or named in Stardust, a free
 * name (a kept model's name makes it a member), a field map that keeps each field's kind (fields are otherwise
 * united, a field name with two kinds becomes two fields, and a variant tells the members apart), no
 * reference left pointing at nothing, and one shape: its records fill most of its fields (ALIGNED), unless its
 * members were as empty apart. Returns { proposal, name, records } (a new proposal) or throws why not.
 */
function mergeFromReview(p, { merge, into, title, reason, fieldMap = [] }) {
  const names = [...new Set(merge ?? [])];
  if (names.length < 2) throw new Error('needs two models or more');
  const members = names.map((n) => p.models.find((m) => m.name === n) ?? (() => { throw new Error(`no model ${n}`); })());
  for (const m of members) {
    const follows = p.decisions.find((d) => d.model === m.name)?.follows;
    if (follows) throw new Error(`${m.name} is a split list's items: it goes with ${follows}`);
    if (m.namedBy === 'stardust') throw new Error(`${m.name} was named in Stardust: kept as it is`);
    if (!crawled(m)) throw new Error(`${m.name} is a content type from the CMS: kept as it is`);
  }
  const named = p.models.find((m) => m.name === into);
  if (named && !crawled(named)) throw new Error(`can't be named ${into}: it's a content type from the CMS`);
  // into a kept model's name: that model absorbs them (the review is the judgment; fields need no role in common)
  const host = p.models.find((m) => m.name === into && !names.includes(m.name));
  if (host && reviewable(p).includes(host.name) && !p.decisions.find((d) => d.model === host.name)?.follows && host.namedBy !== 'stardust') {
    names.push(host.name);
    members.push(host);
  }
  if (!NAME.test(into ?? '') || p.models.some((m) => !names.includes(m.name) && (m.name === into || m.folder === plural(into)))) throw new Error(`can't be named "${into}"`);
  const map = {};
  for (const { model, field, to } of fieldMap) {
    const prop = members.find((m) => m.name === model)?.schema.properties[field];
    if (!prop || !FIELD.test(to ?? '')) throw new Error(`can't map ${model}.${field} to "${to}"`);
    const clash = members.filter((m) => m.name !== model).map((m) => m.schema.properties[to]).find((x) => x && kindOf(x) !== kindOf(prop)
      && ![kindOf(x), kindOf(prop)].every((k) => ['text', 'long-text', 'rich-text'].includes(k)));
    if (clash) throw new Error(`${field} (${kindOf(prop)}) can't go into ${to} (${kindOf(clash)})`);
    (map[model] ??= {})[field] = to;
  }
  const next = structuredClone(p);
  const r = mergeModels(next, names, into, title ?? titleOf(into), reason ?? `${names.length} models with the same kind of content: one type, a record each.`, { fieldMap: map });
  if (danglingReferences(next).length > danglingReferences(p).length) throw new Error('it would leave references to records that don\'t exist');
  // schema alignment (as Stardust's decide skill): one type is one shape, not sections that only share a title
  const merged = next.models.find((m) => m.name === r.name);
  const variant = Object.keys(merged.schema.properties).filter((f) => /^variant\d*$/.test(f) && merged.schema.properties[f].enum);
  const after = fillRate(merged.schema, next.records.filter((x) => x.model === r.name), variant);
  const counts = members.map((m) => p.records.filter((x) => x.model === m.name).length);
  const before = members.reduce((sum, m, i) => sum + fillRate(m.schema, p.records.filter((x) => x.model === m.name)) * counts[i], 0) / (counts.reduce((a, b) => a + b, 0) || 1);
  if (after < ALIGNED && after < before - EMPTIER) {
    const pct = (x) => `${Math.round(x * 100)}%`;
    throw new Error(`its records would leave most of its ${Object.keys(merged.schema.properties).length - variant.length} fields empty (${pct(after)} filled, ${pct(before)} apart): different kinds of content, kept apart`);
  }
  return { proposal: next, name: r.name, records: r.records };
}

/** Inferred from the page crawl (a CMS's or an API's types are the source's, never merged). */
const crawled = (m) => Object.values(m.fieldSources ?? {}).every((s) => s === 'dom');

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
