/*
 * Edits of a page record's blocks, for the MCP page tools (core/page-tools.js). Pure and isomorphic.
 *
 *   record   { title, route, ..., sections: [{ _type, _key, _hidden?, _pattern?, _variants?, ...fields }] }
 *   model    the page model (/.da/forms/schemas/page.html): sections.items.oneOf lists its blocks, each a $def
 *            with a const `_type` (core/pages.js makes them)
 *   values   checked as EW Headless's AI tab checks Claude's (core/compose.js validateFields): unknown fields
 *            dropped with a note, values coerced to the field's type; an agent's image URLs and record paths
 *            are kept, a data field's { source, query } must name one of the site's sources
 *
 * Every edit returns new data (the data passed in is not changed) and notes; a request that can't be done
 * throws with a sentence an agent can act on (status 400).
 */
import { validateFields } from './compose.js';
import { FEATURED_PRODUCTS, normalizeQuery } from './data-sources.js';
import { emptyValue } from './patterns.js';
import { kindOf } from './schema-map.js';

export const MAX_SECTIONS = 60;
/** The blocks the front door draws without an instance on the page to copy (frontdoor/data.js scBlocks.types). */
export const DATA_BLOCKS = [FEATURED_PRODUCTS.properties._type.const];

const fail = (message, status = 400) => Object.assign(new Error(message), { status });
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const sectionsOf = (data) => (Array.isArray(data?.sections) ? data.sections : []);
const withSections = (data, sections) => ({ ...structuredClone(data ?? {}), sections });

/** The page model's blocks, in its oneOf's order: [{ name, title, def }]. */
export function pageBlocks(model) {
  const oneOf = model?.properties?.sections?.items?.oneOf;
  if (!Array.isArray(oneOf)) throw fail('This record isn\'t a page built from blocks: its model has no sections list');
  return oneOf.map((v) => model.$defs?.[String(v?.$ref ?? '').split('/').pop()])
    .filter((def) => typeof def?.properties?._type?.const === 'string')
    .map((def) => ({ name: def.properties._type.const, title: def.title ?? def.properties._type.const, def }));
}

const isData = (prop) => prop?.['x-semantic-type'] === 'data';
const fieldType = (prop) => {
  if (isData(prop)) return 'data';
  if (prop?.type === 'object' || isObject(prop?.properties)) return 'object';
  return kindOf(prop);
};

/** A block's fields as an agent reads them: [{ name, type, required, title?, values?, maxLength?, items? }]. */
export function fieldsOf(def) {
  const required = new Set(def?.required ?? []);
  return Object.entries(def?.properties ?? {}).filter(([name, prop]) => !name.startsWith('_') && isObject(prop) && prop.const === undefined)
    .map(([name, prop]) => {
      const type = fieldType(prop);
      return {
        name,
        type,
        required: required.has(name),
        ...(prop.title && prop.title !== name ? { title: prop.title } : {}),
        ...(type === 'enum' ? { values: prop.enum } : {}),
        ...(prop.maxLength ? { maxLength: prop.maxLength } : {}),
        ...(type === 'list' && isObject(prop.items?.properties) ? { items: fieldsOf(prop.items) } : {}),
      };
    });
}

/**
 * Which blocks the app shows on this page, from the front door's config (KV frontdoor:<host>): a new block is
 * shown by copying an instance of its model on the page (config.pages[route].types and templates), or drawn
 * from scratch for a data block. { known, types?, note? }; known is false with no config.
 */
export function shownOn(config, { path, route }) {
  if (!config) return { known: false, note: 'No front door for this site: whether the app shows each block is unknown' };
  const pages = isObject(config.pages) ? config.pages : {};
  const page = pages[route] ?? Object.values(pages).find((p) => p?.path === path);
  if (!page) return { known: true, types: [], note: `The front door doesn't know ${route || path}: the app shows none of its blocks until the site is applied again with this page` };
  const types = new Set([...Object.values(page.types ?? {}), ...Object.keys(page.templates ?? {}), ...DATA_BLOCKS]);
  return { known: true, types: [...types].filter((t) => typeof t === 'string').sort() };
}

