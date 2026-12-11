import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { consolidate } from '../core/consolidate.js';
import { onboard } from '../core/onboard.js';
import { frontdoorConfig } from '../core/frontdoor.js';
import { planApply } from '../core/apply.js';
import { approved, danglingReferences, emptyProposal, slugify, validateProposal } from '../core/proposal.js';
import { aueType, objectSchema } from '../core/schema-map.js';
import { plural } from '../importers/infer.js';

const base = () => emptyProposal({ url: 'http://x.test/', name: 'x', org: 'aemxsc', site: 'onboard-x', root: '/x' });

/**
 * Adds a crawl-shaped model: fields { name: kind | { kind, fields|schemas } }, records [{ route, data, slug? }],
 * a binding per shown value (list items as list/N/field), and its decision. `structure`: the component's, as importers/dom.js gives it.
 */
function add(p, name, fields, recs, { decision, follows, structure } = {}) {
  const specs = Object.fromEntries(Object.entries(fields).map(([f, k]) => [f, typeof k === 'string' ? { kind: k } : k]));
  const kind = recs.length > 1 ? 'collection' : 'singleton';
  p.models.push({ name, title: name, kind, folder: plural(name), schema: objectSchema(specs), fieldSources: Object.fromEntries(Object.keys(specs).map((f) => [f, 'dom'])), ...(structure ? { structure } : {}) });
  const paths = recs.map((r, i) => {
    const path = `/x/${plural(name)}/${r.slug ?? slugify(String(Object.values(r.data).find((v) => typeof v === 'string') ?? `item-${i}`))}`;
    p.records.push({ path, model: name, title: path, data: r.data });
    for (const route of [r.route].flat()) {
      for (const [f, v] of Object.entries(r.data)) {
        if (Array.isArray(v)) {
          v.forEach((item, j) => Object.entries(item).forEach(([sf, sv]) => {
            const sk = specs[f].fields[sf].kind;
            if (sk !== 'reference') p.bindings.push({ route, selector: `#${name}-${i} .${f}-${j}-${sf}`, path, field: `${f}/${j}/${sf}`, aue: aueType(sk), sample: String(sv) });
          }));
        } else if (specs[f].kind !== 'reference') p.bindings.push({ route, selector: `#${name}-${i} .${f}`, path, field: f, aue: aueType(specs[f].kind), sample: String(v) });
      }
    }
    return path;
  });
  p.decisions.push({ id: name, model: name, decision: decision ?? (kind === 'singleton' ? 'singleton' : 'model'), reason: 'test', confidence: 0.8, routes: [...new Set(recs.flatMap((r) => [r.route].flat()))], ...(follows ? { follows } : {}) });
  return paths;
}

/** Every binding points at a record and a field it has; the proposal is valid and builds. */
function assertSound(p) {
  assert.deepEqual(validateProposal(p), []);
  assert.deepEqual(danglingReferences(p), []);
  assert.ok(frontdoorConfig(p).routes);
  assert.ok(planApply(p, { assets: 'keep' }).length);
}

const heroFields = { headline: 'text', description: 'long-text', ctaLabel: 'text', ctaUrl: 'url' };
const hero = (n) => ({ headline: `Headline ${n}`, description: `What page ${n} is about, in a sentence.`, ctaLabel: `Go ${n}`, ctaUrl: `https://x.test/go/${n}` });
const HERO = { structure: ['@section', 'div>a:text', 'div>h1:text', 'div>p:text'] };

test('consolidate: five heroes, one component on five pages (named or not), become one model with five records; bindings move with them', () => {
  const p = base();
  add(p, 'hero', heroFields, [{ route: '/', data: hero(1) }], HERO);
  add(p, 'docs-hero', heroFields, [{ route: '/docs', data: hero(2) }], HERO);
  add(p, 'main7', heroFields, [{ route: '/pricing', data: hero(3) }], HERO);
  add(p, 'pricing-top', heroFields, [{ route: '/about', data: hero(4) }], HERO);
  // the same parts under other names: unified into the first one's fields
  add(p, 'section3', { title: 'text', text: 'long-text', buttonLabel: 'text', buttonUrl: 'url' },
    [{ route: '/blog', data: { title: 'Headline 5', text: 'What page 5 is about, in a sentence.', buttonLabel: 'Go 5', buttonUrl: 'https://x.test/go/5' } }], HERO);
  add(p, 'logo-strip', { image: 'image', imageAlt: 'text' }, [{ route: '/', data: { image: 'https://x.test/a.png', imageAlt: 'Acme' } }]);
  const before = p.bindings.length;

  const { proposal: out, changes } = consolidate(p);
  assertSound(out);
  const heroes = out.records.filter((r) => r.model === 'hero');
  assert.equal(heroes.length, 5);
  assert.deepEqual(out.models.map((m) => m.name).sort(), ['hero', 'logo-strip']);
  assert.equal(out.models.find((m) => m.name === 'hero').kind, 'collection');
  assert.equal(out.decisions.find((d) => d.model === 'hero').decision, 'model');
  assert.ok(!('variant' in out.models.find((m) => m.name === 'hero').schema.properties), 'same fields: no variant');
  const five = heroes.find((r) => r.data.headline === 'Headline 5');
  assert.deepEqual(five.data, hero(5));
  assert.ok(heroes.every((r) => r.path.startsWith('/x/heroes/')));
  assert.equal(out.bindings.length, before);
  assert.ok(out.bindings.some((b) => b.route === '/blog' && b.path === five.path && b.field === 'ctaUrl'));
  assert.ok(changes.some((c) => /5 .*hero/i.test(c)), changes.join('\n'));
});

test('consolidate: sections of the same shape but another structure stay apart, and so do raw names that only share a number', () => {
  const p = base();
  add(p, 'main7', heroFields, [{ route: '/', data: hero(1) }], HERO);
  add(p, 'main9', heroFields, [{ route: '/docs', data: hero(2) }], { structure: ['@div', 'div>div>h3:text', 'div>div>p:text', 'div>button:text'] });
  add(p, '5px', { link: 'text', url: 'url' }, [{ route: '/', data: { link: 'Get started', url: 'https://x.test/start' } }]);
  add(p, '5px2', { link: 'text', url: 'url' }, [{ route: '/pricing', data: { link: 'Start for free', url: 'https://x.test/free' } }]);
  const { proposal: out, changes } = consolidate(p);
  assertSound(out);
  assert.deepEqual(out.models.map((m) => m.name), ['main7', 'main9', '5px', '5px2']);
  assert.deepEqual(changes, []);
});

