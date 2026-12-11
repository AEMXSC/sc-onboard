import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mergeImports } from '../core/merge.js';
import { frontdoorConfig } from '../core/frontdoor.js';
import { validateProposal, withDecision, danglingReferences } from '../core/proposal.js';
import { importContentful } from '../importers/contentful.js';
import { importContentstack } from '../importers/contentstack.js';
import { importDom } from '../importers/dom.js';
import { collect, importEndpoints, importObjects, importSanity } from '../importers/json-api.js';
import { richTextToHtml } from '../importers/rich-text.js';

const site = { org: 'acme', site: 'web', root: '/shop', name: 'shop', url: 'http://localhost:3000/' };

test('json-api: groups typed objects (Sanity, GraphQL) and look-alike arrays; kinds from values', () => {
  const json = {
    result: [
      { _type: 'product', _id: 'a', name: 'Boots', price: 119, image: 'https://cdn.sanity.io/images/x/y.jpg', launched: '2026-03-14', blurb: '<p>Dry <strong>feet</strong></p>' },
      { _type: 'product', _id: 'b', name: 'Feeder', price: 39.5, image: 'https://cdn.sanity.io/images/x/z.jpg', launched: '2026-04-02', blurb: '<p>Galvanized</p>' },
      { _type: 'sanity.imageAsset', url: 'x' },
    ],
    nav: [{ label: 'Shop', href: '/' }, { label: 'Blog', href: '/blog' }],
  };
  const groups = collect(json);
  assert.deepEqual([...groups.keys()].sort(), ['nav', 'product', 'sanity-image-asset']);
  const p = importObjects(new Map([['product', groups.get('product')]]), site, { kind: 'sanity', label: 'test' });
  assert.deepEqual(validateProposal(p), []);
  const props = p.models[0].schema.properties;
  assert.equal(props.price.type, 'number');
  assert.equal(props.image['x-semantic-type'], 'asset');
  assert.equal(props.launched.format, 'date');
  assert.equal(props.blurb['x-semantic-type'], 'rich-text');
  assert.equal(props._id, undefined, 'system keys are not content');
  assert.deepEqual(p.records.map((r) => r.path), ['/shop/products/boots', '/shop/products/feeder']);
});

test('json-api: only CMS endpoints the browser called are read; live data is not', () => {
  const capture = {
    endpoints: [
      { url: 'http://x/api/cms/entries', cms: true, sample: JSON.stringify({ items: [{ sys: { contentType: { sys: { id: 'product' } } }, fields: { name: 'Boots' } }, { sys: { contentType: { sys: { id: 'product' } } }, fields: { name: 'Feeder' } }] }) },
      { url: 'http://x/api/hours', cms: false, sample: JSON.stringify([{ day: 'Mon', open: '7am' }, { day: 'Tue', open: '7am' }]) },
      { url: 'http://x/api/cut', cms: true, sample: '{"items":[{"_type":"product","name":"Boo' },
    ],
  };
  const p = importEndpoints(capture, site);
  assert.deepEqual(p.models.map((m) => m.name), ['product']);
  assert.equal(p.records.length, 2);
  assert.match(p.sources[0].label, /\/api\/cms\/entries/);
});

test('sanity: reads a public dataset without a token, and says so when it is private', async () => {
  let asked;
  const ok = async (url, init) => { asked = { url, init }; return Response.json({ result: [{ _type: 'blogPost', title: 'Hi', body: 'x' }, { _type: 'blogPost', title: 'Yo', body: 'y' }] }); };
  const p = await importSanity({ projectId: 'abc123', fetchFn: ok }, site);
  assert.match(asked.url, /^https:\/\/abc123\.apicdn\.sanity\.io\/v2024-01-01\/data\/query\/production\?query=/);
  assert.equal(asked.init.headers, undefined, 'no token sent when none is given');
  assert.equal(p.models[0].name, 'blog-post');
  await assert.rejects(importSanity({ projectId: 'abc123', fetchFn: async () => new Response('', { status: 401 }) }, site), /private/);
  await assert.rejects(importSanity({ projectId: 'Bad Id' }, site), /project id/);
});

