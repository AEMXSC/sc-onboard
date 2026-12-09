import { withDataBlock } from '../../core/data-sources.js';

/* A page model and record like onboard-mux3's, for the page tools' tests. */
export const pageModel = withDataBlock({
  type: 'object',
  properties: {
    title: { type: 'string' },
    route: { type: 'string' },
    sections: { type: 'array', items: { oneOf: [{ $ref: '#/$defs/hero' }, { $ref: '#/$defs/feature-grid' }] } },
  },
  $defs: {
    hero: {
      type: 'object',
      title: 'Hero',
      required: ['heading'],
      properties: {
        _type: { type: 'string', const: 'hero', readOnly: true },
        heading: { type: 'string', title: 'Heading' },
        body: { type: 'string', 'x-semantic-type': 'rich-text' },
        image: { type: 'string', 'x-semantic-type': 'asset', 'x-asset': { types: ['image'] } },
        _key: { type: 'string' },
        _hidden: { type: 'boolean' },
      },
    },
    'feature-grid': {
      type: 'object',
      title: 'Feature grid',
      properties: {
        _type: { type: 'string', const: 'feature-grid', readOnly: true },
        heading: { type: 'string' },
        style: { type: 'string', enum: ['light', 'dark'] },
        items: { type: 'array', items: { type: 'object', properties: { title: { type: 'string' }, text: { type: 'string', 'x-semantic-type': 'long-text' } } } },
        _key: { type: 'string' },
      },
    },
  },
});

export const pageData = () => ({
  title: 'Home',
  route: '/',
  sections: [
    { _type: 'hero', _key: 'saaaaaaa', heading: 'Video, made simple', image: 'https://mux.com/hero.jpg' },
    { _type: 'feature-grid', _key: 'sbbbbbbb', heading: 'Why Mux', items: [{ title: 'Fast', text: 'Very' }] },
    { _type: 'hero', _key: 'sccccccc', _pattern: '/mux/patterns/cta', heading: '' },
  ],
});
