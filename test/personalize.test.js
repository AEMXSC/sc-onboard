import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  DEFAULT_AUDIENCES, audiencesOf, matchRule, pickVariant, visitCookie, withVariants,
} from '../core/personalize.js';

const hero = {
  _type: 'hero', _key: 'sA', headline: 'Video for developers', subheadline: 'Stream it.', items: [{ t: 'a' }],
  _variants: [
    { audience: 'returning', headline: 'Welcome back', subheadline: '', items: [] },
    { audience: 'search', headline: 'Found us?', subheadline: 'Searched it.' },
  ],
};

test('pickVariant: the first variant whose audience the visitor is in; its empty fields show the block\'s own', () => {
  assert.deepEqual(pickVariant(hero, 'returning'), {
    _type: 'hero', _key: 'sA', headline: 'Welcome back', subheadline: 'Stream it.', items: [{ t: 'a' }],
  });
  assert.equal(pickVariant(hero, ['search', 'returning']).headline, 'Welcome back', 'the block\'s order decides, not the visitor\'s');
  assert.equal(pickVariant(hero, ['mobile', 'search']).subheadline, 'Searched it.');
  for (const none of [null, undefined, '', [], 'mobile', 42]) {
    const out = pickVariant(hero, none);
    assert.equal(out.headline, 'Video for developers', String(none));
    assert.equal('_variants' in out, false, 'never sent on');
  }
  assert.equal(pickVariant({ ...hero, _variants: [{ audience: 'x', _type: 'faq', _key: 'z', _hidden: true, _variants: [1] }] }, 'x')._type, 'hero', 'a variant never changes what the block is');
  assert.equal(pickVariant({ ...hero, _variants: [{ audience: 'x', _hidden: true }] }, 'x')._hidden, undefined);
  for (const odd of [null, 'text', 3, [1]]) assert.equal(pickVariant(odd, 'x'), odd, 'anything that isn\'t a block is as it was');
  assert.deepEqual(pickVariant({ _key: 'a', _variants: 'bad' }, 'x'), { _key: 'a' });
  assert.deepEqual(pickVariant({ _key: 'a', _variants: [null, 'x', { headline: 'no audience' }] }, 'x'), { _key: 'a' });
  assert.equal(hero._variants.length, 2, 'the entry itself is untouched');
});

test('pickVariant reads as a page script: no outside names, so it can go into the front door\'s script as text', () => {
  const copy = new Function(`return ${pickVariant.toString()}`)();
  assert.deepEqual(copy(hero, 'search'), pickVariant(hero, 'search'));
});

const req = (url, { headers = {}, cf } = {}) => Object.assign(new Request(url, { headers }), cf ? { cf } : {});

