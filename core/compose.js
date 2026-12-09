/*
 * A page from a sentence (EW Headless's AI tab): the author's prompt and the page's blocks go to Claude,
 * which answers with a `sections` list; this module builds that request and checks the answer before
 * anything reaches a page. Pure and isomorphic (fetch is injected); hosted/compose.js serves it.
 *
 *   input    { org, site, path, prompt, blocks: [{ name, title, schema }], page: { title, route }, mode }
 *            a block's name is its `_type`; its schema the $def's object schema (its `_`-fields and fixed
 *            values are not the model's to write, and are taken out)
 *   answer   { sections: [{ _type, ...fields }] }, never trusted: unknown blocks and fields are dropped,
 *            values coerced to the field's type or left out, images and references left for the author,
 *            HTML kept (made safe) in rich-text fields only, lengths and counts capped
 *   result   { sections, dropped: ['<why>'…], usage, model }
 */
import { REVIEW_MODEL } from './review-api.js';
import { kindOf } from './schema-map.js';

export const COMPOSE_MODEL = REVIEW_MODEL;
export const COMPOSE_MAX_BLOCKS = 8;
export const COMPOSE_TIMEOUT_MS = 40000;
const MAX_PROMPT = 2000;
const MAX_TEXT = 2000;
const MAX_RICH = 8000;
const MAX_ITEMS = 20;
const MAX_CATALOG = 60;
const SLUG = /^[a-z0-9][a-z0-9-]*$/i;
const RICH_TAGS = new Set(['p', 'br', 'strong', 'b', 'em', 'i', 'u', 'ul', 'ol', 'li', 'a', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote']);
const SAFE_HREF = /^(https?:\/\/|\/(?!\/)|#|mailto:)/i;
const RECORD_PATH = /^(\/[a-z0-9][a-z0-9-]*)+$/;

const fail = (message, status = 400) => Object.assign(new Error(message), { status });
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const short = (v, n) => String(v ?? '').trim().slice(0, n);

/** A field the model may write: not a block's own marker (`_type`, `_key`, `_hidden`…), not a fixed value. */
const writable = ([name, prop]) => !name.startsWith('_') && isObject(prop) && prop.const === undefined;

/** The request's body, checked: what the hosted API accepts, or an error that says what's missing. */
export function composeInput(body = {}) {
  const { org, site, path } = body ?? {};
  if (!SLUG.test(org ?? '')) throw fail('Send the page\'s org');
  if (!SLUG.test(site ?? '')) throw fail('Send the page\'s site');
  if (typeof path !== 'string' || !path.startsWith('/')) throw fail('Send the page record\'s path');
  const prompt = short(body.prompt, MAX_PROMPT);
  if (!prompt) throw fail('Describe the page you want');
  const blocks = (Array.isArray(body.blocks) ? body.blocks : [])
    .filter((b) => isObject(b) && SLUG.test(b.name ?? ''))
    .slice(0, MAX_CATALOG)
    .map((b) => ({
      name: b.name,
      title: short(b.title, 80) || b.name,
      schema: { type: 'object', properties: Object.fromEntries(Object.entries(b.schema?.properties ?? {}).filter(writable)) },
    }));
  if (!blocks.length) throw fail('This page has no blocks to build from');
  const page = { title: short(body.page?.title, 200), route: short(body.page?.route, 200) };
  return {
    org, site, path, prompt, blocks, page, mode: body.mode === 'add' ? 'add' : 'replace',
  };
}

/** How a field is described to the model; '' for one it must leave out (images, references). */
function describe(prop) {
  const kind = kindOf(prop);
  if (kind === 'image' || kind === 'reference') return '';
  if (prop.type === 'object' || isObject(prop.properties)) return fieldsOf(prop);
  const max = prop.maxLength ? `, at most ${prop.maxLength} characters` : '';
  switch (kind) {
    case 'list': {
      const item = describe(prop.items ?? {});
      return item ? `list of ${item}` : '';
    }
    case 'rich-text': return `rich text (HTML: p, strong, em, ul, ol, li, a)${max}`;
    case 'long-text': return `long text${max}`;
    case 'url': return 'link (https://…)';
    case 'enum': return `one of ${prop.enum.map((v) => JSON.stringify(v)).join(', ')}`;
    case 'date': return 'date (YYYY-MM-DD)';
    case 'number': case 'boolean': return kind;
    default: return `text${max}`;
  }
}

function fieldsOf(schema) {
  const fields = Object.entries(schema?.properties ?? {}).filter(writable)
    .map(([name, prop]) => [name, describe(prop)]).filter(([, d]) => d);
  return `{ ${fields.map(([name, d]) => `"${name}": ${d}`).join('; ')} }`;
}

/** The Messages API request: a strict system prompt naming only these blocks, and the author's words. */
export function composeRequest(input, { model = COMPOSE_MODEL } = {}) {
  const catalog = input.blocks.map((b) => `- "${b.name}" (${b.title}): ${fieldsOf(b.schema)}`).join('\n');
  const system = `You build web pages for Experience Workspace from an author's request, using only the page's own blocks.
Answer with JSON only: no prose, no code fence. The shape: {"sections":[{"_type":"<block name>", ...fields}]}.
Rules:
- Use only the blocks listed below, each by its name in "_type", and only the fields listed for it, with the types shown. No other keys (no _key).
- At most ${COMPOSE_MAX_BLOCKS} blocks, in the order they appear on the page.
- Write real copy for the request, in the brand voice of the site the page belongs to: concrete, short, no placeholder text.
- Plain text in every field; HTML only in rich text fields.
- Never write an image URL and leave out every field not listed (images and references are the author's to choose).
- A link field takes a full https:// URL; leave it out when you don't know one.
Blocks:
${catalog}`;
  const where = input.mode === 'add'
    ? 'These blocks are added to the page\'s existing ones.'
    : 'These blocks replace the page\'s blocks.';
  const content = `The page: "${input.page.title || input.path}"${input.page.route ? ` at ${input.page.route}` : ''} on the site ${input.org}/${input.site}. ${where}
The author's request: ${input.prompt}`;
  return {
    model, max_tokens: 4000, system, messages: [{ role: 'user', content }],
  };
}

/** The model's JSON, from its text: bare, in a code fence, or between the first { and the last }. */
export function readAnswer(text) {
  const s = String(text ?? '').trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(s)?.[1];
  const braces = s.includes('{') ? s.slice(s.indexOf('{'), s.lastIndexOf('}') + 1) : '';
  for (const candidate of [s, fenced, braces]) {
    try {
      if (candidate) return JSON.parse(candidate);
    } catch { /* the next form */ }
  }
  throw fail('The AI answer wasn\'t JSON; try again', 502);
}

/** Rich text kept to a few tags, no attributes but a safe link's href, nothing scripted. */
function safeHtml(html) {
  return html
    .replace(/<(script|style|iframe|object|embed|template|noscript|svg|math)\b[\s\S]*?(<\/\1\s*>|$)/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<\/?([a-z][a-z0-9]*)\b([^>]*)>/gi, (tag, name, attrs) => {
      const n = name.toLowerCase();
      if (!RICH_TAGS.has(n)) return '';
      if (tag.startsWith('</')) return `</${n}>`;
      const href = n === 'a' ? /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attrs) : null;
      const url = href ? (href[1] ?? href[2]).trim() : '';
      return url && SAFE_HREF.test(url) ? `<a href="${url.replace(/"/g, '&quot;')}">` : `<${n}>`;
    })
    .replace(/<(?![a-z/])/gi, '&lt;');
}

const plain = (s, keepLines) => {
  const t = s.replace(/<[^>]*>/g, '');
  return keepLines ? t.replace(/[ \t]+/g, ' ').trim() : t.replace(/\s+/g, ' ').trim();
};

function matches(pattern, s) {
  try {
    return new RegExp(pattern).test(s);
  } catch {
    return true; // a pattern the engine can't read is the form's to check
  }
}

/** An image URL or a record path an agent gave (opts.assets), as is, or undefined. */
function asset(kind, v) {
  const s = typeof v === 'string' ? v.trim() : '';
  if (kind === 'image') return /^https:\/\/[^\s"<>]+$/.test(s) || /^(\/[\w.-]+)+$/.test(s) ? s : undefined;
  return RECORD_PATH.test(s) ? s : undefined;
}

/**
 * One value as its field takes it, or undefined (with the reason in `dropped`, unless it was just empty).
 * opts.assets: keep image URLs and references (a person's or an agent's exact values; never Claude's).
 */
function coerce(prop, v, at, dropped, opts) {
  const leave = (why) => { dropped.push(`${at}: ${why}`); return undefined; };
  if (v === null || v === undefined || v === '') return undefined;
  const kind = kindOf(prop);
  if ((kind === 'image' || kind === 'reference') && opts.assets) {
    return asset(kind, v) ?? leave(kind === 'image' ? 'not an https:// image URL' : 'not a record path (/root/folder/name)');
  }
  if (kind === 'image') return leave('images are left for the author');
  if (kind === 'reference') return leave('references are left for the author');
  if (prop.type === 'object' || isObject(prop.properties)) return entry(prop, v, at, dropped, opts);
  if (kind === 'list') return list(prop, v, at, dropped, opts);
  if (kind === 'number') {
    const n = typeof v === 'number' ? v : (typeof v === 'string' && v.trim() ? Number(v) : NaN);
    return Number.isFinite(n) ? n : leave('not a number');
  }
  if (kind === 'boolean') {
    if (typeof v === 'boolean') return v;
    return v === 'true' || v === 'false' ? v === 'true' : leave('not true or false');
  }
  if (typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean') return leave('not text');
  const raw = String(v);
  const s = kind === 'rich-text' ? safeHtml(raw).trim() : plain(raw, kind === 'long-text');
  if (!s) return undefined;
  if (kind === 'enum' && !prop.enum.includes(s)) return leave(`not one of ${prop.enum.join(', ')}`);
  if (kind === 'date' && !/^\d{4}-\d{2}-\d{2}/.test(s)) return leave('not a date');
  if (kind === 'url' && !(prop.pattern ? matches(prop.pattern, s) : /^https?:\/\//.test(s))) return leave('not a link this field takes');
  if (kind !== 'url' && prop.pattern && !matches(prop.pattern, s)) return leave('not in the form this field takes');
  return s.slice(0, Math.min(prop.maxLength ?? Infinity, kind === 'rich-text' ? MAX_RICH : MAX_TEXT));
}

function list(prop, v, at, dropped, opts) {
  if (!Array.isArray(v)) {
    dropped.push(`${at}: not a list`);
    return undefined;
  }
  const items = v.map((x, i) => coerce(prop.items ?? {}, x, `${at}[${i}]`, dropped, opts)).filter((x) => x !== undefined);
  if (items.length > MAX_ITEMS) dropped.push(`${at}: ${items.length - MAX_ITEMS} more entries than ${MAX_ITEMS}`);
  return items.length ? items.slice(0, MAX_ITEMS) : undefined;
}

/** An object's known fields, each coerced; `_type` and `_key` are skipped quietly, other unknowns reported. */
function entry(schema, v, at, dropped, opts = {}) {
  if (!isObject(v)) {
    dropped.push(`${at}: not an entry`);
    return undefined;
  }
  const props = schema.properties ?? {};
  const out = {};
  Object.entries(v).forEach(([k, x]) => {
    if (k === '_type' || k === '_key') return;
    if (!writable([k, props[k]])) {
      dropped.push(`${at}.${k}: not a field of this block`);
      return;
    }
    const value = coerce(props[k], x, `${at}.${k}`, dropped, opts);
    if (value !== undefined) out[k] = value;
  });
  return Object.keys(out).length ? out : undefined;
}

/**
 * One block's fields checked as Claude's are (unknown fields dropped, values coerced to their field's type):
 * { fields, dropped }. opts.assets keeps image URLs and record paths, for values a person or an agent chose.
 */
export function validateFields(schema, fields, at, opts = {}) {
  const dropped = [];
  return { fields: entry(schema ?? {}, fields, at, dropped, opts) ?? {}, dropped };
}

/** The model's answer, checked against the blocks: { sections, dropped }. */
export function validateSections(answer, blocks) {
  const raw = Array.isArray(answer) ? answer : answer?.sections;
  const dropped = [];
  const sections = (Array.isArray(raw) ? raw : []).flatMap((s, i) => {
    const block = isObject(s) ? blocks.find((b) => b.name === s._type) : null;
    if (!block) {
      dropped.push(`block ${i + 1}${isObject(s) && s._type ? ` "${String(s._type).slice(0, 40)}"` : ''}: not one of this page's blocks`);
      return [];
    }
    return [{ _type: block.name, ...entry(block.schema ?? {}, s, `${block.name} (block ${i + 1})`, dropped) }];
  });
  if (sections.length > COMPOSE_MAX_BLOCKS) dropped.push(`${sections.length - COMPOSE_MAX_BLOCKS} more blocks than the ${COMPOSE_MAX_BLOCKS} a page gets at once`);
  return { sections: sections.slice(0, COMPOSE_MAX_BLOCKS), dropped };
}

/** Asks Claude for the page, with a timeout; returns the checked sections. Errors carry an HTTP status. */
export async function composePage(input, {
  apiKey, model = COMPOSE_MODEL, fetchFn = fetch, timeoutMs = COMPOSE_TIMEOUT_MS,
} = {}) {
  if (!apiKey) throw fail('No AI key on the API', 503);
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  try {
    const res = await fetchFn('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify(composeRequest(input, { model })),
      signal: abort.signal,
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw fail(`AI service: ${body.error?.message ?? `HTTP ${res.status}`}`, 502);
    const text = (body.content ?? []).filter((c) => c.type === 'text').map((c) => c.text).join('');
    return { ...validateSections(readAnswer(text), input.blocks), usage: body.usage ?? {}, model };
  } catch (e) {
    if (abort.signal.aborted) throw fail(`The AI took longer than ${timeoutMs / 1000} seconds; try again or ask for fewer blocks`, 504);
    throw e;
  } finally {
    clearTimeout(timer);
  }
}
