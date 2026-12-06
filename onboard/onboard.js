/*
 * The Onboard screen: start a run, review its candidates (model, singleton or skip), see the
 * report (AI readability, cost, time) and apply it to Experience Workspace. Opened from
 * Experience Workspace it talks to the hosted runner (Cloudflare) with the author's own sign-in;
 * on localhost, to the local runner (sc-onboard serve).
 * Everything shown comes from the app being onboarded: it is set as text, never as HTML.
 */
import { decisionOf } from '../core/proposal.js';
import { kindOf } from '../core/schema-map.js';

const $ = (id) => document.getElementById(id);
const LOCAL = /^(localhost|127\.0\.0\.1)$/.test(window.location.hostname);
const HOSTED_API = 'https://sc-onboard-api.compass-xsc.workers.dev';
const API = LOCAL ? window.location.origin : HOSTED_API;
const STUDIO = 'https://da.live/app/aemxsc/sc-studio/studio';
const STEPS = [['crawl', 'Read the pages'], ['import', 'Propose models'], ['review', "Claude's review"]];
const DECISIONS = [['model', 'Model'], ['singleton', 'Singleton'], ['skip', 'Skip']];

const state = { runs: [], current: null, run: null, proposal: null, drift: null, tab: 'candidates', poll: null, token: null };

/** An element: h('p', { class: 'x' }, 'text', child). Strings become text, never HTML. */
function h(tag, attrs = {}, ...children) {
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

async function api(path, init = {}) {
  const auth = state.token ? { Authorization: `Bearer ${state.token}` } : {};
  const res = await fetch(`${API}${path}`, { ...init, headers: { 'Content-Type': 'application/json', ...auth, ...init.headers } });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
  return body;
}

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

const ago = (iso) => {
  const s = Math.round((Date.now() - Date.parse(iso)) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(iso).toLocaleDateString();
};
const STATUS = { running: 'Running', proposed: 'To review', applied: 'Applied', failed: 'Failed' };
const badge = (status) => h('span', { class: `badge ${status}` }, STATUS[status] ?? status);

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
  state.filter = null; // each run opens on its own "To check" (or All)
  state.proposal = null;
  state.drift = null;
  showView('run-view');
  $('run-title').textContent = name;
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
  const status = run.running ? 'running' : run.status;
  $('run-badge').className = `badge ${status}`;
  $('run-badge').textContent = STATUS[status] ?? status;
  $('open-studio').href = `${STUDIO}?app=${encodeURIComponent(run.frontdoor ?? run.url)}`;
  $('apply-open').disabled = !['proposed', 'applied'].includes(run.status);
  $('prepare').disabled = !run.repo || run.preparing || !['proposed', 'applied'].includes(run.status);
  $('prepare').textContent = run.preparing ? 'Preparing…' : 'Prepare code changes';
  $('prepare').title = run.repo ? `Clone ${run.repo}, change the app, build and verify it` : 'This run has no app repository';
  renderSteps(run);
  $('run-error').hidden = !run.error;
  $('run-error').textContent = run.error ? `This run stopped: ${run.error}` : '';
  if (['proposed', 'applied'].includes(run.status) && !state.proposal) state.proposal = await api(`/api/runs/${name}/proposal`);
  state.drift = run.drift?.at && !run.drift.checking ? await api(`/api/runs/${name}/drift`).catch(() => null) : state.drift;
  render();
  if (!run.running && run.status !== 'running') loadRuns().catch(() => {});
}

function renderSteps(run) {
  const busy = run.running || run.status === 'running';
  $('steps').hidden = !busy;
  if (!busy) return;
  const at = STEPS.findIndex(([k]) => k === run.step);
  $('steps').replaceChildren(...STEPS.map(([, label], i) => h('li', { class: i < at ? 'done' : i === at ? 'now' : '' }, label)));
}

function render() {
  for (const t of ['candidates', 'report']) {
    $(`tab-${t}`).hidden = state.tab !== t;
    document.querySelector(`.panel-tab[data-tab="${t}"]`).setAttribute('aria-selected', String(state.tab === t));
  }
  if (state.tab === 'candidates') renderCandidates();
  else renderReport();
}

/* ---- candidates ---- */

const shots = new Map();
/** A screenshot's address the page can use (the hosted runner needs the session, which CSS can't send). */
function shotUrl(path) {
  const url = `${API}/api/runs/${state.current}/${path}`;
  if (!state.token) return Promise.resolve(url);
  if (!shots.has(url)) shots.set(url, fetch(url, { headers: { Authorization: `Bearer ${state.token}` } }).then((r) => r.blob()).then((b) => URL.createObjectURL(b)));
  return shots.get(url);
}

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
  } catch (e) {
    window.alert(`That change wasn't saved: ${e.message}`);
  }
}

