import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  addBlock, fieldsOf, insertSections, moveBlock, pageBlocks, removeBlock, sectionsView, shownOn, updateBlock,
} from '../core/page-edit.js';
import { pageData, pageModel } from './fixtures/page-model.js';

const blocks = pageBlocks(pageModel);
const random = () => 0.5;

test('page edit: the page model\'s blocks in oneOf order, and their fields', () => {
  assert.deepEqual(blocks.map((b) => b.name), ['hero', 'feature-grid', 'featured-products']);
  assert.deepEqual(fieldsOf(blocks[0].def), [
    { name: 'heading', type: 'text', required: true, title: 'Heading' },
    { name: 'body', type: 'rich-text', required: false },
    { name: 'image', type: 'image', required: false },
  ]);
  const grid = fieldsOf(blocks[1].def);
  assert.deepEqual(grid[1], { name: 'style', type: 'enum', required: false, values: ['light', 'dark'] });
  assert.deepEqual(grid[2].items, [{ name: 'title', type: 'text', required: false }, { name: 'text', type: 'long-text', required: false }]);
  assert.equal(fieldsOf(blocks[2].def).find((f) => f.name === 'products').type, 'data');
  assert.throws(() => pageBlocks({ type: 'object', properties: { title: { type: 'string' } } }), /isn't a page built from blocks/);
});

test('page edit: which blocks the front door can show on a route', () => {
  const config = {
    pages: {
      '/': {
        path: '/mux/pages/home', types: { saaaaaaa: 'hero' }, templates: { hero: {} }, keys: {},
      },
    },
  };
  assert.deepEqual(shownOn(config, { path: '/mux/pages/home', route: '/' }).types, ['featured-products', 'hero']);
  // found by path when the record's route changed
  assert.deepEqual(shownOn(config, { path: '/mux/pages/home', route: '/x' }).types, ['featured-products', 'hero']);
  const other = shownOn(config, { path: '/mux/pages/new', route: '/new' });
  assert.equal(other.known, true);
  assert.deepEqual(other.types, []);
  assert.match(other.note, /doesn't know \/new/);
  assert.equal(shownOn(null, { path: '/mux/pages/home', route: '/' }).known, false);
});

test('page edit: the page\'s sections as an agent reads them', () => {
  const view = sectionsView(pageData());
  assert.deepEqual(view[0], {
    index: 0, _type: 'hero', _key: 'saaaaaaa', fields: { heading: 'Video, made simple', image: 'https://mux.com/hero.jpg' },
  });
  assert.equal(view[2].pattern, '/mux/patterns/cta');
});

test('page edit: add a block: checked against its model, a fresh key, unknown fields dropped with a note', () => {
  const before = pageData();
  const { data, index, notes } = addBlock(before, blocks, {
    type: 'hero', fields: { heading: '  Launch day ', body: '<p onclick="x()">Hi<script>bad()</script></p>', colour: 'red', _key: 'mine' }, at: 1,
  }, { random });
  assert.equal(index, 1);
  assert.equal(data.sections.length, 4);
  assert.equal(before.sections.length, 3, 'the data passed in is not changed');
  const added = data.sections[1];
  assert.equal(added._type, 'hero');
  assert.match(added._key, /^s[a-z0-9]{7}$/);
  assert.ok(!['saaaaaaa', 'sbbbbbbb', 'sccccccc'].includes(added._key));
  assert.equal(added.heading, 'Launch day');
  assert.equal(added.body, '<p>Hi</p>');
  assert.equal(added.colour, undefined);
  assert.match(notes.join('\n'), /colour: not a field/);
  // an agent's image URL is kept; anything else isn't
  assert.equal(addBlock(before, blocks, { type: 'hero', fields: { heading: 'A', image: 'https://x.test/a.jpg' } }).data.sections[3].image, 'https://x.test/a.jpg');
  assert.match(addBlock(before, blocks, { type: 'hero', fields: { heading: 'A', image: 'javascript:alert(1)' } }).notes.join(), /not an https:\/\/ image URL/);
});

test('page edit: add refuses a block the page doesn\'t have, a missing required field, a bad place', () => {
  assert.throws(() => addBlock(pageData(), blocks, { type: 'carousel', fields: {} }), /"carousel" isn't one of this page's blocks: hero, feature-grid, featured-products/);
  assert.throws(() => addBlock(pageData(), blocks, { type: 'hero', fields: { body: 'x' } }), /needs heading/);
  assert.throws(() => addBlock(pageData(), blocks, { type: 'hero', fields: { heading: 'x' }, at: 9 }), /between 0 and 3/);
  assert.throws(() => addBlock(pageData(), blocks, { type: 'feature-grid', fields: { style: 'neon' } }), /no field this block takes/);
});

test('page edit: a data field is checked against the site\'s sources', () => {
  const sources = [{ id: 'catalog', kind: 'aco', title: 'Catalog' }];
  const ok = addBlock(pageData(), blocks, { type: 'featured-products', fields: { heading: 'Top', products: { source: 'catalog', query: { skus: ['A-1', 'B-2'] } } } }, { sources });
  assert.deepEqual(ok.data.sections[3].products, { source: 'catalog', query: { skus: ['A-1', 'B-2'] } });
  const bad = addBlock(pageData(), blocks, { type: 'featured-products', fields: { heading: 'Top', products: { source: 'nope', query: { skus: ['A'] } } } }, { sources });
  assert.equal(bad.data.sections[3].products, undefined);
  assert.match(bad.notes.join(), /no data source "nope"/);
});

test('page edit: update by index or key; null clears; a pattern placement is noted', () => {
  const { data, index, notes } = updateBlock(pageData(), blocks, { key: 'sbbbbbbb', fields: { heading: 'Why teams pick Mux', style: 'dark', items: null } });
  assert.equal(index, 1);
  assert.deepEqual(data.sections[1], {
    _type: 'feature-grid', _key: 'sbbbbbbb', heading: 'Why teams pick Mux', style: 'dark',
  });
  assert.deepEqual(notes, []);
  assert.throws(() => updateBlock(pageData(), blocks, { index: 0, fields: { heading: null } }), /needs heading/);
  assert.throws(() => updateBlock(pageData(), blocks, { index: 0, key: 'sbbbbbbb', fields: { heading: 'x' } }), /index 0 is saaaaaaa/);
  assert.throws(() => updateBlock(pageData(), blocks, { key: 'szzzzzzz', fields: { heading: 'x' } }), /No block with key szzzzzzz/);
  assert.throws(() => updateBlock(pageData(), blocks, { index: 0, fields: { colour: 'red' } }), /Nothing to change/);
  const placed = updateBlock(pageData(), blocks, { index: 2, fields: { body: '<p>Over</p>' } });
  assert.equal(placed.data.sections[2]._pattern, '/mux/patterns/cta');
  assert.match(placed.notes.join(), /places the pattern \/mux\/patterns\/cta/);
});

test('page edit: remove and move', () => {
  const r = removeBlock(pageData(), { index: 0 });
  assert.deepEqual(r.data.sections.map((s) => s._key), ['sbbbbbbb', 'sccccccc']);
  assert.deepEqual(r.removed, { index: 0, _type: 'hero', _key: 'saaaaaaa' });
  const m = moveBlock(pageData(), { key: 'saaaaaaa', to: 2 });
  assert.deepEqual(m.data.sections.map((s) => s._key), ['sbbbbbbb', 'sccccccc', 'saaaaaaa']);
  assert.throws(() => moveBlock(pageData(), { index: 0, to: 3 }), /between 0 and 2/);
  assert.throws(() => removeBlock({ sections: [] }, { index: 0 }), /no blocks/);
});

test('page edit: composed sections are added after a block, at the end, or replace the page', () => {
  const sections = [{ _type: 'hero', heading: 'One' }, { _type: 'feature-grid', heading: 'Two' }];
  const after = insertSections(pageData(), sections, { mode: 'add', after: 0, random });
  assert.deepEqual(after.added, [1, 2]);
  assert.deepEqual(after.data.sections.map((s) => s.heading), ['Video, made simple', 'One', 'Two', 'Why Mux', '']);
  assert.ok(after.data.sections[1]._key && after.data.sections[1]._key !== after.data.sections[2]._key);
  assert.deepEqual(insertSections(pageData(), sections, { mode: 'add' }).added, [3, 4]);
  const replaced = insertSections(pageData(), sections, { mode: 'replace' });
  assert.deepEqual(replaced.added, [0, 1]);
  assert.equal(replaced.data.sections.length, 2);
  assert.throws(() => insertSections(pageData(), sections, { mode: 'add', after: 7 }), /between 0 and 2/);
});
