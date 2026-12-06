/*
 * Drift: has the app's own content changed since the import? Isomorphic and pure: the hosted
 * runner crawls the app again (hosted/drift.js), reads the published records, and asks here.
 * Only text the app changed counts. A field edited in Experience Workspace since the import is
 * left alone (EW wins), and an element no longer found is reported apart (the layout changed).
 */
import { cleanHtml } from './values.js';

// as the front door's plainText (frontdoor/worker.js)
const plain = (v) => String(v ?? '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
export const valueAt = (data, pointer) => String(pointer).split('/').reduce((n, k) => (n == null ? n : n[k]), data);
const TEXT = ['text', 'richtext'];
const SAMPLE = 160; // importers/dom.js keeps this much of a value as its binding's sample

/** Is this the sample's text? The whole of it, or its start when the sample was cut short. */
const matches = (text, sample) => (sample.length >= SAMPLE ? plain(text).startsWith(plain(sample)) : plain(text) === plain(sample));
/** The same value, exactly: only whitespace is collapsed (case and tags are an edit). */
const squash = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();
const same = (a, b) => squash(a) === squash(b);
/** May Take write the app's text? Only while the record still holds the full import value (or nothing). */
export const safeToTake = (current, imported) => current == null || same(current, imported);
/** An element's value as the importer read it: an image's alt, else its cleaned HTML or text. */
const valueOf = (e) => (e.kind === 'image' ? e.alt : e.html ? cleanHtml(e.html) : e.text);

/**
 * Each text binding against the records ({ path: data }) and the page now (a crawl):
 * [{ route, path, field, status, was, now? }], status same | changed | missing | edited-in-ew.
 * A record is edited in EW when it differs from the value written at import (imported: the
 * proposal's { path: data }), or after a Take from the value Take wrote (taken: { 'path|field':
 * value }), which then also stands in for the sample. The element is found as the front door
 * finds it: at its selector if it still shows the sample, else by the sample's text anywhere on
 * the page (it moved); another text at the selector is a change, unless it is another binding's
 * text or an image (missing).
 */
export function compareToImport(bindings, records, pageNow, imported, taken = {}) {
  const pages = new Map((pageNow?.routes ?? []).map((r) => [r.route, r.elements]));
  return bindings.filter((b) => TEXT.includes(b.aue)).map((b) => {
    const since = taken[`${b.path}|${b.field}`];
    const was = String(since ?? b.sample ?? '');
    const out = { route: b.route, path: b.path, field: b.field, status: 'same', was };
    const value = records[b.path] == null ? undefined : valueAt(records[b.path], b.field);
    if (value != null && !same(value, since ?? valueAt(imported[b.path], b.field))) return { ...out, status: 'edited-in-ew' };
    const els = pages.get(b.route) ?? [];
    const shows = (e) => valueOf(e) != null && matches(valueOf(e), was);
    const at = els.find((e) => e.selector === b.selector);
    if ((at && shows(at)) || (plain(was).length >= 12 && els.some(shows))) return out;
    if (!at || !valueOf(at)) return { ...out, status: 'missing' };
    if (els.some(shows)) return out; // a short text that moved: another one now sits where it was
    // a removed section: an image, or another field's text (as it stands now: taken, else imported), sits at the selector
    const baseOf = (o) => taken[`${o.path}|${o.field}`] ?? valueAt(imported?.[o.path], o.field) ?? o.sample;
    const other = (o) => (o.path !== b.path || o.field !== b.field) && baseOf(o) != null && matches(valueOf(at), String(baseOf(o)));
    if (at.kind === 'image' || bindings.some(other)) return { ...out, status: 'missing' };
    return { ...out, status: 'changed', now: valueOf(at) };
  });
}

/** A change a person kept EW's value for: it stays hidden until the app shows another text. */
export const driftKey = (c) => `${c.path}|${c.field}|${c.now}`;

/** drift.json: { at, changed: [{ route, path, field, was, now }], missing: n, editedInEw: n }. */
export function driftReport(results, kept = [], at = new Date().toISOString()) {
  const hidden = new Set(kept);
  return {
    at,
    changed: results.filter((r) => r.status === 'changed' && !hidden.has(driftKey(r))).map(({ status, ...c }) => c),
    missing: results.filter((r) => r.status === 'missing').length,
    editedInEw: results.filter((r) => r.status === 'edited-in-ew').length,
  };
}

/** The runs the daily check starts: applied ones, the longest unchecked first, at most `max`. */
export const dueRuns = (runs, max = 20) => runs.filter((r) => r?.status === 'applied')
  .sort((a, b) => String(a.drift?.at ?? '').localeCompare(String(b.drift?.at ?? '')))
  .slice(0, max);

/** A copy of data with the value at a pointer ("title", "items/0/title") replaced. */
export function withValue(data, pointer, value) {
  const [k, ...rest] = String(pointer).split('/');
  const copy = Array.isArray(data) ? [...data] : { ...data };
  copy[k] = rest.length ? withValue(data?.[k] ?? {}, rest.join('/'), value) : value;
  return copy;
}
