/*
 * The Report tab, as Experience Modernization Agent's: Overview | Models | Coverage | Technical details.
 * Everything a run reports is here: the review, Apply's log, the front door, drift, the code changes and the log.
 */
import { approved } from '../core/proposal.js';
import { $, LOCAL, ago, api, busy, h, hooks, host, icon, secs, state } from './ui.js';

const SUBTABS = [['overview', 'Overview'], ['models', 'Models'], ['coverage', 'Coverage'], ['details', 'Technical details']];
const usd = (n) => `$${(n ?? 0).toFixed(3)}`;
const timingsLine = (run) => Object.entries(run.timings ?? {}).filter(([k]) => k !== 'total').map(([k, v]) => `${k} ${Math.round(v / 1000)}s`).join(' · ');
const section = (title, ...body) => h('section', { class: 'report-section' }, h('h3', {}, title), ...body);
const item = (title, ...body) => h('div', { class: 'report-item' }, h('h4', {}, title), ...body);
const goTo = (tab) => { state.tab = tab; hooks.render(); };

export function renderReport() {
  const run = state.run;
  if (!run) return;
  if (!SUBTABS.some(([k]) => k === state.rtab)) state.rtab = 'overview';
  const tabs = h('div', { class: 'sub-tabs', role: 'tablist', 'aria-label': 'Report' }, SUBTABS.map(([k, label]) => h('button', {
    type: 'button', role: 'tab', class: 'sub-tab', 'aria-selected': String(state.rtab === k), onclick: () => { state.rtab = k; renderReport(); },
  }, label)));
  const body = { overview, models, coverage, details }[state.rtab](run, state.proposal);
  $('tab-report').replaceChildren(tabs, h('div', { class: 'report' }, body));
}

/* ---- overview: the numbers as sentences, what's done, what's next ---- */

function overview(run, p) {
  const ai = run.readability?.before;
  const kept = p ? p.decisions.filter((d) => d.decision !== 'skip' && d.model).length : null;
  const t = timingsLine(run);
  return [
    h('div', { class: 'facts' },
      run.counts && h('p', { class: 'lead' }, `We read ${run.counts.pages} pages of ${host(run.url)} and found ${run.counts.elements} elements.`),
      p && h('p', {}, `We propose ${kept} models, with ${p.records.length} records and ${p.bindings.length} bindings.`),
      ai && h('p', {}, `${ai.overall.pct}% of the content is readable by AI crawlers: it is in the HTML before any script runs.`),
      h('p', {}, `The AI review cost ${usd(run.cost?.aiUsd)}`, run.timings?.total ? `, and the run took ${secs(run.timings.total)}${t ? ` (${t})` : ''}.` : '.')),
    section("What's done", ...done(run, p)),
    !busy(run) && section('Before you go live', ...next(run)),
    run.status === 'applied' && section('Drift', driftPanel(run)),
  ];
}

function done(run, p) {
  const c = run.consolidation;
  // after the AI review's merges, when there is a proposal; else as consolidation left it
  const types = p ? approved(p).models.length : c?.after.types;
  const items = [
    c && item('Content model',
      h('p', {}, `${types} content types for ${c.pages} pages (marketing sites usually have 10–20). The page crawl found ${c.before.types} types and ${c.before.records} records; consolidation left ${c.after.types} types and ${c.after.records} records, and the AI review merges sections of the same kind (listed under AI review).`),
      c.changes.length > 0 && h('ul', { class: 'changes' }, c.changes.map((x) => h('li', {}, x)))),
    run.review && item('AI review',
      h('p', { class: 'note' }, `${run.review.applied.length} changes passed the checks and were used; ${run.review.ignored.length} didn't and were set aside. Every change is listed here, and nothing is written until you apply.`),
      h('ul', { class: 'changes' }, run.review.applied.map((c) => h('li', {}, c)), run.review.ignored.map((c) => h('li', { class: 'note' }, `Set aside: ${c}`)))),
    run.classification && item('What is structured content',
      h('p', {}, classificationLine(run.classification.counts)),
      h('p', { class: 'note' }, 'Each candidate got one verdict, by rules in a fixed order (Stardust\'s decide skill): reused or referenced, enough items, a thing people find rather than a section of one page, and one shape. ',
        h('button', { type: 'button', class: 'link', onclick: () => { state.rtab = 'models'; renderReport(); } }, 'See each one, and why'), '.')),
    run.assembly && item('Pages',
      h('p', {}, `${run.assembly.pages.length} pages assembled: each is one page record holding its sections in order, which SC Studio's Compose adds, removes and reorders.`),
      h('ul', { class: 'changes' }, run.assembly.pages.map((x) => h('li', {}, `${x.route} → ${x.sections} section${x.sections === 1 ? '' : 's'}`))),
      run.assembly.changes.length > 0 && h('details', {}, h('summary', {}, 'What stayed a record of its own, and why'),
        h('ul', { class: 'changes' }, run.assembly.changes.map((x) => h('li', {}, x))))),
    run.applied && item('Applied',
      h('p', {}, `${new Date(run.applied.at).toLocaleString()}: ${run.applied.writes} writes${run.applied.failed.length ? `, failed: ${run.applied.failed.join(', ')}` : ', all done'}.`),
      run.applied.log?.length && h('details', {}, h('summary', {}, "Apply's log"), h('pre', { class: 'log' }, run.applied.log.join('\n')))),
    run.frontdoor && (state.token || run.frontdoorErrors) && item('Front door',
      state.token && h('div', { class: 'actions' },
        h('a', { href: run.frontdoor, target: '_blank', rel: 'noopener' }, run.frontdoor),
        h('button', { type: 'button', class: 'ghost small', onclick: (e) => setUpAddress(e.currentTarget) }, 'Set up the address again'),
        run.address && h('span', { class: 'status' }, run.address.line)),
      run.frontdoorErrors && h('p', { class: run.frontdoorErrors.day ? 'alert' : 'note' },
        `Front door errors in the last day: ${run.frontdoorErrors.day}`,
        run.frontdoorErrors.last ? ` (latest: ${run.frontdoorErrors.last.path}, ${run.frontdoorErrors.last.reason})` : '')),
    run.pr && item('Code changes', prPanel(run)),
  ].filter(Boolean);
  return items.length ? items : [h('p', { class: 'note' }, 'Nothing yet.')];
}