test('consolidate: site chrome is set aside before anything merges, the whole model or just its chrome records', () => {
  const p = base();
  const routes = ['/', '/docs', '/pricing', '/blog'];
  // a header that isn't a <header>: the same component as the heroes, which it must not join
  add(p, 'set-border-ctx-gray', { link: 'text', label: 'text' }, [{ route: '/', data: { link: 'Skip to content', label: 'X Logo' } }], HERO);
  add(p, 'brand', { label: 'text' }, [{ route: '/docs', data: { label: 'X Docs Logo' } }]);
  add(p, '5px', { link: 'text', url: 'url' }, routes.map((route, i) => ({ route, slug: `b${i}`, data: { link: 'Talk to us', url: 'https://x.test/sales' } })));
  add(p, 'main12', { link: 'text', url: 'url' }, [{ route: '/docs', data: { link: 'Log in', url: 'https://x.test/login' } }, { route: '/docs', data: { link: 'Sign Up', url: 'https://x.test/signup' } }]);
  add(p, 'main3', { link: 'text' }, [{ route: '/', data: { link: 'Terms' } }, { route: '/', data: { link: 'Privacy' } }]);
  add(p, 'main5', { text: 'long-text' }, [{ route: '/', data: { text: 'What page one is about, at length, for readers.' } }, { route: '/', data: { text: '© X, Inc. 2026' } }]);
  add(p, 'hero', heroFields, [{ route: '/', data: hero(1) }], HERO);
  add(p, 'docs-hero', heroFields, [{ route: '/docs', data: hero(2) }], HERO);
  add(p, 'cta', { link: 'text', url: 'url' }, [{ route: '/pricing', data: { link: 'Sign up free', url: 'https://x.test/signup' } }]);

  const { proposal: out, changes } = consolidate(p);
  assertSound(out);
  const kept = approved(out);
  assert.deepEqual(kept.models.map((m) => m.name).sort(), ['cta', 'hero', 'main5']);
  assert.equal(kept.records.filter((r) => r.model === 'hero').length, 2);
  assert.deepEqual(kept.records.find((r) => r.model === 'main5').data, { text: 'What page one is about, at length, for readers.' });
  const aside = out.decisions.find((d) => d.model === 'main5-chrome');
  assert.equal(aside.decision, 'skip');
  assert.match(aside.reason, /Site header or footer.*©/);
  assert.equal(out.records.find((r) => r.model === 'main5-chrome').data.text, '© X, Inc. 2026');
  for (const name of ['set-border-ctx-gray', 'brand', '5px', 'main12', 'main3']) assert.equal(out.decisions.find((d) => d.model === name).decision, 'skip', name);
  assert.ok(changes.some((c) => /5px set aside: site chrome \(on nearly every page\)/.test(c)), changes.join('\n'));
});

test('consolidate: the coherence guard keeps short labels and paragraphs apart, even in one component', () => {
  const p = base();
  const tabs = { structure: ['@div', 'div>div>span:text', 'div>div>p:text', 'div>a:text'] };
  add(p, 'main20', { label: 'text', text: 'text', link: 'text' }, [{ route: '/live', data: { label: 'Configure', text: 'Broadcast', link: 'More' } }], tabs);
  add(p, 'main21', { label: 'text', text: 'long-text', link: 'text' }, [{ route: '/docs', data: { label: 'Streaming at scale', text: 'Mux supports live streaming over RTMP, which most broadcast software and hardware support, as well as open-source mobile apps.', link: 'Read the complete guide to live streaming from any app or device today' } }], tabs);
  const { proposal: out } = consolidate(p);
  assert.deepEqual(out.models.map((m) => m.name), ['main20', 'main21']);
});

test('consolidate: section families merge by name even when their parts differ, with a variant field', () => {
  const p = base();
  add(p, 'hero', heroFields, [{ route: '/', data: hero(1) }]);
  add(p, 'robots-hero', { image: 'image', imageAlt: 'text' }, [{ route: '/robots', data: { image: 'https://x.test/r.png', imageAlt: 'Robots' } }]);
  const { proposal: out } = consolidate(p);
  assertSound(out);
  const m = out.models.find((x) => x.name === 'hero');
  assert.deepEqual(m.schema.properties.variant.enum.sort(), ['hero', 'robots-hero']);
  assert.equal(out.records.filter((r) => r.model === 'hero').length, 2);
  assert.equal(out.records.find((r) => r.data.image).data.variant, 'robots-hero');
});

test('consolidate: customer-logo, -2 and -3 become one collection; identical records collapse and references follow', () => {
  const p = base();
  const logo = (n, alt = 'altText') => ({ image: `https://x.test/logo-${n}.svg`, [alt]: `Company ${n}` });
  add(p, 'customer-logo', { image: 'image', altText: 'text' }, [1, 2, 3, 4, 5].map((n) => ({ route: '/', data: logo(n) })));
  add(p, 'customer-logo-2', { image: 'image', imageAlt: 'text' }, [4, 5, 6, 7].map((n) => ({ route: '/robots', data: logo(n, 'imageAlt') })));
  const three = add(p, 'customer-logo-3', { image: 'image', logoAlt: 'text' }, [4, 5, 6, 7].map((n) => ({ route: '/video', data: logo(n, 'logoAlt') })));
  add(p, 'trust-bar', { heading: 'text', logos: { kind: 'list', fields: { logo: { kind: 'reference', schemas: ['customer-logo-3'] } } } },
    [{ route: '/video', data: { heading: 'Trusted by', logos: three.map((logo) => ({ logo })) } }]);

  const { proposal: out, changes } = consolidate(p);
  assertSound(out);
  const logos = out.records.filter((r) => r.model === 'customer-logo');
  assert.equal(logos.length, 7);
  assert.deepEqual(out.models.filter((m) => m.name.startsWith('customer-logo')).map((m) => m.name), ['customer-logo']);
  const paths = new Set(logos.map((r) => r.path));
  const bar = out.records.find((r) => r.model === 'trust-bar');
  assert.ok(bar.data.logos.every((x) => paths.has(x.logo)), 'references point at the survivors');
  assert.deepEqual(out.models.find((m) => m.name === 'trust-bar').schema.properties.logos.items.properties.logo['x-reference'].schemas, ['customer-logo']);
  const six = logos.find((r) => Object.values(r.data).includes('Company 6'));
  assert.deepEqual(new Set(out.bindings.filter((b) => b.path === six.path).map((b) => b.route)), new Set(['/robots', '/video']));
  assert.ok(changes.some((c) => /customer-logo, customer-logo-2, customer-logo-3/.test(c)), changes.join('\n'));
});

