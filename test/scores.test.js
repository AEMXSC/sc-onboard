/*
 * The importer against the test app's answer key, from saved crawls (no browser needed): every
 * importer change must keep all three content sources at 100%. Never edit core/score.js or
 * examples/testbed/expected/ to make this pass (AGENTS.md).
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { consolidate } from '../core/consolidate.js';
import { importDom } from '../importers/dom.js';
import { score } from '../core/score.js';

const key = JSON.parse(readFileSync(new URL('../examples/testbed/expected/answer-key.json', import.meta.url), 'utf8'));
const site = { org: 'aemxsc', site: 'sc-onboard-testbed', root: '/ridgeline', name: 'fixture' };

for (const mode of ['testbed-local', 'testbed-cms', 'testbed-cms-client']) {
  test(`importer scores 100% on the test app (${mode})`, () => {
    const capture = JSON.parse(readFileSync(new URL(`./fixtures/captures/${mode}.json`, import.meta.url), 'utf8'));
    const s = score(importDom(capture, site), key).summary;
    for (const [measure, v] of Object.entries(s)) assert.equal(v.pct, 100, `${measure}: ${v.hit}/${v.total}`);
  });

  test(`importer scores 100% on the test app after consolidation (${mode})`, () => {
    const capture = JSON.parse(readFileSync(new URL(`./fixtures/captures/${mode}.json`, import.meta.url), 'utf8'));
    const s = score(consolidate(importDom(capture, site)).proposal, key).summary;
    for (const [measure, v] of Object.entries(s)) assert.equal(v.pct, 100, `${measure}: ${v.hit}/${v.total}`);
  });
}
