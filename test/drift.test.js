import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { crawlPlan } from '../core/crawl.js';
import { compareToImport, driftKey, driftReport, dueRuns, safeToTake } from '../core/drift.js';

// hosted/drift.js runs on Workers: stand in for its cloudflare: and browser imports
const WORKERS = `data:text/javascript,${encodeURIComponent('export class WorkflowEntrypoint {} export const launch = () => {};')}`;
registerHooks({ resolve: (s, c, next) => (['cloudflare:workers', '@cloudflare/playwright'].includes(s) ? { url: WORKERS, shortCircuit: true } : next(s, c)) });
const { DriftWorkflow, clearTaken, readTaken, startDrift, takeChange } = await import('../hosted/drift.js');
/** An R2 bucket in memory: { key: text }. */
const bucket = (files) => ({
  files,
  get: async (k) => (k in files ? { json: async () => JSON.parse(files[k]) } : null),
  put: async (k, v) => { files[k] = v; },
  list: async ({ prefix }) => ({ objects: Object.keys(files).filter((k) => k.startsWith(prefix)).map((key) => ({ key })), truncated: false }),
});

const bind = (field, sample, selector) => ({ route: '/', selector, path: '/r/hero', field, aue: 'text', sample });
const page = (...elements) => ({ routes: [{ route: '/', elements }] });
const el = (selector, text) => ({ selector, tag: selector.split(' > ').at(-1), kind: 'text', text });
const records = { '/r/hero': { title: 'Start building', lede: 'Tools for every garden, built to last' } };

// an author's edits in EW: past the 160-character sample, case only, formatting only
const story = `Our story began in 1999 ${'with a small shop and a big idea about tools that last. '.repeat(5)}`.trim();
const edits = [
  { field: 'body', imported: story, edited: `${story.slice(0, 250)} Told by our founder.`, now: story.replace('began', 'started') },
  { field: 'title', imported: 'Welcome to ACME', edited: 'Welcome to acme', now: 'Welcome to ACME Corp' },
  { field: 'title', imported: 'Welcome to ACME', edited: 'Welcome to <strong>ACME</strong>', now: 'Welcome to ACME Corp' },
];

test('compareToImport: edited in EW is any difference from the full import value (whitespace aside), past the sample too', () => {
  for (const e of edits) {
    const [r] = compareToImport([bind(e.field, e.imported.slice(0, 160), 'main > p')], { '/r/hero': { [e.field]: e.edited } }, page(el('main > p', e.now)), { '/r/hero': { [e.field]: e.imported } });
    assert.equal(r.status, 'edited-in-ew', e.edited);
  }
  const [r] = compareToImport([bind('title', 'Start building', 'main > h1')], { '/r/hero': { title: ' Start\n building ' } }, page(el('main > h1', 'Start growing')), records);
  assert.equal(r.status, 'changed');
});

test('safeToTake: case and formatting are edits; whitespace is not', () => {
  assert.equal(safeToTake('Welcome to acme', 'Welcome to ACME'), false);
  assert.equal(safeToTake('Welcome to <strong>ACME</strong>', 'Welcome to ACME'), false);
  assert.equal(safeToTake('Welcome  to\nACME', 'Welcome to ACME'), true);
});

test('takeChange: refuses with 409 a record edited in EW since the import, compared with the full import value', async () => {
  for (const e of edits) {
    const RUNS = bucket({
      'runs/x/run.json': '{}',
      'runs/x/proposal.json': JSON.stringify({ site: { org: 'acme', site: 'web' }, records: [{ path: '/r/hero', data: { [e.field]: e.imported } }] }),
      'runs/x/drift.json': JSON.stringify({ changed: [{ route: '/', path: '/r/hero', field: e.field, was: e.imported.slice(0, 160), now: e.now }] }),
    });
    const fetchFn = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ metadata: {}, data: { [e.field]: e.edited } }), json: async () => ({}) });
    await assert.rejects(takeChange({ RUNS }, 'x', fetchFn, { path: '/r/hero', field: e.field }), { status: 409 }, e.edited);
    assert.deepEqual(Object.keys(RUNS.files).filter((k) => k.includes('backup')), [], 'nothing written');
  }
});