/** The page's blocks as an agent reads them: [{ index, _type, _key, hidden?, pattern?, variants?, fields }]. */
export function sectionsView(data) {
  return sectionsOf(data).map((s, index) => {
    const fields = Object.fromEntries(Object.entries(isObject(s) ? s : {}).filter(([k]) => !k.startsWith('_') && k !== 'x-locked'));
    return {
      index,
      _type: s?._type ?? null,
      _key: s?._key ?? null,
      ...(s?._hidden === true ? { hidden: true } : {}),
      ...(typeof s?._pattern === 'string' ? { pattern: s._pattern } : {}),
      ...(Array.isArray(s?._variants) && s._variants.length ? { variants: s._variants.map((v) => v?.audience).filter(Boolean) } : {}),
      fields,
    };
  });
}

/** A new block's key: "s" and 7 base-36 characters (as EW Headless's newKey), none of `taken`. */
export function newKey(random = Math.random, taken = new Set()) {
  const make = () => `s${Array.from({ length: 7 }, () => Math.floor(random() * 36).toString(36)).join('')}`;
  for (let i = 0; i < 20; i += 1) {
    const key = make();
    if (!taken.has(key)) return key;
  }
  let n = taken.size;
  while (taken.has(`s${n.toString(36).padStart(7, '0')}`)) n += 1;
  return `s${n.toString(36).padStart(7, '0')}`;
}

const keysOf = (sections) => new Set(sections.map((s) => s?._key).filter(Boolean));

/** The block a request names by index or key (both: they must agree). */
function target(sections, { index, key }) {
  if (!sections.length) throw fail('This page has no blocks');
  const hasIndex = index !== undefined && index !== null;
  if (hasIndex && (!Number.isInteger(index) || index < 0 || index >= sections.length)) throw fail(`index must be between 0 and ${sections.length - 1}`);
  const byKey = key ? sections.findIndex((s) => s?._key === key) : -1;
  if (key && byKey < 0) throw fail(`No block with key ${key} on this page (get_page lists them)`);
  if (hasIndex && key && byKey !== index) throw fail(`The block at index ${index} is ${sections[index]?._key ?? 'without a key'}, not ${key}: get_page shows the page as it is now`);
  if (!hasIndex && !key) throw fail('Say which block: its index or its key (get_page lists them)');
  return hasIndex ? index : byKey;
}

/** A data field's { source, query } checked against the site's sources (when known); notes the ones dropped. */
function checkData(def, fields, sources, notes) {
  if (!Array.isArray(sources)) return fields;
  const out = { ...fields };
  for (const [name, prop] of Object.entries(def.properties ?? {})) {
    if (!isData(prop) || out[name] === undefined) continue;
    const source = sources.find((s) => s.id === out[name].source);
    try {
      if (!source) throw new Error(`no data source "${out[name].source}" on this site (search_products names them)`);
      out[name] = { source: source.id, query: normalizeQuery(source, out[name].query) };
    } catch (e) {
      notes.push(`${name}: ${e.message}`);
      delete out[name];
    }
  }
  return out;
}

/** The fields a block needs and hasn't got (a pattern placement has its pattern's). */
const missing = (def, block) => (typeof block._pattern === 'string' ? [] : (def.required ?? []).filter((f) => emptyValue(block[f])));

function blockOf(blocks, type) {
  const block = blocks.find((b) => b.name === type);
  if (!block) throw fail(`"${type}" isn't one of this page's blocks: ${blocks.map((b) => b.name).join(', ')}`);
  return block;
}

/** Adds a block at `at` (default: the end): { data, index, notes }. */
export function addBlock(data, blocks, { type, fields = {}, at } = {}, { random = Math.random, sources } = {}) {
  const sections = sectionsOf(data);
  const block = blockOf(blocks, type);
  if (sections.length >= MAX_SECTIONS) throw fail(`A page holds at most ${MAX_SECTIONS} blocks`);
  const to = at ?? sections.length;
  if (!Number.isInteger(to) || to < 0 || to > sections.length) throw fail(`at must be between 0 and ${sections.length}`);
  if (!isObject(fields)) throw fail('fields must be an object: { fieldName: value }');
  const checked = validateFields(block.def, fields, type, { assets: true });
  const notes = [...checked.dropped];
  const clean = checkData(block.def, checked.fields, sources, notes);
  if (Object.keys(fields).length && !Object.keys(clean).length) throw fail(`Nothing to add: no field this block takes was given (${notes.join('; ')})`);
  const entry = { _type: type, _key: newKey(random, keysOf(sections)), ...clean };
  const need = missing(block.def, entry);
  if (need.length) throw fail(`${type} needs ${need.join(', ')}`);
  const next = [...structuredClone(sections)];
  next.splice(to, 0, entry);
  return { data: withSections(data, next), index: to, notes };
}

