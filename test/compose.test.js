import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  COMPOSE_MAX_BLOCKS, composeInput, composePage, composeRequest, readAnswer, validateSections,
} from '../core/compose.js';

const blocks = [
  {
    name: 'hero',
    title: 'Hero',
    schema: {
      type: 'object',
      properties: {
        heading: { type: 'string', title: 'Heading', maxLength: 40 },
        body: { type: 'string', 'x-semantic-type': 'rich-text' },
        image: { type: 'string', 'x-semantic-type': 'asset', 'x-asset': { types: ['image'] } },
        href: { type: 'string', pattern: '^https?://' },
      },
    },
  },
  {
    name: 'faq',
    title: 'FAQ',
    schema: {
      type: 'object',
      properties: {
        heading: { type: 'string' },
        open: { type: 'boolean' },
        count: { type: 'number' },
        style: { type: 'string', enum: ['plain', 'boxed'] },
        items: {
          type: 'array',
          items: { type: 'object', properties: { question: { type: 'string' }, answer: { type: 'string', 'x-semantic-type': 'long-text' } } },
        },
        tags: { type: 'array', items: { type: 'string' } },
        related: { type: 'string', 'x-semantic-type': 'reference' },
      },
    },
  },
];

const input = (over = {}) => composeInput({
  org: 'aemxsc', site: 'onboard-mux3', path: '/mux/pages/home', prompt: 'A spring sale landing page', blocks, page: { title: 'Home', route: '/' }, mode: 'replace', ...over,
});

test('compose: unknown blocks and fields are dropped, _key never kept', () => {
  const { sections, dropped } = validateSections({
    sections: [
      { _type: 'carousel', heading: 'Spin' },
      { _type: 'hero', _key: 'sAAAAAAA', heading: 'Spring sale', colour: 'red' },
      'not a block',
    ],
  }, blocks);
  assert.deepEqual(sections, [{ _type: 'hero', heading: 'Spring sale' }]);
  assert.equal(dropped.length, 3);
  assert.match(dropped.join('\n'), /carousel/);
  assert.match(dropped.join('\n'), /colour/);
  assert.doesNotMatch(dropped.join('\n'), /_key/);
});

test('compose: values are coerced to the schema, or left out', () => {
  const { sections, dropped } = validateSections({
    sections: [{
      _type: 'faq', heading: 2026, open: 'true', count: '3', style: 'neon', related: '/mux/faq', tags: ['a', 7, { x: 1 }],
    }, {
      _type: 'faq', heading: { text: 'no' }, open: 'maybe', count: 'many', style: 'boxed',
    }],
  }, blocks);
  assert.deepEqual(sections[0], {
    _type: 'faq', heading: '2026', open: true, count: 3, tags: ['a', '7'],
  });
  assert.deepEqual(sections[1], { _type: 'faq', style: 'boxed' });
  ['style', 'related', 'heading', 'open', 'count'].forEach((f) => assert.match(dropped.join('\n'), new RegExp(f)));
});

test('compose: nested arrays of objects are checked item by item', () => {
  const { sections, dropped } = validateSections({
    sections: [{
      _type: 'faq',
      items: [
        { question: 'Is it on sale?', answer: 'Yes, <b>40%</b> off', extra: 'x' },
        'stray',
        { nope: 1 },
        { question: 'When?', answer: 'Until May' },
      ],
    }],
  }, blocks);
  assert.deepEqual(sections[0].items, [
    { question: 'Is it on sale?', answer: 'Yes, 40% off' },
    { question: 'When?', answer: 'Until May' },
  ]);
  assert.match(dropped.join('\n'), /extra/);
});

test('compose: images and non-matching links are left for the author; HTML only in rich text, made safe', () => {
  const { sections, dropped } = validateSections({
    sections: [{
      _type: 'hero',
      heading: '<h1>Spring</h1> sale',
      body: '<p onclick="x()">Save <strong>big</strong></p><script>alert(1)</script><a href="javascript:alert(1)">go</a><a href="https://mux.com/sale" target="_blank">sale</a>',
      image: 'https://example.com/spring.jpg',
      href: '/sale',
    }],
  }, blocks);
  assert.equal(sections[0].heading, 'Spring sale');
  assert.equal(sections[0].body, '<p>Save <strong>big</strong></p><a>go</a><a href="https://mux.com/sale">sale</a>');
  assert.equal('image' in sections[0], false);
  assert.equal('href' in sections[0], false);
  assert.match(dropped.join('\n'), /image/);
  assert.match(dropped.join('\n'), /href/);
});

test('compose: lengths, list items and blocks are capped', () => {
  const many = Array.from({ length: COMPOSE_MAX_BLOCKS + 3 }, (_, i) => ({ _type: 'hero', heading: `Block ${i} ${'x'.repeat(100)}` }));
  const { sections, dropped } = validateSections({ sections: many }, blocks);
  assert.equal(sections.length, COMPOSE_MAX_BLOCKS);
  assert.equal(sections[0].heading.length, 40); // the field's own maxLength
  assert.match(dropped.join('\n'), /3 more blocks/);
  const long = validateSections({ sections: [{ _type: 'faq', heading: 'y'.repeat(10000), items: Array.from({ length: 50 }, () => ({ question: 'q' })) }] }, blocks).sections[0];
  assert.ok(long.heading.length <= 2000);
  assert.ok(long.items.length <= 20);
});

