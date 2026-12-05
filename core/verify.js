/*
 * The app before and after its code changes, compared (isomorphic: the computer's verify and the
 * cloud's): parity (every text shown before is still shown), records and fields marked for SC
 * Studio, and AI readability after.
 */
import { approved } from './proposal.js';
import { readability } from './readability.js';
import { norm } from './values.js';

const texts = (route) => new Set(route.elements.filter((e) => e.kind !== 'image').map((e) => norm(e.text)).filter((t) => t.length > 3));

export function compare(before, after, proposal) {
  const afterRoutes = new Map(after.routes.map((r) => [r.route, r]));
  const live = new Set(proposal.decisions.filter((d) => !d.model).flatMap((d) => d.reason.match(/"([^"]+)"/)?.[1] ?? []).map(norm));
  const expectedPaths = new Set(approved(proposal).records.map((r) => r.path));
  const routes = before.routes.map((b) => {
    const a = afterRoutes.get(b.route);
    if (!a) return { route: b.route, missing: true };
    const want = [...texts(b)].filter((t) => !live.has(t));
    const have = texts(a);
    const lost = want.filter((t) => !have.has(t));
    return {
      route: b.route,
      parity: want.length ? Math.round(((want.length - lost.length) / want.length) * 100) : 100,
      lost: b.elements.filter((e) => lost.includes(norm(e.text))).map((e) => e.text.slice(0, 80)).slice(0, 5),
      records: a.sc?.records ?? [],
      fields: a.sc?.fields ?? 0,
      site: a.sc?.site ?? null,
      bridge: Boolean(a.sc?.bridge),
    };
  });
  const shown = new Set(routes.flatMap((r) => r.records ?? []));
  return {
    routes,
    parity: Math.min(...routes.map((r) => (r.missing ? 0 : r.parity))),
    recordsMarked: [...expectedPaths].filter((p) => shown.has(p)).length,
    recordsExpected: [...expectedPaths].filter((p) => before.routes.length && proposal.bindings.some((b) => b.path === p)).length,
    unknownPaths: [...shown].filter((p) => !expectedPaths.has(p)),
    readabilityAfter: readability(after, proposal),
  };
}

export function formatVerify(v, before) {
  const lines = [
    `Parity (texts still shown): ${v.parity}% on the worst page`,
    `Records marked for SC Studio: ${v.recordsMarked} of ${v.recordsExpected}${v.unknownPaths.length ? ` · unknown paths: ${v.unknownPaths.join(', ')}` : ''}`,
    `AI readability: ${before ? `${before.overall.pct}% before → ` : ''}${v.readabilityAfter.overall.pct}% after`,
    ...v.routes.map((r) => (r.missing ? `  ${r.route}: not found after the change`
      : `  ${r.route.padEnd(34)} parity ${String(r.parity).padStart(3)}% · ${r.records.length} records, ${r.fields} fields marked${r.site ? '' : ' · no sc:site tag'}${r.bridge ? '' : ' · no bridge'}${r.lost.length ? ` · lost: "${r.lost[0]}"` : ''}`)),
  ];
  return lines.join('\n');
}
