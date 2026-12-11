import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { aemAdminUrl, assetFileName, checkExisting, imageValues, missingReferences, modelFromHtml, modelToHtml, planApply, runApply, schemaFormatOf } from '../core/apply.js';
import { approved, danglingReferences, emptyProposal, slugify, validateProposal, withDecision } from '../core/proposal.js';
import { aueType, kindOf, leafKinds, objectSchema, propertyFor, valuesAt } from '../core/schema-map.js';
import { norm, score } from '../core/score.js';

const TESTBED = new URL('../examples/testbed/', import.meta.url);
const key = JSON.parse(await readFile(new URL('expected/answer-key.json', TESTBED), 'utf8'));

const KIND = { text: 'text', 'long-text': 'long-text', 'rich-text': 'rich-text', image: 'image', url: 'url', enum: 'enum', number: 'number', date: 'date', reference: 'reference', list: 'list' };

/** A perfect proposal built from the key, with every field renamed (scoring must not care). */
function proposalFromKey({ rename = (f) => `x${f}` } = {}) {
  const p = emptyProposal({ url: 'http://localhost:3200/', name: 'testbed', org: 'aemxsc', site: 'sc-onboard-testbed', root: '/ridgeline' });
  for (const m of key.models) {
    const top = Object.entries(m.fields).filter(([f]) => !f.includes('[]'));
    const fields = Object.fromEntries(top.map(([f, t]) => {
      const kind = KIND[[t].flat()[0]];
      const spec = { kind };
      if (kind === 'enum') spec.values = ['info', 'warning', 'new', 'sale', 'bestseller'];
      if (kind === 'reference') spec.schemas = [m.references[f]];
      if (kind === 'list') {
        spec.fields = Object.fromEntries(Object.entries(m.fields).filter(([g]) => g.startsWith(`${f}[].`))
          .map(([g, gt]) => [rename(g.split('[].')[1]), { kind: KIND[[gt].flat()[0]] }]));
      }
      return [rename(f), spec];
    }));
    p.models.push({ name: m.id, title: m.id, kind: [m.kind].flat()[0], folder: m.id, schema: objectSchema(fields), fieldSources: {} });
    m.records.forEach((r, i) => {
      const data = Object.fromEntries(Object.entries(r).filter(([k]) => !k.startsWith('_')).map(([k, v]) => [rename(k),
        Array.isArray(v) ? v.map((item) => Object.fromEntries(Object.entries(item).map(([ik, iv]) => [rename(ik), iv])))
          : m.references?.[k] ? `/ridgeline/${m.references[k]}/${v}` : v])); // a reference holds the record's path
      const path = `/ridgeline/${m.id}/${r._slug ?? `item-${i}`}`;
      p.records.push({ path, model: m.id, title: path, data });
      for (const [route, fs] of Object.entries(m.bind)) {
        const routes = route.includes(':post') ? (r._posts ?? []).map((s) => route.replace(':post', s)) : [route.replace(':slug', r._slug ?? '')];
        for (const rt of routes) {
          for (const f of fs) {
            if (f.includes('[]')) {
              const [list, leaf] = f.split('[].');
              r[list].forEach((_, j) => p.bindings.push({ route: rt, selector: 'x', path, field: `${rename(list)}/${j}/${rename(leaf)}`, aue: 'text', sample: '' }));
            } else if (r[f] !== undefined) p.bindings.push({ route: rt, selector: 'x', path, field: rename(f), aue: 'text', sample: '' });
          }
        }
      }
    });
    p.decisions.push({ id: m.id, decision: [m.kind].flat()[0] === 'singleton' ? 'singleton' : 'model', model: m.id, reason: 'test', confidence: 1 });
  }
  return p;
}

test('schema-map: every kind round-trips through propertyFor and kindOf', () => {
  for (const kind of ['text', 'long-text', 'rich-text', 'image', 'url', 'number', 'boolean', 'date']) {
    assert.equal(kindOf(propertyFor(kind)), kind);
  }
  assert.equal(kindOf(propertyFor('enum', { values: ['a'] })), 'enum');
  assert.equal(kindOf(propertyFor('reference', { schemas: ['author'] })), 'reference');
  assert.equal(kindOf(propertyFor('list', { fields: { q: { kind: 'text' } } })), 'list');
  assert.throws(() => propertyFor('enum', {}), /needs values/);
  assert.throws(() => propertyFor('blob'), /unknown field kind/);
  // the conventions SC Editor reads
  assert.deepEqual(propertyFor('image'), { type: 'string', 'x-semantic-type': 'asset', 'x-asset': { types: ['image'] } });
  assert.deepEqual(propertyFor('reference', { schemas: ['author'] })['x-reference'], { schemas: ['author'] });
});

test('schema-map: leafKinds lists nested list fields; aueType maps to the bridge', () => {
  const s = objectSchema({ title: { kind: 'text', required: true }, items: { kind: 'list', fields: { q: { kind: 'text' }, a: { kind: 'long-text' } } } });
  assert.deepEqual(s.required, ['title']);
  assert.deepEqual(leafKinds(s), [['title', 'text'], ['items', 'list'], ['items[].q', 'text'], ['items[].a', 'long-text']]);
  assert.equal(aueType('rich-text'), 'richtext');
  assert.equal(aueType('image'), 'media');
  assert.equal(aueType('enum'), null);
});