test('consolidate: a split list of 20 non-entity items goes back into its section as embedded objects', () => {
  const p = base();
  const items = Array.from({ length: 20 }, (_, i) => ({ route: '/', data: { stepTitle: `Step ${i + 1}`, stepText: `Do thing ${i + 1} next.` } }));
  const paths = items.map((r) => `/x/steps/${slugify(r.data.stepTitle)}`);
  add(p, 'how-it-works', { heading: 'text', steps: { kind: 'list', fields: { step: { kind: 'reference', schemas: ['step'] } } } },
    [{ route: '/', data: { heading: 'How it works', steps: paths.map((step) => ({ step })) } }]);
  add(p, 'step', { stepTitle: 'text', stepText: 'long-text' }, items, { follows: 'how-it-works' });

  const { proposal: out } = consolidate(p);
  assertSound(out);
  assert.ok(!out.models.some((m) => m.name === 'step'));
  assert.ok(!out.decisions.some((d) => d.model === 'step'));
  const host = out.records.find((r) => r.model === 'how-it-works');
  assert.equal(out.records.length, 1);
  assert.equal(host.data.steps.length, 20);
  assert.deepEqual(host.data.steps[3], { stepTitle: 'Step 4', stepText: 'Do thing 4 next.' });
  assert.equal(out.models[0].schema.properties.steps.items.properties.stepText['x-semantic-type'], 'long-text');
  assert.ok(out.bindings.some((b) => b.path === host.path && b.field === 'steps/3/stepTitle'));
  assert.ok(out.bindings.every((b) => b.path === host.path));
});

test('consolidate: a split list of entity items (testimonials on two pages) stays a collection', () => {
  const p = base();
  const quotes = [1, 2, 3].map((n) => ({ route: ['/', '/customers'], data: { quote: `Mux is great, number ${n}.`, author: `Person ${n}` } }));
  const paths = quotes.map((q) => `/x/testimonials/${slugify(q.data.quote)}`);
  add(p, 'quotes', { heading: 'text', testimonials: { kind: 'list', fields: { testimonial: { kind: 'reference', schemas: ['testimonial'] } } } },
    [{ route: '/', slug: 'home', data: { heading: 'Loved by developers', testimonials: paths.map((testimonial) => ({ testimonial })) } },
      { route: '/customers', slug: 'customers', data: { heading: 'Our customers', testimonials: paths.map((testimonial) => ({ testimonial })) } }]);
  add(p, 'testimonial', { quote: 'long-text', author: 'text' }, quotes, { follows: 'quotes' });

  const { proposal: out } = consolidate(p);
  assertSound(out);
  assert.equal(out.records.filter((r) => r.model === 'testimonial').length, 3);
  assert.equal(out.decisions.find((d) => d.model === 'testimonial').follows, 'quotes');
});

test('consolidate: a transcript-like list and job prices are set aside as data from another system', () => {
  const p = base();
  const lines = Array.from({ length: 12 }, (_, i) => ({ route: '/', data: { timestamp: `0:${String(i * 2).padStart(2, '0')}`, line: `Line ${i + 1} of the video.` } }));
  const paths = lines.map((l) => `/x/lines/${slugify(l.data.timestamp)}`);
  add(p, 'video-tabs', { tabs: { kind: 'list', fields: { label: { kind: 'text' } } }, lines: { kind: 'list', fields: { line: { kind: 'reference', schemas: ['line'] } } } },
    [{ route: '/', data: { tabs: [{ label: 'Transcript' }, { label: 'Clips' }], lines: paths.map((line) => ({ line })) } }]);
  add(p, 'line', { timestamp: 'text', line: 'long-text' }, lines, { follows: 'video-tabs' });
  add(p, 'robots-job-price', { name: 'text', price: 'text' }, [{ route: '/pricing', data: { name: 'Captions', price: '$0.005 / min' } }, { route: '/pricing', data: { name: 'Summary', price: '$0.001 / min' } }]);
  add(p, 'product', { name: 'text', price: 'number', image: 'image' }, [{ route: '/', data: { name: 'Hen house', price: 129, image: 'https://x.test/h.png' } }, { route: '/', data: { name: 'Feeder', price: 19, image: 'https://x.test/f.png' } }]);

  const { proposal: out, changes } = consolidate(p);
  assertSound(out);
  for (const name of ['line', 'robots-job-price']) {
    const d = out.decisions.find((x) => x.model === name);
    assert.equal(d.decision, 'skip', name);
    assert.ok(!d.follows, name);
    assert.match(d.reason, /another system/);
  }
  assert.equal(out.decisions.find((x) => x.model === 'product').decision, 'model', 'a product with a price is content');
  const kept = approved(out);
  assert.ok(!kept.records.some((r) => ['line', 'robots-job-price'].includes(r.model)));
  assert.ok(!('lines' in kept.records.find((r) => r.model === 'video-tabs').data));
  assert.ok(changes.some((c) => /line.*another system/.test(c)), changes.join('\n'));
});