function next(run) {
  const ready = ['proposed', 'applied'].includes(run.status);
  if (!ready) return [h('p', { class: 'note' }, 'Nothing to do until the run proposes models.')];
  return [
    run.status === 'proposed' && item('Review the pages', h('p', {}, 'Check each call in ', h('button', { type: 'button', class: 'link', onclick: () => goTo('candidates') }, 'Pages'), ': model, singleton or skip.')),
    run.status === 'proposed' && item('Apply', h('p', {}, 'Write the models, records and images to Experience Workspace with Apply.')),
    run.repo && !run.pr && item('Prepare code changes', h('p', {}, `The coding agent changes ${run.repo} so the app reads its content from Experience Workspace, then builds and verifies it. You review the diff before any PR is opened.`)),
    run.pr && !run.pr.url && !run.preparing && item('Open the PR', h('p', {}, 'Review the changes above, then open the PR.')),
    (run.frontdoor || run.status === 'applied') && item('Edit in SC Studio', h('p', {}, 'Open the app in SC Studio to edit its content in place.')),
  ].filter(Boolean);
}

/* ---- models ---- */

const VERDICT = {
  structured: ['Structured content', 'ok'], shared: ['Shared section', 'ok'], page: ['Page content', 'ok'], dynamic: ['Live data, left in the app', 'off'], excluded: ['Left out', 'off'],
};

/** "8 types are structured content, 1 section is shared by several pages, 21 are page content…" */
function classificationLine(c) {
  const n = (k, one, many) => `${c[k]} ${c[k] === 1 ? one : many}`;
  return `${n('structured', 'type is', 'types are')} structured content, with records of their own; ${n('shared', 'section is', 'sections are')} shared by several pages; ${n('page', 'is', 'are')} page content, sections of their page; ${n('dynamic', 'is', 'are')} live data another system supplies, and ${n('excluded', 'is', 'are')} left out (not authored content).`;
}

/** One row per candidate: its verdict, why, and how sure. */
function verdicts(run) {
  const rows = (list) => h('table', { class: 'table' },
    h('thead', {}, h('tr', {}, h('th', {}, 'Candidate'), h('th', {}, 'Verdict'), h('th', {}, 'Why'), h('th', {}, 'Confidence'))),
    h('tbody', {}, list.map((m) => h('tr', {},
      h('td', {}, h('span', { class: 'mono' }, m.name), h('span', { class: 'note' }, ` ${m.records} record${m.records === 1 ? '' : 's'}, ${m.pages} page${m.pages === 1 ? '' : 's'}`)),
      h('td', {}, h('span', { class: `state ${VERDICT[m.verdict][1]}` }, VERDICT[m.verdict][0])),
      h('td', {}, m.reason, ...m.flags.map((f) => h('span', { class: 'note' }, ` (${f})`))),
      h('td', {}, m.confidence)))));
  const kept = run.classification.models.filter((m) => !['dynamic', 'excluded'].includes(m.verdict));
  const out = run.classification.models.filter((m) => ['dynamic', 'excluded'].includes(m.verdict));
  return [
    h('h3', {}, 'What is structured content'),
    h('p', { class: 'intro' }, classificationLine(run.classification.counts)),
    rows(kept),
    out.length > 0 && h('details', {}, h('summary', {}, `Left in the app (${out.length})`), rows(out)),
  ];
}

