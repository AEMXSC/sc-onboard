import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { imageValues, planApply } from '../core/apply.js';
import { consolidate } from '../core/consolidate.js';
import { frontdoorConfig } from '../core/frontdoor.js';
import { onboard, runOptions } from '../core/onboard.js';
import { assemblePages, pagePath } from '../core/pages.js';
import { classify } from '../core/classify.js';
import { approved, danglingReferences, emptyProposal, validateProposal } from '../core/proposal.js';
import { leafKinds, objectSchema } from '../core/schema-map.js';
import { importDom } from '../importers/dom.js';

const load = (file) => JSON.parse(readFileSync(file, 'utf8'));
const testbed = () => load(new URL('./fixtures/captures/testbed-local.json', import.meta.url));
const site = { org: 'aemxsc', site: 'sc-onboard-testbed', root: '/ridgeline', name: 'fixture' };
const valueAt = (data, pointer) => String(pointer).split('/').reduce((n, k) => (n == null ? n : n[k]), data);

/** SC Studio's compose.js sectionsField().modelOf, re-implemented: the $def an entry is, by its const discriminator. */
function composeModelOf(schema) {
  const entry = Object.entries(schema?.properties ?? {}).find(([, p]) => p?.type === 'array' && Array.isArray(p.items?.oneOf));
  if (!entry) return null;
  const models = entry[1].items.oneOf.map((v) => schema.$defs?.[String(v.$ref ?? '').split('/').pop()] ?? {});
  return { key: entry[0], modelOf: (item) => models.find((m) => Object.entries(m.properties ?? {}).some(([k, p]) => p?.const !== undefined && item?.[k] === p.const)) };
}

/** Each element's place on its page: the capture lists elements in document order. */
const placesOf = (capture) => new Map(capture.routes.flatMap((r) => r.elements.map((e, i) => [`${r.route}|${e.selector}`, i])));

/** Every original binding's value, at its new path and field (same page, same element). */
function assertReachable(before, after) {
  const b0 = approved(before);
  const a = approved(after);
  const recordsBefore = new Map(b0.records.map((r) => [r.path, r]));
  const recordsAfter = new Map(a.records.map((r) => [r.path, r]));
  assert.equal(a.bindings.length, b0.bindings.length, 'one binding after for each binding before');
  for (const b of b0.bindings) {
    const want = valueAt(recordsBefore.get(b.path).data, b.field);
    const hit = a.bindings.find((x) => x.route === b.route && x.selector === b.selector && x.aue === b.aue
      && (x.field === b.field || x.field.endsWith(`/${b.field}`))
      && JSON.stringify(valueAt(recordsAfter.get(x.path)?.data, x.field)) === JSON.stringify(want));
    assert.ok(hit, `${b.route} ${b.path} ${b.field} is still reachable`);
  }
}

/** Each page's sections are in document order: the first bound element of each comes after the previous one's. */
function assertDomOrder(p, capture) {
  const places = placesOf(capture);
  for (const page of p.records.filter((r) => r.model === 'page')) {
    const firsts = page.data.sections.map((_, i) => Math.min(...p.bindings
      .filter((b) => b.path === page.path && b.field.startsWith(`sections/${i}/`))
      .map((b) => places.get(`${b.route}|${b.selector}`) ?? Infinity)));
    assert.deepEqual(firsts, [...firsts].sort((x, y) => x - y), `${page.data.route}: sections in document order`);
  }
}

