/*
 * Merges a CMS or API import with the page crawl. The CMS knows the content model (its types,
 * names and every entry); the crawl knows where each value is shown. So:
 *   - CMS models and records win (names, types, required fields, unshown entries)
 *   - crawl bindings are re-pointed at the CMS records and fields holding the same values
 *   - crawl candidates the CMS doesn't hold (copy hardcoded in the app) stay, marked "dom"
 *   - crawl skips (live data, site chrome) stay
 */
import { leafKinds, aueType } from './schema-map.js';
import { allValues, leafName, leaves, merged, norm, overlap, valueAt } from './values.js';

const MODEL_HIT = 0.3;
const FIELD_HIT = 0.6;

/** dom model name → api model name, by shared values. */
function matchModels(api, dom) {
  const used = new Set();
  const pairs = new Map();
  const apiValues = api.models.map((m) => ({ m, v: merged(api.records.filter((r) => r.model === m.name)) }));
  const domValues = dom.models.map((m) => ({ m, v: merged(dom.records.filter((r) => r.model === m.name)) }));
  for (const a of apiValues) {
    const best = domValues.filter((d) => !used.has(d.m.name))
      .map((d) => ({ d, share: overlap(allValues(d.v), allValues(a.v)) }))
      .sort((x, y) => y.share - x.share)[0];
    if (best && best.share >= MODEL_HIT) {
      used.add(best.d.m.name);
      pairs.set(best.d.m.name, a.m.name);
    }
  }
  return pairs;
}

/** dom leaf → api leaf, for one pair of models. */
function matchLeaves(domRecords, apiRecords) {
  const d = merged(domRecords); const a = merged(apiRecords);
  const out = new Map();
  for (const [dl, dv] of d) {
    let best = null;
    for (const [al, av] of a) {
      const share = overlap(dv, av);
      if (share >= FIELD_HIT && (!best || share > best.share)) best = { leaf: al, share };
    }
    if (best) out.set(dl, best.leaf);
  }
  return out;
}

/**
 * dom record path → the api record holding the same values (or null when none does). Each api
 * record goes to its best match only: two crawl records never become one.
 */
function matchRecords(domRecords, apiRecords) {
  const pairs = domRecords.flatMap((d) => {
    const want = allValues(leaves(d.data));
    return apiRecords.map((a) => ({ d, a, share: overlap(want, allValues(leaves(a.data))) }));
  }).filter((x) => x.share >= MODEL_HIT).sort((x, y) => y.share - x.share);
  const out = new Map(domRecords.map((d) => [d.path, null]));
  const used = new Set();
  for (const { d, a } of pairs) {
    if (out.get(d.path) || used.has(a.path)) continue;
    out.set(d.path, a);
    used.add(a.path);
  }
  return out;
}

/** Each reference field's x-reference.schemas: the models its records really point at (else the names, renamed). */
function fixReferenceSchemas(out, renamed) {
  const modelOf = new Map(out.records.map((r) => [r.path, r.model]));
  out.models = out.models.map((m) => {
    const refs = leafKinds(m.schema).filter(([, kind]) => kind === 'reference').map(([leaf]) => leaf);
    if (!refs.length) return m;
    const schema = structuredClone(m.schema);
    for (const leaf of refs) {
      const [list, sub] = leaf.split('[].');
      const prop = sub ? schema.properties[list]?.items?.properties?.[sub] : schema.properties[leaf];
      if (!prop?.['x-reference']) continue;
      const values = out.records.filter((r) => r.model === m.name)
        .flatMap((r) => (sub ? (Array.isArray(r.data?.[list]) ? r.data[list].map((x) => x?.[sub]) : []) : [r.data?.[leaf]]));
      const used = [...new Set(values.map((v) => modelOf.get(v)).filter(Boolean))];
      prop['x-reference'] = { ...prop['x-reference'], schemas: used.length ? used : prop['x-reference'].schemas.map((s) => renamed.get(s) ?? s) };
    }
    return { ...m, schema };
  });
}

/** An api data pointer for an api leaf, finding the list index that holds the value. */
function pointerFor(apiData, apiLeaf, sample) {
  const parts = apiLeaf.split('[].');
  if (parts.length === 1) return apiLeaf;
  const [list, ...rest] = parts;
  const items = apiData[list] ?? [];
  const i = items.findIndex((item) => norm(valueAt(item, rest.join('/'))) === norm(sample));
  return i < 0 ? null : `${list}/${i}/${rest.join('/')}`;
}

