/*
 * The front door's error reports (POST /api/frontdoor-errors, from frontdoor/worker.js when it fails
 * open). No Experience Workspace sign-in: the front door has none. Only hosts with a front door
 * config in KV are accepted, one write per host per 10 s, and the last 50 per host are kept.
 */
const KEEP = 50;
const EVERY_MS = 10_000;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_BODY = 2000;
const MAX_LENGTH = 4 * 1024; // Content-Length, checked before the body is read

const json = (body, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
const clip = (v, n) => String(v ?? '').slice(0, n);
export const errorsKey = (host) => `frontdoor-errors:${host}`;

/** Records one report. now: for tests. */
export async function recordFrontdoorError(request, env, now = Date.now()) {
  // without a Content-Length, a chunked body would be read whole
  const length = request.headers.get('Content-Length');
  if (length == null || !(Number(length) <= MAX_LENGTH)) return json({ error: 'Too large' }, 413);
  const text = await request.text();
  if (text.length > MAX_BODY) return json({ error: 'Too large' }, 413);
  let body;
  try { body = JSON.parse(text); } catch { return json({ error: 'Not JSON' }, 400); }
  const host = String(body?.host ?? '').toLowerCase();
  if (!/^[a-z0-9.-]+(:\d+)?$/.test(host) || !(await env.KV.get(`frontdoor:${host}`))) return json({ error: 'Not a front door' }, 403);
  const list = (await env.KV.get(errorsKey(host), 'json')) ?? [];
  const last = list.at(-1);
  if (last && now - Date.parse(last.received) < EVERY_MS) return json({ ok: false, limited: true }, 429);
  const at = Number.isNaN(Date.parse(body.at)) ? new Date(now).toISOString() : clip(body.at, 40);
  list.push({ path: clip(body.path, 300), reason: clip(body.reason, 300), at, received: new Date(now).toISOString() });
  await env.KV.put(errorsKey(host), JSON.stringify(list.slice(-KEEP)));
  return json({ ok: true }, 202);
}

/** For the run report: { day: errors in the last day, last: the latest }. */
export async function frontdoorErrors(env, host, now = Date.now()) {
  const list = (await env.KV.get(errorsKey(host), 'json')) ?? [];
  const day = list.filter((e) => now - Date.parse(e.received) < DAY_MS);
  return { day: day.length, last: day.at(-1) ?? null };
}
