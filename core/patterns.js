/*
 * Patterns: a block kept as its own record and placed on several pages (Uniform's and Contentful's
 * patterns). Pure and isomorphic: the front door merges with it at the edge, EW Headless (by URL) in
 * its drafts, and templates/sc.ts has the same merge for apps (tested to agree).
 *
 *   pattern record  <root>/patterns/<name>, of the page model: { title, sections: [block] }, the block
 *                   { _type, _key, ...fields, 'x-locked'?: [field] }; or any record of the block's own
 *                   model (its data is the block): a record shared by several pages placed as is
 *   placement       a page's entry { _type, _key, _pattern: '<record path>', _hidden?, ...overrides }
 *   merge           the pattern's fields under the entry's: a field the entry leaves empty (missing, '',
 *                   null, []) is the pattern's; a locked one (x-locked) is always the pattern's. The
 *                   entry keeps its own _type, _key, _hidden and _pattern; a pattern of another _type is
 *                   not merged.
 */

export const PATTERNS = 'patterns';
const RECORD_PATH = /^(\/[a-z0-9][a-z0-9-]*)+$/;
const MAX_PATTERNS = 20; // per page: each is one more record to read
const OWN = new Set(['_type', '_key', '_hidden', '_pattern', 'x-locked']);

const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

/** A value that leaves the field to the pattern. */
export const emptyValue = (v) => v === undefined || v === null || v === '' || (Array.isArray(v) && v.length === 0);

/** The record paths a page's sections place, once each, at most MAX_PATTERNS. */
export function patternPaths(sections) {
  const paths = (Array.isArray(sections) ? sections : []).map((s) => s?._pattern).filter((p) => typeof p === 'string' && RECORD_PATH.test(p));
  return [...new Set(paths)].slice(0, MAX_PATTERNS);
}

/** A pattern record's block: the one entry of its sections, or its data (a record of the block's own model). */
export function patternBlock(data) {
  if (!isObject(data)) return null;
  const { sections } = data;
  if (Array.isArray(sections) && sections.length === 1 && isObject(sections[0]) && typeof sections[0]._type === 'string') return sections[0];
  return data;
}

/** The fields a pattern locks: the page can't change them. */
export const lockedFields = (block) => (Array.isArray(block?.['x-locked']) ? block['x-locked'].filter((f) => typeof f === 'string' && !OWN.has(f)) : []);

/** One entry with its pattern's block merged under it (see the header). */
export function mergePattern(entry, block) {
  if (!isObject(entry) || !isObject(block)) return entry;
  if (typeof block._type === 'string' && block._type !== entry._type) return entry;
  const locked = new Set(lockedFields(block));
  const out = { ...entry };
  for (const [field, value] of Object.entries(block)) {
    if (!OWN.has(field) && (locked.has(field) || emptyValue(entry[field]))) out[field] = structuredClone(value);
  }
  return out;
}

/** The sections with each placement merged: patterns is { path: the pattern record's data }. */
export function mergePatterns(sections, patterns) {
  if (!Array.isArray(sections)) return sections;
  return sections.map((s) => (typeof s?._pattern === 'string' && patterns?.[s._pattern] ? mergePattern(s, patternBlock(patterns[s._pattern])) : s));
}

/**
 * A page record's data with its patterns merged; read(paths) gives { path: data } of those it found.
 * Never fails: a pattern that can't be read leaves its entry as it is.
 */
export async function withPatterns(data, read) {
  const paths = patternPaths(data?.sections);
  if (!paths.length) return data;
  try {
    return { ...data, sections: mergePatterns(data.sections, (await read(paths)) ?? {}) };
  } catch {
    return data;
  }
}

/** A page's entry for a block saved as a pattern: its type, key and visibility, and the pattern. */
export const placement = (entry, path) => ({
  _type: entry._type, ...(entry._key ? { _key: entry._key } : {}), ...(entry._hidden === true ? { _hidden: true } : {}), _pattern: path,
});

/** A placed pattern as a plain block again: the merged values, no _pattern. */
export function detached(entry, block) {
  const { _pattern, ...rest } = mergePattern(entry, block); // eslint-disable-line no-unused-vars
  return rest;
}

const slug = (text) => String(text ?? '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
  .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60).replace(/-+$/, '') || 'pattern';

/** A new pattern's record path from its name: <root>/patterns/<slug>, -2, -3… when the name is taken. */
export function patternPath(root, name, taken = []) {
  const base = `${root}/${PATTERNS}/${slug(name)}`;
  const used = new Set(taken);
  let path = base;
  for (let n = 2; used.has(path); n += 1) path = `${base}-${n}`;
  return path;
}

/** A pattern record (DA's { metadata, data }) of a page's block: the page's model, the block alone. */
export function patternRecord({
  title, entry, locked = [], schemaName,
}) {
  const block = Object.fromEntries(Object.entries(entry).filter(([k]) => k !== '_hidden' && k !== '_pattern' && k !== 'x-locked'));
  const lock = locked.filter((f) => typeof f === 'string' && !OWN.has(f));
  return { metadata: { schemaName, title }, data: { title, sections: [{ ...block, ...(lock.length ? { 'x-locked': lock } : {}) }] } };
}
