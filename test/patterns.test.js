import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  detached, emptyValue, lockedFields, mergePattern, mergePatterns, patternBlock, patternPath, patternPaths, patternRecord, placement, withPatterns,
} from '../core/patterns.js';

const promo = {
  title: 'Spring promo',
  sections: [{ _type: 'banner', _key: 'sP', title: 'Spring sale', text: 'Up to 30% off', cta: 'Shop now', links: ['/sale'], 'x-locked': ['cta', '_key'] }],
};

test('mergePattern: the pattern under the entry; an empty field is the pattern\'s, a locked one always; the entry keeps its own keys', () => {
  const entry = { _type: 'banner', _key: 'sA', _pattern: '/r/patterns/promo', _hidden: true, title: 'Spring sale: Canada', text: '', cta: 'Buy', links: [] };
  assert.deepEqual(mergePattern(entry, patternBlock(promo)), {
    _type: 'banner', _key: 'sA', _pattern: '/r/patterns/promo', _hidden: true, title: 'Spring sale: Canada', text: 'Up to 30% off', cta: 'Shop now', links: ['/sale'],
  });
  const merged = mergePattern({ _type: 'banner', _pattern: '/r/patterns/promo' }, patternBlock(promo));
  merged.links.push('/x');
  assert.deepEqual(promo.sections[0].links, ['/sale'], 'a copy: the pattern is never changed');
  assert.deepEqual(mergePattern({ _type: 'hero', _pattern: '/p', title: 'Hi' }, patternBlock(promo)), { _type: 'hero', _pattern: '/p', title: 'Hi' }, 'another type: not merged');
  assert.equal(mergePattern(null, promo), null);
});

test('patternBlock: a pattern record of the page model (one block), or a record of the block\'s own model', () => {
  assert.equal(patternBlock(promo), promo.sections[0]);
  const shared = { name: 'Phone', number: '+1 555' };
  assert.equal(patternBlock(shared), shared);
  assert.deepEqual(mergePattern({ _type: 'us-phone', _key: 'k', _pattern: '/r/contact/phone' }, patternBlock(shared)), { _type: 'us-phone', _key: 'k', _pattern: '/r/contact/phone', name: 'Phone', number: '+1 555' });
  assert.equal(patternBlock(null), null);
  assert.deepEqual(lockedFields(promo.sections[0]), ['cta'], 'its own keys are never locked');
  assert.deepEqual(lockedFields({ 'x-locked': 'cta' }), []);
});

test('mergePatterns and withPatterns: each placement merged from the records read; a missing or failing pattern leaves the entry', async () => {
  const sections = [{ _type: 'hero', _key: 'a', title: 'Hi' }, { _type: 'banner', _key: 'b', _pattern: '/r/patterns/promo' }, { _type: 'banner', _key: 'c', _pattern: '/r/patterns/gone' }];
  assert.deepEqual(mergePatterns(sections, { '/r/patterns/promo': promo }).map((s) => s.title), ['Hi', 'Spring sale', undefined]);
  assert.equal(mergePatterns(undefined, {}), undefined);
  assert.deepEqual(patternPaths([...sections, { _pattern: '/r/patterns/promo' }, { _pattern: 'https://evil.example/x' }, { _pattern: 3 }, null]), ['/r/patterns/promo', '/r/patterns/gone']);
  assert.equal(patternPaths(Array.from({ length: 30 }, (_, i) => ({ _pattern: `/r/p/${i}` }))).length, 20, 'at most 20 a page');

  const asked = [];
  const page = await withPatterns({ title: 'Home', sections }, async (paths) => { asked.push(paths); return { '/r/patterns/promo': promo }; });
  assert.deepEqual(asked, [['/r/patterns/promo', '/r/patterns/gone']]);
  assert.equal(page.sections[1].text, 'Up to 30% off');
  assert.equal(page.title, 'Home');
  const plain = { sections: [{ _type: 'hero' }] };
  assert.equal(await withPatterns(plain, () => assert.fail('nothing to read')), plain);
  const failing = { sections };
  assert.equal(await withPatterns(failing, async () => { throw new Error('down'); }), failing);
  assert.equal(emptyValue(0), false, 'zero and false are values');
  assert.equal(emptyValue(false), false);
});

test('saving a block as a pattern: its record, the page\'s placement, a free path; detaching gives the block back', () => {
  const entry = { _type: 'banner', _key: 'sA', _hidden: true, title: 'Spring sale', text: 'Up to 30% off' };
  assert.deepEqual(patternRecord({ title: 'Spring promo', entry, locked: ['title', '_key'], schemaName: 'page' }), {
    metadata: { schemaName: 'page', title: 'Spring promo' },
    data: { title: 'Spring promo', sections: [{ _type: 'banner', _key: 'sA', title: 'Spring sale', text: 'Up to 30% off', 'x-locked': ['title'] }] },
  });
  assert.equal('x-locked' in patternRecord({ title: 'x', entry, schemaName: 'page' }).data.sections[0], false);
  assert.deepEqual(placement(entry, '/r/patterns/spring-promo'), { _type: 'banner', _key: 'sA', _hidden: true, _pattern: '/r/patterns/spring-promo' });
  assert.equal(patternPath('/r', 'Spring promo!'), '/r/patterns/spring-promo');
  assert.equal(patternPath('/r', 'Spring promo', ['/r/patterns/spring-promo', '/r/patterns/spring-promo-2']), '/r/patterns/spring-promo-3');
  assert.equal(patternPath('/r', '¡¡'), '/r/patterns/pattern');
  assert.deepEqual(detached({ _type: 'banner', _key: 'sA', _pattern: '/r/patterns/promo', title: 'Mine' }, patternBlock(promo)), {
    _type: 'banner', _key: 'sA', title: 'Mine', text: 'Up to 30% off', cta: 'Shop now', links: ['/sale'],
  });
});
