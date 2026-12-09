/*
 * The Onboard screen, laid out as Experience Modernization Agent: start a run, review its
 * candidates page by page (model, singleton or skip), see the report (AI readability, cost, time)
 * and apply it to Experience Workspace. Opened from Experience Workspace it talks to the hosted
 * runner (Cloudflare) with the author's own sign-in; on localhost, to the local runner (sc-onboard serve).
 * Everything shown comes from the app being onboarded: it is set as text, never as HTML.
 */
import { decisionOf } from '../core/proposal.js';
import { kindOf } from '../core/schema-map.js';
import { renderReport } from './report.js';
import { $, LOCAL, STATUS, STUDIO, ago, api, badge, busy, h, hooks, host, icon, shotUrl, state } from './ui.js';

const STEPS = [['crawl', 'Read the pages'], ['import', 'Propose models'], ['review', 'AI review']];
const DECISIONS = [['model', 'Model'], ['singleton', 'Singleton'], ['skip', 'Skip']];
const DOING = { crawl: 'Reading the pages', import: 'Proposing models and records', review: 'Reviewing the proposal' };
const clock = (ms) => `${Math.floor(ms / 60000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}`;

// inside Experience Workspace's app shell, which already shows Adobe's logo and the product's name
if (window.parent !== window) document.documentElement.classList.add('in-shell');

/** Inside Experience Workspace: the author's sign-in, sent with Apply. */
async function ewToken() {
  if (window.parent === window) return null;
  try {
    const sdk = await Promise.race([
      import('https://da.live/nx/utils/sdk.js').then((m) => m.default),
      new Promise((resolve) => { setTimeout(() => resolve(null), 3000); }),
    ]);
    return sdk?.token ?? null;
  } catch {
    return null;
  }
}

/** A pop-up menu under its button: closes on a pick, a click elsewhere or Escape. */
function menu(button, panel) {
  const set = (open) => { panel.hidden = !open; button.setAttribute('aria-expanded', String(open)); };
  button.addEventListener('click', (e) => { e.stopPropagation(); set(panel.hidden); });
  panel.addEventListener('click', (e) => { if (e.target.closest('button, a')) set(false); });
  document.addEventListener('click', (e) => { if (!panel.hidden && !panel.contains(e.target)) set(false); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !panel.hidden) { set(false); button.focus(); } });
}

/* ---- runs ---- */

async function loadRuns() {
  state.runs = await api('/api/runs');
  $('runs').replaceChildren(...state.runs.map((r) => h('li', {}, h('button', {
    type: 'button', class: 'run', 'aria-current': String(r.name === state.current), onclick: () => openRun(r.name),
  }, h('span', { class: 'run-name' }, r.name), h('span', { class: 'run-meta' }, badge(r.running ? 'running' : r.status), r.drift?.changed > 0 && h('span', { class: 'badge drift', title: `${r.drift.changed} texts changed in the app since the import` }, 'Drift'), r.startedAt ? ago(r.startedAt) : '')))));
  if (!state.runs.length) $('runs').append(h('li', { class: 'note' }, 'No runs yet.'));
}

function showView(id) {
  for (const v of ['start-view', 'run-view', 'settings-view']) $(v).hidden = v !== id;
  $('run-tabs').hidden = id !== 'run-view';
  if (id !== 'run-view') $('switcher-label').textContent = id === 'settings-view' ? 'Settings' : 'New onboarding';
  $('settings-open').setAttribute('aria-pressed', String(id === 'settings-view'));
}

function showStart() {
  state.current = null;
  clearInterval(state.poll);
  showView('start-view');
  if (state.settings?.defaults.site && !$('start').site.value) $('start').site.value = state.settings.defaults.site;
  loadRuns().catch(() => {});
}

async function openRun(name) {
  state.current = name;
  state.filter = null;
  state.q = '';
  state.open = new Set();
  state.closed = new Set();
  state.seen = { len: null, at: [] };
  state.rtab = 'overview';
  state.proposal = null;
  state.drift = null;
  state.run = null;
  showView('run-view');
  $('run-title').textContent = name;
  $('switcher-label').textContent = name;
  const thumb = $('run-thumb');
  thumb.textContent = '';
  thumb.dataset.path = '';
  thumb.style.backgroundImage = '';
  $('tab-candidates').replaceChildren();
  $('tab-report').replaceChildren();
  clearInterval(state.poll);
  await refreshRun();
  state.poll = setInterval(() => { if (state.run?.running || state.run?.preparing || state.run?.status === 'running' || state.run?.drift?.checking) refreshRun(); }, 1500);
  loadRuns().catch(() => {});
}

