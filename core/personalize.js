/*
 * Personalize a block (EW Headless task 09; the design: ew-headless docs/personalize-design.md). Pure and
 * isomorphic: the front door, page assembly and tests use it.
 *
 *   entry      { _type, _key, ...fields, _variants: [{ audience, ...fields }] }: variants in priority order;
 *              a variant's empty field (missing, null, '', []) shows the block's own
 *   audience   { id, title, rule }: a site's list (front door config `audiences`), else DEFAULT_AUDIENCES
 *   rule       kind or kind:values (comma-separated), from the request only: country, referrer, device,
 *              new, returning (the sc_visit cookie), cookie, query, cohort (OpTel: the sc_cohort cookie),
 *              target (a Target decision passed in ctx.target; none is made yet, so it never matches)
 *   ?audience= that audience alone (none: nobody), for demos and the workspace's preview
 */

export const DEFAULT_AUDIENCES = [
  { id: 'new', title: 'New visitors', rule: 'new' },
  { id: 'returning', title: 'Returning visitors', rule: 'returning' },
  { id: 'mobile', title: 'On a phone', rule: 'device:mobile' },
  { id: 'search', title: 'From a search engine', rule: 'referrer:google.,bing.,duckduckgo.,yahoo.' },
  { id: 'canada', title: 'In Canada', rule: 'country:CA' },
];
const VISIT = 'sc_visit';
const COHORT = 'sc_cohort';
const YEAR_S = 365 * 24 * 60 * 60;

/**
 * The block as an audience sees it: the first variant (in the block's order) for one of the visitor's
 * audiences (an id, a list of ids, or null), its non-empty fields over the block's; never `_variants`.
 * Self-contained (no outside names): the front door's page script carries it as text.
 */
export const pickVariant = (entry, audience) => {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry;
  const { _variants: variants, ...own } = entry;
  const want = (Array.isArray(audience) ? audience : [audience]).filter((a) => typeof a === 'string' && a);
  const v = Array.isArray(variants) && want.length ? variants.find((x) => x && typeof x === 'object' && want.includes(x.audience)) : null;
  if (!v) return own;
  for (const k of Object.keys(v)) {
    const val = v[k];
    if (['audience', '_type', '_key', '_hidden', '_variants'].includes(k) || val == null || val === '' || (Array.isArray(val) && !val.length)) continue;
    own[k] = val;
  }
  return own;
};

function cookiesOf(request) {
  const out = {};
  for (const c of String(request.headers.get('Cookie') ?? '').split(';')) {
    const i = c.indexOf('=');
    const name = (i < 0 ? c : c.slice(0, i)).trim();
    if (name) out[name] = i < 0 ? '' : c.slice(i + 1).trim();
  }
  return out;
}

function deviceOf(ua) {
  if (/iPad|Tablet|Android(?!.*Mobi)/i.test(ua)) return 'tablet';
  return /Mobi/i.test(ua) ? 'mobile' : 'desktop';
}

function hostOf(url) {
  try {
    return new URL(url).host.toLowerCase();
  } catch {
    return '';
  }
}

const named = (values, read) => values.some((v) => {
  const i = v.indexOf('=');
  const value = read(i < 0 ? v : v.slice(0, i));
  return i < 0 ? value != null : value === v.slice(i + 1);
});

/** Whether a request is in an audience's rule (see the header); an unknown or empty rule never matches. */
export function matchRule(rule, request, { target = [] } = {}) {
  const text = String(rule ?? '').trim();
  const i = text.indexOf(':');
  const kind = (i < 0 ? text : text.slice(0, i)).trim().toLowerCase();
  const values = i < 0 ? [] : text.slice(i + 1).split(',').map((v) => v.trim()).filter(Boolean);
  const cookies = cookiesOf(request);
  const lower = values.map((v) => v.toLowerCase());
  switch (kind) {
    case 'country': return lower.includes(String(request.cf?.country ?? '').toLowerCase());
    case 'referrer': { const host = hostOf(request.headers.get('Referer')); return Boolean(host) && lower.some((v) => host.includes(v)); }
    case 'device': return lower.includes(deviceOf(request.headers.get('User-Agent') ?? ''));
    case 'new': return !(VISIT in cookies);
    case 'returning': return VISIT in cookies;
    case 'cookie': return named(values, (n) => cookies[n]);
    case 'query': { const q = new URL(request.url).searchParams; return named(values, (n) => q.get(n)); }
    case 'cohort': return COHORT in cookies && values.includes(cookies[COHORT]);
    case 'target': return values.some((v) => target.includes(v));
    default: return false;
  }
}

const listOf = (audiences) => (Array.isArray(audiences) ? audiences : DEFAULT_AUDIENCES).filter((a) => a && typeof a.id === 'string' && a.id);

/** The visitor's audiences, in the list's order; ?audience=<id> alone decides when it is there (none: nobody). */
export function audiencesOf(request, audiences = DEFAULT_AUDIENCES, ctx = {}) {
  const list = listOf(audiences);
  const forced = new URL(request.url).searchParams.get('audience');
  if (forced !== null) return list.some((a) => a.id === forced) ? [forced] : [];
  return list.filter((a) => matchRule(a.rule, request, ctx)).map((a) => a.id);
}

/** The Set-Cookie that makes a visitor returning: on a page with a variant, when an audience reads it, once. */
export function visitCookie(request, sections, audiences = DEFAULT_AUDIENCES) {
  const varied = Array.isArray(sections) && sections.some((s) => Array.isArray(s?._variants) && s._variants.length);
  const reads = listOf(audiences).some((a) => /^\s*(new|returning)\s*$/i.test(String(a.rule ?? '')));
  if (!varied || !reads || VISIT in cookiesOf(request)) return null;
  return `${VISIT}=1; Path=/; Max-Age=${YEAR_S}; SameSite=Lax; Secure`;
}

const NOT_IN_VARIANT = ['_type', '_key', '_hidden', '_variants'];

/** The page model with `_variants` on each section model (a $def with a const _type): its own fields, none required. */
export function withVariants(schema) {
  const out = structuredClone(schema);
  for (const def of Object.values(out.$defs ?? {})) {
    const props = def?.properties;
    if (!props || props._type?.const === undefined || props._variants) continue;
    const own = Object.fromEntries(Object.entries(props).filter(([k]) => !NOT_IN_VARIANT.includes(k)));
    props._variants = {
      type: 'array',
      title: 'Variants',
      items: {
        type: 'object', title: 'Variant', required: ['audience'], properties: { audience: { type: 'string', title: 'Audience' }, ...structuredClone(own) },
      },
    };
  }
  return out;
}