test('assemblePages (test app): one page record per bound route, its sections in document order, every value still reachable', () => {
  const capture = testbed();
  const before = consolidate(importDom(capture, site)).proposal;
  const { proposal: p, changes } = assemblePages(before, { capture });
  assert.deepEqual(validateProposal(p), []);

  const routes = [...new Set(approved(before).bindings.map((b) => b.route))];
  const pages = p.records.filter((r) => r.model === 'page');
  assert.deepEqual(pages.map((r) => r.data.route).sort(), [...routes].sort(), 'one page record per bound route');
  for (const r of pages) assert.equal(r.path, pagePath('/ridgeline', r.data.route));
  assert.equal(pagePath('/ridgeline', '/'), '/ridgeline/pages/home');
  assert.equal(pagePath('/ridgeline', '/blog/fence-repair-checklist'), '/ridgeline/pages/blog--fence-repair-checklist');

  const home = p.records.find((r) => r.path === '/ridgeline/pages/home');
  assert.deepEqual(home.data.sections.map((s) => s._type), ['hero', 'faq'], 'the hero, then the FAQ, as on the page');
  assert.equal(home.data.sections[0].title, before.records.find((r) => r.model === 'hero').data.title);
  assert.ok(home.data.sections.every((s) => /^s[a-z0-9]{6,}$/.test(s._key)), 'a short stable key each');
  assert.equal(typeof home.data.productsTitle, 'string', 'the page\'s one-off headings stay its own fields');
  assertDomOrder(p, capture);
  assertReachable(before, p);

  // embedded models are $defs now; entity collections and shared records stay as they were
  for (const name of ['hero', 'faq']) {
    assert.ok(!p.models.some((m) => m.name === name), `${name} is no longer a model of its own`);
    assert.ok(!p.records.some((r) => r.model === name));
  }
  for (const name of ['product', 'post', 'author', 'promo']) {
    assert.deepEqual(p.models.find((m) => m.name === name), before.models.find((m) => m.name === name), `${name}: model untouched`);
    assert.deepEqual(p.records.filter((r) => r.model === name), before.records.filter((r) => r.model === name), `${name}: records untouched`);
  }
  assert.ok(changes.some((c) => /promo/.test(c) && /shown on 2 pages/.test(c)), changes.join('\n'));

  // the page model, in the notation SC Studio's Compose reads
  const model = p.models.find((m) => m.name === 'page');
  assert.equal(model.folder, 'pages');
  assert.deepEqual(Object.keys(model.schema.properties).filter((k) => ['title', 'route', 'sections'].includes(k)), ['title', 'route', 'sections']);
  const compose = composeModelOf(model.schema);
  assert.equal(compose.key, 'sections');
  for (const page of pages) {
    for (const s of page.data.sections) {
      const def = compose.modelOf(s);
      assert.ok(def, `${page.data.route}: Studio finds the model of ${s._type}`);
      assert.equal(def.properties._type.const, s._type);
      assert.equal(def.properties._key.type, 'string');
      assert.equal(def.properties._key.readOnly, undefined, 'an editor gives a new block its key (the form engine refuses read-only fields)');
      assert.equal(def.properties._type.readOnly, true);
      assert.equal(def.properties._hidden?.type, 'boolean', 'a block can be hidden on its page without deleting it');
      assert.deepEqual(def.properties._variants?.items.required, ['audience'], 'a block can be personalized (core/personalize.js)');
      assert.deepEqual(Object.keys(s).filter((k) => !(k in def.properties)), [], 'every field of the entry is in its model');
    }
  }
});

test('pagePath: one record per route, never shared; readable when the route is plain', () => {
  const routes = ['/', '/home', '/a-b', '/a/b', '/A/b', '/a--b', '/pricing', '/blog/a-post', '/café',
    `/docs/${'x'.repeat(70)}/one`, `/docs/${'x'.repeat(70)}/two`];
  const paths = routes.map((r) => pagePath('/r', r));
  assert.equal(new Set(paths).size, routes.length, paths.join('\n'));
  assert.ok(paths.every((x) => /^\/r\/pages\/[a-z0-9][a-z0-9-]*$/.test(x) && x.length <= '/r/pages/'.length + 60), paths.join('\n'));
  assert.equal(pagePath('/r', '/pricing'), '/r/pages/pricing');
  assert.equal(pagePath('/r', '/blog/a-post'), '/r/pages/blog--a-post');
  assert.equal(pagePath('/r', '/blog/a-post/'), '/r/pages/blog--a-post', 'a trailing slash is the same route');
});