test('compose: an answer of the wrong shape is no sections, not an error', () => {
  assert.deepEqual(validateSections(null, blocks).sections, []);
  assert.deepEqual(validateSections({ sections: 'hero' }, blocks).sections, []);
  assert.deepEqual(validateSections([{ _type: 'hero', heading: 'Bare list' }], blocks).sections, [{ _type: 'hero', heading: 'Bare list' }]);
});

test('compose: the answer is read from text, with or without a code fence', () => {
  assert.deepEqual(readAnswer('{"sections":[]}'), { sections: [] });
  assert.deepEqual(readAnswer('Here it is:\n```json\n{"sections":[{"_type":"hero"}]}\n```'), { sections: [{ _type: 'hero' }] });
  assert.throws(() => readAnswer('Sorry, I cannot.'), /wasn't JSON/);
});

test('compose: the input is checked at the boundary', () => {
  assert.throws(() => input({ prompt: '  ' }), /Describe the page/);
  assert.throws(() => input({ blocks: [] }), /no blocks/);
  assert.throws(() => input({ org: '../x' }), /org/);
  assert.equal(input({ mode: 'whatever' }).mode, 'replace');
  assert.equal(input({ mode: 'add' }).mode, 'add');
  assert.equal(input({ prompt: 'p'.repeat(5000) }).prompt.length, 2000);
  // a block's own markers and fixed values aren't the model's to write
  const own = input({ blocks: [{ name: 'hero', schema: { properties: { _type: { const: 'hero' }, _key: { type: 'string' }, _hidden: { type: 'boolean' }, kind: { const: 'x' }, heading: { type: 'string' } } } }] });
  assert.deepEqual(Object.keys(own.blocks[0].schema.properties), ['heading']);
  assert.equal(own.blocks[0].title, 'hero');
});

test('compose: the request names only the given blocks and their fields', () => {
  const req = composeRequest(input(), { model: 'm' });
  assert.equal(req.model, 'm');
  assert.match(req.system, /JSON only/);
  assert.match(req.system, /"hero"/);
  assert.match(req.system, /"faq"/);
  assert.match(req.system, /question/);
  assert.doesNotMatch(req.system, /carousel|_key"?:/);
  assert.match(req.system, /at most 8/i);
  assert.match(req.messages[0].content, /A spring sale landing page/);
  assert.match(req.messages[0].content, /Home/);
  const one = composeRequest(input({ blocks: [blocks[0]] }), { model: 'm' });
  assert.doesNotMatch(one.system, /"faq"/);
});

test('compose: one Messages API call, its answer validated; failures say what happened', async () => {
  const calls = [];
  const fetchFn = async (url, init) => {
    calls.push({ url, init });
    return Response.json({
      content: [{ type: 'text', text: JSON.stringify({ sections: [{ _type: 'hero', heading: 'Spring', _key: 'x' }, { _type: 'ghost' }] }) }],
      usage: { input_tokens: 10, output_tokens: 5 },
    });
  };
  const r = await composePage(input(), { apiKey: 'k', fetchFn, model: 'm' });
  assert.deepEqual(r.sections, [{ _type: 'hero', heading: 'Spring' }]);
  assert.equal(r.dropped.length, 1);
  assert.equal(calls[0].url, 'https://api.anthropic.com/v1/messages');
  assert.equal(calls[0].init.headers['x-api-key'], 'k');
  assert.ok(calls[0].init.signal);
  assert.equal(JSON.parse(calls[0].init.body).model, 'm');

  await assert.rejects(composePage(input(), { fetchFn }), /No AI key/);
  const failing = async () => Response.json({ error: { message: 'overloaded' } }, { status: 529 });
  await assert.rejects(composePage(input(), { apiKey: 'k', fetchFn: failing }), (e) => e.status === 502 && /overloaded/.test(e.message));
  const prose = async () => Response.json({ content: [{ type: 'text', text: 'No.' }] });
  await assert.rejects(composePage(input(), { apiKey: 'k', fetchFn: prose }), /wasn't JSON/);
});

test('compose: the hosted route refuses another org, a large body and non-JSON before asking anyone', async () => {
  const { compose } = await import('../hosted/compose.js');
  const env = { ORG: 'aemxsc', ANTHROPIC_API_KEY: '' };
  const post = (body) => new Request('https://x/api/compose', { method: 'POST', body });
  const body = (over) => JSON.stringify({
    org: 'aemxsc', site: 's', path: '/p', prompt: 'p', blocks, ...over,
  });
  await assert.rejects(compose(post(body({ org: 'other' })), env), (e) => e.status === 403);
  await assert.rejects(compose(post('x'.repeat(300 * 1024)), env), (e) => e.status === 413);
  await assert.rejects(compose(post('{nope'), env), (e) => e.status === 400);
  await assert.rejects(compose(post(body()), env), (e) => e.status === 503);
});

test('compose: a slow answer times out with a clear error', async () => {
  const hang = (url, init) => new Promise((resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
  });
  await assert.rejects(composePage(input(), { apiKey: 'k', fetchFn: hang, timeoutMs: 20 }), (e) => e.status === 504 && /took longer than/.test(e.message));
});
