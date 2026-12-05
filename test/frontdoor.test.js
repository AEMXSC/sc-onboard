import assert from 'node:assert/strict';
import { test } from 'node:test';
import { nextRoutes } from '../core/crawl.js';
import { knownTexts } from '../core/frontdoor.js';
import { ensureFrontdoorHost, isOnboardHost } from '../hosted/domain.js';

test('nextRoutes keeps the page order: the header nav before footer links', () => {
  const links = ['https://x.com/pricing', 'https://x.com/about-us', 'https://x.com/a/deep', 'https://x.com/accessibility'];
  assert.deepEqual(nextRoutes(links, 'https://x.com', new Set(['/'])), ['/pricing', '/about-us', '/accessibility', '/a/deep']);
});

test('knownTexts: unique, long-enough text fields of bound records', () => {
  const p = { records: [
    { path: '/c/classic', data: { title: 'Coin Classic card', body: '<p>Stay on top of your finances</p>', perk: 'Free IBAN account' } },
    { path: '/c/black', data: { title: 'Coin Black card', perk: 'Free IBAN account', price: 9 } },
  ] };
  const b = (path, field, aue = 'text') => ({ path, field, aue, label: field });
  const routes = { '/c': [b('/c/classic', 'title'), b('/c/classic', 'body', 'richtext'), b('/c/classic', 'perk'), b('/c/black', 'title'), b('/c/black', 'perk')] };
  const known = knownTexts(p, routes);
  assert.deepEqual(known.map((k) => k.text), ['Coin Classic card', 'Stay on top of your finances', 'Coin Black card']);
  assert.equal(known[1].aue, 'richtext');
});

test('isOnboardHost only accepts onboard-* names on the domain', () => {
  assert.ok(isOnboardHost('onboard-mazda.aemxsc.com', 'aemxsc.com'));
  for (const h of ['aemxsc.com', 'compass.aemxsc.com', 'onboard-.aemxsc.com', 'a.onboard-x.aemxsc.com', 'onboard-x.aemxsc.com.evil.io']) {
    assert.ok(!isOnboardHost(h, 'aemxsc.com'), h);
  }
});

test('ensureFrontdoorHost adds the DNS name and route once, and skips without a token', async () => {
  const env = { FRONTDOOR_DOMAIN: 'aemxsc.com', CF_API_TOKEN: 't', CF_ZONE_ID: 'z' };
  assert.ok((await ensureFrontdoorHost('onboard-mazda.aemxsc.com', { FRONTDOOR_DOMAIN: 'aemxsc.com' })).skipped);
  await assert.rejects(ensureFrontdoorHost('compass.aemxsc.com', env));
  const calls = [];
  const state = { dns: [], routes: [] };
  const fetchFn = async (url, init) => {
    calls.push(`${init.method ?? 'GET'} ${new URL(url).pathname}`);
    const path = new URL(url).pathname;
    const body = init.body ? JSON.parse(init.body) : null;
    if (path.endsWith('/dns_records')) { if (body) state.dns.push(body); return Response.json({ success: true, result: body ?? state.dns }); }
    if (body) state.routes.push(body);
    return Response.json({ success: true, result: body ?? state.routes });
  };
  const first = await ensureFrontdoorHost('onboard-mazda.aemxsc.com', env, fetchFn);
  assert.deepEqual(first.changes, ['DNS: onboard-mazda.aemxsc.com', 'route: onboard-mazda.aemxsc.com/* → sc-onboard-frontdoor']);
  assert.equal(state.dns[0].proxied, true);
  const again = await ensureFrontdoorHost('onboard-mazda.aemxsc.com', env, fetchFn);
  assert.deepEqual(again.changes, []);
  assert.ok(calls.every((c) => c.includes('/zones/z/')));
});

test('appJwt: a GitHub-style PKCS#1 key signs an RS256 JWT that verifies', async () => {
  const { generateKeyPairSync, createVerify } = await import('node:crypto');
  const { appJwt } = await import('../hosted/github.js');
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs1', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
  const jwt = await appJwt(42, privateKey, 1000);
  const [h, p, s] = jwt.split('.');
  assert.deepEqual(JSON.parse(Buffer.from(p, 'base64url')), { iat: 940, exp: 1540, iss: '42' });
  assert.equal(JSON.parse(Buffer.from(h, 'base64url')).alg, 'RS256');
  assert.ok(createVerify('RSA-SHA256').update(`${h}.${p}`).verify(publicKey, Buffer.from(s, 'base64url')));
});