test('consolidate: CMS models, skipped candidates and entity collections of the same shape are left alone', () => {
  const p = base();
  add(p, 'blog-category', { name: 'text' }, [{ route: '/blog', data: { name: 'News' } }, { route: '/blog', data: { name: 'Guides' } }]);
  add(p, 'framework', { name: 'text' }, [{ route: '/docs', data: { name: 'React' } }, { route: '/docs', data: { name: 'Vue' } }]);
  add(p, 'docs-hero', heroFields, [{ route: '/docs', data: hero(1) }]);
  add(p, 'site-header', heroFields, [{ route: '/', data: hero(2) }], { decision: 'skip' });
  add(p, 'landing', heroFields, [{ route: '/', data: hero(3) }]);
  p.models.find((m) => m.name === 'landing').fieldSources = { headline: 'contentful', description: 'contentful', ctaLabel: 'contentful', ctaUrl: 'contentful' };
  const { proposal: out } = consolidate(p);
  assertSound(out);
  assert.deepEqual(out.models.map((m) => m.name).sort(), ['blog-category', 'docs-hero', 'framework', 'landing', 'site-header']);
});

test('consolidate: two collections about one entity on one page (a plan\'s name and its card) become one record per item', () => {
  const p = base();
  add(p, 'plan-name', { name: 'text' }, ['Free', 'Pro'].map((name) => ({ route: '/pricing', data: { name } })));
  add(p, 'plan-card', { description: 'long-text', ctaLabel: 'text' }, ['Start free', 'Go pro'].map((ctaLabel) => ({ route: '/pricing', data: { description: `${ctaLabel}, today.`, ctaLabel } })));
  const { proposal: out } = consolidate(p);
  assertSound(out);
  assert.deepEqual(out.records.map((r) => [r.model, r.data]), [
    ['plan', { name: 'Free', description: 'Start free, today.', ctaLabel: 'Start free' }],
    ['plan', { name: 'Pro', description: 'Go pro, today.', ctaLabel: 'Go pro' }],
  ]);
  assert.deepEqual(out.bindings.filter((b) => b.path === out.records[1].path).map((b) => b.field).sort(), ['ctaLabel', 'description', 'name']);
});

test('onboard: the run consolidates the model after the import and records what changed', async () => {
  const capture = JSON.parse(await readFile(new URL('./fixtures/captures/testbed-local.json', import.meta.url), 'utf8'));
  const files = new Map();
  const o = { name: 'testbed', url: capture.url, org: 'aemxsc', site: 'onboard-testbed', root: '/ridgeline', pages: 12, review: false };
  const { run } = await onboard(o, { crawl: async () => capture, store: { put: async (k, v) => files.set(k, v) }, importApi: async () => null });
  assert.ok(run.log.some((l) => /^Consolidated: \d+ → \d+ content types, \d+ → \d+ records/.test(l)), run.log.join('\n'));
  assert.ok(Array.isArray(run.consolidation.changes));
  assert.equal(run.consolidation.pages, capture.routes.length);
  assert.equal(JSON.parse(files.get('run.json')).consolidation.after.types, run.consolidation.after.types);
});

/** Three sections the crawl named apart (one with a split list), a model referencing one of them, and a logo strip. */
function reviewFixture() {
  const p = base();
  const steps = [1, 2].map((n) => `/x/steps/step-${n}`);
  add(p, 'main7', { ...heroFields, steps: { kind: 'list', fields: { step: { kind: 'reference', schemas: ['step'] } } } },
    [{ route: '/', data: { ...hero(1), steps: steps.map((step) => ({ step })) } }]);
  add(p, 'step', { stepTitle: 'text', stepText: 'long-text' }, [1, 2].map((n) => ({ route: ['/', '/docs'], slug: `step-${n}`, data: { stepTitle: `Step ${n}`, stepText: `Do ${n}.` } })), { follows: 'main7' });
  add(p, '5px3', { title: 'text', text: 'long-text' }, [{ route: '/docs', data: { title: 'Headline 2', text: 'What page 2 is about.' } }]);
  const [tile] = add(p, 'set-bg', { heading: 'text', blurb: 'long-text' }, [{ route: '/live', data: { heading: 'Headline 3', blurb: 'What page 3 is about.' } }]);
  add(p, 'promo-bar', { label: 'text', featured: { kind: 'reference', schemas: ['set-bg'] } }, [{ route: '/live', data: { label: 'New', featured: tile } }]);
  add(p, 'logo-strip', { image: 'image', imageAlt: 'text' }, [{ route: '/', data: { image: 'https://x.test/a.png', imageAlt: 'Acme' } }]);
  return p;
}

test('review merge: the review merges sections into one model; records move, bindings and references follow, a split list still follows', async () => {
  const { applyPatch } = await import('../core/refine.js');
  const p = reviewFixture();
  const r = applyPatch(p, { models: [], merges: [{ merge: ['main7', '5px3', 'set-bg'], into: 'hero', fieldMap: [{ model: 'set-bg', field: 'blurb', to: 'description' }] }] });
  assert.deepEqual(r.ignored, []);
  assert.match(r.applied.join('\n'), /merge main7, 5px3, set-bg → hero \(3 records\)/);
  const out = r.proposal;
  assertSound(out);
  assert.ok(!out.models.some((m) => ['main7', '5px3', 'set-bg'].includes(m.name)));
  const heroes = out.records.filter((x) => x.model === 'hero');
  assert.equal(heroes.length, 3);
  assert.ok(heroes.every((x) => x.path.startsWith('/x/heroes/')));
  const three = heroes.find((x) => x.data.headline === 'Headline 3');
  assert.equal(three.data.description, 'What page 3 is about.');
  assert.ok(out.bindings.some((b) => b.route === '/live' && b.path === three.path && b.field === 'description'));
  assert.equal(heroes.find((x) => x.data.headline === 'Headline 2').data.description, 'What page 2 is about.');
  const bar = out.records.find((x) => x.model === 'promo-bar');
  assert.equal(bar.data.featured, three.path);
  assert.deepEqual(out.models.find((m) => m.name === 'promo-bar').schema.properties.featured['x-reference'].schemas, ['hero']);
  assert.equal(out.decisions.find((d) => d.model === 'step').follows, 'hero');
});