test('assemblePages: the front door\'s config gets each page\'s section roots and templates; Apply never writes them', () => {
  const capture = testbed();
  const { proposal: p } = assemblePages(consolidate(importDom(capture, site)).proposal, { capture });
  const home = p.pages.find((x) => x.route === '/');
  const record = p.records.find((r) => r.path === home.path);
  const [hero, faq] = record.data.sections;
  assert.deepEqual(home.keys, { [hero._key]: 'main > section.hero', [faq._key]: 'main > section.faq' });
  assert.deepEqual(home.types, { [hero._key]: 'hero', [faq._key]: 'faq' });
  assert.equal(home.templates.hero.root, 'main > section.hero');
  assert.equal(home.templates.hero.key, hero._key);
  assert.equal(home.templates.hero.fields.title, 'div.hero-copy > h1');
  assert.equal(home.templates.hero.aue.title, 'text');
  assert.equal(home.templates.hero.fields.image, 'img');
  assert.equal(home.templates.faq.fields['items/1/question'], 'details:nth-of-type(2) > summary');

  // each section's own selectors (a second section of a model may be built differently from its template)
  assert.deepEqual(home.own[hero._key], { fields: home.templates.hero.fields, aue: home.templates.hero.aue });
  assert.deepEqual(Object.keys(home.own), Object.keys(home.keys));

  const config = frontdoorConfig(p, { origin: 'http://localhost:3200' });
  assert.deepEqual(config.pages['/'], { path: home.path, keys: home.keys, types: home.types, templates: home.templates, own: home.own });
  const title = config.routes['/'].find((b) => b.path === home.path && b.field === 'sections/0/title');
  assert.equal(title.key, hero._key);
  assert.equal(title.sub, 'title');
  assert.equal(title.pg, true, 'the page script marks it, not MARK');
  const heading = config.routes['/'].find((b) => b.path === home.path && b.field === 'productsTitle');
  assert.equal(heading.pg, undefined, 'the page\'s own headings stay with MARK');

  const ops = planApply(p, { assets: 'keep' });
  const pageModel = ops.find((o) => o.label === 'model page');
  assert.ok(pageModel.schema.$defs.hero && pageModel.schema.$defs.faq, 'the model is written with its $defs');
  assert.ok(!ops.some((o) => o.label === 'model hero'));
  const written = JSON.stringify(ops);
  assert.ok(!written.includes('"templates"') && !written.includes('"keys"'), 'what the front door needs stays out of the writes');
});

test('assemblePages: images inside sections are copied with their page record, and references inside sections are checked', () => {
  const capture = testbed();
  const { proposal: p } = assemblePages(consolidate(importDom(capture, site)).proposal, { capture });
  const model = p.models.find((m) => m.name === 'page');
  assert.ok(leafKinds(model.schema).some(([leaf, kind]) => leaf === 'sections[].image' && kind === 'image'));
  assert.ok(leafKinds(model.schema).some(([leaf, kind]) => leaf === 'sections[].items[].question' && kind === 'text'));
  const home = p.records.find((r) => r.path === '/ridgeline/pages/home');
  assert.deepEqual(imageValues(model, home.data), [['sections/0/image', home.data.sections[0].image]]);
  const ops = planApply(p, { assets: 'ew' });
  assert.ok(ops.some((o) => o.op === 'asset' && o.record === home.path && o.from === home.data.sections[0].image));

  // a section referencing a record Apply doesn't write is found
  const q = structuredClone(p);
  q.models.find((m) => m.name === 'page').schema.$defs.hero.properties.author = { type: 'string', 'x-semantic-type': 'reference', 'x-reference': { schemas: ['author'] } };
  q.records.find((r) => r.path === home.path).data.sections[0].author = '/ridgeline/authors/nobody';
  assert.deepEqual(danglingReferences(q), [{ from: home.path, to: '/ridgeline/authors/nobody' }]);
});

test('assemblePages: the same run gives the same keys', () => {
  const capture = testbed();
  const base = consolidate(importDom(capture, site)).proposal;
  const keys = (p) => p.records.filter((r) => r.model === 'page').flatMap((r) => r.data.sections.map((s) => s._key));
  assert.deepEqual(keys(assemblePages(base, { capture }).proposal), keys(assemblePages(base, { capture }).proposal));
  assert.equal(new Set(keys(assemblePages(base, { capture }).proposal)).size, keys(assemblePages(base, { capture }).proposal).length);
});