test('rules: country, referrer, device, new/returning, cookie, query; cohort reads OpTel\'s cookie; target never matches without a decision', () => {
  const r = req('https://x.example/?utm_campaign=spring', {
    headers: {
      Referer: 'https://www.google.com/search?q=video', 'User-Agent': 'Mozilla/5.0 (iPhone) Mobile Safari', Cookie: 'sc_visit=1; plan=pro; sc_cohort=c7',
    },
    cf: { country: 'CA' },
  });
  const yes = ['country:US,CA', 'referrer:bing.,google.', 'device:mobile', 'returning', 'cookie:plan', 'cookie:plan=pro', 'query:utm_campaign=spring', 'cohort:c7', ' country : ca '];
  const no = ['country:US', 'referrer:github.com', 'device:desktop', 'device:tablet', 'new', 'cookie:plan=free', 'cookie:other', 'query:utm_campaign=fall', 'cohort:c8', 'target:vip', 'nonsense', '', null];
  for (const rule of yes) assert.equal(matchRule(rule, r), true, rule);
  for (const rule of no) assert.equal(matchRule(rule, r), false, String(rule));
  assert.equal(matchRule('target:vip', r, { target: ['vip'] }), true, 'a Target decision, when there is one');
  const plain = req('https://x.example/', { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0)' } });
  assert.equal(matchRule('new', plain), true);
  assert.equal(matchRule('device:desktop', plain), true);
  assert.equal(matchRule('country:CA', plain), false, 'no cf outside Cloudflare');
  assert.equal(matchRule('device:tablet', req('https://x.example/', { headers: { 'User-Agent': 'Mozilla/5.0 (iPad; CPU OS 17)' } })), true);
});

test('audiencesOf: every audience the request matches, in the list\'s order; ?audience= decides alone', () => {
  const r = req('https://x.example/', { headers: { Referer: 'https://duckduckgo.com/', Cookie: 'sc_visit=1' } });
  assert.deepEqual(audiencesOf(r), ['returning', 'search']);
  assert.deepEqual(audiencesOf(req('https://x.example/?audience=canada')), ['canada']);
  assert.deepEqual(audiencesOf(req('https://x.example/?audience=none', { headers: { Cookie: 'sc_visit=1' } })), [], 'nobody: the blocks as they are');
  assert.deepEqual(audiencesOf(req('https://x.example/?audience=unknown')), [], 'only an audience of the site');
  const own = [{ id: 'devs', title: 'Developers', rule: 'referrer:github.com' }, { id: 'bad' }, null];
  assert.deepEqual(audiencesOf(req('https://x.example/', { headers: { Referer: 'https://github.com/muxinc' } }), own), ['devs']);
  assert.deepEqual(DEFAULT_AUDIENCES.map((a) => a.id), ['new', 'returning', 'mobile', 'search', 'canada']);
});

test('visitCookie: set once, only on a page with a variant when an audience needs it', () => {
  const sections = [{ _key: 'a' }, { _key: 'b', _variants: [{ audience: 'returning', headline: 'Hi' }] }];
  assert.match(visitCookie(req('https://x.example/'), sections), /^sc_visit=1; Path=\/; Max-Age=\d+; SameSite=Lax; Secure$/);
  assert.equal(visitCookie(req('https://x.example/', { headers: { Cookie: 'sc_visit=1' } }), sections), null, 'already there');
  assert.equal(visitCookie(req('https://x.example/'), [{ _key: 'a' }]), null, 'no variant on the page');
  assert.equal(visitCookie(req('https://x.example/'), sections, [{ id: 'ca', rule: 'country:CA' }]), null, 'no audience reads it');
  assert.equal(visitCookie(req('https://x.example/'), null), null);
});

test('withVariants: each section model gets _variants (its own fields, none required, and an audience)', () => {
  const schema = {
    type: 'object',
    properties: { sections: { type: 'array', items: { oneOf: [{ $ref: '#/$defs/hero' }] } } },
    $defs: {
      hero: {
        type: 'object', required: ['headline'], properties: {
          _type: { type: 'string', const: 'hero', readOnly: true }, headline: { type: 'string', title: 'Headline' }, _key: { type: 'string' }, _hidden: { type: 'boolean' },
        },
      },
    },
  };
  const out = withVariants(schema);
  const v = out.$defs.hero.properties._variants;
  assert.equal(v.type, 'array');
  assert.deepEqual(v.items.required, ['audience']);
  assert.deepEqual(Object.keys(v.items.properties), ['audience', 'headline']);
  assert.equal(out.$defs.hero.properties._hidden.type, 'boolean', 'the rest as it was');
  assert.equal(schema.$defs.hero.properties._variants, undefined, 'the schema passed in is untouched');
  assert.deepEqual(withVariants(out), out, 'twice is once');
  assert.deepEqual(withVariants({ type: 'object' }), { type: 'object' });
});

test('sc.ts: the app\'s pickVariant is core\'s; getPage(route, tier, { audience }) gives each block as that audience sees it', async () => {
  Object.assign(process.env, { SC_ORG: 'aemxsc', SC_SITE: 'onboard-x', SC_ROOT: '/acme', DA_SC: 'https://da-sc.test' });
  const sc = await import('../templates/sc.ts');
  for (const audience of [null, 'returning', 'search', ['search', 'returning'], 'mobile', '']) assert.deepEqual(sc.pickVariant(hero, audience), pickVariant(hero, audience), String(audience));
  const saved = globalThis.fetch;
  globalThis.fetch = async (url) => (String(url).endsWith('/acme/pages/home') ? Response.json({ metadata: { schemaName: 'page' }, data: { route: '/', sections: [hero, { _type: 'faq', _key: 'sB' }] } }) : new Response('no', { status: 404 }));
  try {
    assert.equal((await sc.getPage('/', 'live', { audience: 'returning' })).data.sections[0].headline, 'Welcome back');
    const plain = await sc.getPage('/');
    assert.equal(plain.data.sections[0].headline, 'Video for developers');
    assert.equal(plain.data.sections[0]._variants, undefined, 'an app never renders the variants list');
  } finally {
    globalThis.fetch = saved;
  }
});
