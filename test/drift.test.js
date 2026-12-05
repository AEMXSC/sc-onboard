import assert from 'node:assert/strict';
import { test } from 'node:test';
import { crawlPlan } from '../core/crawl.js';
import { compareToImport, driftKey, driftReport, dueRuns, safeToTake } from '../core/drift.js';

const bind = (field, sample, selector) => ({ route: '/', selector, path: '/r/hero', field, aue: 'text', sample });
const page = (...elements) => ({ routes: [{ route: '/', elements }] });
const el = (selector, text) => ({ selector, tag: selector.split(' > ').at(-1), kind: 'text', text });
const records = { '/r/hero': { title: 'Start building', lede: 'Tools for every garden, built to last' } };

test('compareToImport: same where the page still shows the sample, at its selector or moved', () => {
  const r = compareToImport(
    [bind('title', 'Start building', 'main > h1'), bind('lede', 'Tools for every garden, built to last', 'main > p')],
    records,
    page(el('main > h1', 'Start building'), el('main > div > p', 'Tools for every garden, built to last')),
  );
  assert.deepEqual(r.map((x) => x.status), ['same', 'same']);
});

test('compareToImport: changed, with the new text', () => {
  const [r] = compareToImport([bind('title', 'Start building', 'main > h1')], records, page(el('main > h1', 'Start growing'), el('footer > p', 'Start building since 1999')));
  assert.deepEqual(r, { route: '/', path: '/r/hero', field: 'title', status: 'changed', was: 'Start building', now: 'Start growing' });
});

test('compareToImport: a short text that moved is the same, even with another text at its old selector', () => {
  const [r] = compareToImport([bind('title', 'Our story', 'nav > a:nth-of-type(1)')], {}, page(el('nav > a:nth-of-type(1)', 'New promo'), el('nav > a:nth-of-type(3)', 'Our story')));
  assert.equal(r.status, 'same');
});

test('crawlPlan: given routes are visited exactly, without following links; else from the start page, following them', () => {
  assert.deepEqual(crawlPlan(new URL('https://app.example/shop/'), ['/', '/c', '/']), { queue: ['/', '/c'], follow: false });
  assert.deepEqual(crawlPlan(new URL('https://app.example/shop/')), { queue: ['/shop'], follow: true });
});

test('safeToTake: only while the record still holds the import value (or nothing)', () => {
  assert.equal(safeToTake('Start building', 'Start building'), true);
  assert.equal(safeToTake(undefined, 'Start building'), true);
  assert.equal(safeToTake('Start here', 'Start building'), false);
});

test('compareToImport: missing when neither the element nor the text is on the page', () => {
  const r = compareToImport([bind('title', 'Start building', 'main > h1'), bind('lede', 'Tools for every garden, built to last', 'main > p')], records, { routes: [] });
  assert.deepEqual(r.map((x) => x.status), ['missing', 'missing']);
  assert.equal(compareToImport([bind('title', 'Start building', 'main > h1')], records, page(el('main > h2', 'Other')))[0].status, 'missing');
});

test('compareToImport: edited in EW (the record differs from the sample) is not drift, whatever the page shows', () => {
  const [r] = compareToImport([bind('title', 'Start building', 'main > h1')], { '/r/hero': { title: 'Start <b>here</b>' } }, page(el('main > h1', 'Start growing')));
  assert.equal(r.status, 'edited-in-ew');
  assert.equal(r.now, undefined);
});

test('driftReport: only changes count as drift; a kept change stays hidden until the app\'s text changes again', () => {
  const results = [
    { route: '/', path: '/r/a', field: 'title', status: 'changed', was: 'A', now: 'A2' },
    { route: '/', path: '/r/b', field: 'title', status: 'changed', was: 'B', now: 'B2' },
    { route: '/', path: '/r/c', field: 'title', status: 'missing', was: 'C' },
    { route: '/', path: '/r/d', field: 'title', status: 'edited-in-ew', was: 'D' },
    { route: '/', path: '/r/e', field: 'title', status: 'same', was: 'E' },
  ];
  const kept = [driftKey({ path: '/r/a', field: 'title', now: 'A2' }), driftKey({ path: '/r/b', field: 'title', now: 'B1' })];
  const r = driftReport(results, kept, '2026-12-05T06:00:00.000Z');
  assert.deepEqual(r, { at: '2026-12-05T06:00:00.000Z', changed: [{ route: '/', path: '/r/b', field: 'title', was: 'B', now: 'B2' }], missing: 1, editedInEw: 1 });
});

test('dueRuns: applied runs only, at most 20, the longest unchecked first', () => {
  const applied = Array.from({ length: 25 }, (_, i) => ({ name: `a${i}`, status: 'applied', drift: { at: `2026-12-${String(i + 1).padStart(2, '0')}` } }));
  applied[24].drift = undefined; // never checked
  const runs = [{ name: 'p', status: 'proposed' }, { name: 'f', status: 'failed' }, null, ...applied, { name: 'r', status: 'running' }];
  const due = dueRuns(runs);
  assert.equal(due.length, 20);
  assert.ok(due.every((r) => r.status === 'applied'));
  assert.deepEqual(due.slice(0, 2).map((r) => r.name), ['a24', 'a0']);
  assert.deepEqual(dueRuns([{ name: 'x', status: 'proposed' }]), []);
});