/** A small proposal: route → [model, record slug, { field: [selector, value] }], in document order. */
function small() {
  const p = emptyProposal({ url: 'https://acme.example/', name: 'acme', org: 'aemxsc', site: 'onboard-acme', root: '/acme' });
  const add = (name, kind, fields, records) => {
    p.models.push({ name, title: name, kind, folder: `${name}s`, schema: objectSchema(Object.fromEntries(Object.keys(fields).map((f) => [f, { kind: fields[f] }]))), fieldSources: Object.fromEntries(Object.keys(fields).map((f) => [f, 'dom'])) });
    p.decisions.push({ id: name, decision: kind === 'singleton' ? 'singleton' : 'model', model: name, reason: 'x', confidence: 0.8 });
    for (const [slug, routes, data, selectors] of records) {
      const path = `/acme/${name}s/${slug}`;
      p.records.push({ path, model: name, title: slug, data });
      for (const route of routes) for (const [f, sel] of Object.entries(selectors)) p.bindings.push({ route, selector: sel, path, field: f, aue: 'text', sample: String(data[f]) });
    }
  };
  add('hero', 'collection', { title: 'text' }, [
    ['home', ['/'], { title: 'Welcome' }, { title: 'main > section.hero > h1' }],
    ['about', ['/about'], { title: 'About us' }, { title: 'main > section.hero > h1' }],
  ]);
  add('card', 'collection', { title: 'text' }, [
    ['one', ['/'], { title: 'One' }, { title: 'main > section.cards > div:nth-of-type(1) > h3' }],
    ['two', ['/'], { title: 'Two' }, { title: 'main > section.cards > div:nth-of-type(2) > h3' }],
  ]);
  add('cta', 'singleton', { label: 'text' }, [['default', ['/', '/about'], { label: 'Sign up' }, { label: 'main > aside.cta > a' }]]);
  add('chrome', 'singleton', { text: 'text' }, [['default', ['/'], { text: 'Hello' }, { text: 'header > p' }]]);
  p.decisions.find((d) => d.model === 'chrome').decision = 'skip';
  add('note', 'singleton', { text: 'text' }, [['default', ['/about'], { text: 'Referenced' }, { text: 'main > section.note > p' }]]);
  add('teaser', 'singleton', { note: 'reference' }, [['default', ['/about'], { note: '/acme/notes/default' }, {}]]);
  return p;
}

test('assemblePages: what stays a record of its own (shared, cards, referenced, skipped), and every rule said in changes', () => {
  const before = small();
  const { proposal: p, changes } = assemblePages(before);
  assert.deepEqual(validateProposal(p), []);
  const page = (route) => p.records.find((r) => r.model === 'page' && r.data.route === route);
  assert.deepEqual(page('/').data.sections.map((s) => [s._type, s.title]), [['hero', 'Welcome']]);
  assert.deepEqual(page('/about').data.sections.map((s) => [s._type, s.title]), [['hero', 'About us']]);
  assert.ok(!p.records.some((r) => r.model === 'hero'));
  for (const kept of ['card', 'cta', 'note', 'chrome']) assert.deepEqual(p.records.filter((r) => r.model === kept), before.records.filter((r) => r.model === kept), kept);
  assert.equal(p.decisions.find((d) => d.model === 'chrome').decision, 'skip', 'a skipped model stays skipped');
  assert.ok(changes.some((c) => /cta/.test(c) && /shown on 2 pages/.test(c)), changes.join('\n'));
  assert.ok(changes.some((c) => /card/.test(c) && /cards/.test(c)), changes.join('\n'));
  assert.ok(changes.some((c) => /note/.test(c) && /referenced/.test(c)), changes.join('\n'));
  assert.ok(!p.bindings.some((b) => b.path.startsWith('/acme/heros/')));
  assertReachable(before, p);
});

test('assemblePages: nothing to embed leaves the proposal as it is', () => {
  const p = emptyProposal({ url: 'https://acme.example/', name: 'acme', org: 'aemxsc', site: 'onboard-acme', root: '/acme' });
  const { proposal, changes } = assemblePages(p);
  assert.deepEqual(proposal, p);
  assert.match(changes.join('\n'), /nothing to assemble/i);
});

