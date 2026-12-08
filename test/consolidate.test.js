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
 * a binding per shown value (list items as list/N/field), and its decision.
 */
function add(p, name, fields, recs, { decision, follows } = {}) {
  const specs = Object.fromEntries(Object.entries(fields).map(([f, k]) => [f, typeof k === 'string' ? { kind: k } : k]));
  const kind = recs.length > 1 ? 'collection' : 'singleton';
  p.models.push({ name, title: name, kind, folder: plural(name), schema: objectSchema(specs), fieldSources: Object.fromEntries(Object.keys(specs).map((f) => [f, 'dom'])) });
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

test('consolidate: five same-shape heroes on five pages become one model with five records; bindings move with them', () => {
  const p = base();
  add(p, 'hero', heroFields, [{ route: '/', data: hero(1) }]);
  add(p, 'docs-hero', heroFields, [{ route: '/docs', data: hero(2) }]);
  add(p, 'main7', heroFields, [{ route: '/pricing', data: hero(3) }]);
  add(p, 'pricing-top', heroFields, [{ route: '/about', data: hero(4) }]);
  // the same parts under other names: unified into the first one's fields
  add(p, 'section3', { title: 'text', text: 'long-text', buttonLabel: 'text', buttonUrl: 'url' },
    [{ route: '/blog', data: { title: 'Headline 5', text: 'What page 5 is about, in a sentence.', buttonLabel: 'Go 5', buttonUrl: 'https://x.test/go/5' } }]);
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