test('schema-map: a list of several models ($defs, oneOf) lists each model\'s fields once; a $ref to nothing is an error', () => {
  const def = (name, fields) => ({ type: 'object', properties: { _type: { type: 'string', const: name }, ...objectSchema(fields).properties } });
  const s = {
    type: 'object',
    properties: { sections: { type: 'array', items: { oneOf: [{ $ref: '#/$defs/hero' }, { $ref: '#/$defs/faq' }] } } },
    $defs: { hero: def('hero', { title: { kind: 'text' }, image: { kind: 'image' } }), faq: def('faq', { title: { kind: 'text' }, items: { kind: 'list', fields: { q: { kind: 'text' } } } }) },
  };
  assert.deepEqual(leafKinds(s), [['sections', 'list'], ['sections[]._type', 'text'], ['sections[].title', 'text'], ['sections[].image', 'image'], ['sections[].items', 'list'], ['sections[].items[].q', 'text']]);
  assert.deepEqual(valuesAt({ sections: [{ items: [{ q: 'a' }, { q: 'b' }] }, { title: 't' }] }, 'sections[].items[].q'), [['sections/0/items/0/q', 'a'], ['sections/0/items/1/q', 'b']]);
  assert.throws(() => leafKinds({ ...s, $defs: { hero: s.$defs.hero } }), /#\/\$defs\/faq/);
});

test('proposal: a perfect proposal is valid; broken ones say why', () => {
  const p = proposalFromKey();
  assert.deepEqual(validateProposal(p), []);
  const bad = structuredClone(p);
  bad.records[0].model = 'nope';
  bad.bindings[0].field = 'missing';
  bad.site.root = 'ridgeline';
  bad.sources.push({ kind: 'contentful', token: 'abc' });
  const errors = validateProposal(bad).join('\n');
  assert.match(errors, /unknown model "nope"/);
  assert.match(errors, /site\.root/);
  assert.match(errors, /credentials must never be in a proposal: sources\.0\.token/);
});

test('proposal: a singleton with several records is refused', () => {
  const p = proposalFromKey();
  p.models.find((m) => m.name === 'product').kind = 'singleton';
  assert.match(validateProposal(p).join('\n'), /singleton but has 6 records/);
});

test('proposal: skipping a candidate drops its model, records and bindings', () => {
  const p = withDecision(proposalFromKey(), 'promo', 'skip');
  const a = approved(p);
  assert.equal(a.models.some((m) => m.name === 'promo'), false);
  assert.equal(a.records.some((r) => r.model === 'promo'), false);
  assert.equal(a.bindings.some((b) => b.path.includes('/promo/')), false);
  assert.equal(approved(withDecision(proposalFromKey(), 'hero', 'singleton')).models.find((m) => m.name === 'hero').kind, 'singleton');
});

test('proposal: skipping a referenced model is valid (a review or a run isn\'t refused for it); the references are listed', () => {
  const p = withDecision(proposalFromKey(), 'author', 'skip');
  assert.deepEqual(validateProposal(p), []);
  assert.ok(planApply(p).length);
  const authors = p.records.filter((r) => r.model === 'author').map((r) => r.path);
  const cited = authors.filter((a) => p.records.some((r) => r.model === 'post' && Object.values(r.data).includes(a)));
  assert.ok(cited.length);
  assert.deepEqual([...new Set(danglingReferences(p).map((d) => d.to))].sort(), cited.sort());
  assert.deepEqual(danglingReferences(proposalFromKey()), [], 'nothing dangles when every model is kept');
});

test('apply: a reference to a record already in EW goes ahead; a reference to nothing is refused', async () => {
  const p = withDecision(proposalFromKey(), 'author', 'skip');
  const [there, ...gone] = [...new Set(danglingReferences(p).map((d) => d.to))];
  const asked = [];
  const fetchFn = async (url, init) => { asked.push(init.method); return new Response(null, { status: url.endsWith(`${there}.json`) ? 200 : 404 }); };
  const missing = await missingReferences(p, fetchFn);
  assert.deepEqual([...new Set(missing.map((d) => d.to))].sort(), gone.sort());
  assert.ok(missing.every((d) => d.from && d.to !== there));
  assert.ok(asked.every((m) => m === undefined), 'a GET: the source API answers HEAD with 405');
  await assert.rejects(missingReferences(p, async () => new Response(null, { status: 500 })), /HTTP 500/);
});

test('slugify', () => {
  assert.equal(slugify('Blog Post!'), 'blog-post');
  assert.equal(slugify('Café  Crème'), 'cafe-creme');
  assert.equal(slugify(''), 'item');
});

test('score: norm folds formats the page shows into the stored value', () => {
  assert.equal(norm('$149.99'), norm(149.99));
  assert.equal(norm('$329.00'), norm(329));
  assert.equal(norm('March 14, 2026'), norm('2026-03-14'));
  assert.equal(norm('Best seller'), norm('bestseller'));
  assert.equal(norm('//picsum.photos/a/1'), norm('https://picsum.photos/a/1'));
  assert.equal(norm('<p>Hi <strong>there</strong></p>'), norm('Hi there'));
});

test('score: a perfect proposal scores 100% even with every field renamed', () => {
  const { summary, misses } = score(proposalFromKey(), key);
  assert.deepEqual(misses, []);
  for (const [k, v] of Object.entries(summary)) assert.equal(v.pct, 100, `${k}: ${JSON.stringify(v)}`);
});

test('score: what is wrong loses points where it should', () => {
  const p = proposalFromKey();
  // a wrong type, a missing field, a missing model, modeled store hours
  p.models.find((m) => m.name === 'post').schema.properties.xbody = propertyFor('text');
  p.records.filter((r) => r.model === 'product').forEach((r) => { delete r.data.xbadge; });
  p.bindings = p.bindings.filter((b) => !b.path.includes('/hero/'));
  p.records = p.records.filter((r) => r.model !== 'faq');
  p.bindings = p.bindings.filter((b) => !b.path.includes('/faq/'));
  p.models.push({ name: 'hours', title: 'Hours', kind: 'singleton', folder: 'hours', schema: objectSchema({ t: { kind: 'text' } }) });
  p.records.push({ path: '/ridgeline/hours/today', model: 'hours', title: 'x', data: { t: 'Open today 7am–9pm' } });
  const r = score(p, key);
  const misses = r.misses.join('\n');
  assert.match(misses, /post\.body: is text, expected rich-text/);
  assert.match(misses, /product\.badge: not found/);
  assert.match(misses, /faq: no model holds its content/);
  assert.match(misses, /store-hours: modeled, but must be skipped/);
  assert.ok(r.summary.models.pct < 100 && r.summary.fields.pct < 100 && r.summary.types.pct < 100);
  assert.ok(r.summary.bindings.pct < 100);
  assert.equal(r.summary.skips.pct, 0);
});

test('answer key: every expected value really is in the test app', async () => {
  const files = [];
  for (const dir of ['components', 'data']) {
    const folder = fileURLToPath(new URL(`${dir}/`, TESTBED));
    for (const f of await readdir(folder)) files.push(await readFile(join(folder, f), 'utf8'));
  }
  const source = files.join('\n');
  for (const m of key.models) {
    for (const r of m.records) {
      for (const [k, v] of Object.entries(r)) {
        if (k.startsWith('_')) continue;
        const values = Array.isArray(v) ? v.flatMap((x) => Object.values(x)) : [v];
        for (const value of values) assert.ok(source.includes(String(value)), `${m.id}.${k}: "${value}" isn't in the app`);
      }
    }
  }
});

test('apply: plan, existing-content check and run', async () => {
  const p = proposalFromKey();
  const ops = planApply(p, { buildIndex: true, assets: 'keep' });
  assert.equal(ops.filter((o) => o.op === 'model').length, key.models.length);
  assert.equal(ops.filter((o) => o.op === 'record').length, p.records.length);
  assert.equal(ops.filter((o) => o.op === 'publish').length, p.records.length);
  assert.deepEqual(ops.filter((o) => o.op === 'index').map((o) => o.url), [
    'https://sc-api.adobeaem.workers.dev/preview/aemxsc/sc-onboard-testbed/query.json',
    'https://sc-api.adobeaem.workers.dev/live/aemxsc/sc-onboard-testbed/query.json',
  ]);
  assert.equal(ops[0].url, 'https://admin.da.live/source/aemxsc/sc-onboard-testbed/.da/forms/schemas/hero.html');
  assert.equal(planApply(p, { assets: 'keep' }).some((o) => o.op === 'index'), false, 'the index is only built when asked');
  assert.deepEqual(modelFromHtml(modelToHtml({ a: '<b>&' })), { a: '<b>&' });

  const heroModel = ops[0];
  const fake = async (url, init = {}) => {
    if (!init.method) {
      if (url === heroModel.url) return new Response(modelToHtml({ title: 'other' }), { status: 200 });
      return new Response('', { status: 404 });
    }
    return new Response('', { status: url.includes('/work-boots') ? 500 : 201 });
  };
  const { backups, conflicts } = await checkExisting(ops, fake);
  assert.deepEqual(conflicts, ['model hero']);
  assert.ok(backups[heroModel.url]);
  const lines = [];
  const results = await runApply(ops, fake, { log: (l) => lines.push(l) });
  assert.equal(results.at(-1).ok, false, 'stops at the first failure');
  assert.match(results.at(-1).label, /work-boots/);
  assert.throws(() => planApply({ ...p, version: 2 }), /isn't valid/);
});

test('apply: images are copied into each record media folder and the record points at the copy', async () => {
  const p = proposalFromKey();
  const ops = planApply(p, { publish: false });
  const assets = ops.filter((o) => o.op === 'asset');
  const images = p.records.reduce((n, r) => n + imageValues(p.models.find((m) => m.name === r.model), r.data).length, 0);
  assert.equal(assets.length, images);
  const bed = assets.find((o) => o.from.includes('ridgeline-bed'));
  assert.equal(bed.url, 'https://admin.da.live/source/aemxsc/sc-onboard-testbed/ridgeline/product/.cedar-raised-bed/seed-ridgeline-bed-640-480.jpg');
  assert.equal(assetFileName('https://x.test/a/Photo.PNG?w=1'), 'photo.png');
  assert.ok(ops.indexOf(bed) < ops.findIndex((o) => o.label === 'record /ridgeline/product/cedar-raised-bed'), 'images go before their record');
  assert.throws(() => planApply(p, { assets: 'aem' }), /needs an author repository/);

  const written = new Map();
  const ew = async (url, init) => {
    if (init.method === 'PUT') written.set(url, JSON.parse(init.body));
    if (init.body instanceof FormData && !url.endsWith('.html')) return Response.json({ source: { contentUrl: `https://content.da.live${new URL(url).pathname}` } }, { status: 201 });
    return new Response('', { status: 201 });
  };
  const download = async () => new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { 'content-type': 'image/jpeg' } });
  const results = await runApply(ops, ew, { download });
  assert.ok(results.every((r) => r.ok));
  const doc = written.get('https://sc-api.adobeaem.workers.dev/source/aemxsc/sc-onboard-testbed/ridgeline/product/cedar-raised-bed.json');
  assert.match(doc.data.ximage, /^https:\/\/content\.da\.live\/source\/aemxsc\/sc-onboard-testbed\/ridgeline\/product\/\.cedar-raised-bed\//);
  assert.equal(doc.data.xname, 'Cedar Raised Garden Bed', 'other fields untouched');
});

test('apply: schema "standard": document schemas the SC SDK takes, .json on the Source Bus, images as { src, alt }', async () => {
  const { validateData, validateSchema } = await import('@adobe/da-sc-sdk');
  const p = proposalFromKey();
  const ops = planApply(p, { publish: false, schema: 'standard', sourceBus: true });
  const models = ops.filter((o) => o.op === 'model');
  assert.equal(models[0].url, 'https://api.aem.live/aemxsc/sites/sc-onboard-testbed/source/.da/forms/schemas/hero.json');
  for (const o of models) {
    // references stay a record path: the standard has no reference type yet
    const issues = validateSchema({ schema: o.schema }).schemaIssues.filter((i) => i.reason !== 'unsupported-semantic-type');
    assert.deepEqual(issues, [], o.label);
  }
  const schemaOf = new Map(models.map((o) => [o.label.slice('model '.length), o.schema]));
  for (const o of ops.filter((x) => x.op === 'record')) {
    assert.deepEqual(validateData({ schema: schemaOf.get(o.doc.metadata.schemaName), data: o.doc }).errors, {}, o.label);
  }
  assert.match(planApply(p, { schema: 'standard' })[0].url, /\.da\/forms\/schemas\/hero\.html$/, 'a Helix 5 site keeps the .html page');
  assert.throws(() => planApply(p, { schema: 'v2' }), /schema must be/);

  // the default: the standard, unless the site already has models in the older shape
  const site = { org: 'aemxsc', site: 's' };
  const lists = (files, pages = {}) => async (url) => {
    if (url.endsWith('/schemas/') || url.endsWith('/schemas')) return files ? Response.json(files) : new Response('', { status: 404 });
    return new Response(pages[url.split('/').pop()] ?? '', { status: 200 });
  };
  assert.equal(await schemaFormatOf(site, lists(null), true), 'standard', 'a new site');
  assert.equal(await schemaFormatOf(site, lists([{ name: 'hero.html' }]), true), 'legacy', 'onboard-mux3');
  assert.equal(await schemaFormatOf(site, lists([{ name: 'hero.html' }, { name: 'card.json' }]), true), 'standard');
  assert.equal(await schemaFormatOf(site, lists([{ name: 'hero', ext: 'html' }], { 'hero.html': modelToHtml(models[0].schema) }), false), 'standard', 'Helix 5: the page says');
  assert.equal(await schemaFormatOf(site, lists([{ name: 'hero', ext: 'html' }], { 'hero.html': modelToHtml({ type: 'object', properties: {} }) }), false), 'legacy');
  await assert.rejects(schemaFormatOf(site, async () => new Response('', { status: 500 }), true), /HTTP 500/);

  const written = new Map();
  const ew = async (url, init) => {
    written.set(url, init);
    if (init.body instanceof FormData) return Response.json({ source: { contentUrl: `https://content.da.live${new URL(url).pathname}` } }, { status: 201 });
    return new Response('', { status: 201 });
  };
  const download = async () => new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { 'content-type': 'image/jpeg' } });
  assert.ok((await runApply(ops, ew, { download })).every((r) => r.ok));
  const model = written.get(models[0].url);
  assert.equal(model.headers['Content-Type'], 'application/json');
  assert.deepEqual(JSON.parse(model.body), models[0].schema);
  const doc = JSON.parse(written.get('https://sc-api.adobeaem.workers.dev/source/aemxsc/sc-onboard-testbed/ridgeline/product/cedar-raised-bed.json').body);
  assert.match(doc.data.ximage.src, /^https:\/\/content\.da\.live\/source\/aemxsc\/sc-onboard-testbed\/ridgeline\/product\/\.cedar-raised-bed\//, 'the copy, in src');
});

