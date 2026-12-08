/*
 * What the Onboard screen's parts share: the runner's address, the screen's state and the DOM helpers.
 * Everything shown comes from the app being onboarded: it is set as text, never as HTML.
 */
export const $ = (id) => document.getElementById(id);
export const LOCAL = /^(localhost|127\.0\.0\.1)$/.test(window.location.hostname);
const HOSTED_API = 'https://sc-onboard-api.compass-xsc.workers.dev';
export const API = LOCAL ? window.location.origin : HOSTED_API;
export const STUDIO = 'https://da.live/app/aemxsc/sc-studio/studio';

export const state = {
  runs: [], current: null, run: null, proposal: null, drift: null, tab: 'candidates', rtab: 'overview', poll: null, token: null,
  filter: null, q: '', open: new Set(), closed: new Set(), seen: { len: null, at: [] },
};
/** Set by onboard.js: the report's actions refresh the run and redraw through these. */
export const hooks = { refresh: async () => {}, render: () => {} };

/** An element: h('p', { class: 'x' }, 'text', child). Strings become text, never HTML. */
export function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'style') Object.assign(el.style, v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  el.append(...children.flat().filter((c) => c != null && c !== false));
  return el;
}

export const icon = (name) => h('i', { class: `i i-${name}`, 'aria-hidden': 'true' });

export async function api(path, init = {}) {
  const auth = state.token ? { Authorization: `Bearer ${state.token}` } : {};
  const res = await fetch(`${API}${path}`, { ...init, headers: { 'Content-Type': 'application/json', ...auth, ...init.headers } });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
  return body;
}

export const ago = (iso) => {
  const s = Math.round((Date.now() - Date.parse(iso)) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(iso).toLocaleDateString();
};
export const host = (url) => { try { return new URL(url).host; } catch { return url ?? ''; } };
export const secs = (ms) => (ms < 60000 ? `${Math.round(ms / 1000)}s` : `${Math.floor(ms / 60000)}m ${Math.round(ms / 1000) % 60}s`);
export const STATUS = { running: 'Running', proposed: 'To review', applied: 'Applied', failed: 'Failed' };
export const badge = (status) => h('span', { class: `badge ${status}` }, STATUS[status] ?? status);
export const busy = (run) => Boolean(run && (run.running || run.status === 'running'));

const shots = new Map();
/** A screenshot's address the page can use (the hosted runner needs the session, which CSS can't send). */
export function shotUrl(path) {
  const url = `${API}/api/runs/${state.current}/${path}`;
  if (!state.token) return Promise.resolve(url);
  if (!shots.has(url)) shots.set(url, fetch(url, { headers: { Authorization: `Bearer ${state.token}` } }).then((r) => r.blob()).then((b) => URL.createObjectURL(b)));
  return shots.get(url);
}