function models(run, p) {
  if (!p) return h('p', { class: 'note' }, 'The models show here when the run is done.');
  const word = { model: 'Kept', singleton: 'Kept, one record', skip: 'Set aside' };
  const open = (d) => { state.filter = 'all'; state.q = ''; state.closed.clear(); if (d) state.open.add(d.id); goTo('candidates'); };
  return [
    h('p', { class: 'intro' }, 'A model is a kind of content the app shows, such as a card, a banner or a product. Each row shows the records found and the call on it. Open a row to change it in Pages.'),
    h('table', { class: 'table' },
      h('thead', {}, h('tr', {}, h('th', {}, 'Model'), h('th', { class: 'num' }, 'Records'), h('th', { class: 'num' }, 'Fields'), h('th', {}, 'Decision'), h('th', {}, ''))),
      h('tbody', {}, p.models.map((m) => {
        const d = p.decisions.find((x) => x.model === m.name);
        const k = d?.decision ?? m.kind;
        return h('tr', { class: 'opens', tabindex: '0', onclick: () => open(d), onkeydown: (e) => { if (e.key === 'Enter') open(d); } },
          h('td', {}, m.title, ' ', h('span', { class: 'mono' }, m.name)),
          h('td', { class: 'num' }, String(p.records.filter((r) => r.model === m.name).length)),
          h('td', { class: 'num' }, String(Object.keys(m.schema.properties).length)),
          h('td', {}, h('span', { class: `state ${k === 'skip' ? 'off' : 'ok'}` }, word[k] ?? k)),
          h('td', { class: 'chev' }, icon('chevronright')));
      }))),
    ...(run.classification ? verdicts(run) : []),
  ];
}

/* ---- coverage: marked for SC Studio, and readable by AI ---- */

function coverage(run) {
  const cov = Object.entries(run.coverage ?? {});
  const ai = run.readability?.before;
  return [
    section('Marked for SC Studio, page by page', cov.length ? h('table', { class: 'table' },
      h('thead', {}, h('tr', {}, h('th', {}, 'Page'), h('th', {}, 'Records'), h('th', {}, 'Fields'), h('th', {}, 'Measured'), h('th', {}, 'Missing, for example'))),
      h('tbody', {}, cov.map(([route, c]) => h('tr', {},
        h('td', {}, route),
        h('td', {}, h('span', { class: `state ${c.records.found < 0.8 * c.records.expected ? 'warn' : 'ok'}` }, `${c.records.found} of ${c.records.expected} records`)),
        h('td', {}, `${c.fields.found} of ${c.fields.expected} fields`),
        h('td', {}, ago(c.at)),
        h('td', { class: 'note' }, (c.missing ?? []).slice(0, 3).join(', '))))))
      : h('p', { class: 'note' }, 'Not measured yet.')),
    section('What AI crawlers can read, page by page',
      h('p', { class: 'intro' }, 'AI crawlers such as GPTBot and PerplexityBot, and most SEO tools, read the HTML as served and run no scripts. Content rendered in the browser is invisible to them. After onboarding, the app reads its records on the server, so the content is in the HTML.'),
      ai ? h('table', { class: 'table' },
        h('thead', {}, h('tr', {}, h('th', {}, 'Page'), h('th', { class: 'num' }, 'Readable'), h('th', {}, ''), h('th', {}, 'Missing, for example'))),
        h('tbody', {}, ai.routes.map((r) => h('tr', {},
          h('td', {}, r.route),
          h('td', { class: 'num' }, `${r.pct}%`),
          h('td', {}, h('div', { class: `bar${r.pct < 90 ? ' low' : ''}` }, h('span', { style: { width: `${r.pct}%` } }))),
          h('td', { class: 'note' }, r.missing[0] ?? '')))))
        : h('p', { class: 'note' }, 'Not measured yet.')),
  ];
}

/* ---- technical details ---- */

