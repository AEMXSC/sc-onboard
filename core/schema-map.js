/*
 * Field kinds: the one vocabulary every importer maps into and every model is scored in.
 * A kind becomes a property in the JSON Schema subset Experience Workspace structured content
 * uses (the conventions of AEMXSC/sc-studio's SC Editor and SC Model Editor):
 *
 *   text       { type: string }
 *   long-text  { type: string, x-semantic-type: long-text }
 *   rich-text  { type: string, x-semantic-type: rich-text }       HTML, edited in place
 *   image      { type: string, x-semantic-type: asset, x-asset: { types: [image] } }
 *   url        { type: string, pattern: ^https?:// }
 *   enum       { type: string, enum: [...] }
 *   number     { type: number }
 *   boolean    { type: boolean }
 *   date       { type: string, format: date }
 *   reference  { type: string, x-semantic-type: reference, x-reference: { schemas: [...] } }   a record path
 *   list       { type: array, items: { type: object, properties } }
 */

export const KINDS = Object.freeze([
  'text', 'long-text', 'rich-text', 'image', 'url', 'enum', 'number', 'boolean', 'date', 'reference', 'list',
]);

/** The schema property for one field. `opts`: title, values (enum), schemas (reference), fields (list), required. */
export function propertyFor(kind, opts = {}) {
  const base = opts.title ? { title: opts.title } : {};
  switch (kind) {
    case 'text': return { type: 'string', ...base };
    case 'long-text': return { type: 'string', ...base, 'x-semantic-type': 'long-text' };
    case 'rich-text': return { type: 'string', ...base, 'x-semantic-type': 'rich-text' };
    case 'image': return { type: 'string', ...base, 'x-semantic-type': 'asset', 'x-asset': { types: ['image'] } };
    case 'url': return { type: 'string', ...base, pattern: '^https?://' };
    case 'enum': {
      if (!opts.values?.length) throw new Error(`enum field "${opts.title ?? ''}" needs values`);
      return { type: 'string', ...base, enum: [...opts.values] };
    }
    case 'number': return { type: 'number', ...base };
    case 'boolean': return { type: 'boolean', ...base };
    case 'date': return { type: 'string', ...base, format: 'date' };
    case 'reference': return {
      type: 'string', ...base, 'x-semantic-type': 'reference', 'x-reference': { schemas: [...(opts.schemas ?? [])] },
    };
    case 'list': return { type: 'array', ...base, items: objectSchema(opts.fields ?? {}) };
    default: throw new Error(`unknown field kind "${kind}"`);
  }
}

/** An object schema from { name: { kind, title?, values?, schemas?, fields?, required? } }. */
export function objectSchema(fields, extra = {}) {
  const properties = Object.fromEntries(Object.entries(fields).map(([name, spec]) => [name, propertyFor(spec.kind, spec)]));
  const required = Object.entries(fields).filter(([, spec]) => spec.required).map(([name]) => name);
  return { ...extra, type: 'object', ...(required.length ? { required } : {}), properties };
}

/** The kind of a schema property (the inverse of propertyFor; tolerant of hand-written schemas and of the standard's shared Image). */
export function kindOf(prop = {}) {
  if (prop.type === 'array') return 'list';
  if (/^https:\/\/headless\.adobe\.net\/schemas\/shared\/image\//.test(prop.$ref ?? '')) return 'image';
  const semantic = prop['x-semantic-type'];
  if (semantic === 'rich-text' || semantic === 'markdown') return 'rich-text';
  if (semantic === 'long-text') return 'long-text';
  if (semantic === 'asset' || semantic === 'image') return 'image';
  if (semantic === 'reference') return 'reference';
  if (Array.isArray(prop.enum)) return 'enum';
  if (prop.type === 'number' || prop.type === 'integer') return 'number';
  if (prop.type === 'boolean') return 'boolean';
  if (prop.format === 'date' || prop.format === 'date-time') return 'date';
  if (prop.format === 'uri' || /^\^https/.test(prop.pattern ?? '')) return 'url';
  return 'text';
}

/**
 * Every leaf field of a schema as [pointer, kind]; list items as "items[].question". Lists also list themselves.
 * A list of several models (items: { oneOf: [{ $ref: '#/$defs/hero' }…] }, a page's sections) lists each
 * model's fields once ("sections[].title"); a $ref to no $defs entry throws.
 */
export function leafKinds(schema, prefix = '', root = schema) {
  return Object.entries(schema?.properties ?? {}).flatMap(([name, prop]) => {
    const pointer = `${prefix}${name}`;
    const kind = kindOf(prop);
    if (kind !== 'list') return [[pointer, kind]];
    const variants = Array.isArray(prop.items?.oneOf) ? prop.items.oneOf.map(({ $ref }) => {
      const def = root?.$defs?.[String($ref ?? '').split('/').pop()];
      if (!def) throw new Error(`${pointer}: "${$ref}" is not in $defs`);
      return def;
    }) : [prop.items];
    const seen = new Set();
    return [[pointer, 'list'], ...variants.flatMap((v) => leafKinds(v, `${pointer}[].`, root))
      .filter(([p, k]) => !seen.has(`${p}|${k}`) && seen.add(`${p}|${k}`))];
  });
}

/** The values at a leaf pointer of leafKinds ("sections[].items[].image"), as [data pointer, value]. */
export function valuesAt(data, leaf) {
  const [head, ...rest] = String(leaf).split('[].');
  if (!rest.length) return data?.[head] === undefined ? [] : [[head, data[head]]];
  const list = data?.[head];
  return Array.isArray(list) ? list.flatMap((item, i) => valuesAt(item, rest.join('[].')).map(([p, v]) => [`${head}/${i}/${p}`, v])) : [];
}

/** The schema node at a leaf of leafKinds ("steps[].step"), or undefined. */
export const propAt = (schema, leaf) => leaf.split('[].').reduce((node, part, i) => (i ? node?.items : node)?.properties?.[part], schema);

/**
 * A model's references to another model's records, by shape: { lists: ["steps"] } for lists whose items hold only
 * that reference (steps: [{ step: path }], as a split list), and { other: n } for any other reference to it.
 */
export function referencesTo(schema, name) {
  const lists = [];
  let other = 0;
  for (const [leaf, kind] of leafKinds(schema)) {
    if (kind !== 'reference' || !(propAt(schema, leaf)?.['x-reference']?.schemas ?? []).includes(name)) continue;
    const [list, field, ...rest] = leaf.split('[].');
    if (field && !rest.length && Object.keys(schema.properties?.[list]?.items?.properties ?? {}).length === 1) lists.push(list);
    else other += 1;
  }
  return { lists, other };
}

/** How Studio's bridge edits a kind in place: data-aue-type, or null (edited in the panel). */
export function aueType(kind) {
  if (kind === 'text') return 'text';
  if (kind === 'long-text' || kind === 'rich-text') return 'richtext';
  if (kind === 'image') return 'media';
  return null;
}