test('contentful: types map to kinds; an owned child type is inlined; references become record paths', () => {
  const link = (id) => ({ sys: { type: 'Link', linkType: 'Entry', id } });
  const space = {
    label: 'test space',
    types: [
      { sys: { id: 'faqItem' }, name: 'FAQ item', displayField: 'q', fields: [{ id: 'q', name: 'Q', type: 'Symbol' }, { id: 'a', name: 'A', type: 'Text' }] },
      { sys: { id: 'faq' }, name: 'FAQ', displayField: 'title', fields: [{ id: 'title', name: 'Title', type: 'Symbol' }, { id: 'items', name: 'Items', type: 'Array', items: { type: 'Link', linkType: 'Entry', validations: [{ linkContentType: ['faqItem'] }] } }] },
      { sys: { id: 'author' }, name: 'Author', displayField: 'name', fields: [{ id: 'name', name: 'Name', type: 'Symbol' }, { id: 'photo', name: 'Photo', type: 'Link', linkType: 'Asset' }] },
      { sys: { id: 'blogPost' }, name: 'Blog post', displayField: 'title', fields: [
        { id: 'title', name: 'Title', type: 'Symbol', required: true }, { id: 'slug', name: 'Slug', type: 'Symbol' },
        { id: 'kind', name: 'Kind', type: 'Symbol', validations: [{ in: ['news', 'guide'] }] }, { id: 'body', name: 'Body', type: 'RichText' },
        { id: 'author', name: 'Author', type: 'Link', linkType: 'Entry', validations: [{ linkContentType: ['author'] }] }, { id: 'geo', name: 'Geo', type: 'Location' },
      ] },
    ],
    entries: [
      { sys: { id: 'i1', contentType: { sys: { id: 'faqItem' } } }, fields: { q: 'Why?', a: 'Because.' } },
      { sys: { id: 'f1', contentType: { sys: { id: 'faq' } } }, fields: { title: 'FAQ', items: [link('i1')] } },
      { sys: { id: 'au', contentType: { sys: { id: 'author' } } }, fields: { name: 'Maya', photo: { sys: { id: 'img' } } } },
      { sys: { id: 'au2', contentType: { sys: { id: 'author' } } }, fields: { name: 'Dale' } },
      { sys: { id: 'p1', contentType: { sys: { id: 'blogPost' } } }, fields: { title: 'Hello', slug: 'hello-world', kind: 'news', body: { nodeType: 'document', content: [{ nodeType: 'paragraph', content: [{ nodeType: 'text', value: 'Hi ', marks: [] }, { nodeType: 'text', value: 'there', marks: [{ type: 'bold' }] }] }] }, author: link('au') } },
      { sys: { id: 'p2', contentType: { sys: { id: 'blogPost' } } }, fields: { title: 'Two', kind: 'guide', author: link('au2') } },
    ],
    assets: new Map([['img', { fields: { file: { url: '//images.ctfassets.net/x/maya.jpg' } } }]]),
  };
  space.linked = new Map(space.entries.map((e) => [e.sys.id, e]));
  const p = importContentful(space, site);
  assert.deepEqual(validateProposal(p), []);
  assert.deepEqual(p.models.map((m) => m.name), ['faq', 'author', 'blog-post']);
  assert.deepEqual(p.records.find((r) => r.model === 'faq').data.items, [{ q: 'Why?', a: 'Because.' }]);
  const post = p.records.find((r) => r.title === 'Hello');
  assert.equal(post.path, '/shop/blog-posts/hello-world');
  assert.equal(post.data.author, '/shop/authors/maya');
  assert.equal(post.data.body, '<p>Hi <strong>there</strong></p>');
  assert.equal(p.records.find((r) => r.title === 'Maya').data.photo, 'https://images.ctfassets.net/x/maya.jpg');
  assert.deepEqual(p.models.find((m) => m.name === 'blog-post').schema.properties.kind.enum, ['news', 'guide']);
  assert.match(p.decisions.find((d) => d.id === 'blog-post').reason, /Not imported, review: geo \(Location\)/);
  assert.match(p.decisions.find((d) => d.id === 'faq-item').reason, /inlined/);
});