test('standard: alt from the record, an empty image left out, the page model only wrapped', async () => {
  const { dataSchemaOf, standardRecord, standardSchema, IMAGE_REF } = await import('../core/standard.js');
  const card = { name: 'card', title: 'Card', schema: objectSchema({ photo: { kind: 'image' }, photoAlt: { kind: 'text' }, items: { kind: 'list', fields: { icon: { kind: 'image' } } } }) };
  assert.deepEqual(standardSchema(card).properties.data.properties.photo, { title: 'Photo', $ref: IMAGE_REF });
  assert.deepEqual(leafKinds(dataSchemaOf(standardSchema(card))), leafKinds(card.schema), 'read back, the kinds are the same');
  assert.equal(standardSchema(card).properties.data.properties.items.items.title, 'Items item');
  assert.deepEqual(standardRecord(card, { photo: 'https://x.test/a.jpg', photoAlt: 'A cat', items: [{ icon: '' }, { icon: 'https://x.test/i.svg' }] }),
    { photo: { src: 'https://x.test/a.jpg', alt: 'A cat' }, photoAlt: 'A cat', items: [{}, { icon: { src: 'https://x.test/i.svg' } }] });
  const page = { name: 'page', title: 'Page', schema: { type: 'object', properties: { sections: { type: 'array', items: { oneOf: [{ $ref: '#/$defs/hero' }] } } }, $defs: { hero: objectSchema({ image: { kind: 'image' } }) } } };
  const data = { sections: [{ image: 'https://x.test/h.jpg' }] };
  assert.equal(standardRecord(page, data), data);
  assert.deepEqual(standardSchema(page).$defs, page.schema.$defs, '$defs move to the root, as they are');
  assert.equal(standardSchema(page).properties.data.properties.sections, page.schema.properties.sections);
});

