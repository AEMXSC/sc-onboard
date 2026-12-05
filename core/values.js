// Comparing content by value: shared by the scorer and the merge of a CMS import with a crawl.

/** A reference holds a record path; compare it by the record's name (its last segment). */
const RECORD_PATH = /^(\/[a-z0-9][a-z0-9-]*){2,}$/;
const refValue = (v) => (typeof v === 'string' && RECORD_PATH.test(v) ? v.split('/').at(-1) : v);

/** A comparable form of a value: no markup, no protocol, case and punctuation folded. */
export function norm(value) {
  if (value == null) return '';
  if (typeof value === 'number') return String(value);
  let s = String(value).replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&');
  s = s.replace(/^https?:\/\/|^\/\//i, '');
  const money = /^\s*\$\s*([\d,]+(?:\.\d+)?)\s*$/.exec(s);
  if (money) return String(Number(money[1].replace(/,/g, '')));
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const date = /^[A-Z][a-z]+ \d{1,2}, \d{4}$/.test(s.trim()) ? new Date(`${s.trim()} 12:00 UTC`) : null;
  if (date && !Number.isNaN(date.getTime())) return date.toISOString().slice(0, 10);
  return s.toLowerCase().replace(/[^a-z0-9.]+/g, '');
}

function add(map, key, value) {
  if (!value) return;
  if (!map.has(key)) map.set(key, new Set());
  map.get(key).add(value);
}

/** Record data → Map("items[].question" → Set(normalized values)) for every leaf. */
export function leaves(data, prefix = '', out = new Map()) {
  for (const [k, raw] of Object.entries(data ?? {})) {
    if (k.startsWith('_')) continue;
    const v = refValue(raw);
    const key = `${prefix}${k}`;
    if (Array.isArray(v) && v.some((x) => x && typeof x === 'object')) v.forEach((item) => leaves(item, `${key}[].`, out));
    else if (Array.isArray(v)) v.forEach((x) => add(out, key, norm(x)));
    else if (v && typeof v === 'object') leaves(v, `${key}.`, out);
    else add(out, key, norm(v));
  }
  return out;
}

/** The leaves of several records together. */
export function merged(records) {
  const out = new Map();
  records.forEach((r) => leaves(r.data ?? r).forEach((vals, k) => vals.forEach((v) => add(out, k, v))));
  return out;
}

/** Every value of a leaves map, as one set. */
export const allValues = (map) => new Set([...map.values()].flatMap((s) => [...s]));

/** Share of `want` found in `have`. */
export const overlap = (want, have) => (want.size ? [...want].filter((v) => have.has(v)).length / want.size : 0);

/** The original image behind an image optimizer: /_next/image?url=…, /_vercel/image?url=… */
export function originalImage(src) {
  try {
    const u = new URL(src);
    if (!/\/_(next|vercel)\/image\/?$/.test(u.pathname) || !u.searchParams.get('url')) return src;
    return new URL(u.searchParams.get('url'), u.origin).href;
  } catch {
    return src;
  }
}

/** Data pointer "items/0/question" → leaf name "items[].question". */
export const leafName = (pointer) => String(pointer).split('/').filter((p) => !/^\d+$/.test(p)).join('[].');

/** The value at a data pointer. */
export const valueAt = (data, pointer) => String(pointer).split('/').reduce((n, part) => (n == null ? n : n[part]), data);

const KEEP = new Set(['p', 'br', 'strong', 'em', 'u', 'a', 'ul', 'ol', 'li', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'code', 'sub', 'sup']);
const RENAME = { b: 'strong', i: 'em' };
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", apos: "'", nbsp: ' ' };

/**
 * A page's HTML as content: only formatting tags are kept (paragraphs, bold, italic, links, lists,
 * headings), every class and style goes, wrappers like <span> and <div> are unwrapped, and a link
 * keeps its href. When no tag is left, the plain text (entities decoded).
 */
export function cleanHtml(html) {
  const out = String(html ?? '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|svg|template)\b[\s\S]*?<\/\1>/gi, '')
    .replace(/<(\/?)([a-z][a-z0-9-]*)\b([^>]*)>/gi, (_, close, tag, attrs) => {
      const t = RENAME[tag.toLowerCase()] ?? tag.toLowerCase();
      if (!KEEP.has(t)) return t === 'div' ? ' ' : '';
      if (close) return t === 'br' ? '' : `</${t}>`;
      if (t === 'a') {
        const href = /\bhref\s*=\s*("([^"]*)"|'([^']*)')/i.exec(attrs);
        const url = href ? (href[2] ?? href[3]) : '';
        return /^(https?:|\/|#|mailto:)/i.test(url) ? `<a href="${url.replace(/"/g, '&quot;')}">` : '<a>';
      }
      return `<${t}>`;
    })
    .replace(/<a>([\s\S]*?)<\/a>/g, '$1')
    .replace(/\s+/g, ' ')
    .replace(/<(p|li|h[1-6]|blockquote)>\s*<\/\1>/g, '')
    .trim();
  if (/<[a-z]/i.test(out)) return out;
  const text = out.replace(/&(#39|[a-z]+);/gi, (m, e) => ENTITIES[e.toLowerCase()] ?? m).trim();
  // a label written twice (a screen-reader copy and an animated copy): once
  const twice = /^(.{3,}?)\s?\1$/.exec(text);
  return twice ? twice[1] : text;
}