test('contentstack: field types, links, references, groups and select fields', () => {
  const stack = {
    label: 'test stack',
    types: [
      { uid: 'author', title: 'Author', schema: [{ uid: 'title', data_type: 'text', display_name: 'Name' }, { uid: 'photo', data_type: 'file', display_name: 'Photo' }] },
      { uid: 'blog_post', title: 'Blog post', schema: [
        { uid: 'title', data_type: 'text', display_name: 'Title' }, { uid: 'url', data_type: 'text' },
        { uid: 'summary', data_type: 'text', field_metadata: { multiline: true } },
        { uid: 'body', data_type: 'text', field_metadata: { allow_rich_text: true } },
        { uid: 'category', data_type: 'text', enum: { choices: [{ value: 'news' }, { value: 'guide' }] } },
        { uid: 'cta', data_type: 'link', display_name: 'CTA' },
        { uid: 'author', data_type: 'reference', reference_to: ['author'] },
        { uid: 'date', data_type: 'isodate' },
        { uid: 'steps', data_type: 'group', multiple: true, schema: [{ uid: 'step', data_type: 'text' }] },
      ] },
    ],
    entries: {
      author: [{ uid: 'a1', title: 'Maya', photo: { url: 'https://images.contentstack.io/maya.jpg' } }, { uid: 'a2', title: 'Dale' }],
      blog_post: [
        { uid: 'b1', title: 'Hello', url: '/blog/hello', summary: 'Long', body: '<p>Hi</p>', category: 'news', cta: { title: 'Read', href: 'https://x.test/r' }, author: [{ uid: 'a1' }], date: '2026-03-14T00:00:00.000Z', steps: [{ step: 'One' }] },
        { uid: 'b2', title: 'Two', url: '/blog/two', category: 'guide', author: [{ uid: 'a2' }] },
      ],
    },
  };
  const p = importContentstack(stack, site);
  assert.deepEqual(validateProposal(p), []);
  const props = p.models.find((m) => m.name === 'blog-post').schema.properties;
  assert.equal(props.summary['x-semantic-type'], 'long-text');
  assert.equal(props.body['x-semantic-type'], 'rich-text');
  assert.deepEqual(props.category.enum, ['news', 'guide']);
  assert.equal(props.url, undefined, 'the url field becomes the record name');
  const hello = p.records.find((r) => r.title === 'Hello');
  assert.equal(hello.path, '/shop/blog-posts/hello');
  assert.equal(hello.data.cta, 'https://x.test/r');
  assert.equal(hello.data.ctaLabel, 'Read');
  assert.equal(hello.data.author, '/shop/authors/maya');
  assert.equal(hello.data.date, '2026-03-14');
  assert.deepEqual(hello.data.steps, [{ step: 'One' }]);
  assert.equal(p.records.find((r) => r.title === 'Maya').data.photo, 'https://images.contentstack.io/maya.jpg');
});

test('merge: the CMS holds a split list\'s items: the crawl parent\'s references point at the CMS records', () => {
  const items = Array.from({ length: 20 }, (_, i) => ({ name: `Company ${i + 1}`, quote: `Quote number ${i + 1} from a happy customer` }));
  const api = importObjects(new Map([['customer', items]]), site, { kind: 'json-api', label: 'api' });
  const p = mergeImports(api, importDom(logoWall(20), site));
  assert.deepEqual(validateProposal(p), []);
  const host = p.records.find((r) => r.data.logos);
  const customers = new Set(p.records.filter((r) => r.model === 'customer').map((r) => r.path));
  assert.equal(host.data.logos.length, 20);
  assert.ok(host.data.logos.every((x) => customers.has(x.logo)), JSON.stringify(host.data.logos[0]));
});

test('merge: a crawl model renamed for a CMS model\'s name keeps the references to it, and what follows it', () => {
  const dom = importDom(logoWall(20), site);
  const parent = dom.decisions.find((d) => d.follows).follows;
  const api = importObjects(new Map([[parent, [{ name: 'Other', note: 'Unrelated' }]], ['logo2', [{ name: 'Else', note: 'Elsewhere' }]]]), site, { kind: 'json-api', label: 'api' });
  const p = mergeImports(api, dom);
  assert.deepEqual(validateProposal(p), []);
  assert.equal(p.decisions.find((d) => d.model === 'logo2-2').follows, `${parent}-2`);
  const host = p.models.find((m) => m.name === `${parent}-2`);
  assert.deepEqual(refSchemas(host), [['logo2-2']], 'the parent names the renamed item model, not the CMS\'s unrelated logo2');
});