test('runOptions: assemble is off unless asked; onboard notes the assembly on the run log', async () => {
  assert.equal(runOptions({ url: 'http://localhost:3200/' }).assemble, false);
  assert.equal(runOptions({ url: 'http://localhost:3200/', assemble: true }).assemble, true);
  const capture = testbed();
  const run = async (assemble) => {
    const files = new Map();
    const o = { ...runOptions({ url: capture.url, site: 'aemxsc/onboard-testbed', root: 'ridgeline', review: false, assemble }) };
    const out = await onboard(o, { crawl: async () => capture, store: { put: async (k, v) => files.set(k, v) }, importApi: async () => null });
    return { ...out, saved: JSON.parse(files.get('proposal.json')) };
  };
  const off = await run(false);
  assert.ok(!off.proposal.models.some((m) => m.schema.$defs), 'no page model by default');
  assert.ok(!off.run.log.some((l) => /^Assembled/.test(l)));
  const on = await run(true);
  const pages = on.proposal.records.filter((r) => r.model === 'page');
  const sections = pages.reduce((n, r) => n + r.data.sections.length, 0);
  assert.ok(on.run.log.includes(`Assembled ${pages.length} pages, ${sections} sections embedded`), on.run.log.join('\n'));
  assert.deepEqual(on.run.assembly.pages.find((x) => x.route === '/'), { route: '/', path: '/ridgeline/pages/home', sections: 2 });
  assert.ok(Array.isArray(on.saved.pages), 'the saved proposal keeps what the front door needs');
});