test('takeChange: the taken text becomes the field\'s baseline, so the next change is reported', async () => {
  const RUNS = bucket({
    'runs/x/run.json': '{}',
    'runs/x/proposal.json': JSON.stringify({ site: { org: 'acme', site: 'web' }, records: [{ path: '/r/hero', data: records['/r/hero'] }] }),
    'runs/x/drift.json': JSON.stringify({ changed: [{ route: '/', path: '/r/hero', field: 'title', was: 'Start building', now: 'Start growing' }] }),
  });
  const fetchFn = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ metadata: {}, data: records['/r/hero'] }), json: async () => ({}) });
  await takeChange({ RUNS }, 'x', fetchFn, { path: '/r/hero', field: 'title' });
  const taken = await readTaken({ RUNS }, 'x');
  const after = { '/r/hero': { ...records['/r/hero'], title: 'Start growing' } };
  const check = (text) => compareToImport([bind('title', 'Start building', 'main > h1')], after, page(el('main > h1', text)), records, taken)[0];
  assert.equal(check('Start growing').status, 'same');
  assert.deepEqual(check('Start sowing'), { route: '/', path: '/r/hero', field: 'title', status: 'changed', was: 'Start growing', now: 'Start sowing' });
});

test('compareToImport: same where the page still shows the sample, at its selector or moved', () => {
  const r = compareToImport(
    [bind('title', 'Start building', 'main > h1'), bind('lede', 'Tools for every garden, built to last', 'main > p')],
    records,
    page(el('main > h1', 'Start building'), el('main > div > p', 'Tools for every garden, built to last')),
    records,
  );
  assert.deepEqual(r.map((x) => x.status), ['same', 'same']);
});

test('compareToImport: changed, with the new text', () => {
  const [r] = compareToImport([bind('title', 'Start building', 'main > h1')], records, page(el('main > h1', 'Start growing'), el('footer > p', 'Start building since 1999')), records);
  assert.deepEqual(r, { route: '/', path: '/r/hero', field: 'title', status: 'changed', was: 'Start building', now: 'Start growing' });
});

test('compareToImport: a removed section is missing, not changed: another binding\'s text, or an image, now at its selector', () => {
  const story = { route: '/about', selector: 'main > section:nth-of-type(2) > p', path: '/r/about', field: 'story', aue: 'text', sample: 'Our story began in 1999' };
  const contact = { route: '/contact', selector: 'main > p', path: '/r/contact', field: 'body', aue: 'text', sample: 'Contact us at our office downtown' };
  const imported = { '/r/about': { story: story.sample }, '/r/contact': { body: contact.sample } };
  const about = (...elements) => ({ routes: [{ route: '/about', elements }] });
  assert.equal(compareToImport([story, contact], imported, about(el(story.selector, 'Contact us at our office downtown')), imported)[0].status, 'missing');
  const img = { selector: story.selector, tag: 'img', kind: 'image', src: 'https://app.example/team.jpg', alt: 'Our team in 1999' };
  assert.equal(compareToImport([story], imported, about(img), imported)[0].status, 'missing');
});

test('compareToImport: a short text that moved is the same, even with another text at its old selector', () => {
  const [r] = compareToImport([bind('title', 'Our story', 'nav > a:nth-of-type(1)')], {}, page(el('nav > a:nth-of-type(1)', 'New promo'), el('nav > a:nth-of-type(3)', 'Our story')), {});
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
  const r = compareToImport([bind('title', 'Start building', 'main > h1'), bind('lede', 'Tools for every garden, built to last', 'main > p')], records, { routes: [] }, records);
  assert.deepEqual(r.map((x) => x.status), ['missing', 'missing']);
  assert.equal(compareToImport([bind('title', 'Start building', 'main > h1')], records, page(el('main > h2', 'Other')), records)[0].status, 'missing');
});