// every x-reference's schemas in a model's schema
const refSchemas = (model) => { const out = []; JSON.stringify(model.schema, (k, v) => { if (k === 'x-reference') out.push(v.schemas); return v; }); return out; };

test('merge: the parent\'s schema names the CMS model that replaced its items', () => {
  const items = Array.from({ length: 20 }, (_, i) => ({ name: `Company ${i + 1}`, quote: `Quote number ${i + 1} from a happy customer` }));
  const p = mergeImports(importObjects(new Map([['customer', items]]), site, { kind: 'json-api', label: 'api' }), importDom(logoWall(20), site));
  const host = p.models.find((m) => p.records.some((r) => r.model === m.name && r.data.logos));
  assert.deepEqual(refSchemas(host), [['customer']]);
});

test('merge: the CMS holds only some of a split list\'s items: the rest stay the crawl\'s, none twice, none dangling', () => {
  const items = Array.from({ length: 10 }, (_, i) => ({ name: `Company ${i + 1}`, quote: `Quote number ${i + 1} from a happy customer` }));
  const dom = importDom(logoWall(20), site);
  const p = mergeImports(importObjects(new Map([['customer', items]]), site, { kind: 'json-api', label: 'api' }), dom);
  assert.deepEqual(validateProposal(p), []);
  assert.deepEqual(danglingReferences(p), []);
  const host = p.records.find((r) => r.data.logos);
  const refs = host.data.logos.map((x) => x.logo);
  assert.equal(refs.length, 20);
  assert.equal(new Set(refs).size, 20, 'no record is referenced twice');
  const modelOf = new Map(p.records.map((r) => [r.path, r.model]));
  assert.equal(refs.filter((x) => modelOf.get(x) === 'customer').length, 10);
  const crawl = refs.filter((x) => modelOf.get(x) !== 'customer');
  assert.equal(crawl.length, 10);
  assert.deepEqual(new Set(refSchemas(p.models.find((m) => m.name === modelOf.get(host.path)))[0]), new Set(['customer', modelOf.get(crawl[0])]));
  assert.ok(p.records.filter((r) => crawl.includes(r.path)).every((r) => /Company (1[1-9]|20)\b/.test(JSON.stringify(r.data))), 'the crawl keeps the items the CMS lacks');
});

test('merge: what the page shows but the API lacks is added as a field from the page', () => {
  const api = importObjects(new Map([['product', [{ name: 'Boots', price: 119 }, { name: 'Feeder', price: 39.5 }]]]), site, { kind: 'json-api', label: 'api' });
  const dom = structuredClone(api);
  dom.sources = [{ kind: 'dom', label: 'crawl' }];
  dom.models[0].name = 'card';
  dom.models[0].schema.properties.badge = { type: 'string', enum: ['sale'] };
  dom.records = dom.records.map((r, i) => ({ ...r, model: 'card', path: `/shop/cards/c${i}`, data: { ...r.data, ...(i === 0 ? { badge: 'sale' } : {}) } }));
  dom.bindings = [{ route: '/', selector: 'li > span', path: '/shop/cards/c0', field: 'badge', aue: null, sample: 'Sale' }, { route: '/', selector: 'li > h3', path: '/shop/cards/c0', field: 'name', aue: 'text', sample: 'Boots' }];
  dom.decisions = [{ id: 'card', decision: 'model', model: 'card', reason: 'x', confidence: 0.8, routes: ['/'] }];
  const p = mergeImports(api, dom);
  assert.deepEqual(validateProposal(p), []);
  assert.equal(p.models.length, 1);
  assert.equal(p.models[0].fieldSources.badge, 'dom');
  assert.equal(p.records.find((r) => r.data.name === 'Boots').data.badge, 'sale');
  assert.deepEqual(p.bindings.map((b) => `${b.path} ${b.field}`).sort(), ['/shop/products/boots badge', '/shop/products/boots name']);
});