test('apply: an image EW refuses (an SVG) or the app can\'t serve keeps the app\'s URL, and the rest is written', async () => {
  const p = proposalFromKey();
  const ops = planApply(p, { publish: false });
  const assets = ops.filter((o) => o.op === 'asset');
  const [refused, gone] = assets;
  const written = new Map();
  const ew = async (url, init) => {
    if (init.method === 'PUT') written.set(url, JSON.parse(init.body));
    if (url === refused.url) return new Response('unsupported type', { status: 400 });
    if (init.body instanceof FormData && !url.endsWith('.html')) return Response.json({ source: { contentUrl: `https://content.da.live${new URL(url).pathname}` } }, { status: 201 });
    return new Response('', { status: 201 });
  };
  const download = async (u) => (u === gone.from ? new Response('', { status: 404 }) : new Response(new Uint8Array([1]), { headers: { 'content-type': 'image/svg+xml' } }));
  const results = await runApply(ops, ew, { download });
  assert.equal(results.length, ops.length, 'nothing stopped');
  assert.ok(results.every((r) => r.ok));
  assert.deepEqual(results.filter((r) => r.kept).map((r) => [r.label, r.status]), [[refused.label, 400], [gone.label, 404]]);
  const doc = written.get(ops.find((o) => o.op === 'record' && o.label === `record ${refused.record}`).url);
  assert.ok(JSON.stringify(doc.data).includes(refused.from), 'the record keeps the app\'s URL for the refused image');
  await assert.rejects(runApply([{ ...refused }], async () => new Response('', { status: 401 }), { download }), /401/);
});