test('compareToImport: edited in EW (the record differs from the import) is not drift, whatever the page shows', () => {
  const [r] = compareToImport([bind('title', 'Start building', 'main > h1')], { '/r/hero': { title: 'Start <b>here</b>' } }, page(el('main > h1', 'Start growing')), records);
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

test('takeChange: two Takes at once, on different fields, both become baselines', async () => {
  const change = (field, was, now) => ({ route: '/', path: '/r/hero', field, was, now });
  const RUNS = bucket({
    'runs/x/run.json': '{}',
    'runs/x/proposal.json': JSON.stringify({ site: { org: 'acme', site: 'web' }, records: [{ path: '/r/hero', data: records['/r/hero'] }] }),
    'runs/x/drift.json': JSON.stringify({ changed: [change('title', 'Start building', 'Start growing'), change('lede', records['/r/hero'].lede, 'Tools for every yard')] }),
  });
  let data = records['/r/hero'];
  const fetchFn = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ metadata: {}, data }), json: async () => ({}) });
  await Promise.all(['title', 'lede'].map((field) => takeChange({ RUNS }, 'x', fetchFn, { path: '/r/hero', field })));
  // the record now holds both taken texts: Take refuses (409) any field whose baseline was lost
  data = { title: 'Start growing', lede: 'Tools for every yard' };
  RUNS.files['runs/x/drift.json'] = JSON.stringify({ changed: [change('title', 'Start growing', 'Start sowing'), change('lede', 'Tools for every yard', 'Tools for every field')] });
  for (const field of ['title', 'lede']) await takeChange({ RUNS }, 'x', fetchFn, { path: '/r/hero', field });
  assert.deepEqual(await readTaken({ RUNS }, 'x'), { '/r/hero|title': 'Start sowing', '/r/hero|lede': 'Tools for every field' });
});

// a run's Take lock, as the TakeLock Durable Object answers (one caller at a time)
const takeLock = () => {
  let until = 0;
  const stub = { acquire: async (ms) => { if (Date.now() < until) return false; until = Date.now() + ms; return true; }, release: async () => { until = 0; } };
  return { idFromName: (n) => n, get: () => stub };
};
const takeRun = (extra = {}) => bucket({
  'runs/x/run.json': '{}',
  'runs/x/proposal.json': JSON.stringify({ site: { org: 'acme', site: 'web' }, records: [{ path: '/r/hero', data: records['/r/hero'] }] }),
  'runs/x/drift.json': JSON.stringify({ changed: [
    { route: '/', path: '/r/hero', field: 'title', was: 'Start building', now: 'Start growing' },
    { route: '/', path: '/r/hero', field: 'lede', was: records['/r/hero'].lede, now: 'Tools for every yard' },
  ] }),
  ...extra,
});
// EW's record store: GET answers the stored record, PUT replaces it; publish answers `publish()`
const ewStore = ({ publish = () => 200, slow = 0 } = {}) => {
  const ew = { data: { ...records['/r/hero'] }, puts: 0, publishes: 0 };
  ew.fetchFn = async (url, init = {}) => {
    await new Promise((r) => { setTimeout(r, slow); });
    if (init.method === 'PUT') { ew.puts += 1; ew.data = JSON.parse(init.body).data; return new Response('{}'); }
    if (init.method === 'POST') { ew.publishes += 1; return new Response('{}', { status: publish() }); }
    return new Response(JSON.stringify({ metadata: {}, data: ew.data }));
  };
  return ew;
};