test('rich text: marks, links, lists', () => {
  const doc = { nodeType: 'document', content: [
    { nodeType: 'heading-2', content: [{ nodeType: 'text', value: 'A & B', marks: [] }] },
    { nodeType: 'unordered-list', content: [{ nodeType: 'list-item', content: [{ nodeType: 'paragraph', content: [{ nodeType: 'hyperlink', data: { uri: 'https://x.test/"' }, content: [{ nodeType: 'text', value: 'go', marks: [{ type: 'italic' }] }] }] }] }] },
  ] };
  assert.equal(richTextToHtml(doc), '<h2>A &amp; B</h2><ul><li><p><a href="https://x.test/&quot;"><em>go</em></a></p></li></ul>');
});

/** A page with a wall of `n` customer logos, each a name and a quote (a section.logos of li.logo items). */
function logoWall(n) {
  const el = (i, tag, cls, text) => ({
    selector: `main > section.logos > ul > li:nth-of-type(${i + 1}) > ${tag}`, tag, cls, landmark: 'main', kind: 'text', text,
    section: { selector: 'main > section.logos', signature: 'section.logos' },
    item: { container: 'main > section.logos > ul', signature: 'li.logo', index: i, rel: `${tag}.${cls}` },
    rel: `ul > li > ${tag}`, box: { x: 0, y: i * 40, w: 300, h: 40 },
  });
  const elements = [{ selector: 'main > section.logos > h2', tag: 'h2', cls: 'logos-title', landmark: 'main', kind: 'text', text: 'Trusted by', section: { selector: 'main > section.logos', signature: 'section.logos' }, item: null, rel: 'h2', box: { x: 0, y: 0, w: 300, h: 40 } }];
  for (let i = 0; i < n; i += 1) elements.push(el(i, 'h3', 'logo-name', `Company ${i + 1}`), el(i, 'p', 'logo-quote', `Quote number ${i + 1} from a happy customer`));
  return { url: 'http://x.test/', endpoints: [], routes: [{ route: '/', title: 'Home', screenshot: 'screenshots/1.jpg', elements, rawText: elements.map((e) => e.text).join(' ') }] };
}

test('dom: a list of 20 two-field items becomes 20 records of a new model, referenced from the list; bindings follow', () => {
  const p = importDom(logoWall(20), site);
  assert.deepEqual(validateProposal(p), []);
  const logos = p.records.filter((r) => r.model === 'logo2');
  assert.equal(logos.length, 20);
  assert.deepEqual(logos[0].data, { logoName: 'Company 1', text: 'Quote number 1 from a happy customer' });
  const host = p.records.find((r) => r.data.logos);
  assert.equal(host.data.logos.length, 20);
  assert.deepEqual(host.data.logos[0], { logo: logos[0].path });
  assert.deepEqual(p.models.find((m) => m.name === host.model).schema.properties.logos.items.properties.logo['x-reference'].schemas, ['logo2']);
  const moved = p.bindings.filter((b) => b.path === logos[0].path).map((b) => b.field).sort();
  assert.deepEqual(moved, ['logoName', 'text']);
  assert.ok(!p.bindings.some((b) => b.path === host.path && b.field.startsWith('logos/')), 'no binding left in the list');
  assert.equal(p.decisions.find((d) => d.model === 'logo2').decision, 'model');
  const fd = frontdoorConfig(p);
  assert.equal(fd.routes['/'].find((b) => b.path === logos[0].path && b.field === 'logoName').label, 'logoName');
});

test('dom: a split list\'s items follow their parent\'s decision: kept, both are written; skipped, neither is', async () => {
  const { planApply } = await import('../core/apply.js');
  const { renameModel } = await import('../core/refine.js');
  const p = importDom(logoWall(20), site);
  const host = p.records.find((r) => r.data.logos);
  const parent = p.decisions.find((d) => d.model === host.model);
  assert.equal(p.decisions.find((d) => d.model === 'logo2').follows, host.model);
  const ours = new Set(p.records.filter((r) => r.model === host.model || r.model === 'logo2').map((r) => `record ${r.path}`));
  const written = (q) => planApply(q, { publish: false }).filter((o) => ours.has(o.label)).length;
  const skipped = withDecision(p, parent.id, 'skip');
  assert.equal(written(skipped), 0);
  assert.equal(written(withDecision(skipped, parent.id, 'singleton')), 21);
  assert.equal(renameModel(p, host.model, 'wall').decisions.find((d) => d.model === 'logo2').follows, 'wall');
});