test('refine: a patch renames models and fields everywhere, and unsafe changes are ignored', async () => {
  const { applyPatch, summarize } = await import('../core/refine.js');
  const p = proposalFromKey();
  const s = summarize(p);
  assert.equal(s.models.length, key.models.length);
  assert.ok(s.models.find((m) => m.name === 'product').fields.find((f) => f.name === 'xname').samples.length <= 3);
  const { proposal, applied, ignored } = applyPatch(p, {
    models: [
      { name: 'author', rename: 'writer', title: 'Writer' },
      { name: 'product', fields: [{ name: 'xname', rename: 'productName' }, { name: 'xprice', kind: 'date' }, { name: 'ximage', kind: 'text' }] },
      { name: 'post', decision: 'singleton' },
      { name: 'nope', rename: 'x' },
    ],
  });
  assert.deepEqual(validateProposal(proposal), []);
  assert.ok(applied.includes('model author → writer'));
  assert.ok(proposal.records.some((r) => r.path === '/ridgeline/writers/maya-okafor'));
  assert.ok(proposal.records.filter((r) => r.model === 'post').every((r) => r.data.xauthor.startsWith('/ridgeline/writers/')), 'references follow the rename');
  assert.deepEqual(proposal.models.find((m) => m.name === 'post').schema.properties.xauthor['x-reference'].schemas, ['writer']);
  assert.ok(proposal.bindings.some((b) => b.path.startsWith('/ridgeline/writers/')));
  assert.ok(proposal.records.filter((r) => r.model === 'product').every((r) => 'productName' in r.data && !('xname' in r.data)));
  assert.ok(proposal.bindings.some((b) => b.field === 'productName'));
  assert.match(ignored.join('\n'), /xprice: can't become date/);
  assert.match(ignored.join('\n'), /ximage: can't become text/);
  assert.match(ignored.join('\n'), /post: can't be a singleton with 3 records/);
  assert.match(ignored.join('\n'), /model nope: not in the proposal/);
  assert.equal(score(proposal, key).summary.fields.pct, 100, 'renames never cost score');
});

test('apply: AEM Assets: folders, direct binary upload, publish, and the record holds the publish URL', async () => {
  const p = proposalFromKey();
  p.records = p.records.filter((r) => r.path === '/ridgeline/product/cedar-raised-bed');
  p.bindings = p.bindings.filter((b) => b.path === '/ridgeline/product/cedar-raised-bed');
  p.models = p.models.filter((m) => m.name === 'product');
  p.decisions = p.decisions.filter((d) => d.model === 'product');
  const ops = planApply(p, { publish: false, assets: 'aem', aemRepo: 'author-p1-e2.adobeaemcloud.com' });
  const asset = ops.find((o) => o.op === 'aem-asset');
  assert.equal(asset.folder, '/content/dam/aemxsc/sc-onboard-testbed/ridgeline/product');
  const calls = [];
  const aemFetch = async (url, init = {}) => {
    calls.push(`${init.method} ${url.replace('https://author-p1-e2.adobeaemcloud.com', '')}`);
    if (url.endsWith('.initiateUpload.json')) return Response.json({ completeURI: '/content/dam/x.completeUpload.json', files: [{ fileName: asset.file, uploadToken: 't', uploadURIs: ['https://blob.test/1', 'https://blob.test/2'], minPartSize: 2 }] });
    if (url.includes('/api/assets/aemxsc') && !url.endsWith('/product')) return new Response('', { status: 409 });
    return new Response('', { status: 201 });
  };
  const puts = [];
  const written = new Map();
  const ew = async (url, init) => { if (init.method === 'PUT') written.set(url, JSON.parse(init.body)); return new Response('', { status: 201 }); };
  const download = async () => new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { 'content-type': 'image/jpeg' } });
  const results = await runApply(ops, ew, { download, aemFetch, putFetch: async (u, i) => { puts.push([u, i.body.byteLength]); return new Response('', { status: 201 }); } });
  assert.ok(results.every((r) => r.ok), JSON.stringify(results));
  assert.deepEqual(calls.filter((c) => c.startsWith('POST /api/assets')).length, 4, 'one folder per level (aemxsc, sc-onboard-testbed, ridgeline, product), existing ones fine');
  assert.ok(calls.includes(`POST /content/dam/aemxsc/sc-onboard-testbed/ridgeline/product.initiateUpload.json`));
  assert.ok(calls.includes('POST /content/dam/x.completeUpload.json'));
  assert.ok(calls.includes('POST /bin/replicate.json'));
  assert.deepEqual(puts, [['https://blob.test/1', 2], ['https://blob.test/2', 1]], 'the binary goes in parts to the pre-signed URLs');
  const doc = written.get('https://sc-api.adobeaem.workers.dev/source/aemxsc/sc-onboard-testbed/ridgeline/product/cedar-raised-bed.json');
  assert.equal(doc.data.ximage, `https://publish-p1-e2.adobeaemcloud.com${asset.folder}/${asset.file}`);
  assert.throws(() => planApply(p, { assets: 'aem', aemRepo: 'delivery-p1-e2.adobeaemcloud.com' }), /needs an author repository/);
});

test('apply: a copied image is published and the record holds its public media URL (Helix 5 and 6)', async () => {
  assert.equal(aemAdminUrl('live', { org: 'o', site: 's', path: '/a.jpg' }, false), 'https://admin.hlx.page/live/o/s/main/a.jpg');
  assert.equal(aemAdminUrl('live', { org: 'o', site: 's', path: '/a.jpg' }, true), 'https://api.aem.live/o/sites/s/live/a.jpg');
  const p = proposalFromKey();
  p.records = p.records.filter((r) => r.path === '/ridgeline/product/cedar-raised-bed');
  p.bindings = p.bindings.filter((b) => b.path === '/ridgeline/product/cedar-raised-bed');
  p.models = p.models.filter((m) => m.name === 'product');
  p.decisions = p.decisions.filter((d) => d.model === 'product');
  for (const sourceBus of [false, true]) {
    const ops = planApply(p);
    const calls = []; const written = new Map();
    const ew = async (url, init) => {
      calls.push(`${init.method} ${url}`);
      if (init.method === 'PUT') written.set(url, JSON.parse(init.body));
      if (url.includes('/source/') && init.body instanceof FormData) return Response.json({ source: { contentUrl: 'https://content.da.live/private' } }, { status: 201 });
      return new Response('', { status: url.includes('admin.hlx.page') || url.includes('api.aem.live') ? 200 : 201 });
    };
    const download = async (url, init = {}) => (init.method === 'HEAD'
      ? new Response(null, { status: 301, headers: { location: '/ridgeline/product/.cedar-raised-bed/media_abc.jpg' } })
      : new Response(new Uint8Array([1]), { status: 200, headers: { 'content-type': 'image/jpeg' } }));
    const results = await runApply(ops, ew, { download, sourceBus });
    assert.ok(results.every((r) => r.ok), JSON.stringify(results));
    const pubs = calls.filter((c) => /admin\.hlx\.page|api\.aem\.live/.test(c));
    assert.equal(pubs.length, 2, 'preview and live for the image');
    assert.ok(pubs.every((c) => c.includes(sourceBus ? 'https://api.aem.live/aemxsc/sites/sc-onboard-testbed/' : 'https://admin.hlx.page/')));
    const doc = written.get('https://sc-api.adobeaem.workers.dev/source/aemxsc/sc-onboard-testbed/ridgeline/product/cedar-raised-bed.json');
    assert.equal(doc.data.ximage, 'https://main--sc-onboard-testbed--aemxsc.aem.live/ridgeline/product/.cedar-raised-bed/media_abc.jpg');
  }
});

test('review over the API: answer through the patch tool, checked patch, cost from usage', async () => {
  const { reviewWithApi } = await import('../core/review-api.js');
  const { MERGE_SYSTEM } = await import('../core/refine.js');
  let sent;
  const fetchFn = async (url, init) => {
    // the merge pass after the review: nothing to merge, nothing paid
    if (JSON.parse(init.body).system.startsWith(MERGE_SYSTEM)) return Response.json({ content: [{ type: 'tool_use', name: 'patch', input: { merges: [] } }], usage: {} });
    sent = { url, headers: init.headers, body: JSON.parse(init.body) };
    return Response.json({ content: [{ type: 'tool_use', name: 'patch', input: { models: [{ name: 'author', rename: 'writer' }] } }], usage: { input_tokens: 1000, output_tokens: 100 } });
  };
  const r = await reviewWithApi(proposalFromKey(), { apiKey: 'k', fetchFn });
  assert.equal(sent.url, 'https://api.anthropic.com/v1/messages');
  assert.equal(sent.headers['x-api-key'], 'k');
  assert.equal(sent.body.tools[0].name, 'patch');
  assert.match(sent.body.system, /calling the patch tool/);
  assert.ok(r.applied.includes('model author → writer'));
  assert.equal(r.costUsd, (1000 * 3 + 100 * 15) / 1e6);
  await assert.rejects(reviewWithApi(proposalFromKey(), { apiKey: '', fetchFn }), /No AI review key/);
  await assert.rejects(reviewWithApi(proposalFromKey(), { apiKey: 'k', fetchFn: async () => Response.json({ error: { message: 'bad key' } }, { status: 401 }) }), /bad key/);
});

test('review in parallel: groups of 12 at most, by page; renames de-duplicated across groups; costs added; images capped', async () => {
  const { reviewWithApi } = await import('../core/review-api.js');
  const p = emptyProposal({ url: 'http://x.test/', name: 'x', org: 'o', site: 's', root: '/r' });
  for (let i = 1; i <= 20; i += 1) {
    p.models.push({ name: `main${i}`, title: `main${i}`, kind: 'singleton', folder: `main${i}s`, schema: objectSchema({ text: { kind: 'text' } }), fieldSources: {} });
    p.records.push({ path: `/r/main${i}s/default`, model: `main${i}`, title: 'x', data: { text: `Logo wall ${i}` } });
    p.decisions.push({ id: `main${i}`, decision: 'singleton', model: `main${i}`, reason: 'x', confidence: 0.75, routes: ['/'], screenshot: `screenshots/${i <= 10 ? 1 : 2}.jpg`, box: { x: 0, y: i * 100, w: 100, h: 100 } });
  }
  const { MERGE_SYSTEM, NAME_SYSTEM } = await import('../core/refine.js');
  const sent = [];
  const fetchFn = async (url, init) => {
    const body = JSON.parse(init.body);
    if (body.system.startsWith(NAME_SYSTEM)) return Response.json({ content: [{ type: 'tool_use', name: 'patch', input: { renames: [] } }], usage: {} });
    if (body.system.startsWith(MERGE_SYSTEM)) return Response.json({ content: [{ type: 'tool_use', name: 'patch', input: { merges: [] } }], usage: {} });
    sent.push(body);
    const text = body.messages[0].content.find((c) => c.type === 'text').text;
    const first = JSON.parse(text.slice(text.indexOf('{'))).models[0].name;
    await new Promise((r) => { setTimeout(r, first === 'main1' ? 10 : 0); }); // the first group answers last
    return Response.json({ content: [{ type: 'tool_use', name: 'patch', input: { models: [{ name: first, rename: 'logo' }] } }], usage: { input_tokens: 1000, output_tokens: 100 } });
  };
  const images = async (decisions) => [...decisions, ...decisions].map((d) => ({ caption: `Candidate "${d.model}"`, media_type: 'image/jpeg', data: 'AAAA' }));
  const r = await reviewWithApi(p, { apiKey: 'k', fetchFn, images });
  assert.equal(sent.length, 2);
  for (const body of sent) {
    const names = JSON.parse(body.messages[0].content[0].text.split('\n').slice(1).join('\n')).models.map((m) => m.name);
    assert.equal(names.length, 10, 'a page per group');
    assert.equal(body.messages[0].content.filter((c) => c.type === 'image').length, 12, 'at most 12 images a request');
  }
  assert.deepEqual(validateProposal(r.proposal), []);
  assert.deepEqual(r.applied, ['model main1 → logo', 'model main11 → logo-2']);
  assert.equal(r.costUsd, 2 * (1000 * 3 + 100 * 15) / 1e6);
});

test('review in parallel: a group that fails is reported; the others are kept and every cost counted', async () => {
  const { reviewWithApi } = await import('../core/review-api.js');
  const p = emptyProposal({ url: 'http://x.test/', name: 'x', org: 'o', site: 's', root: '/r' });
  for (let i = 1; i <= 25; i += 1) {
    p.models.push({ name: `main${i}`, title: `main${i}`, kind: 'singleton', folder: `main${i}s`, schema: objectSchema({ text: { kind: 'text' } }), fieldSources: {} });
    p.records.push({ path: `/r/main${i}s/default`, model: `main${i}`, title: 'x', data: { text: `Logo wall ${i}` } });
    p.decisions.push({ id: `main${i}`, decision: 'singleton', model: `main${i}`, reason: 'x', confidence: 0.75, routes: ['/'], screenshot: `screenshots/${Math.ceil(i / 12)}.jpg` });
  }
  const fetchFn = async (url, init) => {
    const text = JSON.parse(init.body).messages[0].content;
    if (text.includes('"main1"')) return Response.json({ error: { message: 'rate limited' } }, { status: 429 });
    if (text.includes('"main13"')) return Response.json({ content: [{ type: 'text', text: 'no tool' }], usage: { input_tokens: 500, output_tokens: 0 } });
    return Response.json({ content: [{ type: 'tool_use', name: 'patch', input: { models: [{ name: 'main25', rename: 'logo' }] } }], usage: { input_tokens: 1000, output_tokens: 100 } });
  };
  const r = await reviewWithApi(p, { apiKey: 'k', fetchFn });
  assert.deepEqual(r.applied, ['model main25 → logo']);
  assert.match(r.ignored.join('\n'), /Group 1 of 3 wasn't reviewed: .*rate limited/);
  assert.match(r.ignored.join('\n'), /Group 2 of 3 wasn't reviewed: The AI review returned no changes/);
  assert.equal(r.costUsd, (1500 * 3 + 100 * 15) / 1e6, 'the failed group\'s tokens are paid for too');
  await assert.rejects(reviewWithApi(p, { apiKey: 'k', fetchFn: async () => Response.json({ error: { message: 'overloaded' } }, { status: 529 }) }), /overloaded/);
});

test('jpegSize: width and height from a JPEG\'s frame header; null for anything else', async () => {
  const { jpegSize } = await import('../core/jpeg.js');
  const jpeg = new Uint8Array([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x04, 0x4A, 0x46, 0xFF, 0xC2, 0x00, 0x0B, 0x08, 0x36, 0xB0, 0x05, 0x00, 0x01, 0x01, 0x11, 0x00]);
  assert.deepEqual(jpegSize(jpeg), { width: 1280, height: 14000 });
  assert.equal(jpegSize(new Uint8Array([0x89, 0x50, 0x4E, 0x47])), null);
  assert.equal(jpegSize(jpeg.slice(0, 10)), null);
});

test('apply in parallel: models first, record chains side by side, index last, progress per write', async () => {
  const { applyAll } = await import('../core/apply.js');
  const p = proposalFromKey();
  const ops = planApply(p, { buildIndex: true, assets: 'keep' });
  const order = [];
  let inFlight = 0; let peak = 0;
  const ew = async (url, init) => {
    inFlight += 1; peak = Math.max(peak, inFlight);
    await new Promise((r) => { setTimeout(r, 2); });
    inFlight -= 1;
    order.push(url.includes('/.da/forms/schemas/') ? 'model' : url.endsWith('query.json') ? 'index' : 'record');
    return new Response('', { status: 201 });
  };
  const seen = [];
  const results = await applyAll(ops, ew, { concurrency: 4, onProgress: (x) => seen.push(x) });
  assert.equal(results.length, ops.length);
  assert.ok(results.every((r) => r.ok));
  assert.equal(seen.at(-1).done, ops.length);
  assert.equal(seen.at(-1).total, ops.length);
  assert.ok(order.lastIndexOf('model') < order.indexOf('record'), 'every model before any record');
  assert.deepEqual(order.slice(-2), ['index', 'index'], 'the index last');
  assert.ok(peak > 1 && peak <= 4, `ran in parallel within the limit (peak ${peak})`);
  const failing = async (url, init) => new Response('', { status: url.includes('/work-boots') && init.method === 'PUT' ? 500 : 201 });
  const r2 = await applyAll(ops, failing, { concurrency: 2 });
  assert.ok(r2.some((r) => !r.ok));
  assert.ok(!r2.some((r) => r.label.startsWith('build')), 'no index after a failure');
});

test('the original image behind Next.js and Vercel image optimizers', async () => {
  const { originalImage } = await import('../core/values.js');
  assert.equal(originalImage('https://x.test/_next/image?url=https%3A%2F%2Fimages.ctfassets.net%2Fa%2Fb.jpg%3Fw%3D600&w=1600&q=75'), 'https://images.ctfassets.net/a/b.jpg?w=600');
  assert.equal(originalImage('https://x.test/_next/image?url=%2Fimg%2Fhero.png&w=800&q=75'), 'https://x.test/img/hero.png');
  assert.equal(originalImage('https://x.test/img/hero.png'), 'https://x.test/img/hero.png');
});

test('retrying: tries again on "not there yet", not on a real refusal', async () => {
  const { retrying } = await import('../core/apply.js');
  const answers = [404, 404, 200];
  let calls = 0;
  const f = retrying(async () => { calls += 1; return new Response('', { status: answers.shift() }); }, [0, 0, 0]);
  assert.equal((await f('u')).status, 200);
  assert.equal(calls, 3);
  calls = 0;
  const g = retrying(async () => { calls += 1; return new Response('', { status: 403 }); }, [0, 0]);
  assert.equal((await g('u')).status, 403);
  assert.equal(calls, 1);
});

test('credentials: a code sample\'s "token" fields are content; real credentials are still refused', () => {
  const base = () => {
    const p = emptyProposal({ org: 'o', site: 's', root: '/r', name: 'n', url: 'https://x.com/' });
    p.models.push({ name: 'code', kind: 'collection', folder: 'codes', schema: { type: 'object', properties: { token: { type: 'string' } } } });
    p.records.push({ path: '/r/codes/a', model: 'code', title: 'a', data: { token: 'const' } });
    return p;
  };
  assert.doesNotMatch(validateProposal(base()).join(' '), /credentials/);
  const keyed = base();
  keyed.records[0].data.token = 'abcdEFGH1234ijklMNOP5678'; // key-shaped (long, no spaces); not any real provider's format
  assert.match(validateProposal(keyed).join(' '), /credentials must never be in a proposal: records\.0\.data\.token/);
  const named = base();
  named.records[0].data.apiKey = 'x';
  assert.match(validateProposal(named).join(' '), /records\.0\.data\.apiKey/);
});

test('field names skip syntax highlighters\' classes', async () => {
  const { meaningful } = await import('../importers/infer.js');
  for (const c of ['token', 'keyword', 'hljs-string', 'language-js']) assert.equal(meaningful(c), false, c);
  for (const c of ['product-card', 'price-tag', 'hero']) assert.equal(meaningful(c), true, c);
});

test('splitWrites: models first, record chains whole and spread over groups, index last', async () => {
  const { splitWrites } = await import('../core/apply.js');
  const ops = [
    { op: 'model', label: 'model a' },
    ...['/r/1', '/r/2', '/r/3'].flatMap((p) => [{ op: 'asset', label: `image ${p}`, record: p }, { op: 'record', label: `record ${p}` }, { op: 'publish', label: `publish ${p}` }]),
    { op: 'index', label: 'build live index' },
  ];
  const { models, shards, index } = splitWrites(ops, 2);
  assert.equal(models.length, 1);
  assert.equal(index.length, 1);
  assert.equal(shards.length, 2);
  assert.equal(shards.flat().length, 9);
  // a record's image, record and publish are in the same group, in order
  const g = shards.find((s) => s.some((o) => o.label === 'record /r/2'));
  assert.deepEqual(g.filter((o) => o.label.endsWith('/r/2')).map((o) => o.op), ['asset', 'record', 'publish']);
  assert.equal(splitWrites(ops, 10).shards.length, 3);
});

test('cleanHtml: formatting kept, classes and wrappers gone, plain text when nothing else is left', async () => {
  const { cleanHtml } = await import('../core/values.js');
  assert.equal(cleanHtml('<span class="font-bold normal-case">Total</span><span class="md:hidden">: </span><span>$0</span>'), 'Total: $0');
  assert.equal(cleanHtml('<p class="x">One <b>two</b> <a href="https://a.com" class="y">link</a></p><p></p>'), '<p>One <strong>two</strong> <a href="https://a.com">link</a></p>');
  assert.equal(cleanHtml('<a href="javascript:alert(1)">x</a>'), 'x');
  assert.equal(cleanHtml('<p onclick="x()">Hi<script>bad()</script></p>'), '<p>Hi</p>');
  assert.equal(cleanHtml('Tom &amp; Jerry'), 'Tom & Jerry');
  const { meaningful } = await import('../importers/infer.js');
  for (const c of ['normal-case', 'group', 'tabular-nums']) assert.equal(meaningful(c), false, c);
});

test('a label written twice is kept once; button labels and headings are not choice lists', async () => {
  const { cleanHtml } = await import('../core/values.js');
  assert.equal(cleanHtml('<span class="sr-only">Start a project</span><span aria-hidden="true">Start a project</span>'), 'Start a project');
  assert.equal(cleanHtml('Hello hello'), 'Hello hello');
  const { inferKind } = await import('../importers/infer.js');
  const obs = (tag, vals) => vals.map((value) => ({ source: 'text', value, el: { tag } }));
  assert.equal(inferKind(obs('span', ['New', 'Sale', 'New', 'Best seller']), 4), 'enum');
  assert.equal(inferKind(obs('span', ['Talk to us', 'Talk to us', 'Talk to us']), 3), 'text');
  assert.equal(inferKind(obs('h3', ['Launch', 'Scale', 'Partner', 'Launch']), 4), 'text');
});