/** Changes a block's fields (null or '' clears one): { data, index, notes }. */
export function updateBlock(data, blocks, { index, key, fields } = {}, { sources } = {}) {
  const sections = sectionsOf(data);
  const i = target(sections, { index, key });
  const current = sections[i];
  const block = blockOf(blocks, current?._type);
  if (!isObject(fields) || !Object.keys(fields).length) throw fail('fields must be an object with the fields to change: { fieldName: value }');
  const clears = Object.keys(fields).filter((k) => fields[k] === null || fields[k] === '');
  const sets = Object.fromEntries(Object.entries(fields).filter(([k]) => !clears.includes(k)));
  const checked = validateFields(block.def, sets, current._type, { assets: true });
  const notes = [...checked.dropped];
  const clean = checkData(block.def, checked.fields, sources, notes);
  const known = clears.filter((k) => fieldsOf(block.def).some((f) => f.name === k));
  if (!Object.keys(clean).length && !known.length) throw fail(`Nothing to change: ${notes.join('; ') || 'no field this block takes was given'}`);
  const next = { ...structuredClone(current), ...clean };
  known.forEach((k) => { delete next[k]; });
  const need = missing(block.def, next);
  if (need.length) throw fail(`${current._type} needs ${need.join(', ')}`);
  if (typeof current._pattern === 'string') notes.push(`This block places the pattern ${current._pattern}: these values override it, except fields the pattern locks`);
  if (Array.isArray(current._variants) && current._variants.length) notes.push('Its audience variants were left as they are');
  const out = structuredClone(sections);
  out[i] = next;
  return { data: withSections(data, out), index: i, notes };
}

/** Removes a block: { data, removed: { index, _type, _key } }. */
export function removeBlock(data, { index, key } = {}) {
  const sections = sectionsOf(data);
  const i = target(sections, { index, key });
  const out = structuredClone(sections);
  const [gone] = out.splice(i, 1);
  return { data: withSections(data, out), removed: { index: i, _type: gone?._type ?? null, _key: gone?._key ?? null } };
}

/** Moves a block to index `to`: { data, from, to }. */
export function moveBlock(data, { index, key, to } = {}) {
  const sections = sectionsOf(data);
  const from = target(sections, { index, key });
  if (!Number.isInteger(to) || to < 0 || to >= sections.length) throw fail(`to must be between 0 and ${sections.length - 1}`);
  const out = structuredClone(sections);
  const [moved] = out.splice(from, 1);
  out.splice(to, 0, moved);
  return { data: withSections(data, out), from, to };
}

/**
 * Composed blocks (already checked, core/compose.js) onto the page, each with a fresh key: replace puts them
 * in place of all the page's blocks; add after the block at `after`, else at the end. { data, added: [index] }.
 */
export function insertSections(data, sections, { mode = 'add', after, random = Math.random } = {}) {
  const current = mode === 'replace' ? [] : structuredClone(sectionsOf(data));
  if (after !== undefined && after !== null && mode !== 'replace' && (!Number.isInteger(after) || after < 0 || after >= current.length)) {
    throw fail(current.length ? `after_index must be between 0 and ${current.length - 1}` : 'after_index: this page has no blocks yet; leave it out');
  }
  const start = mode === 'replace' ? 0 : (after ?? current.length - 1) + 1;
  if (current.length + sections.length > MAX_SECTIONS) throw fail(`A page holds at most ${MAX_SECTIONS} blocks`);
  const taken = keysOf(sectionsOf(data));
  const entries = sections.map(({ _type, _key, ...fields }) => {
    const k = newKey(random, taken);
    taken.add(k);
    return { _type, _key: k, ...fields };
  });
  current.splice(start, 0, ...entries);
  return { data: withSections(data, current), added: entries.map((_, i) => start + i) };
}

/** The required fields a set of blocks leaves empty, as notes. */
export function missingNotes(blocks, sections, indexes) {
  return indexes.flatMap((i) => {
    const s = sections[i];
    const block = blocks.find((b) => b.name === s?._type);
    const need = block ? missing(block.def, s) : [];
    return need.length ? [`block ${i} (${s._type}) still needs ${need.join(', ')}`] : [];
  });
}