export function mergeImports(api, dom) {
  const pairs = matchModels(api, dom);
  const out = { ...api, sources: [...api.sources, ...dom.sources], models: [...api.models], records: [...api.records], bindings: [], decisions: [...api.decisions] };
  const taken = new Set(out.models.map((m) => m.name));
  const notes = new Map();
  const moved = new Map(); // a crawl record's path → its path in the merge
  const renamed = new Map(); // a crawl model's name → its name in the merge

  // the crawl's candidate kept as it is (renamed if the name is taken), with these of its records
  const keepCrawl = (dm, domRecords, domDecision, why) => {
    let name = dm.name;
    for (let i = 2; taken.has(name); i += 1) name = `${dm.name}-${i}`;
    taken.add(name);
    renamed.set(dm.name, name);
    const rename = (p) => (name === dm.name ? p : p.replace(`/${dm.folder}/`, `/${dm.folder}-${name}/`));
    out.models.push({ ...dm, name });
    domRecords.forEach((r) => { moved.set(r.path, rename(r.path)); out.records.push({ ...r, model: name, path: rename(r.path) }); });
    dom.bindings.filter((b) => domRecords.some((r) => r.path === b.path)).forEach((b) => out.bindings.push({ ...b, path: rename(b.path) }));
    if (domDecision) out.decisions.push({ ...domDecision, id: name, model: name, reason: `${domDecision.reason} ${why}` });
  };

  for (const dm of dom.models) {
    const apiName = pairs.get(dm.name);
    const domRecords = dom.records.filter((r) => r.model === dm.name);
    const domDecision = dom.decisions.find((d) => d.model === dm.name);
    if (!apiName) {
      keepCrawl(dm, domRecords, domDecision, 'Not in the CMS: hardcoded in the app.');
      continue;
    }
    const apiRecords = api.records.filter((r) => r.model === apiName);
    const leafMap = matchLeaves(domRecords, apiRecords);
    const kinds = new Map(leafKinds(api.models.find((m) => m.name === apiName).schema));
    const recordMap = matchRecords(domRecords, apiRecords);
    recordMap.forEach((ar, path) => { if (ar) moved.set(path, ar.path); });
    // items the page shows that the CMS doesn't hold (paging, drafts, hardcoded): kept as the crawl's
    const onlyOnPage = domRecords.filter((r) => !recordMap.get(r.path));
    if (onlyOnPage.length && onlyOnPage.length < domRecords.length) keepCrawl(dm, onlyOnPage, domDecision, `${onlyOnPage.length} of them aren't in the CMS: kept from the page.`);
    for (const b of dom.bindings.filter((x) => recordMap.has(x.path))) {
      const ar = recordMap.get(b.path);
      const al = leafMap.get(leafName(b.field));
      if (!ar || !al) continue;
      const field = pointerFor(ar.data, al, valueAt(dom.records.find((r) => r.path === b.path).data, b.field));
      if (field) out.bindings.push({ ...b, path: ar.path, field, aue: aueType(kinds.get(al)) });
    }
    const unmatched = [...merged(domRecords).keys()].filter((l) => !leafMap.has(l));
    // shown on the page but not in the API (an image the API only links, a variant class):
    // added to the API's model as a field from the page, so nothing the page shows is lost
    const mi = out.models.findIndex((m) => m.name === apiName);
    const model = structuredClone(out.models[mi]);
    for (const leaf of unmatched.filter((l) => !l.includes('[]') && dm.schema.properties[l])) {
      let name = leaf;
      if (model.schema.properties[name]) name = `${leaf}FromPage`;
      if (model.schema.properties[name]) continue;
      model.schema.properties[name] = dm.schema.properties[leaf];
      model.fieldSources = { ...model.fieldSources, [name]: 'dom' };
      for (const dr of domRecords) {
        const ar = recordMap.get(dr.path);
        if (!ar || dr.data[leaf] == null) continue;
        const target = out.records.find((r) => r.path === ar.path);
        target.data = { ...target.data, [name]: dr.data[leaf] };
        dom.bindings.filter((b) => b.path === dr.path && b.field === leaf)
          .forEach((b) => out.bindings.push({ ...b, path: ar.path, field: name }));
      }
    }
    out.models[mi] = model;
    const i = out.decisions.findIndex((d) => d.model === apiName);
    if (i >= 0 && domDecision) {
      out.decisions[i] = {
        ...out.decisions[i],
        routes: domDecision.routes, selector: domDecision.selector, screenshot: domDecision.screenshot, box: domDecision.box,
        reason: `${out.decisions[i].reason} Shown on ${domDecision.routes.join(', ')}.${unmatched.length ? ` Also on the page, not in the CMS (added as fields from the page): ${unmatched.join(', ')}.` : ''}`,
      };
    }
    notes.set(apiName, dm.name);
  }
  out.decisions.push(...dom.decisions.filter((d) => !d.model));
  // the crawl's records kept (after the API's): references to records the merge moved or replaced follow them
  const relink = (v) => (Array.isArray(v) ? v.map(relink) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, relink(x)])) : moved.get(v) ?? v);
  out.records.slice(api.records.length).forEach((r) => { r.data = relink(r.data); });
  out.decisions = out.decisions.map((d) => (renamed.has(d.follows) ? { ...d, follows: renamed.get(d.follows) } : d));
  fixReferenceSchemas(out, renamed);
  return out;
}
