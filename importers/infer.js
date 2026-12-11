/*
 * Deterministic guesses from what the page shows: a field's kind from its values, and model
 * and field names from class names and tags. The run's judgment step (claude -p) may rename
 * and retype; scoring matches by value, so names here only need to be readable.
 */
import { slugify } from '../core/proposal.js';

const MONEY = /^\s*[$€£]\s*[\d,]+(\.\d+)?\s*$/;
const GENERIC = /^(card|item|tile|wrapper|container|inner|content|block|section|component|module|grid|list|row|col|info|default)$/;

/** A field's kind from its observed values ({ kind: 'text'|'image'|'rich'|'date'|'url', value }). */
export function inferKind(observations, unitCount) {
  const kinds = new Set(observations.map((o) => o.source));
  if (kinds.has('image')) return 'image';
  if (kinds.has('rich')) return 'rich-text';
  if (kinds.has('date')) return 'date';
  if (kinds.has('url')) return 'url';
  if (kinds.has('variant')) return 'enum';
  const values = observations.map((o) => String(o.value));
  if (values.length && values.every((v) => MONEY.test(v))) return 'number';
  const distinct = new Set(values);
  const short = values.every((v) => v.length <= 20 && !/[.!?]$/.test(v) && v.trim().split(/\s+/).length <= 2);
  // a tag, not a title or a call to action: headings, links and buttons hold words people edit freely
  const tag = observations.every((o) => !/^(h[1-6]|a|button)$/i.test(String(o.el?.tag ?? '')) && o.role !== 'label' && o.role !== 'alt');
  // a short label from a small set, repeated or sometimes absent, across several records: an enum
  if (unitCount >= 3 && short && tag && distinct.size >= 2 && distinct.size <= 4 && (distinct.size < values.length || values.length < unitCount)) return 'enum';
  if (values.some((v) => v.length > 100 || (v.match(/[.!?](\s|$)/g)?.length ?? 0) > 1)) return 'long-text';
  return 'text';
}

/** The stored value for a kind: "$149.99" → 149.99, "Best seller" → "best-seller" (enum). */
export function storedValue(kind, value) {
  if (kind === 'number') return Number(String(value).replace(/[^\d.]/g, ''));
  if (kind === 'enum') return slugify(value);
  return value;
}

/** "ComponentHeroBanner" → "component-hero-banner" (camelCase and PascalCase classes). */
export const kebab = (text) => slugify(String(text).replace(/([a-z0-9])([A-Z])/g, '$1-$2'));

/** Readable camelCase from a class name or slug: "author-name" → "authorName". */
export function camel(text) {
  return slugify(text).replace(/-([a-z0-9])/g, (_, c) => c.toUpperCase());
}

// classes that say nothing about content: CSS-in-JS and component-library classes, hashed
// module classes, and utility classes (Tailwind and the like)
const MACHINE = /^(Mui|css-|jss\d|sc-|emotion-|chakra-|ant-|ui-|svelte-|astro-|v-|_)|[_-][a-zA-Z0-9]{5,}$|\d{3,}|:|\[|\//;
const UTILITY = /^-?(m[trblxy]?|p[trblxy]?|w|h|min|max|text|bg|flex|grid|gap|items|justify|self|content|place|rounded|border|font|leading|tracking|col|row|space|shadow|block|inline|hidden|absolute|relative|fixed|sticky|top|left|right|bottom|inset|z|overflow|opacity|transition|duration|ease|cursor|object|aspect|sm|md|lg|xl|2xl|container|mx|my|px|py|order|basis|grow|shrink|truncate|underline|uppercase|lowercase|capitalize|italic|antialiased|sr|backdrop|ring|outline|fill|stroke|decoration|animate|scale|rotate|translate|skew|origin|select|pointer|scroll|snap|touch|will|appearance|filter|blur|drop|divide|whitespace|line-clamp|size|not|group|peer|dark|hover|focus|normal|tabular|ordinal|slashed|lining|oldstyle|proportional|diagonal|stacked|visible|invisible|collapse|static|isolate|break)(-|$)/;

/** A class a person chose to describe content (not a framework, hash or utility class). */
// syntax highlighters' classes on code samples (Prism's <span class="token keyword">, highlight.js, Shiki): not content names
const HIGHLIGHT = /^(token|hljs|shiki|prism|keyword|punctuation|operator|class-name|attr-name|attr-value|builtin)(-|$)|^(language|lang)-/;
export const meaningful = (c) => Boolean(c) && !MACHINE.test(c) && !UTILITY.test(c) && !HIGHLIGHT.test(c);

/** The meaningful classes of a signature ("li.product-card.is-active" → ["product-card"]). */
export function classesOf(signature) {
  return String(signature).split('.').slice(1).filter(meaningful);
}

/** A model name from a component's signature: "li.product-card" → "product", "aside.promo.promo-info" → "promo". */
export function modelName(signature, fallback = 'item') {
  const cls = classesOf(signature).find((c) => !GENERIC.test(c)) ?? classesOf(signature)[0];
  if (!cls) return slugify(fallback);
  const parts = kebab(cls).split('-').filter((p) => !GENERIC.test(p));
  return parts.join('-') || slugify(fallback);
}

/** A field name from an element: its class (minus the model's prefix), else its role by tag. */
export function fieldName(el, model, role) {
  const cls = (el.cls ?? '').split(/\s+/).filter(meaningful)
    .map((c) => kebab(c).replace(new RegExp(`^${model}-`), ''))
    // a class starting with a digit ("5px", "25") names no content, and a key must start with a letter
    .find((c) => /^[a-z]/.test(c) && !GENERIC.test(c) && c !== model);
  if (cls && role === 'label') return `${camel(cls)}Label`;
  if (cls && role === 'url') return `${camel(cls)}Url`;
  if (cls && role === 'alt') return `${camel(cls)}Alt`;
  if (cls) return camel(cls);
  const byTag = { h1: 'title', h2: 'title', h3: 'title', h4: 'title', img: 'image', time: 'date', summary: 'question', p: 'text', span: 'label', a: 'link', li: 'text', div: 'body' };
  const base = byTag[el.tag] ?? 'text';
  if (role === 'label') return base === 'link' ? 'linkLabel' : `${base}Label`;
  if (role === 'url') return base === 'link' ? 'linkUrl' : `${base}Url`;
  if (role === 'alt') return `${base}Alt`;
  return base;
}

/** "product" → "products", "category" → "categories". */
export function plural(name) {
  if (/(ss|x|ch|sh)$/.test(name) || /(hero|potato|tomato|echo)$/.test(name)) return `${name}es`;
  if (/s$/.test(name)) return name; // already plural ("page-titles", "news")
  if (/[^aeiou]y$/.test(name)) return `${name.slice(0, -1)}ies`;
  return `${name}s`;
}

/** A unique name in a set: "title", "title2", … */
export function unique(name, taken) {
  let n = name;
  for (let i = 2; taken.has(n); i += 1) n = `${name}${i}`;
  taken.add(n);
  return n;
}
