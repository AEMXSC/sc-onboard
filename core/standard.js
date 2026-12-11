/*
 * The Structured Content standard (the SC SDK's document schema, @adobe/da-sc-sdk 0.9.0;
 * docs/schema-standard.md): models and records as Apply writes them with `schema: "standard"`.
 *
 *   model   { $schema, title, type: object, properties: { metadata: shared Metadata, data },
 *             required: [metadata, data], additionalProperties: false, $defs?, x-…? }
 *   image   { title, $ref: shared Image 1.1.0 }; its value { src, alt? }, alt from the record's
 *           "<field>Alt" (which stays, as the app's bindings use it)
 *   titles  on every node: a field's from its key, a list item's from its list
 *
 * Kept as they are, as the standard has nothing for them yet: references (a record path,
 * x-semantic-type "reference") and the page model (its sections are a list of several models,
 * items.oneOf), whose data is only wrapped.
 */
import { kindOf, leafKinds, valuesAt } from './schema-map.js';

export const METADATA_REF = 'https://headless.adobe.net/schemas/shared/metadata/versions/1.0.0';
export const IMAGE_REF = 'https://headless.adobe.net/schemas/shared/image/versions/1.1.0';
const DRAFT = 'https://json-schema.org/draft/2020-12/schema';

/** "authorName", "author-name" → "Author name". */
export function titleOf(key) {
  const words = String(key).replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[-_]+/g, ' ').trim().toLowerCase();
  return words ? `${words[0].toUpperCase()}${words.slice(1)}` : 'Field';
}

/** Whether a data schema has a list of several models (the page model's sections). */
const isPageModel = (schema) => Object.values(schema?.properties ?? {}).some((p) => Array.isArray(p?.items?.oneOf));

/** A data schema node in the standard: images as the shared Image, a title on every node. */
function standardNode(prop, title) {
  const named = prop.title ?? title;
  if (kindOf(prop) === 'image') return { title: named, ...(prop.description ? { description: prop.description } : {}), $ref: IMAGE_REF };
  const out = { ...prop, title: named };
  if (prop.properties) out.properties = Object.fromEntries(Object.entries(prop.properties).map(([k, v]) => [k, standardNode(v, titleOf(k))]));
  if (prop.items) out.items = standardNode(prop.items, `${named} item`);
  return out;
}

/** A model's schema as a document schema of the standard. */
export function standardSchema(model) {
  const { $defs, $schema, title, ...rest } = model.schema;
  const annotations = Object.fromEntries(Object.entries(rest).filter(([k]) => k.startsWith('x-')));
  const data = Object.fromEntries(Object.entries(rest).filter(([k]) => !k.startsWith('x-')));
  const body = isPageModel(model.schema) ? data : standardNode(data, 'Data');
  return {
    $schema: DRAFT,
    title: model.title ?? title,
    type: 'object',
    properties: { metadata: { title: 'Metadata', $ref: METADATA_REF }, data: { ...body, title: 'Data' } },
    required: ['metadata', 'data'],
    additionalProperties: false,
    ...($defs ? { $defs } : {}),
    ...annotations,
  };
}

/** Whether a schema is a document schema of the standard (its root metadata is the shared Metadata). */
export const isDocumentSchema = (schema) => String(schema?.properties?.metadata?.$ref ?? '').startsWith('https://headless.adobe.net/schemas/shared/metadata/versions/');

/**
 * A stored model as a data schema, as the page tools and the importer's schema code read it: a
 * document schema of the standard is unwrapped (data's fields, with the root's title, $defs and
 * x- annotations; as SC Studio's metadata-schema.js dataSchemaOf); any other schema is as it is.
 */
export function dataSchemaOf(schema) {
  if (!isDocumentSchema(schema)) return schema;
  const { properties: { data }, $defs, title } = schema;
  const annotations = Object.fromEntries(Object.entries(schema).filter(([k]) => k.startsWith('x-')));
  return { ...data, title: title ?? data.title, ...($defs ? { $defs } : {}), ...annotations };
}

/** Sets a value at a pointer ("items/0/image"); undefined removes it. */
function setAt(data, pointer, value) {
  const keys = pointer.split('/');
  const parent = keys.slice(0, -1).reduce((node, k) => node[k], data);
  const last = keys.at(-1);
  if (value === undefined) delete parent[last];
  else parent[last] = value;
}

/** A record's data as its standard model holds it: images as { src, alt? }; an empty image is left out. */
export function standardRecord(model, data) {
  if (isPageModel(model.schema)) return data;
  const out = structuredClone(data);
  for (const [leaf, kind] of leafKinds(model.schema)) {
    if (kind !== 'image') continue;
    for (const [pointer, value] of valuesAt(out, leaf)) {
      if (typeof value !== 'string') continue; // already { src, alt }
      const alt = valuesAt(out, `${leaf}Alt`).find(([p]) => p === `${pointer}Alt`)?.[1];
      setAt(out, pointer, value ? { src: value, ...(typeof alt === 'string' && alt ? { alt } : {}) } : undefined);
    }
  }
  return out;
}