const MUX = 'c:/dev/adobe/sc-onboard/runs/mux-local5/capture.json';
test('assemblePages, classified (mux.com crawl, when present): valid, document order, every value reachable, fewer models', { skip: !existsSync(MUX) && 'no mux capture here' }, () => {
  const capture = load(MUX);
  const before = classify(consolidate(importDom(capture, { org: 'aemxsc', site: 'onboard-mux', root: '/mux', name: 'mux' })).proposal).proposal;
  const { proposal: p } = assemblePages(before, { capture });
  assert.deepEqual(validateProposal(p), []);
  assertDomOrder(p, capture);
  assertReachable(before, p);
  const config = frontdoorConfig(p, {});
  planApply(p, { assets: 'keep' });
  const lists = Object.entries(p.models.find((m) => m.name === 'page').schema.$defs).filter(([, d]) => d.properties.items?.type === 'array' && !(d.properties.items.items.properties ?? {})._type);
  assert.ok(lists.length, 'cards became list sections');
  const sub = Object.values(config.routes).flat().find((b) => /^items\/\d+\//.test(b.sub ?? ''));
  assert.ok(sub?.key, 'the front door finds a card by its section key and items/<j>/<field>');
  const plain = assemblePages(consolidate(importDom(capture, { org: 'aemxsc', site: 'onboard-mux', root: '/mux', name: 'mux' })).proposal, { capture }).proposal;
  assert.ok(approved(p).models.length < approved(plain).models.length, `${approved(p).models.length} models classified, ${approved(plain).models.length} without`);
});

test('assemblePages, classified: a page model\'s cards become one list section; structured models stay', () => {
  const p = emptyProposal({ url: 'https://acme.example/', name: 'acme', org: 'aemxsc', site: 'onboard-acme', root: '/acme' });
  const add = (name, fields, rows) => {
    p.models.push({ name, title: name, kind: rows.length > 1 ? 'collection' : 'singleton', folder: `${name}s`, schema: objectSchema(Object.fromEntries(Object.entries(fields).map(([f, kind]) => [f, { kind }]))), fieldSources: Object.fromEntries(Object.keys(fields).map((f) => [f, 'dom'])) });
    p.decisions.push({ id: name, model: name, decision: rows.length > 1 ? 'model' : 'singleton', reason: 'test', confidence: 0.9 });
    rows.forEach((data, i) => {
      const path = `/acme/${name}s/${name}-${i + 1}`;
      p.records.push({ path, model: name, title: path, data });
      for (const [f, v] of Object.entries(data)) p.bindings.push({ route: '/', selector: `main > section.${name}s > div:nth-child(${i + 1}) > .${f}`, path, field: f, aue: 'text', sample: v });
    });
  };
  add('hero', { headline: 'text' }, [{ headline: 'Video, simply' }]);
  add('tile', { title: 'text', text: 'long-text' }, [{ title: 'Upload', text: 'Any format.' }, { title: 'Stream', text: 'Anywhere.' }]);
  add('logo', { name: 'text' }, [{ name: 'Acme' }, { name: 'Globex' }, { name: 'Initech' }]);
  const c = classify(p);
  assert.deepEqual(c.summary.models.map((m) => [m.name, m.verdict]), [['hero', 'page'], ['tile', 'page'], ['logo', 'structured']]);
  const { proposal: out } = assemblePages(c.proposal);
  assert.deepEqual(validateProposal(out), []);
  assertReachable(c.proposal, out);
  assert.deepEqual(approved(out).models.map((m) => m.name).sort(), ['logo', 'page']);
  const home = out.records.find((r) => r.path === '/acme/pages/home');
  assert.deepEqual(home.data.sections.map((s) => s._type), ['hero', 'tiles']);
  assert.deepEqual(home.data.sections[1].items, [{ title: 'Upload', text: 'Any format.' }, { title: 'Stream', text: 'Anywhere.' }]);
  assert.ok(out.bindings.some((b) => b.path === home.path && b.field === 'sections/1/items/1/text'));
  const def = out.models.find((m) => m.name === 'page').schema.$defs.tiles;
  assert.equal(def.properties._type.const, 'tiles');
  assert.deepEqual(Object.keys(def.properties.items.items.properties), ['title', 'text']);
  assert.equal(composeModelOf(out.models.find((m) => m.name === 'page').schema).modelOf(home.data.sections[1]), def, 'SC Studio\'s Compose finds the list type');
});

test('assemblePages, classified: records only a page section references (a split list) fold into that section', () => {
  const p = emptyProposal({ url: 'https://acme.example/', name: 'acme', org: 'aemxsc', site: 'onboard-acme', root: '/acme' });
  p.models.push(
    { name: 'how-it-works', title: 'How it works', kind: 'singleton', folder: 'how-it-works', schema: objectSchema({ heading: { kind: 'text' }, steps: { kind: 'list', fields: { step: { kind: 'reference', schemas: ['step'] } } } }), fieldSources: { heading: 'dom', steps: 'dom' } },
    { name: 'step', title: 'Step', kind: 'collection', folder: 'steps', schema: objectSchema({ title: { kind: 'text' } }), fieldSources: { title: 'dom' } },
  );
  p.decisions.push({ id: 'how-it-works', model: 'how-it-works', decision: 'singleton', reason: 'test', confidence: 0.9 }, { id: 'step', model: 'step', decision: 'model', reason: 'test', confidence: 0.9, follows: 'how-it-works' });
  const steps = ['Upload', 'Encode', 'Stream'].map((title, i) => ({ path: `/acme/steps/s${i + 1}`, model: 'step', title, data: { title } }));
  p.records.push({ path: '/acme/how-it-works/default', model: 'how-it-works', title: 'How', data: { heading: 'How it works', steps: steps.map((s) => ({ step: s.path })) } }, ...steps);
  p.bindings.push({ route: '/', selector: 'main > section.how > h2', path: '/acme/how-it-works/default', field: 'heading', aue: 'text', sample: 'How it works' },
    ...steps.map((s, i) => ({ route: '/', selector: `main > section.how > ol > li:nth-child(${i + 1})`, path: s.path, field: 'title', aue: 'text', sample: s.data.title })));
  const c = classify(p);
  assert.deepEqual(c.summary.models.map((m) => [m.name, m.verdict]), [['how-it-works', 'page'], ['step', 'page']]);
  assert.match(c.summary.models[1].reason, /Part of how-it-works's section/);
  const { proposal: out, changes } = assemblePages(c.proposal);
  assert.deepEqual(validateProposal(out), []);
  assert.deepEqual(approved(out).models.map((m) => m.name), ['page']);
  const home = out.records.find((r) => r.path === '/acme/pages/home');
  assert.deepEqual(home.data.sections[0].steps, [{ title: 'Upload' }, { title: 'Encode' }, { title: 'Stream' }]);
  assert.ok(out.bindings.some((b) => b.field === 'sections/0/steps/2/title' && b.sample === 'Stream'));
  assert.match(changes.join('\n'), /step: part of how-it-works, 3 records folded into it/);
});

test('assemblePages, classified: folding covers every record of a parent model, and chains fold all the way in', () => {
  const p = emptyProposal({ url: 'https://acme.example/', name: 'acme', org: 'aemxsc', site: 'onboard-acme', root: '/acme' });
  const ref = (name) => ({ kind: 'list', fields: { [name]: { kind: 'reference', schemas: [name] } } });
  const model = (name, fields, follows) => {
    p.models.push({ name, title: name, kind: 'collection', folder: `${name}s`, schema: objectSchema(fields), fieldSources: Object.fromEntries(Object.keys(fields).map((f) => [f, 'dom'])) });
    p.decisions.push({ id: name, model: name, decision: 'model', reason: 'test', confidence: 0.9, ...(follows ? { follows } : {}) });
  };
  model('block', { heading: { kind: 'text' }, columns: ref('column') });
  model('column', { title: { kind: 'text' }, bullets: ref('bullet') }, 'block');
  model('bullet', { text: { kind: 'text' } }, 'column');
  const record = (model, path, data, route, field, sample) => {
    p.records.push({ path, model, title: path, data });
    p.bindings.push({ route, selector: `main > .${path.replace(/\//g, '-')}`, path, field, aue: 'text', sample });
  };
  for (const [b, route] of [['b1', '/'], ['b2', '/about']]) {
    const columns = [1, 2].map((c) => `/acme/columns/${b}c${c}`);
    record('block', `/acme/blocks/${b}`, { heading: `Block ${b}`, columns: columns.map((column) => ({ column })) }, route, 'heading', `Block ${b}`);
    columns.forEach((cp) => {
      const bullets = [1, 2].map((n) => `/acme/bullets/${cp.split('/').at(-1)}x${n}`);
      record('column', cp, { title: `Column ${cp}`, bullets: bullets.map((bullet) => ({ bullet })) }, route, 'title', `Column ${cp}`);
      bullets.forEach((bp) => record('bullet', bp, { text: `Bullet ${bp}` }, route, 'text', `Bullet ${bp}`));
    });
  }
  const c = classify(p);
  assert.deepEqual(c.summary.models.map((m) => [m.name, m.verdict]), [['block', 'page'], ['column', 'page'], ['bullet', 'page']]);
  const { proposal: out } = assemblePages(c.proposal);
  assert.deepEqual(validateProposal(out), []);
  assert.deepEqual(danglingReferences(out), []);
  assert.deepEqual(approved(out).models.map((m) => m.name), ['page']);
  for (const [path, b] of [['/acme/pages/home', 'b1'], ['/acme/pages/about', 'b2']]) {
    const [section] = out.records.find((r) => r.path === path).data.sections;
    assert.deepEqual(section.columns[1], { title: `Column /acme/columns/${b}c2`, bullets: [{ text: `Bullet /acme/bullets/${b}c2x1` }, { text: `Bullet /acme/bullets/${b}c2x2` }] });
    assert.ok(out.bindings.some((x) => x.path === path && x.field === 'sections/0/columns/1/bullets/0/text'), `${path}: the bullet's binding followed it`);
  }
});

test('assemblePages, classified: a section\'s reference to content left in the app is dropped, not left dangling', () => {
  const p = emptyProposal({ url: 'https://acme.example/', name: 'acme', org: 'aemxsc', site: 'onboard-acme', root: '/acme' });
  p.models.push(
    { name: 'intro', title: 'Intro', kind: 'singleton', folder: 'intros', schema: objectSchema({ heading: { kind: 'text' }, nav: { kind: 'reference', schemas: ['main29'], required: true } }), fieldSources: { heading: 'dom', nav: 'dom' } },
    { name: 'main29', title: 'main29', kind: 'singleton', folder: 'main29s', schema: objectSchema({ link: { kind: 'text' } }), fieldSources: { link: 'dom' } },
  );
  p.decisions.push({ id: 'intro', model: 'intro', decision: 'singleton', reason: 'test', confidence: 0.9 }, { id: 'main29', model: 'main29', decision: 'skip', reason: 'Feature navigation.', confidence: 0.9 });
  p.records.push({ path: '/acme/intros/default', model: 'intro', title: 'Intro', data: { heading: 'Video, simply', nav: '/acme/main29s/item' } }, { path: '/acme/main29s/item', model: 'main29', title: 'Nav', data: { link: 'Uploads' } });
  p.bindings.push({ route: '/', selector: 'main > section.intro > h2', path: '/acme/intros/default', field: 'heading', aue: 'text', sample: 'Video, simply' },
    { route: '/', selector: 'main > section.intro > nav > a', path: '/acme/main29s/item', field: 'link', aue: 'text', sample: 'Uploads' });
  const { proposal: out, changes } = assemblePages(classify(p).proposal);
  assert.deepEqual(validateProposal(out), []);
  assert.deepEqual(danglingReferences(out), []);
  assert.deepEqual(out.records.find((r) => r.model === 'page').data.sections[0], { _type: 'intro', _key: out.records.find((r) => r.model === 'page').data.sections[0]._key, heading: 'Video, simply' });
  assert.ok(!('nav' in out.models.find((m) => m.name === 'page').schema.$defs.intro.properties), 'no record holds one: the field goes');
  assert.equal(out.models.find((m) => m.name === 'page').schema.$defs.intro.required, undefined, 'and it is no longer required');
  assert.match(changes.join('\n'), /intro\.nav: pointed at main29, left in the app: dropped \(1 record\)/);
});

test('assemblePages (mux.com crawl, when present): valid, document order, every value reachable', { skip: !existsSync(MUX) && 'no mux capture here' }, () => {
  const capture = load(MUX);
  const before = consolidate(importDom(capture, { org: 'aemxsc', site: 'onboard-mux', root: '/mux', name: 'mux' })).proposal;
  const { proposal: p, changes } = assemblePages(before, { capture });
  assert.deepEqual(validateProposal(p), []);
  assertDomOrder(p, capture);
  assertReachable(before, p);
  frontdoorConfig(p, {});
  planApply(p, { assets: 'keep' });
  // every field of a section with a root is found under its own root, by its own selector
  for (const page of p.pages) {
    for (const [key, root] of Object.entries(page.keys)) {
      const i = p.records.find((r) => r.path === page.path).data.sections.findIndex((s) => s._key === key);
      const rel = new Map();
      for (const b of p.bindings.filter((x) => x.path === page.path && x.route === page.route && x.field.startsWith(`sections/${i}/`) && (x.selector === root || x.selector.startsWith(`${root} > `)))) {
        const sub = b.field.slice(`sections/${i}/`.length);
        rel.set(sub, [...(rel.get(sub) ?? []), b.selector === root ? '' : b.selector.slice(root.length + 3)]);
      }
      assert.deepEqual(Object.keys(page.own[key].fields).sort(), [...rel.keys()].sort(), `${page.route} ${key}`);
      for (const [sub, sels] of rel) assert.ok(sels.includes(page.own[key].fields[sub]), `${page.route} ${key} ${sub}`);
    }
  }
  const pages = p.records.filter((r) => r.model === 'page');
  const embedded = pages.reduce((n, r) => n + r.data.sections.length, 0);
  const kept = approved(p).records.filter((r) => r.model !== 'page').length;
  console.log(`mux: ${pages.length} pages, ${embedded} sections embedded, ${kept} records kept as records`);
  for (const r of pages) console.log(`  ${r.data.route} → ${r.data.sections.length} sections (${r.data.sections.map((s) => s._type).join(', ')})`);
  for (const c of changes) console.log(`  · ${c}`);
});