const DOING = { crawl: 'Reading the pages', import: 'Proposing models and records', review: 'Claude is reviewing the proposal' };
const clock = (ms) => `${Math.floor(ms / 60000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}`;

/** While a run works: what it is doing, for how long, each page read so far and the latest page. */
function liveRun(run) {
  const read = (run.log ?? []).filter((l) => l.startsWith('read '));
  const since = Date.parse(run.startedAt) || Date.now();
  const time = h('span', { class: 'live-time' }, clock(Date.now() - since));
  const tick = setInterval(() => { if (!time.isConnected) clearInterval(tick); else time.textContent = clock(Date.now() - since); }, 1000);
  const shot = h('div', { class: 'live-shot' }, h('span', { class: 'note' }, 'The first page shows here once it is read'));
  if (read.length) {
    shotUrl(`screenshots/${read.length}.jpg`).then((u) => {
      shot.replaceChildren(h('img', { src: u, alt: `The last page read: ${read.at(-1).slice(5).split(':')[0]}` }));
    }).catch(() => {});
  }
  return h('div', { class: 'live' },
    h('div', { class: 'live-head' },
      h('span', { class: 'spinner', 'aria-hidden': 'true' }),
      h('div', {},
        h('p', { class: 'live-now', role: 'status' }, `${DOING[run.step] ?? 'Working'}${run.step === 'crawl' ? ` of ${new URL(run.url).host}` : ''}…`),
        h('p', { class: 'note' }, time, ` · ${read.length} page${read.length === 1 ? '' : 's'} read · a run usually takes 30 seconds to 2 minutes`))),
    h('div', { class: 'live-body' },
      h('ul', { class: 'live-pages' }, ...(read.length ? read.map((l) => {
        const [route, rest] = l.slice(5).split(': ');
        return h('li', {}, h('span', { class: 'ok', 'aria-hidden': 'true' }, '✓'), h('code', {}, route), h('span', { class: 'note' }, rest ?? ''));
      }) : [h('li', { class: 'note' }, 'Opening the first page in a browser…')]),
        ...(run.log ?? []).filter((l) => !l.startsWith('read ')).slice(-3).map((l) => h('li', { class: 'note' }, l))),
      shot));
}