function details(run) {
  const when = (iso) => iso && new Date(iso).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  const link = (url) => url && h('a', { href: url, target: '_blank', rel: 'noopener' }, url);
  const rows = [
    ['Started', when(run.startedAt)],
    ['Finished', when(run.finishedAt)],
    ['Duration', run.timings?.total ? `${secs(run.timings.total)}${timingsLine(run) ? ` (${timingsLine(run)})` : ''}` : null],
    ['App', link(run.url)],
    ['Pages read', run.counts && `${run.counts.pages} pages, ${run.counts.elements} elements`],
    ['Site', run.site],
    ['Records folder', run.root],
    ['Front door', link(run.frontdoor)],
    ['Repository', run.repo && `${run.repo}${run.appDir && run.appDir !== '.' ? ` (${run.appDir})` : ''}`],
    ['Runner', LOCAL ? 'This computer (sc-onboard serve)' : 'Hosted (Cloudflare)'],
    ['Cost', `${usd(run.cost?.aiUsd)}, AI review${run.pr?.ai ? `; ${usd(run.pr.ai.usd)}, code changes` : ''}`],
  ].filter(([, v]) => v);
  return [
    h('dl', { class: 'details' }, rows.flatMap(([k, v]) => [h('dt', {}, k), h('dd', {}, v)])),
    section('Log', h('pre', { class: 'log' }, (run.log ?? []).join('\n'))),
  ];
}

/* ---- drift, the front door and the code changes ---- */

/** What the app changed since the import (the daily check): take the app's text, or keep Experience Workspace's. */
function driftPanel(run) {
  const d = run.drift ?? {};
  const changed = state.drift?.changed ?? [];
  return h('div', { class: 'drift' },
    h('p', { class: 'note' }, 'Each day at 06:00 UTC, the app is read again and compared with what was imported. ',
      !d.checking && h('button', { type: 'button', class: 'link', onclick: (e) => checkDrift(e.currentTarget) }, 'Check the app for changes now')),
    d.error && h('p', { class: 'alert' }, `The last drift check stopped: ${d.error}`),
    d.checking && h('p', { class: 'note' }, h('span', { class: 'spinner small', 'aria-hidden': 'true' }), ' Checking the app for changes…'),
    d.at && h('p', {}, `Checked ${ago(d.at)}: ${d.changed} changed in the app since the import, ${d.missing} no longer found (the layout changed), ${d.editedInEw} edited in Experience Workspace (it wins).`),
    changed.length > 0 && h('ul', { class: 'changes drift-list' }, changed.map((c) => h('li', {},
      h('p', {}, h('code', {}, c.route), ` ${c.path} · ${c.field}`),
      h('p', { class: 'note' }, `Was: ${c.was}`),
      h('p', {}, `Now: ${String(c.now).replace(/<[^>]+>/g, ' ')}`),
      h('div', { class: 'actions' },
        h('button', { type: 'button', class: 'primary small', onclick: (e) => resolveDrift(e.currentTarget, c, 'take') }, "Take the app's text"),
        h('button', { type: 'button', class: 'ghost small', onclick: (e) => resolveDrift(e.currentTarget, c, 'keep') }, "Keep Experience Workspace's"))))));
}

/** Starts a drift check now (it reads the app again, so it takes a minute or two). */
async function checkDrift(button) {
  button.disabled = true;
  try {
    await api(`/api/runs/${state.current}/drift`, { method: 'POST' });
  } catch (e) {
    window.alert(`The check didn't start: ${e.message}`);
  }
  await hooks.refresh();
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
  await hooks.refresh();
}

function prPanel(run) {
  const pr = run.pr;
  if (pr.error) return h('p', { class: 'alert' }, `Preparing the changes stopped: ${pr.error}`);
  if (run.preparing) {
    const steps = { download: 'Downloading the repository', install: 'Installing the app', change: 'The coding agent is changing the app', build: 'Building the app, before and after', verify: 'Comparing the pages, before and after' };
    return h('div', {},
      h('p', { class: 'note' }, h('span', { class: 'spinner small', 'aria-hidden': 'true' }), ` ${steps[pr.step] ?? 'Cloning, changing the app, building and verifying'}…`),
      pr.log?.length && h('pre', { class: 'log' }, pr.log.join('\n')));
  }
  const v = run.verify;
  const before = run.readability?.before;
  return h('div', {},
    h('p', {}, `Branch ${pr.branch} of ${pr.repo}${pr.appDir && pr.appDir !== '.' ? ` (${pr.appDir})` : ''}. Coding agent: $${(pr.ai?.usd ?? 0).toFixed(3)}, ${pr.ai?.turns ?? '?'} turns.`),
    v && h('p', {}, `Parity ${v.parity}%: every text shown before is still shown. ${v.recordsMarked} of ${v.recordsExpected} records marked for SC Studio. AI readability after: ${v.readabilityAfter.overall.pct}%${before ? `, was ${before.overall.pct}%` : ''}.`),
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
  await hooks.refresh();
}

async function openPr() {
  if (!window.confirm(`Commit, push ${state.run.pr.branch} and open a PR on ${state.run.pr.repo}?`)) return;
  try {
    await api(`/api/runs/${state.current}/pr/open`, { method: 'POST', body: '{}' });
    await hooks.refresh();
  } catch (e) {
    window.alert(`The PR wasn't opened: ${e.message}`);
  }
}