async function refreshRun() {
  const name = state.current;
  const run = await api(`/api/runs/${name}`);
  if (name !== state.current) return;
  state.run = run;
  stamp(run);
  renderHead(run);
  if (['proposed', 'applied'].includes(run.status) && !state.proposal) state.proposal = await api(`/api/runs/${name}/proposal`);
  state.drift = run.drift?.at && !run.drift.checking ? await api(`/api/runs/${name}/drift`).catch(() => null) : state.drift;
  renderThumb(run);
  renderSummary(run);
  render();
  if (!run.running && run.status !== 'running') loadRuns().catch(() => {});
}

/** The log has no times: a line gets the time it was first seen here (lines there on opening get none). */
function stamp(run) {
  const n = run.log?.length ?? 0;
  if (state.seen.len == null) state.seen.len = n;
  for (let i = state.seen.len; i < n; i += 1) state.seen.at[i] ??= Date.now();
}

/* ---- the run's header: thumbnail, title, actions, progress, summary ---- */

function renderHead(run) {
  const status = run.running ? 'running' : run.status;
  $('run-badge').className = `badge ${status}`;
  $('run-badge').textContent = STATUS[status] ?? status;
  $('run-link').href = run.frontdoor ?? run.url;
  $('run-link').textContent = (run.frontdoor ?? run.url).replace(/^https?:\/\//, '');
  $('switcher-label').textContent = host(run.url);
  $('open-studio').href = `${STUDIO}?app=${encodeURIComponent(run.frontdoor ?? run.url)}`;
  $('open-studio').hidden = !(run.frontdoor || run.status === 'applied'); // SC Studio needs the onboarded app
  $('apply-open').disabled = !['proposed', 'applied'].includes(run.status);
  renderPrepare(run);
  $('run-error').hidden = !run.error;
  $('run-error').textContent = run.error ? `This run stopped: ${run.error}` : '';
  renderProgress(run);
  $('run-menu').replaceChildren(
    h('a', { class: 'menu-item', href: run.url, target: '_blank', rel: 'noopener' }, 'Open the app'),
    run.frontdoor && h('a', { class: 'menu-item', href: run.frontdoor, target: '_blank', rel: 'noopener' }, 'Open the front door'),
    h('button', { type: 'button', class: 'menu-item', onclick: () => refreshRun() }, 'Refresh'),
    h('button', { type: 'button', class: 'menu-item', onclick: showStart }, 'New onboarding'));
}

/** Prepare code changes: hidden where it can't apply (a stopped run), else disabled with the reason beside it. */
function renderPrepare(run) {
  const ready = ['proposed', 'applied'].includes(run.status);
  const why = !ready && !busy(run) ? null
    : !run.repo ? "Needs the app's repository (Options)"
      : !ready ? 'Code changes open when the run is done' : '';
  $('prepare').hidden = why === null;
  $('prepare').disabled = why !== '' || Boolean(run.preparing);
  $('prepare').textContent = run.preparing ? 'Preparing…' : 'Prepare code changes';
  $('prepare').title = run.repo ? `Clone ${run.repo}, change the app, build and verify it` : 'This run has no app repository';
  $('prepare-note').textContent = why ?? '';
}

function renderProgress(run) {
  const at = Math.max(0, STEPS.findIndex(([k]) => k === run.step));
  const pct = busy(run) ? Math.round(((at + 0.5) / STEPS.length) * 100) : 100;
  const bar = $('run-progress');
  bar.className = `progress ${busy(run) ? 'running' : run.frontdoor ? 'applied' : run.status}`; // green only once applied
  bar.setAttribute('aria-valuenow', String(pct));
  bar.setAttribute('aria-valuetext', busy(run) ? `${STEPS[at][1]}: step ${at + 1} of ${STEPS.length}` : STATUS[run.status] ?? run.status);
  bar.firstElementChild.style.width = `${pct}%`;
}

/** The first page's screenshot (the latest page while reading), else the app's first letter. */
function renderThumb(run) {
  const el = $('run-thumb');
  const read = (run.log ?? []).filter((l) => l.startsWith('read ')).length;
  const path = state.proposal?.decisions.find((d) => d.screenshot)?.screenshot ?? (busy(run) && read ? `screenshots/${read}.jpg` : null);
  if (!el.style.backgroundImage) el.textContent = host(run.url).replace(/^www\./, '').charAt(0).toUpperCase();
  if (!path || el.dataset.path === path) return;
  el.dataset.path = path;
  shotUrl(path).then((u) => {
    const img = new Image();
    img.onload = () => { if (el.dataset.path === path) { el.style.backgroundImage = `url("${u}")`; el.textContent = ''; } };
    img.src = u;
  }).catch(() => {});
}

function settle(p) {
  for (const d of p.decisions) d.decision = decisionOf(p, d); // a split list's items go with their parent
}

function renderSummary(run) {
  const p = state.proposal;
  const cov = Object.values(run.coverage ?? {});
  let text = '';
  if (busy(run)) text = 'A run usually takes 30 seconds to 2 minutes. It carries on if you close this page.';
  else if (cov.length) text = `${cov.reduce((n, c) => n + c.records.found, 0)} of ${cov.reduce((n, c) => n + c.records.expected, 0)} records marked for SC Studio`;
  else if (run.applied) text = `Applied ${ago(run.applied.at)}: ${run.applied.writes} writes${run.applied.failed.length ? `, ${run.applied.failed.length} failed` : ''}`;
  else if (p) {
    settle(p);
    const kept = p.decisions.filter((d) => d.decision !== 'skip' && d.model).length;
    text = `${kept} models to create, ${p.decisions.length - kept} set aside. Change any call before you apply`;
  }
  $('run-summary').replaceChildren(text, ...(!busy(run) && run.status !== 'failed' ? [' · ', h('button', { type: 'button', class: 'link', onclick: () => { state.tab = 'report'; state.rtab = 'overview'; render(); } }, 'See the report')] : []));
}

function render() {
  for (const t of ['candidates', 'report']) {
    $(`tab-${t}`).hidden = state.tab !== t;
    document.querySelector(`.panel-tab[data-tab="${t}"]`).setAttribute('aria-selected', String(state.tab === t));
  }
  if (state.tab === 'candidates') renderCandidates();
  else renderReport();
}

/* ---- pages: the candidates, page by page, and the activity ---- */

function crop(d) {
  if (!d.screenshot || !d.box) return h('div', { class: 'crop none' }, d.model ? 'Not shown on the pages read' : '');
  const el = h('div', { class: 'crop', role: 'img', 'aria-label': `Where it is on ${d.routes?.[0] ?? 'the page'}` });
  requestAnimationFrame(() => {
    const w = el.clientWidth || 340;
    const box = { ...d.box, w: Math.max(d.box.w, 200), h: Math.max(d.box.h, 60) };
    const s = Math.min(w / box.w, 132 / box.h, 1);
    shotUrl(d.screenshot).then((u) => { el.style.backgroundImage = `url("${u}")`; });
    el.style.backgroundSize = `${1280 * s}px auto`;
    el.style.backgroundPosition = `${-box.x * s + (w - box.w * s) / 2}px ${-box.y * s + (132 - box.h * s) / 2}px`;
  });
  return el;
}

function fieldRows(model, records) {
  const first = records[0]?.data ?? {};
  return Object.entries(model.schema.properties).map(([f, prop]) => {
    const v = first[f];
    const sample = v == null ? '' : typeof v === 'object' ? (Array.isArray(v) ? `${v.length} items` : '…') : String(v).replace(/<[^>]+>/g, ' ');
    return h('li', {}, h('span', { class: 'f-name' }, prop.title ?? f), h('span', { class: 'f-kind' }, kindOf(prop)), h('span', { class: 'f-sample', title: sample }, sample));
  });
}

async function decide(d, decision) {
  try {
    await api(`/api/runs/${state.current}/decisions`, { method: 'PUT', body: JSON.stringify({ id: d.id, decision }) });
    d.decision = decision;
    renderCandidates();
    renderSummary(state.run);
  } catch (e) {
    window.alert(`That change wasn't saved: ${e.message}`);
  }
}

function renderCandidates() {
  const box = $('tab-candidates');
  const typing = document.activeElement?.matches?.('.search input');
  box.replaceChildren(h('div', { class: 'pages-layout' }, state.proposal ? pagesList(state.proposal) : livePages(state.run), activity(state.run)));
  if (typing) {
    const input = box.querySelector('.search input');
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  }
}

/** A list row: a toggle (chevron, dot, title), then status text and actions on the right. */
function row({ cls = '', open, onToggle, dot, title, sub, status, actions, spin }) {
  const lead = [
    onToggle ? icon(open ? 'chevrondown' : 'chevronright') : h('span', { class: 'chev-space' }),
    spin ? h('span', { class: 'spinner small', 'aria-hidden': 'true' }) : h('span', { class: `dot ${dot ?? ''}`, 'aria-hidden': 'true' }),
    h('span', { class: 'row-title' }, title), sub && h('span', { class: 'row-sub' }, sub),
  ];
  return h('div', { class: `item-row ${cls}` },
    onToggle ? h('button', { type: 'button', class: 'row-toggle', 'aria-expanded': String(open), onclick: onToggle }, lead) : h('span', { class: 'row-toggle' }, lead),
    h('span', { class: 'row-status' }, status ?? ''),
    h('span', { class: 'row-actions' }, actions ?? []));
}

const pageLink = (route) => {
  try {
    return h('a', { class: 'icon round small', href: new URL(route, state.run.url).href, target: '_blank', rel: 'noopener', title: `Open ${route} in the app`, 'aria-label': `Open ${route} in the app` }, icon('globe'));
  } catch {
    return null;
  }
};

/** While a run works: each page read so far, the page being read and the latest page's screenshot. */
function livePages(run) {
  const read = (run?.log ?? []).filter((l) => l.startsWith('read '));
  if (!busy(run)) return h('div', { class: 'pages-col' }, h('p', { class: 'empty' }, run?.status === 'failed' ? '' : 'The proposal shows here when the run is done.'));
  const rows = read.map((l) => {
    const [route, rest] = l.slice(5).split(': ');
    return row({ dot: 'ok', title: route, sub: rest, status: 'Read', actions: pageLink(route) });
  });
  rows.push(row({ spin: true, title: run.step === 'crawl' ? (read.length ? 'The next page' : 'The first page') : DOING[run.step] ?? 'Working', status: run.step === 'crawl' ? 'Reading' : 'Working' }));
  const shot = h('div', { class: 'live-shot' });
  if (read.length) {
    shotUrl(`screenshots/${read.length}.jpg`).then((u) => {
      const img = h('img', { src: u, alt: `The last page read: ${read.at(-1).slice(5).split(':')[0]}` });
      img.onload = () => shot.replaceChildren(h('p', { class: 'note' }, 'The last page read'), img);
    }).catch(() => {});
  }
  return h('div', { class: 'pages-col' },
    h('div', { class: 'pages-bar' }, h('div', { class: 'filters' },
      h('span', { class: 'filter is-selected' }, 'All pages', h('span', { class: 'count' }, String(read.length))),
      h('span', { class: 'filter' }, h('span', { class: 'dot running' }), 'Reading'))),
    h('div', { class: 'pages-scroll' },
      read.length || run.step === 'crawl' ? h('div', { class: 'list' }, rows) : null,
      !read.length && h('p', { class: 'empty' }, 'Your pages show here as they are read.'),
      shot));
}

const KIND = (d) => (!d.model || d.decision === 'skip' ? 'skip' : d.decision);
const VIEWS = {
  all: ['All', () => true],
  check: ['To check', (d) => d.confidence < 0.7],
  model: ['Model', (d) => KIND(d) === 'model'],
  singleton: ['Singleton', (d) => KIND(d) === 'singleton'],
  skip: ['Skip', (d) => KIND(d) === 'skip'],
};

function pagesList(p) {
  settle(p);
  if (!VIEWS[state.filter]) state.filter = 'all';
  const filters = h('div', { class: 'filters', role: 'group', 'aria-label': 'Show' },
    Object.entries(VIEWS).filter(([k, [, test]]) => k === 'all' || k === state.filter || p.decisions.some(test)).map(([k, [label, test]]) => h('button', {
      type: 'button', class: `filter${state.filter === k ? ' is-selected' : ''}`, 'aria-pressed': String(state.filter === k),
      onclick: () => { state.filter = k; renderCandidates(); },
    }, k !== 'all' && h('span', { class: `dot ${k}` }), label, h('span', { class: 'count' }, String(p.decisions.filter(test).length)))));
  const list = h('div', { class: 'list' });
  const draw = () => {
    const groups = candidateGroups(p);
    list.replaceChildren(...(groups.length ? groups : [h('p', { class: 'empty' }, 'Nothing here.')]));
  };
  const search = h('label', { class: 'search' }, icon('search'), h('input', {
    type: 'search', placeholder: 'Search candidates', 'aria-label': 'Search candidates', value: state.q, oninput: (e) => { state.q = e.target.value; draw(); },
  }));
  draw();
  return h('div', { class: 'pages-col' }, h('div', { class: 'pages-bar' }, filters, h('span', { class: 'spacer' }), search), h('div', { class: 'pages-scroll' }, list));
}

/** The shown candidates, grouped by the first page they're on; set-aside ones last. */
function candidateGroups(p) {
  const q = state.q.trim().toLowerCase();
  const match = (d) => {
    const m = p.models.find((x) => x.name === d.model);
    return !q || [m?.title, m?.name, d.reason, ...(d.routes ?? [])].join(' ').toLowerCase().includes(q);
  };
  const byRoute = new Map();
  for (const d of p.decisions.filter(VIEWS[state.filter][1]).filter(match)) {
    const route = d.routes?.[0] ?? '';
    byRoute.set(route, [...(byRoute.get(route) ?? []), d]);
  }
  return [...byRoute].map(([route, ds]) => {
    const open = !state.closed.has(route);
    const kept = ds.filter((d) => KIND(d) !== 'skip').length;
    const toggle = () => { if (open) state.closed.add(route); else state.closed.delete(route); renderCandidates(); };
    return h('div', { class: 'group' },
      row({ cls: 'group-row', open, onToggle: toggle, dot: kept ? 'ok' : 'off', title: route || 'Not on the pages read', status: `${kept} of ${ds.length} kept`, actions: route && pageLink(route) }),
      open && [...ds].sort((a, b) => (KIND(a) === 'skip') - (KIND(b) === 'skip')).map((d) => candidateRow(p, d)));
  });
}

function candidateRow(p, d) {
  const m = p.models.find((x) => x.name === d.model);
  const parent = d.follows && p.models.find((x) => x.name === d.follows);
  const open = state.open.has(d.id);
  const toggle = () => { if (open) state.open.delete(d.id); else state.open.add(d.id); renderCandidates(); };
  const status = !m ? 'Not content' : parent ? `With ${parent.title}` : { model: 'Model', singleton: 'Singleton', skip: 'Skipped' }[d.decision] ?? d.decision;
  return h('div', { class: `candidate${KIND(d) === 'skip' ? ' skip' : ''}` },
    row({ cls: 'cand-row', open, onToggle: toggle, dot: d.confidence < 0.7 ? 'check' : KIND(d), title: m?.title ?? 'Not content', sub: m?.name, status: d.confidence < 0.7 ? [h('span', { class: 'flag' }, 'Check this'), status] : status }),
    open && candidateDetail(p, d, m, parent));
}

function candidateDetail(p, d, m, parent) {
  const source = m ? Object.values(m.fieldSources ?? {})[0] ?? 'dom' : null;
  const rs = m ? p.records.filter((r) => r.model === m.name) : [];
  return h('div', { class: 'cand-detail' },
    crop(d),
    h('div', { class: 'cand-body' },
      h('div', { class: 'candidate-meta' },
        m && h('span', { class: 'pill' }, `${rs.length} ${rs.length === 1 ? 'record' : 'records'}`),
        source && h('span', { class: `pill${source === 'dom' ? '' : ' api'}` }, source === 'dom' ? 'From the page' : `From ${source[0].toUpperCase()}${source.slice(1)}`),
        m?.namedBy === 'stardust' && h('span', { class: 'pill api' }, 'Named in Stardust'),
        d.confidence < 0.7 && h('span', { class: 'pill low' }, 'Check this'),
        d.routes?.length && h('span', { class: 'pill' }, d.routes.length > 2 ? `${d.routes.length} pages` : d.routes.join(', '))),
      h('p', { class: 'reason' }, d.reason),
      m && parent && h('p', { class: 'note' }, `Kept with ${parent.title}`),
      m && !parent && h('div', { class: 'segmented', role: 'group', 'aria-label': `Decision for ${m.title}` },
        DECISIONS.filter(([v]) => v !== 'singleton' || rs.length <= 1).map(([v, label]) => h('button', {
          type: 'button', class: `segment${d.decision === v ? ' is-selected' : ''}`, 'aria-pressed': String(d.decision === v), onclick: () => decide(d, v),
        }, label))),
      m && d.decision !== 'skip' && h('ul', { class: 'fields' }, fieldRows(m, rs))));
}

/** The Activity column: what the run is doing now, then its log, newest first. */
function activity(run) {
  if (!run) return null;
  const log = run.log ?? [];
  const items = [
    { at: Date.parse(run.startedAt), text: `Started onboarding ${host(run.url)}.` },
    ...log.map((l, i) => ({ at: state.seen.at[i] ?? (i === log.length - 1 && !busy(run) ? Date.parse(run.finishedAt) : null), text: l.startsWith('read ') ? `Read ${l.slice(5)}` : `${l.charAt(0).toUpperCase()}${l.slice(1)}` })),
    run.applied && { at: Date.parse(run.applied.at), text: `Applied to Experience Workspace: ${run.applied.writes} writes.` },
    run.drift?.at && { at: Date.parse(run.drift.at), text: `Checked the app for changes: ${run.drift.changed} changed.` },
  ].filter(Boolean).reverse();
  const time = (at) => {
    if (!Number.isFinite(at)) return '';
    const t = new Date(at);
    const hm = t.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    return t.toDateString() === new Date().toDateString() ? hm : `${t.toLocaleDateString([], { month: 'short', day: 'numeric' })}, ${hm}`;
  };
  return h('aside', { class: 'activity', 'aria-label': 'Activity' },
    h('h2', { class: 'activity-title' }, 'Activity'),
    busy(run) && nowPill(run),
    h('ol', { class: 'activity-list' }, items.map((x) => h('li', { class: time(x.at) ? null : 'untimed' }, h('time', {}, time(x.at)), h('span', {}, x.text)))));
}

/** While running: what it does, the step and for how long. */
function nowPill(run) {
  const at = Math.max(0, STEPS.findIndex(([k]) => k === run.step));
  const since = Date.parse(run.startedAt) || Date.now();
  const time = h('span', { class: 'live-time' }, clock(Date.now() - since));
  const tick = setInterval(() => { if (!time.isConnected) clearInterval(tick); else time.textContent = clock(Date.now() - since); }, 1000);
  return h('p', { class: 'now-pill', role: 'status' },
    h('span', { class: 'spinner small', 'aria-hidden': 'true' }),
    h('span', {}, `${DOING[run.step] ?? 'Working'}${run.step === 'crawl' ? ` of ${host(run.url)}` : ''}…`, h('br'), h('span', { class: 'note' }, `Step ${at + 1} of ${STEPS.length} · `, time)));
}

async function prepare() {
  try {
    await api(`/api/runs/${state.current}/pr`, { method: 'POST', body: JSON.stringify({ repo: state.run.repo, appDir: state.run.appDir }) });
    state.tab = 'report';
    state.rtab = 'overview';
    await refreshRun();
  } catch (e) {
    window.alert(`Couldn't start: ${e.message}`);
  }
}

/* ---- apply ---- */

function applyOptions(write) {
  const f = $('apply').querySelector('form');
  return { write, assets: f.assets.value, aemRepo: f.aemRepo.value.trim() || undefined, publish: f.publish.checked, buildIndex: f.buildIndex.checked };
}

/** The write's progress, from the run (the runner updates it about once a second). */
function progressView(p) {
  const pct = p.total ? Math.round((p.done / p.total) * 100) : 0;
  return h('div', { class: 'progress-block' },
    h('p', { class: 'progress-line' }, h('strong', {}, `${p.done} of ${p.total} written`), ` · ${pct}%`),
    h('div', { class: 'bar', role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': String(p.total), 'aria-valuenow': String(p.done), 'aria-label': 'Writing to Experience Workspace' }, h('span', { style: { width: `${pct}%` } })),
    h('p', { class: 'note' }, p.label ?? ''));
}

async function applyCall(write) {
  const plan = $('apply-plan');
  const lock = (on) => { $('apply-write').disabled = on || !write; $('apply-check').disabled = on; };
  lock(true);
  plan.replaceChildren(write ? progressView({ done: 0, total: 0, label: 'Starting…' }) : h('p', { class: 'note' }, 'Checking…'));
  let poll = null;
  let answered = false; // a poll still on its way when the answer comes mustn't draw over it
  if (write) {
    poll = setInterval(async () => {
      const run = await api(`/api/runs/${state.current}`).catch(() => null);
      if (run?.applying && !answered) plan.replaceChildren(progressView(run.applying));
    }, 1500);
  }
  try {
    const r = await api(`/api/runs/${state.current}/apply`, { method: 'POST', body: JSON.stringify(applyOptions(write)) }).finally(() => { answered = true; });
    clearInterval(poll);
    if (r.dryRun) {
      const counts = r.ops.reduce((m, o) => ({ ...m, [o.op]: (m[o.op] ?? 0) + 1 }), {});
      plan.replaceChildren(
        h('p', { class: 'note' }, r.log?.[0] ?? ''),
        ...(r.log ?? []).filter((l) => l.startsWith('note: ')).map((l) => h('p', { class: 'alert' }, l.slice('note: '.length))),
        h('p', {}, Object.entries(counts).map(([op, n]) => `${n} ${{ model: 'model', record: 'record', publish: 'publish', asset: 'image', index: 'index build' }[op] ?? op}${n === 1 ? '' : op === 'publish' ? 'es' : 's'}`).join(' · ')),
        h('details', {}, h('summary', {}, 'Every write'), h('table', { class: 'table' }, h('tbody', {}, r.ops.map((o) => h('tr', {}, h('td', {}, o.op), h('td', {}, o.label)))))),
      );
      $('apply-write').disabled = false;
      $('apply-check').disabled = false;
      return;
    }
    const isIndex = (x) => /^build \w+ index$/.test(x.label);
    const failed = r.results.filter((x) => !x.ok && !isIndex(x));
    const late = r.results.filter((x) => !x.ok && isIndex(x));
    plan.replaceChildren(...[
      h('p', { class: failed.length ? 'alert' : 'note' }, failed.length ? `Stopped: ${failed.length} write${failed.length === 1 ? '' : 's'} failed` : `Done: ${r.results.length} writes.`),
      failed.length ? h('ul', { class: 'changes' }, failed.map((x) => h('li', {}, `${x.status} ${x.label}`))) : null,
      r.results.some((x) => x.kept) ? h('p', { class: 'note' }, `${r.results.filter((x) => x.kept).length} images weren't copied (Experience Workspace or the app refused them); their records keep the app's image URLs.`) : null,
      late.length ? h('p', { class: 'note' }, `The query index isn't ready yet (${late[0].status}); the records, the front door and SC Studio work without it. Press Write again later to build it.`) : null,
      r.frontdoor ? h('p', {}, 'Front door: ', h('a', { href: r.frontdoor, target: '_blank', rel: 'noopener' }, r.frontdoor)) : null,
      r.log?.length ? h('details', {}, h('summary', {}, 'What else Apply did'), h('pre', { class: 'log' }, r.log.join('\n'))) : null,
    ].filter(Boolean));
    $('apply-check').disabled = false;
    await refreshRun();
  } catch (e) {
    clearInterval(poll);
    lock(false);
    plan.replaceChildren(h('p', { class: 'alert' }, e.message));
  }
}

/* ---- settings ---- */

function renderSettings() {
  const st = state.settings;
  const f = $('settings');
  const c = st.status;
  const row = (on, text) => h('li', {}, h('span', { class: `dot${on ? ' ok' : ''}` }), text);
  $('connections').replaceChildren(
    c.github.app
      ? row(c.github.connected, h('span', {}, `GitHub: the ${c.github.app} App, on ${c.github.repos.join(', ') || 'no repositories yet'}. `, h('a', { href: c.github.install, target: '_blank', rel: 'noopener' }, 'Add a repository')))
      : row(c.github.connected, c.github.connected ? `GitHub: connected as ${c.github.login ?? 'you'} (this computer's gh sign-in)${c.github.customToken ? ', custom token set' : ''}` : c.github.note ?? 'GitHub: not connected. On this computer, run: gh auth login'),
    row(Boolean(c.ew.local?.saved || c.ew.customToken || state.token), state.token ? 'Experience Workspace: your session here' : c.ew.local?.saved ? `Experience Workspace: signed in on this computer${c.ew.local.expires ? ` until ${new Date(c.ew.local.expires).toLocaleString()}` : ''}` : 'Experience Workspace: not signed in. Run: npx github:adobe-rnd/da-auth-helper token'),
    row(c.claude.available, c.claude.available ? 'AI agent: ready' : 'AI agent: not set up on this computer (the review and the code changes need it; see the README)'),
    row(c.aem.token, c.aem.token ? 'AEM token: set (for AEM Assets)' : 'AEM token: not set (only needed for AEM Assets)'),
  );
  f.site.value = st.defaults.site; f.codeRepo.value = st.defaults.codeRepo; f.helix6.checked = st.defaults.helix6; f.aemRepo.value = st.defaults.aemRepo;
  f.write.checked = st.permissions.write; f.git.checked = st.permissions.git;
}

async function openSettings() {
  // where Close goes back to: the run that was open, else the start page
  state.back = state.current;
  state.current = null;
  clearInterval(state.poll);
  showView('settings-view');
  state.settings = await api('/api/settings');
  renderSettings();
}

function closeSettings() {
  const back = state.back;
  state.back = null;
  if (back) openRun(back);
  else showStart();
}

const settingsOpen = () => !$('settings-view').hidden;

async function saveSettingsForm(e) {
  e.preventDefault();
  const f = e.target;
  const tokens = Object.fromEntries(['imsToken', 'aemToken', 'gitToken'].filter((k) => f[k].value).map((k) => [k, f[k].value]));
  try {
    state.settings = await api('/api/settings', { method: 'PUT', body: JSON.stringify({
      permissions: { write: f.write.checked, git: f.git.checked },
      defaults: { site: f.site.value.trim(), codeRepo: f.codeRepo.value.trim(), helix6: f.helix6.checked, aemRepo: f.aemRepo.value.trim() },
      tokens,
    }) });
    ['imsToken', 'aemToken', 'gitToken'].forEach((k) => { f[k].value = ''; }); // never kept in the page
    renderSettings();
    $('settings-status').className = 'status'; $('settings-status').textContent = 'Saved.';
  } catch (err) {
    $('settings-status').className = 'status err'; $('settings-status').textContent = err.message;
  }
}

/* ---- start ---- */

async function start(e) {
  e.preventDefault();
  const f = e.target;
  const v = (n) => f[n].value.trim();
  const input = {
    url: v('url'), site: v('site') || undefined, root: v('root') || undefined, pages: Number(f.pages.value), review: f.review.checked,
    createSite: f.newSite.checked, repo: v('repo') || undefined, appDir: v('appDir') || undefined, assemble: f.assemble.checked,
  };
  $('start-status').className = 'status';
  $('start-status').textContent = 'Starting…';
  try {
    const { name } = await api('/api/runs', { method: 'POST', body: JSON.stringify(input) });
    $('start-status').textContent = '';
    await openRun(name);
  } catch (err) {
    $('start-status').className = 'status err';
    $('start-status').textContent = err.message;
  }
}

async function init() {
  hooks.refresh = refreshRun;
  hooks.render = render;
  menu($('switcher'), $('switcher-menu'));
  menu($('run-more'), $('run-menu'));
  $('who').textContent = LOCAL ? 'SC Onboard · this computer' : 'SC Onboard · Experience Workspace';
  $('home').addEventListener('click', (e) => { e.preventDefault(); showStart(); });
  $('new').addEventListener('click', showStart);
  $('settings-open').addEventListener('click', () => (settingsOpen() ? closeSettings() : openSettings().catch((e) => window.alert(e.message))));
  $('settings-close').addEventListener('click', closeSettings);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && settingsOpen() && !document.querySelector('dialog[open]')) closeSettings(); });
  $('settings').addEventListener('submit', saveSettingsForm);
  $('refresh').addEventListener('click', () => (state.current ? refreshRun() : loadRuns()));
  $('start').addEventListener('submit', start);
  document.querySelectorAll('.panel-tab').forEach((t) => t.addEventListener('click', () => { state.tab = t.dataset.tab; render(); }));
  $('apply-open').addEventListener('click', () => {
    $('apply-plan').replaceChildren();
    $('apply-write').disabled = true;
    const p = state.proposal;
    $('apply-where').textContent = p ? `Into ${p.site.org}/${p.site.site}, folder ${p.site.root}. Anything already there is backed up first, and an existing model that would change stops the write.` : '';
    $('apply').showModal();
  });
  $('apply-check').addEventListener('click', () => applyCall(false));
  $('prepare').addEventListener('click', prepare);
  $('apply-write').addEventListener('click', () => applyCall(true));

  state.token = await ewToken();
  if (!LOCAL && !state.token) {
    $('start').before(h('p', { class: 'alert' }, 'Open SC Onboard from Experience Workspace (da.live/app/aemxsc/sc-onboard/onboard/index) so it can work as you.'));
  }
  try {
    const health = await api('/api/health');
    if (!health.claude) $('start').review.parentElement.append(h('span', { class: 'hint' }, ' (the AI agent isn\'t set up here, so this is skipped)'));
  } catch {
    $('start').before(h('p', { class: 'alert' }, LOCAL ? "SC Onboard's runner isn't running on this computer. Start it with: node runner/cli.mjs serve" : "SC Onboard's runner can't be reached right now."));
  }
  state.settings = await api('/api/settings').catch(() => null);
  if (state.settings?.defaults.site) $('start').site.value = state.settings.defaults.site;
  await loadRuns().catch(() => {});
  const fromHash = window.location.hash.slice(1);
  if (fromHash && state.runs.some((r) => r.name === fromHash)) openRun(fromHash);
}

init();