test('takeChange: two Takes at once on one run: one waits its turn (409), and no write is lost', async () => {
  const RUNS = takeRun();
  const ew = ewStore({ slow: 5 });
  const env = { RUNS, TAKE_LOCK: takeLock() };
  const done = await Promise.allSettled(['title', 'lede'].map((field) => takeChange(env, 'x', ew.fetchFn, { path: '/r/hero', field })));
  assert.deepEqual(done.map((d) => d.status).sort(), ['fulfilled', 'rejected']);
  assert.equal(done.find((d) => d.status === 'rejected').reason.status, 409);
  assert.equal(ew.puts, 1);
  const taken = await readTaken(env, 'x');
  for (const [k, v] of Object.entries(taken)) assert.equal(ew.data[k.split('|')[1]], v, 'every baseline is what the record holds');
  // the lock is let go: the other Take now works, and both texts are in the record
  const other = done[0].status === 'rejected' ? 'title' : 'lede';
  await takeChange(env, 'x', ew.fetchFn, { path: '/r/hero', field: other });
  assert.deepEqual(ew.data, { title: 'Start growing', lede: 'Tools for every yard' });
});

test('takeChange: a Take whose publish failed can be retried: the retry only publishes', async () => {
  const RUNS = takeRun();
  let fails = 1;
  const ew = ewStore({ publish: () => (fails-- > 0 ? 502 : 200) });
  await assert.rejects(takeChange({ RUNS }, 'x', ew.fetchFn, { path: '/r/hero', field: 'title' }), /write stopped/);
  assert.equal((await readTaken({ RUNS }, 'x'))['/r/hero|title'], 'Start growing', 'the written text is the baseline already');
  await takeChange({ RUNS }, 'x', ew.fetchFn, { path: '/r/hero', field: 'title' });
  assert.equal(ew.puts, 1, 'the retry didn\'t write again');
  assert.equal(ew.publishes, 2);
  assert.equal(JSON.parse(RUNS.files['runs/x/drift.json']).changed.some((c) => c.field === 'title'), false);
});

test('clearTaken: Apply again forgets what was taken (the import values are the baselines again)', async () => {
  const RUNS = takeRun();
  RUNS.delete = async (keys) => { [].concat(keys).forEach((k) => { delete RUNS.files[k]; }); };
  await takeChange({ RUNS }, 'x', ewStore().fetchFn, { path: '/r/hero', field: 'title' });
  assert.equal(Object.keys(await readTaken({ RUNS }, 'x')).length, 1);
  await clearTaken({ RUNS }, 'x');
  assert.deepEqual(await readTaken({ RUNS }, 'x'), {});
});

test('compareToImport: the app reverting a taken text shown on two pages is a change on both, not missing', () => {
  const header = (route) => ({ route, selector: 'header > a', path: '/r/hero', field: 'title', aue: 'text', sample: 'Shop now' });
  const now = { routes: ['/', '/about'].map((route) => ({ route, elements: [el('header > a', 'Shop now')] })) };
  const r = compareToImport([header('/'), header('/about')], { '/r/hero': { title: 'Buy today' } }, now, { '/r/hero': { title: 'Shop now' } }, { '/r/hero|title': 'Buy today' });
  assert.deepEqual(r.map((x) => [x.status, x.now]), [['changed', 'Shop now'], ['changed', 'Shop now']]);
});

test('startDrift: a start that fails doesn\'t leave the run checking, and says why', async () => {
  const RUNS = bucket({ 'runs/x/run.json': JSON.stringify({ status: 'applied' }) });
  const DRIFT = { create: async () => { throw new Error('Workflows is down'); } };
  await assert.rejects(startDrift({ RUNS, DRIFT }, 'x'), /Workflows is down/);
  const { drift } = JSON.parse(RUNS.files['runs/x/run.json']);
  assert.equal(drift.checking, undefined);
  assert.equal(drift.error, 'Workflows is down');
});

test('DriftWorkflow: a check that dies is cleared in a last step, with its error', async () => {
  const RUNS = bucket({ 'runs/x/run.json': JSON.stringify({ status: 'applied', drift: { checking: new Date().toISOString() } }) });
  const step = { do: async (name, ...rest) => { if (name === 'check') throw new Error('step timed out'); return rest.at(-1)(); } };
  await Object.assign(new DriftWorkflow(), { env: { RUNS } }).run({ payload: { name: 'x' } }, step);
  const { drift } = JSON.parse(RUNS.files['runs/x/run.json']);
  assert.equal(drift.checking, undefined);
  assert.equal(drift.error, 'step timed out');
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
