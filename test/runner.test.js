import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createSite, siteConfig } from '../runner/site.mjs';

test('site: new sites start on Helix 6 (Source Bus); Helix 5 on request', () => {
  assert.deepEqual(siteConfig({ org: 'acme', site: 'shop', codeRepo: 'acme/web' }).content.source, { type: 'sourcebus' });
  assert.deepEqual(siteConfig({ org: 'acme', site: 'shop', helix6: false, codeRepo: 'acme/web' }).content.source, { type: 'markup', url: 'https://content.da.live/acme/shop' });
  assert.equal(siteConfig({ org: 'acme', site: 'shop', codeRepo: 'acme/web' }).code.url, undefined);
  assert.equal(siteConfig({ org: 'acme', site: 'shop', codeRepo: 'acme/web' }).code.source.url, 'https://github.com/acme/web');
  assert.throws(() => siteConfig({ org: 'acme', site: 'shop', codeRepo: 'nope' }), /owner>\/<repo/);
});

test('site: an existing site is never changed; a new one is created once', async () => {
  const calls = [];
  const exists = async (url, init = {}) => { calls.push(init.method ?? 'GET'); return new Response('{}', { status: 200 }); };
  await assert.rejects(createSite({ org: 'acme', site: 'shop', codeRepo: 'acme/web' }, exists), /already exists/);
  assert.deepEqual(calls, ['GET'], 'no write when it exists');
  const made = [];
  const fresh = async (url, init = {}) => { made.push([init.method ?? 'GET', url, init.body]); return new Response('', { status: init.method === 'PUT' ? 201 : 404 }); };
  assert.deepEqual(await createSite({ org: 'acme', site: 'shop', codeRepo: 'acme/web' }, fresh), { org: 'acme', site: 'shop', helix: 6 });
  assert.equal(made[1][0], 'PUT');
  assert.equal(made[1][1], 'https://admin.hlx.page/config/acme/sites/shop.json');
  assert.equal(JSON.parse(made[1][2]).content.source.type, 'sourcebus');
  await assert.rejects(createSite({ org: 'Acme', site: 'shop', codeRepo: 'acme/web' }, fresh), /lowercase/);
  await assert.rejects(createSite({ org: 'acme', site: 'shop', codeRepo: 'acme/web' }, async (u, i = {}) => new Response('', { status: i.method === 'PUT' ? 403 : 404 })), /org admin/);
});

test('site names come from the brand', async () => {
  const { siteNameFor } = await import('../core/onboard.js');
  assert.equal(siteNameFor('https://www.mazdausa.com/'), 'onboard-mazdausa');
  assert.equal(siteNameFor('https://marketing-site.templates.contentful.com/'), 'onboard-contentful');
  assert.equal(siteNameFor('https://main--wknd-adventures--aemxsc.aem.live/'), 'onboard-wknd-adventures');
  assert.equal(siteNameFor('http://localhost:3200/'), 'onboard-local');
});
