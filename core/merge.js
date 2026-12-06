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

/** dom record → api record with the most shared values. */
function matchRecord(domRecord, apiRecords) {
  const want = allValues(leaves(domRecord.data));
  return apiRecords.map((r) => ({ r, share: overlap(want, allValues(leaves(r.data))) }))
    .sort((x, y) => y.share - x.share)[0]?.r ?? null;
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

  for (const dm of dom.models) {
    const apiName = pairs.get(dm.name);
    const domRecords = dom.records.filter((r) => r.model === dm.name);
    const domDecision = dom.decisions.find((d) => d.model === dm.name);
    if (!apiName) {
      // not in the CMS: hardcoded in the app; keep the crawl's candidate (renamed if the name is taken)
      let name = dm.name;
      for (let i = 2; taken.has(name); i += 1) name = `${dm.name}-${i}`;
      taken.add(name);
      renamed.set(dm.name, name);
      const rename = (p) => (name === dm.name ? p : p.replace(`/${dm.folder}/`, `/${dm.folder}-${name}/`));
      out.models.push({ ...dm, name });
      domRecords.forEach((r) => { moved.set(r.path, rename(r.path)); out.records.push({ ...r, model: name, path: rename(r.path) }); });
      dom.bindings.filter((b) => domRecords.some((r) => r.path === b.path)).forEach((b) => out.bindings.push({ ...b, path: rename(b.path) }));
      if (domDecision) out.decisions.push({ ...domDecision, id: name, model: name, reason: `${domDecision.reason} Not in the CMS: hardcoded in the app.` });
      continue;
    }
    const apiRecords = api.records.filter((r) => r.model === apiName);
    const leafMap = matchLeaves(domRecords, apiRecords);
    const kinds = new Map(leafKinds(api.models.find((m) => m.name === apiName).schema));
    const recordMap = new Map(domRecords.map((r) => [r.path, matchRecord(r, apiRecords)]));
    recordMap.forEach((ar, path) => { if (ar) moved.set(path, ar.path); });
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
  return out;
}