function renderCandidates() {
  const p = state.proposal;
  const box = $('tab-candidates');
  if (!p) {
    const r = state.run;
    box.replaceChildren(r && (r.running || r.status === 'running') ? liveRun(r)
      : h('p', { class: 'note' }, r?.status === 'failed' ? '' : 'The proposal shows here when the run is done.'));
    return;
  }
  for (const d of p.decisions) d.decision = decisionOf(p, d); // a split list's items go with their parent
  const kept = p.decisions.filter((d) => d.decision !== 'skip' && d.model);
  const records = (m) => p.records.filter((r) => r.model === m);
  // what to look at: the uncertain calls first, the rest a click away
  const views = {
    check: ['To check', (d) => d.confidence < 0.7],
    kept: ['Kept', (d) => d.decision !== 'skip' && d.model],
    skipped: ['Set aside', (d) => d.decision === 'skip' || !d.model],
    all: ['All', () => true],
  };
  if (!views[state.filter]) state.filter = p.decisions.some(views.check[1]) ? 'check' : 'all';
  const shown = p.decisions.filter(views[state.filter][1]);
  const filters = h('div', { class: 'segmented filters', role: 'group', 'aria-label': 'Show' },
    Object.entries(views).map(([k, [label, test]]) => h('button', {
      type: 'button', class: `segment${state.filter === k ? ' is-selected' : ''}`, 'aria-pressed': String(state.filter === k),
      onclick: () => { state.filter = k; renderCandidates(); },
    }, `${label} (${p.decisions.filter(test).length})`)));
  const cards = [...shown].sort((a, b) => (a.decision === 'skip') - (b.decision === 'skip')).map((d) => {
    const m = p.models.find((x) => x.name === d.model);
    const parent = d.follows && p.models.find((x) => x.name === d.follows);
    const source = m ? Object.values(m.fieldSources ?? {})[0] ?? 'dom' : null;
    const rs = m ? records(m.name) : [];
    return h('article', { class: `candidate${d.decision === 'skip' ? ' skip' : ''}` },
      crop(d),
      h('div', { class: 'candidate-body' },
        h('div', { class: 'candidate-head' },
          h('h3', { class: 'candidate-title' }, m?.title ?? 'Not content'),
          m && h('span', { class: 'candidate-name' }, m.name)),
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
  });
  box.replaceChildren(
    h('p', { class: 'summary-line' }, `${kept.length} models to create, ${p.decisions.length - kept.length} set aside. Change any call before you apply.`),
    filters,
    cards.length ? h('div', { class: 'candidates' }, cards) : h('p', { class: 'note' }, 'Nothing here.'),
  );
}

/* ---- report ---- */

function kpi(label, value, note) {
  return h('div', { class: 'kpi' }, h('div', { class: 'kpi-label' }, label), h('div', { class: 'kpi-value' }, value), note && h('div', { class: 'kpi-note' }, note));
}

function renderReport() {
  const run = state.run;
  const p = state.proposal;
  const box = $('tab-report');
  if (!run) return;
  const ai = run.readability?.before;
  const kept = p ? p.decisions.filter((d) => d.decision !== 'skip' && d.model).length : '–';
  const coverage = Object.entries(run.coverage ?? {});
  box.replaceChildren(h('div', { class: 'report' },
    h('div', { class: 'kpis' },
      kpi('Pages read', run.counts?.pages ?? '–', run.counts ? `${run.counts.elements} elements` : null),
      kpi('Models', kept, p ? `${p.records.length} records · ${p.bindings.length} bindings` : null),
      kpi('AI readability', ai ? `${ai.overall.pct}%` : '–', 'of the content is in the HTML before any script runs'),
      kpi('AI cost', `$${(run.cost?.aiUsd ?? 0).toFixed(3)}`, "Claude's review"),
      kpi('Time', run.timings?.total ? `${Math.round(run.timings.total / 1000)}s` : '–', Object.entries(run.timings ?? {}).filter(([k]) => k !== 'total').map(([k, v]) => `${k} ${Math.round(v / 1000)}s`).join(' · '))),
    ai && h('h3', {}, 'What AI crawlers can read, page by page'),
    ai && h('p', { class: 'note' }, 'GPTBot, ClaudeBot and most SEO tools read the HTML as served and run no scripts. Content rendered in the browser is invisible to them. After onboarding, the app reads its records on the server, so the content is in the HTML.'),
    ai && h('table', { class: 'table' },
      h('thead', {}, h('tr', {}, h('th', {}, 'Page'), h('th', {}, 'Readable'), h('th', {}, ''), h('th', {}, 'Missing, for example'))),
      h('tbody', {}, ai.routes.map((r) => h('tr', {},
        h('td', {}, r.route),
        h('td', {}, `${r.pct}%`),
        h('td', {}, h('div', { class: `bar${r.pct < 90 ? ' low' : ''}` }, h('span', { style: { width: `${r.pct}%` } }))),
        h('td', {}, r.missing[0] ?? ''))))),
    run.review && h('h3', {}, "Claude's review"),
    run.review && h('ul', { class: 'changes' }, run.review.applied.map((c) => h('li', {}, c)), run.review.ignored.map((c) => h('li', { class: 'note' }, `Set aside: ${c}`))),
    run.applied && h('h3', {}, 'Applied'),
    run.applied && h('p', {}, `${new Date(run.applied.at).toLocaleString()}: ${run.applied.writes} writes${run.applied.failed.length ? `, failed: ${run.applied.failed.join(', ')}` : ', all done'}.`),
    run.applied?.log?.length && h('pre', { class: 'log' }, run.applied.log.join('\n')),
    run.frontdoor && state.token && h('div', { class: 'actions' },
      h('a', { href: run.frontdoor, target: '_blank', rel: 'noopener' }, run.frontdoor),
      h('button', { type: 'button', onclick: (e) => setUpAddress(e.currentTarget) }, 'Set up the address again'),
      run.address && h('span', { class: 'status' }, run.address.line)),
    run.frontdoor && run.frontdoorErrors && h('p', { class: run.frontdoorErrors.day ? 'alert' : 'note' },
      `Front door errors in the last day: ${run.frontdoorErrors.day}`,
      run.frontdoorErrors.last ? ` (latest: ${run.frontdoorErrors.last.path}, ${run.frontdoorErrors.last.reason})` : ''),
    run.status === 'applied' && h('h3', {}, 'Drift'),
    run.status === 'applied' && driftPanel(run),
    coverage.length > 0 && h('h3', {}, 'Marked for SC Studio, page by page'),
    coverage.length > 0 && h('table', { class: 'table' },
      h('thead', {}, h('tr', {}, h('th', {}, 'Page'), h('th', {}, 'Records'), h('th', {}, 'Fields'), h('th', {}, 'Measured'), h('th', {}, 'Missing, for example'))),
      h('tbody', {}, coverage.map(([route, c]) => h('tr', {},
        h('td', {}, route),
        h('td', {}, h('span', { class: c.records.found < 0.8 * c.records.expected ? 'pill low' : null }, `${c.records.found} of ${c.records.expected} records`)),
        h('td', {}, `${c.fields.found} of ${c.fields.expected} fields`),
        h('td', {}, ago(c.at)),
        h('td', {}, (c.missing ?? []).slice(0, 3).join(', ')))))),
    run.pr && h('h3', {}, 'Code changes'),
    run.pr && prPanel(run),
    h('h3', {}, 'Log'),
    h('pre', { class: 'log' }, (run.log ?? []).join('\n'))));
}

/** What the app changed since the import (the daily check): take the app's text, or keep Experience Workspace's. */
function driftPanel(run) {
  const d = run.drift ?? {};
  const changed = state.drift?.changed ?? [];
  return h('div', {},
    h('p', { class: 'note' }, 'Each day at 06:00 UTC, the app is read again and compared with what was imported.',
      !d.checking && h('button', { type: 'button', onclick: (e) => checkDrift(e.currentTarget) }, 'Check the app for changes now')),
    d.error && h('p', { class: 'alert' }, `The last drift check stopped: ${d.error}`),
    d.checking && h('p', { class: 'note' }, 'Checking the app for changes…'),
    d.at && h('p', { class: 'note' }, `Checked ${ago(d.at)}: ${d.changed} changed in the app since the import, ${d.missing} no longer found (the layout changed), ${d.editedInEw} edited in Experience Workspace (it wins).`),
    changed.length > 0 && h('ul', { class: 'changes' }, changed.map((c) => h('li', {},
      h('p', {}, h('code', {}, c.route), ` ${c.path} · ${c.field}`),
      h('p', { class: 'note' }, `Was: ${c.was}`),
      h('p', {}, `Now: ${String(c.now).replace(/<[^>]+>/g, ' ')}`),
      h('div', { class: 'actions' },
        h('button', { type: 'button', class: 'primary', onclick: (e) => resolveDrift(e.currentTarget, c, 'take') }, "Take the app's text"),
        h('button', { type: 'button', onclick: (e) => resolveDrift(e.currentTarget, c, 'keep') }, "Keep Experience Workspace's"))))));
}

/** Starts a drift check now (it reads the app again, so it takes a minute or two). */
async function checkDrift(button) {
  button.disabled = true;
  try {
    await api(`/api/runs/${state.current}/drift`, { method: 'POST' });
  } catch (e) {
    window.alert(`The check didn't start: ${e.message}`);
  }
  await refreshRun();
}

/** take: writes the app's text to the record with the person's own sign-in; keep: hides it until the app's text changes again. */
async function resolveDrift(button, c, how) {
  // one at a time: every change's buttons wait for this one (the runner takes one per run)
  const all = [...(button.closest('.changes')?.querySelectorAll('button') ?? [button])];
  all.forEach((b) => { b.disabled = true; });
  try {
    await api(`/api/runs/${state.current}/drift/${how}`, { method: 'POST', body: JSON.stringify({ path: c.path, field: c.field }) });
  } catch (e) {
    window.alert(how === 'take' ? `The app's text wasn't written: ${e.message}` : `That wasn't saved: ${e.message}`);
  }
  await refreshRun();
}

function prPanel(run) {
  const pr = run.pr;
  if (pr.error) return h('p', { class: 'alert' }, `Preparing the changes stopped: ${pr.error}`);
  if (run.preparing) {
    const steps = { download: 'Downloading the repository', install: 'Installing the app', change: 'Claude is changing the app', build: 'Building the app, before and after', verify: 'Comparing the pages, before and after' };
    return h('div', {},
      h('p', { class: 'note' }, `${steps[pr.step] ?? 'Cloning, changing the app with Claude Code, building and verifying'}…`),
      pr.log?.length && h('pre', { class: 'log' }, pr.log.join('\n')));
  }
  const v = run.verify;
  return h('div', {},
    h('p', {}, `Branch ${pr.branch} of ${pr.repo}${pr.appDir && pr.appDir !== '.' ? ` (${pr.appDir})` : ''}. Claude Code: ${(pr.ai?.usd ?? 0).toFixed(3)}, ${pr.ai?.turns ?? '?'} turns.`),
    v && h('div', { class: 'kpis' },
      kpi('Parity', `${v.parity}%`, 'every text shown before is still shown'),
      kpi('Marked for SC Studio', `${v.recordsMarked}/${v.recordsExpected}`, 'records'),
      kpi('AI readability after', `${v.readabilityAfter.overall.pct}%`, run.readability?.before ? `was ${run.readability.before.overall.pct}%` : null)),
    pr.ai?.summary && h('p', {}, pr.ai.summary),
    h('pre', { class: 'log' }, pr.stat || '(no changes)'),
    pr.url ? h('p', {}, h('a', { href: pr.url, target: '_blank', rel: 'noopener' }, `PR: ${pr.url}`))
      : h('div', { class: 'actions' },
        h('button', { type: 'button', class: 'primary', disabled: !pr.ready, onclick: openPr }, 'Open PR'),
        !pr.ready && h('span', { class: 'status' }, 'Not ready: parity must be 100% with records marked.')));
}

async function setUpAddress(button) {
  button.disabled = true;
  button.textContent = 'Setting up…';
  try {
    await api(`/api/runs/${state.current}/address`, { method: 'POST', body: '{}' });
  } catch (e) {
    window.alert(`The address wasn't set up: ${e.message}`);
  }
  await refreshRun();
}

async function openPr() {
  if (!window.confirm(`Commit, push ${state.run.pr.branch} and open a PR on ${state.run.pr.repo}?`)) return;
  try {
    await api(`/api/runs/${state.current}/pr/open`, { method: 'POST', body: '{}' });
    await refreshRun();
  } catch (e) {
    window.alert(`The PR wasn't opened: ${e.message}`);
  }
}

async function prepare() {
  try {
    await api(`/api/runs/${state.current}/pr`, { method: 'POST', body: JSON.stringify({ repo: state.run.repo, appDir: state.run.appDir }) });
    state.tab = 'report';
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
  const row = (on, text) => h('li', {}, h('span', { class: `dot${on ? ' on' : ''}` }), text);
  $('connections').replaceChildren(
    c.github.app
      ? row(c.github.connected, h('span', {}, `GitHub: the ${c.github.app} App, on ${c.github.repos.join(', ') || 'no repositories yet'}. `, h('a', { href: c.github.install, target: '_blank', rel: 'noopener' }, 'Add a repository')))
      : row(c.github.connected, c.github.connected ? `GitHub: connected as ${c.github.login ?? 'you'} (this computer's gh sign-in)${c.github.customToken ? ', custom token set' : ''}` : c.github.note ?? 'GitHub: not connected. On this computer, run: gh auth login'),
    row(Boolean(c.ew.local?.saved || c.ew.customToken || state.token), state.token ? 'Experience Workspace: your session here' : c.ew.local?.saved ? `Experience Workspace: signed in on this computer${c.ew.local.expires ? ` until ${new Date(c.ew.local.expires).toLocaleString()}` : ''}` : 'Experience Workspace: not signed in. Run: npx github:adobe-rnd/da-auth-helper token'),
    row(c.claude.available, c.claude.available ? `Claude Code: ${c.claude.version}` : 'Claude Code: not installed (the review and the code changes need it)'),
    row(c.aem.token, c.aem.token ? 'AEM token: set (for AEM Assets)' : 'AEM token: not set (only needed for AEM Assets)'),
  );
  f.site.value = st.defaults.site; f.codeRepo.value = st.defaults.codeRepo; f.helix6.checked = st.defaults.helix6; f.aemRepo.value = st.defaults.aemRepo;
  f.write.checked = st.permissions.write; f.git.checked = st.permissions.git;
}

async function openSettings() {
  state.current = null;
  clearInterval(state.poll);
  showView('settings-view');
  state.settings = await api('/api/settings');
  renderSettings();
}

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
    createSite: f.newSite.checked, repo: v('repo') || undefined, appDir: v('appDir') || undefined,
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
  $('new').addEventListener('click', showStart);
  $('settings-open').addEventListener('click', () => openSettings().catch((e) => window.alert(e.message)));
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
    $('start-view').querySelector('.start').prepend(h('p', { class: 'alert' }, 'Open SC Onboard from Experience Workspace (da.live/app/aemxsc/sc-onboard/onboard/index) so it can work as you.'));
  }
  try {
    const health = await api('/api/health');
    if (!health.claude) $('start').review.parentElement.append(h('span', { class: 'hint' }, ' (Claude Code isn\'t installed here, so this is skipped)'));
  } catch {
    $('start-view').querySelector('.start').prepend(h('p', { class: 'alert' }, LOCAL ? "SC Onboard's runner isn't running on this computer. Start it with: node runner/cli.mjs serve" : "SC Onboard's runner can't be reached right now."));
  }
  state.settings = await api('/api/settings').catch(() => null);
  if (state.settings?.defaults.site) $('start').site.value = state.settings.defaults.site;
  await loadRuns().catch(() => {});
  const fromHash = window.location.hash.slice(1);
  if (fromHash && state.runs.some((r) => r.name === fromHash)) openRun(fromHash);
}

init();