test('dom: a duration in a <time> is text, not a date; a class starting with a digit names no field', () => {
  const section = { selector: 'main > section.clip', signature: 'section.clip' };
  const el = (tag, cls, text, extra = {}) => ({
    selector: `main > section.clip > ${tag}.${cls}`, tag, cls, landmark: 'main', kind: 'text', text, section, item: null, rel: `${tag}.${cls}`, box: { x: 0, y: 0, w: 300, h: 40 }, ...extra,
  });
  const elements = [el('h2', 'clip-title', 'Embedding a video'), el('time', 'length', '2s', { datetime: 'PT2S' }),
    el('time', 'published', 'Dec 1', { datetime: '2026-12-01T10:00:00Z' }), el('p', '5px-27', 'Iframe embed')];
  const p = importDom({ url: 'http://x.test/', endpoints: [], routes: [{ route: '/', title: 'Home', screenshot: 'screenshots/1.jpg', elements, rawText: elements.map((e) => e.text).join(' ') }] }, site);
  const { properties } = p.models.find((m) => m.name === 'clip').schema;
  assert.equal(properties.published.format, 'date');
  assert.equal(properties.length.format, undefined);
  assert.equal(p.records.find((r) => r.model === 'clip').data.published, '2026-12-01');
  assert.ok(Object.keys(properties).every((k) => /^[A-Za-z]/.test(k)), Object.keys(properties).join());
});

test('dom: a field whose text changed between two reads of the page is left out, as a skip decision', () => {
  const section = { selector: 'main > section.demo', signature: 'section.demo' };
  const el = (tag, cls, text, extra = {}) => ({
    selector: `main > section.demo > ${tag}.${cls}`, tag, cls, landmark: 'main', kind: 'text', text, section, item: null, rel: `${tag}.${cls}`, box: { x: 0, y: 0, w: 300, h: 40 }, ...extra,
  });
  const elements = [el('h2', 'demo-title', 'Try the moderation API'), el('p', 'demo-intro', 'Upload a picture and see what it finds'), el('p', 'demo-result', 'nsfw: 0.182', { changing: true })];
  const ticker = { ...el('p', 'ticker-price', 'MUX 12.04', { changing: true }), selector: 'main > section.ticker > p', section: { selector: 'main > section.ticker', signature: 'section.ticker' } };
  const p = importDom({ url: 'http://x.test/', endpoints: [], routes: [{ route: '/', title: 'Home', screenshot: 'screenshots/1.jpg', elements: [...elements, ticker], rawText: elements.map((e) => e.text).join(' ') }] }, site);
  assert.deepEqual(validateProposal(p), []);
  const demo = p.records.find((r) => r.model === 'demo');
  assert.deepEqual(Object.values(demo.data).sort(), ['Try the moderation API', 'Upload a picture and see what it finds']);
  assert.equal(Object.keys(p.models.find((m) => m.name === 'demo').schema.properties).length, 2);
  assert.ok(!p.bindings.some((b) => b.selector === elements[2].selector), 'not bound');
  const d = p.decisions.find((x) => x.reason === 'Changes between two reads of the page: live or personalized content' && !x.model);
  assert.equal(d?.decision, 'skip');
  assert.equal(d.selector, elements[2].selector);
  assert.deepEqual(d.routes, ['/']);
  assert.notEqual(p.decisions.find((x) => x.model === 'demo').decision, 'skip', 'the rest of the section is still a model');
  assert.equal(p.decisions.find((x) => x.model === 'ticker').decision, 'skip', 'a model with nothing left is skipped');
});