test('review merge: a merge that is unsafe is set aside with the reason, and changes nothing', async () => {
  const { applyPatch } = await import('../core/refine.js');
  const p = reviewFixture();
  const merges = [
    { merge: ['main7', 'nope'], into: 'hero' },
    { merge: ['main7', 'step'], into: 'hero' },
    { merge: ['main7', '5px3'], into: 'hero', fieldMap: [{ model: 'main7', field: 'ctaUrl', to: 'title' }] },
    { merge: ['main7', '5px3'], into: 'steps' },
    { merge: ['main7'], into: 'hero' },
  ];
  const r = applyPatch(p, { models: [], merges });
  assert.deepEqual(r.applied, []);
  assert.deepEqual(r.proposal, p);
  const why = r.ignored.join('\n');
  assert.match(why, /merge main7, nope: no model nope/);
  assert.match(why, /merge main7, step: step is a split list's items/);
  assert.match(why, /merge main7, 5px3: ctaUrl \(url\) can't go into title \(text\)/);
  assert.match(why, /merge main7, 5px3: can't be named "steps"/);
  assert.ok(!/merge main7:/.test(why), 'one model is no merge: dropped quietly');
});

test('review in groups: each group also sees the other models, so it can merge across pages', async () => {
  const { summarize } = await import('../core/refine.js');
  const s = summarize(reviewFixture(), { only: ['main7'] });
  assert.deepEqual(s.models.map((m) => m.name), ['main7']);
  assert.ok(s.others.some((o) => o.startsWith('5px3: ')), JSON.stringify(s.others));
  assert.ok(!JSON.stringify(s.others).includes('"main7'));
});
test('review merge: a junk drawer isn\'t one type: a merge that leaves most fields empty is refused', async () => {
  const { applyPatch } = await import('../core/refine.js');
  const p = base();
  add(p, 'main1', { image: 'image' }, [{ route: '/', data: { image: 'https://x.test/a.png' } }]);
  add(p, 'main2', { price: 'number' }, [{ route: '/pricing', data: { price: 5 } }]);
  add(p, 'main3', { ctaUrl: 'url' }, [{ route: '/live', data: { ctaUrl: 'https://x.test/buy' } }]);
  add(p, 'main4', { published: 'date' }, [{ route: '/blog', data: { published: '2026-12-01' } }]);
  add(p, 'main5', { question: 'text' }, [{ route: '/faq', data: { question: 'Is it fast?' } }]);
  const names = ['main1', 'main2', 'main3', 'main4', 'main5'];
  const r = applyPatch(p, { models: [], merges: [{ merge: names, into: 'feature-explainer' }] });
  assert.deepEqual(r.applied, []);
  assert.match(r.ignored.join('\n'), /merge main1, main2, main3, main4, main5: its records would leave most of its 5 fields empty \(20% filled, 100% apart\): different kinds of content, kept apart/);
  assert.deepEqual(r.proposal.models.map((m) => m.name), names);
  // two sections, half their fields filled: the review's call
  assert.deepEqual(applyPatch(p, { models: [], merges: [{ merge: ['main1', 'main5'], into: 'promo' }] }).ignored, []);
});

test('classify: one verdict per candidate, by decide\'s rules in order, with its reason, evidence and confidence', async () => {
  const { classify } = await import('../core/classify.js');
  const p = base();
  add(p, 'hero', { headline: 'text' }, [{ route: '/', data: { headline: 'Video, simply' } }]);
  add(p, 'promo', { label: 'text' }, [{ route: ['/', '/docs'], data: { label: 'Try it free' } }]);
  add(p, 'feature', { title: 'text', text: 'long-text' }, [1, 2, 3].map((n) => ({ route: '/', data: { title: `F${n}`, text: `About ${n}.` } })));
  add(p, 'customer-logo', { image: 'image', name: 'text' }, [1, 2].map((n) => ({ route: '/', data: { image: `https://x.test/${n}.png`, name: `C${n}` } })));
  add(p, 'quote', { quote: 'text', name: 'text', role: 'text', company: 'text', photo: 'image' }, [1, 2, 3].map((n) => ({ route: '/', data: { quote: `Q${n}` } })));
  add(p, 'stock', { level: 'text' }, [{ route: '/', data: { level: 'In stock' } }], { decision: 'skip' });
  add(p, 'footer-links', { label: 'text' }, [{ route: '/', data: { label: 'Terms' } }], { decision: 'skip' });
  const d = (name) => p.decisions.find((x) => x.model === name);
  d('quote').role = 'thing';
  d('stock').reason = 'Live stock levels from the store system.';
  d('footer-links').reason = 'Links of the live streaming docs, repeated on every page.';
  const { proposal, summary } = classify(p);
  const verdicts = Object.fromEntries(summary.models.map((m) => [m.name, m.verdict]));
  assert.deepEqual(verdicts, { hero: 'page', promo: 'shared', feature: 'page', 'customer-logo': 'structured', quote: 'structured', stock: 'dynamic', 'footer-links': 'excluded' });
  assert.deepEqual(summary.counts, { structured: 2, shared: 1, page: 2, dynamic: 1, excluded: 1 });
  const why = (name) => proposal.decisions.find((x) => x.model === name).why;
  assert.equal(why('feature').rule, 'thing', '3 layout blocks: a section of their page, not a collection');
  assert.equal(why('customer-logo').evidence.roleFrom, 'name or detail pages');
  assert.match(why('quote').flags.join(), /sparse: 20% of its fields filled/);
  assert.equal(why('quote').evidence.roleFrom, 'review');
  assert.ok(['high', 'medium', 'low'].includes(why('hero').confidence));
  assert.equal(p.decisions.find((x) => x.model === 'hero').verdict, undefined, 'the proposal given isn\'t changed');
});

test('review: a model\'s role (thing, layout, navigation, live) is kept on its decision; another word is set aside', async () => {
  const { applyPatch } = await import('../core/refine.js');
  const r = applyPatch(reviewFixture(), { models: [{ name: '5px3', role: 'layout' }, { name: 'logo-strip', role: 'brand' }] });
  assert.equal(r.proposal.decisions.find((x) => x.model === '5px3').role, 'layout');
  assert.match(r.ignored.join('\n'), /logo-strip: role "brand" isn't thing, layout, navigation or live/);
});

test('review merge: edits to a model the same patch merges apply first, then the merge; nothing is "not in the proposal"', async () => {
  const { applyPatch } = await import('../core/refine.js');
  const r = applyPatch(reviewFixture(), {
    models: [{ name: '5px3', rename: 'docs-intro', fields: [{ name: 'text', rename: 'description' }] }, { name: 'set-bg', title: 'Live hero' }],
    merges: [{ merge: ['main7', '5px3', 'set-bg'], into: 'hero' }],
  });
  assert.deepEqual(r.ignored, []);
  assert.match(r.applied.join('\n'), /merge main7, 5px3, set-bg → hero \(3 records\)/);
  assertSound(r.proposal);
  assert.equal(r.proposal.records.find((x) => x.model === 'hero' && x.data.headline === 'Headline 2').data.description, 'What page 2 is about.');
  assert.ok(!r.proposal.models.some((m) => m.name === 'docs-intro'));
});

test('review summary: list fields show their items\' text and images their alt text; skipped models aren\'t sent', async () => {
  const { reviewable, summarize } = await import('../core/refine.js');
  const p = base();
  add(p, 'main13s', { frameworks: { kind: 'list', fields: { label: { kind: 'text' } } } }, [{ route: '/docs', data: { frameworks: [{ label: 'React' }, { label: 'Remix' }] } }]);
  add(p, 'main18', { image: 'image', imageAlt: 'text' }, [{ route: '/robots', data: { image: 'https://x.test/img/robots-graffiti.png?w=2', imageAlt: 'Mux Robots' } }]);
  add(p, 'main3', { link: 'text' }, [{ route: '/', data: { link: 'Terms' } }], { decision: 'skip' });
  assert.deepEqual(reviewable(p), ['main13s', 'main18']);
  const s = summarize(p, { only: ['main13s'] });
  assert.deepEqual(s.models[0].fields[0].samples, ['React · Remix']);
  assert.deepEqual(s.others, ['main18: image, imageAlt'], 'others: kept models only');
  const img = summarize(p, { only: reviewable(p) }).models.find((m) => m.name === 'main18').fields.find((f) => f.name === 'image');
  assert.deepEqual(img.samples, ['image: Mux Robots']);
});

test('consolidate: a kept model with no text to edit (and no image) is set aside', () => {
  const p = base();
  add(p, 'main40', { text: 'text', label: 'text' }, [{ route: '/docs', data: { text: '✕', label: ' → ' } }]);
  add(p, 'gallery', { image: 'image' }, [{ route: '/', data: { image: 'https://x.test/a.png' } }]);
  const { proposal: out, changes } = consolidate(p);
  assertSound(out);
  const d = out.decisions.find((x) => x.model === 'main40');
  assert.equal(d.decision, 'skip');
  assert.equal(d.reason, 'No text to edit.');
  assert.equal(out.decisions.find((x) => x.model === 'gallery').decision, 'singleton');
  assert.ok(changes.some((c) => /main40 set aside: no text to edit/.test(c)), changes.join('\n'));
});

/** 14 one-off calls to action the crawl named apart, and 3 skipped header pieces. */
function ctaFixture() {
  const p = base();
  for (let i = 1; i <= 14; i += 1) add(p, `main${i}`, { headline: 'text', ctaLabel: 'text' }, [{ route: `/page-${i}`, data: { headline: `Try it ${i}`, ctaLabel: 'Start' } }]);
  for (let i = 1; i <= 3; i += 1) add(p, `chrome${i}`, { link: 'text' }, [{ route: `/page-${i}`, data: { link: `Nav ${i}` } }], { decision: 'skip' });
  return p;
}
const MERGE = { merge: Array.from({ length: 14 }, (_, i) => `main${i + 1}`), into: 'cta', title: 'Call to action' };

test('hosted review: groups hold only kept models, then one merge pass sees them all; its cost and merges count', async () => {
  const { MERGE_SYSTEM } = await import('../core/refine.js');
  const { reviewWithApi } = await import('../core/review-api.js');
  const asked = { groups: [], merge: [] };
  const fetchFn = async (url, init) => {
    const body = JSON.parse(init.body);
    const text = typeof body.messages[0].content === 'string' ? body.messages[0].content : body.messages[0].content[0].text;
    const merging = body.system.startsWith(MERGE_SYSTEM);
    (merging ? asked.merge : asked.groups).push(text);
    const input = merging ? { merges: [MERGE], models: [] } : { models: [{ name: 'main1', decision: 'model' }] };
    return Response.json({ content: [{ type: 'tool_use', name: 'patch', input }], usage: { input_tokens: 1000, output_tokens: 100 } });
  };
  const r = await reviewWithApi(ctaFixture(), { apiKey: 'k', fetchFn });
  assert.equal(asked.groups.length, 2);
  assert.ok(asked.groups.every((t) => !t.includes('chrome')), 'skipped models aren\'t reviewed');
  assert.equal(asked.merge.length, 1);
  for (let i = 1; i <= 14; i += 1) assert.ok(asked.merge[0].includes(`"main${i}"`), `main${i} in the merge pass`);
  assert.match(r.applied.join('\n'), /merge main1, main2, .* → cta \(14 records\)/);
  assert.equal(r.costUsd, 3 * (1000 * 3 + 100 * 15) / 1e6);
  assertSound(r.proposal);

  const failing = async (url, init) => (JSON.parse(init.body).system.startsWith(MERGE_SYSTEM) ? Response.json({ error: { message: 'overloaded' } }, { status: 529 }) : fetchFn(url, init));
  const f = await reviewWithApi(ctaFixture(), { apiKey: 'k', fetchFn: failing });
  assert.match(f.ignored.join('\n'), /merge pass didn't run: .*overloaded/);
  assert.ok(f.applied.length > 0, 'the groups\' changes are kept');
});

test('CLI review: one request with the kept models, then the merge pass; both costs count', async () => {
  const { MERGE_SYSTEM } = await import('../core/refine.js');
  const { refine } = await import('../runner/refine.mjs');
  const asked = [];
  const ask = async ({ system, input }) => {
    asked.push({ merging: system === MERGE_SYSTEM, input });
    return system === MERGE_SYSTEM ? { patch: { merges: [MERGE], models: [] }, costUsd: 0.02 } : { patch: { models: [{ name: 'main2', title: 'Second' }] }, costUsd: 0.05 };
  };
  const r = await refine(ctaFixture(), { ask });
  assert.deepEqual(asked.map((a) => a.merging), [false, true]);
  assert.ok(!asked[0].input.includes('chrome'));
  assert.match(r.applied.join('\n'), /merge main1, .* → cta \(14 records\)/);
  assert.equal(r.costUsd, 0.07);
  assertSound(r.proposal);
});
test('review merge: unknown members are left out (and said so); a merge of fewer than two models is dropped quietly', async () => {
  const { applyPatch } = await import('../core/refine.js');
  const r = applyPatch(reviewFixture(), { models: [], merges: [
    { merge: ['main7', '5px3', 'nope'], into: 'hero' },
    { merge: ['set-bg', 'gone'], into: 'live-hero' },
    { merge: ['logo-strip'], into: 'logo' },
  ] });
  assert.match(r.applied.join('\n'), /merge main7, 5px3, nope → hero \(2 records\)/);
  assert.match(r.ignored.join('\n'), /merge main7, 5px3, nope: no model nope, left out/);
  assert.match(r.ignored.join('\n'), /merge set-bg, gone: no model gone, left out/);
  assert.ok(!r.ignored.some((x) => /logo-strip|needs two/.test(x)), r.ignored.join('\n'));
  assertSound(r.proposal);
});

test('review merge: renaming a model to the name a merge in the same patch gives it counts as done', async () => {
  const { applyPatch } = await import('../core/refine.js');
  const r = applyPatch(reviewFixture(), {
    models: [{ name: 'main7', rename: 'hero' }, { name: '5px3', rename: 'hero' }],
    merges: [{ merge: ['main7', '5px3'], into: 'hero' }],
  });
  assert.deepEqual(r.ignored, []);
  assert.equal(r.proposal.records.filter((x) => x.model === 'hero').length, 2);
});

test('review names: machine-made names are spotted; the merge pass names them, and any left unnamed is listed', async () => {
  const { MERGE_SYSTEM, catalog, machineName } = await import('../core/refine.js');
  const { reviewWithApi } = await import('../core/review-api.js');
  for (const n of ['main13s', '513s', '5px29', '55', 'main', 'page-j-jv-yyw-snap', 'set-border-ctx-gray', 'set-bg-ctx-pink2', 'feature-copy2']) assert.ok(machineName(n), n);
  for (const n of ['hero', 'cta', 'faq', 'customer-logo', 'pricing-explainer', 'blog-post']) assert.ok(!machineName(n), n);
  const p = ctaFixture();
  assert.equal(catalog(p).models.find((m) => m.name === 'main1').unnamed, true);
  const fetchFn = async (url, init) => {
    const merging = JSON.parse(init.body).system.startsWith(MERGE_SYSTEM);
    const input = merging ? { merges: [], renames: Array.from({ length: 13 }, (_, i) => ({ name: `main${i + 1}`, rename: `try-cta-${i + 1}` })) } : { models: [] };
    return Response.json({ content: [{ type: 'tool_use', name: 'patch', input }], usage: {} });
  };
  const r = await reviewWithApi(p, { apiKey: 'k', fetchFn });
  assert.ok(r.applied.includes('model main1 → try-cta-1'));
  assert.ok(r.ignored.includes('still unnamed: main14'), r.ignored.join('\n'));
});
test('review merge: merging into an existing kept model\'s name makes it a member; members need no field in common', async () => {
  const { applyPatch } = await import('../core/refine.js');
  const r = applyPatch(reviewFixture(), { models: [], merges: [
    { merge: ['main7', '5px3'], into: 'set-bg' },
    { merge: ['promo-bar', 'logo-strip'], into: 'banner' },
  ] });
  assert.deepEqual(r.ignored, []);
  assert.match(r.applied.join('\n'), /merge main7, 5px3 → set-bg \(3 records\)/);
  assert.match(r.applied.join('\n'), /merge promo-bar, logo-strip → banner \(2 records\)/);
  const out = r.proposal;
  assertSound(out);
  assert.equal(out.records.find((x) => x.model === 'banner' && x.data.featured).data.featured, out.records.find((x) => x.data.headline === 'Headline 3').path);
  assert.deepEqual(out.models.find((m) => m.name === 'banner').schema.properties.variant.enum, ['promo-bar', 'logo-strip']);
});

test('hosted review: models the merge pass leaves unnamed get one more small request, for names only', async () => {
  const { MERGE_SYSTEM, NAME_SYSTEM } = await import('../core/refine.js');
  const { reviewWithApi } = await import('../core/review-api.js');
  let naming = null;
  const fetchFn = async (url, init) => {
    const body = JSON.parse(init.body);
    const text = typeof body.messages[0].content === 'string' ? body.messages[0].content : body.messages[0].content[0].text;
    let input = { models: [] };
    if (body.system.startsWith(MERGE_SYSTEM)) input = { merges: [], renames: Array.from({ length: 12 }, (_, i) => ({ name: `main${i + 1}`, rename: `cta-${i + 1}` })) };
    if (body.system.startsWith(NAME_SYSTEM)) { naming = text; input = { renames: [{ name: 'main13', rename: 'docs-cta' }, { name: 'main14', rename: 'live-cta' }] }; }
    return Response.json({ content: [{ type: 'tool_use', name: 'patch', input }], usage: { input_tokens: 100, output_tokens: 10 } });
  };
  const r = await reviewWithApi(ctaFixture(), { apiKey: 'k', fetchFn });
  assert.ok(naming.includes('"main13"') && naming.includes('"main14"') && !naming.includes('"main1"'), naming);
  assert.ok(r.applied.includes('model main14 → live-cta'));
  assert.ok(!r.ignored.some((x) => x.startsWith('still unnamed')), r.ignored.join('\n'));
  assert.equal(r.costUsd, 4 * (100 * 3 + 10 * 15) / 1e6, 'two groups, the merge pass and the naming request');
});

test('CLI review: the naming request follows the merge pass when models are left unnamed', async () => {
  const { MERGE_SYSTEM, NAME_SYSTEM } = await import('../core/refine.js');
  const { refine } = await import('../runner/refine.mjs');
  const systems = [];
  const ask = async ({ system }) => {
    systems.push(system === MERGE_SYSTEM ? 'merge' : system === NAME_SYSTEM ? 'name' : 'review');
    if (system === NAME_SYSTEM) return { patch: { renames: Array.from({ length: 14 }, (_, i) => ({ name: `main${i + 1}`, rename: `cta-${i + 1}` })) }, costUsd: 0.01 };
    return { patch: { merges: [], models: [] }, costUsd: 0.01 };
  };
  const r = await refine(ctaFixture(), { ask });
  assert.deepEqual(systems, ['review', 'merge', 'name']);
  assert.ok(!r.ignored.some((x) => x.startsWith('still unnamed')));
  assert.equal(r.costUsd, 0.03);
});
test('consolidate: a link value that looks like a URL but doesn\'t parse doesn\'t stop it', () => {
  const p = base();
  add(p, 'deploy-step', { title: 'text', url: 'url' }, Array.from({ length: 9 }, (_, i) => ({ route: '/docs', data: { title: `Step ${i + 1}`, url: i === 0 ? 'https://<your-app>.vercel.app' : i === 1 ? 'https://' : `https://x.test/docs/${i}` } })));
  assertSound(consolidate(p).proposal);
});

test('onboard: when consolidation fails or gives an invalid proposal, the run keeps the import and says why', async () => {
  const capture = JSON.parse(await readFile(new URL('./fixtures/captures/testbed-local.json', import.meta.url), 'utf8'));
  const o = { name: 'testbed', url: capture.url, org: 'aemxsc', site: 'onboard-testbed', root: '/ridgeline', pages: 12, review: false };
  const deps = { crawl: async () => capture, store: { put: async () => {} }, importApi: async () => null };
  const broken = await onboard(o, { ...deps, consolidateFn: () => { throw new Error('boom'); } });
  assert.ok(broken.run.log.includes('Consolidation skipped: boom'), broken.run.log.join('\n'));
  assert.equal(broken.run.status, 'proposed');
  const invalid = await onboard(o, { ...deps, consolidateFn: (p) => ({ proposal: { ...p, version: 2 }, changes: [] }) });
  assert.ok(invalid.run.log.some((l) => /^Consolidation skipped: .*version must be 1/.test(l)), invalid.run.log.join('\n'));
  assert.deepEqual(validateProposal(invalid.proposal), []);
});

/** A features section whose 9 items were split out (feature, following it); `extra`: one more item. */
function featureList(extra = null) {
  const p = base();
  const items = ['Uploads', 'Encoding', 'Captions', 'Thumbnails', 'Security', 'Analytics', 'Webhooks', 'Live', 'Storage']
    .map((title) => ({ route: '/features', slug: slugify(title), data: { title, text: `${title}: what it does for your videos, in a sentence.` } }));
  if (extra) items.push(extra);
  const paths = items.map((i) => `/x/features/${i.slug}`);
  add(p, 'feature-list', { heading: 'text', features: { kind: 'list', fields: { feature: { kind: 'reference', schemas: ['feature'] } } } },
    [{ route: '/features', data: { heading: 'Everything you need', features: paths.map((feature) => ({ feature })) } }]);
  add(p, 'feature', { title: 'text', text: 'long-text' }, items, { follows: 'feature-list' });
  return p;
}

test('consolidate: a list item titled "Security" is content, not chrome: the 9-item features list stays whole', () => {
  const { proposal: out } = consolidate(featureList());
  assertSound(out);
  const list = approved(out).records.find((r) => r.model === 'feature-list').data.features;
  assert.equal(list.length, 9);
  assert.ok(JSON.stringify(list).includes('Security'));
});

test('consolidate: a collection of 4 cards, one titled "Security", keeps all 4', () => {
  const p = base();
  add(p, 'pricing-card', { title: 'text', text: 'long-text' }, ['Storage', 'Delivery', 'Security', 'Support']
    .map((title) => ({ route: '/pricing', data: { title, text: `${title}: what you pay for, in a sentence or two.` } })));
  const { proposal: out } = consolidate(p);
  assertSound(out);
  assert.equal(approved(out).records.filter((r) => r.model === 'pricing-card').length, 4);
});

test('consolidate: a referenced item that is only chrome leaves its list; the list and its other items stay', () => {
  const { proposal: out } = consolidate(featureList({ route: '/features', slug: 'log-in', data: { title: 'Log in', text: 'Sign in' } }));
  assertSound(out);
  const list = approved(out).records.find((r) => r.model === 'feature-list').data.features;
  assert.equal(list.length, 9);
  assert.ok(!JSON.stringify(list).includes('Log in'));
});

test('review merge: content types from a CMS are never merged, as members or as the merged name', async () => {
  const { applyPatch } = await import('../core/refine.js');
  const p = reviewFixture();
  add(p, 'landing', heroFields, [{ route: '/cms', data: hero(9) }]);
  p.models.find((m) => m.name === 'landing').fieldSources = { headline: 'contentful', description: 'contentful', ctaLabel: 'contentful', ctaUrl: 'contentful' };
  const r = applyPatch(p, { models: [], merges: [{ merge: ['main7', 'landing'], into: 'hero' }, { merge: ['main7', '5px3'], into: 'landing' }] });
  assert.deepEqual(r.applied, []);
  assert.match(r.ignored.join('\n'), /merge main7, landing: landing is a content type from the CMS/);
  assert.match(r.ignored.join('\n'), /merge main7, 5px3: can't be named landing: it's a content type from the CMS/);
});