test('dom: a record shown on two routes keeps every field bound on both when a field in the middle is changing', () => {
  const page = (route) => {
    const section = { selector: 'main > section.promo', signature: 'section.promo' };
    const el = (tag, cls, text, extra = {}) => ({
      selector: `main > section.promo > ${tag}.${cls}`, tag, cls, landmark: 'main', kind: 'text', text, section, item: null, rel: `${tag}.${cls}`, box: { x: 0, y: 0, w: 300, h: 40 }, ...extra,
    });
    const elements = [el('h2', 'promo-title', 'Free delivery this week'), el('p', 'promo-count', 'Ends in 3 hours', { changing: true }), el('p', 'promo-note', 'On orders over $75')];
    return { route, title: route, screenshot: 'screenshots/1.jpg', elements, rawText: elements.map((e) => e.text).join(' ') };
  };
  const p = importDom({ url: 'http://x.test/', endpoints: [], routes: [page('/'), page('/about')] }, site);
  assert.deepEqual(validateProposal(p), []);
  const bound = (route) => p.bindings.filter((b) => b.route === route).map((b) => b.selector).sort();
  const want = ['main > section.promo > h2.promo-title', 'main > section.promo > p.promo-note'];
  assert.deepEqual(bound('/'), want);
  assert.deepEqual(bound('/about'), want, 'the copy on /about keeps the field after the changing one');
});

test('dom: a split-out model gets its own folder, so renaming it leaves the parent record where it is', async () => {
  const { applyPatch } = await import('../core/refine.js');
  const p = importDom(logoWall(20), site);
  const host = p.records.find((r) => r.data.logos);
  const item = p.models.find((m) => m.name !== host.model);
  assert.notEqual(item.folder, p.models.find((m) => m.name === host.model).folder);
  const r = applyPatch(p, { models: [{ name: item.name, rename: 'customer-logo' }] });
  assert.deepEqual(r.applied, [`model ${item.name} → customer-logo`]);
  assert.ok(r.proposal.records.some((x) => x.path === host.path && x.model === host.model), 'the parent record stays in its folder');
  assert.equal(r.proposal.records.filter((x) => x.path.startsWith('/shop/customer-logos/')).length, 20);
  // a rename into another model's folder is refused: "logo" would live in "logos", the parent's folder
  const back = applyPatch(r.proposal, { models: [{ name: 'customer-logo', rename: 'logo' }] });
  assert.match(back.ignored.join('\n'), /customer-logo: can't rename to "logo"/);
});

test('stardust: reads confirmed components and their instances; candidates nobody confirmed are left out', async () => {
  const { readStardust, propertyFor } = await import('../importers/stardust.js');
  const s = await readStardust(new URL('./fixtures/stardust/', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
  assert.deepEqual([...s.components.keys()].sort(), ['gone', 'shop-item']);
  assert.deepEqual(s.annotations.map((a) => `${a.route} ${a.selector} ${a.component}`).sort(), ['/ div.nothing-here gone', '/ li.product-card shop-item']);
  assert.equal(propertyFor(s.components, 'shop-item', 'flag').kind, 'enum');
  assert.equal(propertyFor(s.components, 'shop-item', 'nope'), null);
  await assert.rejects(readStardust('C:/no/such/folder'), /couldn't read migration\.json/);
});

test('dom: the same component on two pages, styled apart, has the same structure, and consolidation makes it one model', async () => {
  const { consolidate } = await import('../core/consolidate.js');
  const page = (route, color, n) => {
    const section = { selector: `main > div:nth-of-type(${n})`, signature: `div.bg-${color}.border-${color}-dark.grid` };
    const el = (tag, rel, text, extra = {}) => ({ selector: `${section.selector} > ${rel}`, tag, cls: '', landmark: 'main', section, item: null, rel, box: { x: 0, y: 0, w: 10, h: 10 }, kind: 'text', text, ...extra });
    const elements = [el('h1', `div.text-${color} > h1.title`, `Build video on ${route}`), el('p', 'div > p.lead', `Everything you need for ${route.slice(1)} video, in one API.`),
      el('a', 'div > a.btn', 'Get started', { href: `http://localhost:3000${route}/start` })];
    return { route, title: route, screenshot: 's.jpg', elements, rawText: elements.map((e) => e.text).join(' ') };
  };
  const capture = { url: 'http://localhost:3000/', endpoints: [], routes: [page('/live', 'pink', 2), page('/on-demand', 'green', 3)] };
  const p = importDom(capture, site);
  const [a, b] = p.models;
  assert.equal(p.models.length, 2);
  assert.deepEqual(a.structure, b.structure);
  assert.ok(a.structure.length >= 3);
  const out = consolidate(p).proposal;
  assert.equal(out.models.length, 1);
  assert.equal(out.records.length, 2);
  assert.deepEqual(validateProposal(out), []);
});