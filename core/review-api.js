/*
 * Claude's review over the Messages API, for the hosted runner (a Worker has no Claude Code CLI).
 * Same instructions and patch schema as the CLI path; the answer comes back through one tool (newer
 * models don't take a forced tool_choice, so the instructions ask for it), then is checked and
 * applied by applyPatch. The kept models are reviewed in groups of GROUP, side by side; `images`
 * (decisions) => [{ caption, media_type, data }] adds pictures of the candidates (the hosted runner's crops;
 * a caption without data is sent as text). A group that fails is reported in `ignored`; the others are kept.
 * Then one merge pass sees the whole catalog of kept models at once and merges those of the same kind.
 */
import { MERGE_SCHEMA, MERGE_SYSTEM, NAME_SCHEMA, NAME_SYSTEM, PATCH_SCHEMA, REVIEW_SYSTEM, applyMergePass, applyPatch, catalog, dedupeRenames, groupCandidates, reviewable, stillUnnamed, summarize, unnamed } from './refine.js';

export const REVIEW_MODEL = 'claude-sonnet-5-5';
// list prices per million tokens, for the run's cost line (estimated: check the current price list)
const USD_PER_MTOK = { input: 3, output: 15 };
const GROUP = 12; // models per request, and images per request
const AT_ONCE = 4;

export async function reviewWithApi(proposal, { apiKey, model = REVIEW_MODEL, fetchFn = fetch, log = () => {}, images = null } = {}) {
  if (!apiKey) throw new Error('No AI review key on the runner');
  const groups = groupCandidates(proposal, GROUP);
  log(`AI review of ${reviewable(proposal).length} models${groups.length > 1 ? ` in ${groups.length} groups` : ''}…`);
  const answers = [];
  let next = 0;
  const worker = async () => {
    while (next < groups.length) {
      const i = next++;
      answers[i] = await ask(proposal, groups[i], { apiKey, model, fetchFn, log, images }).catch((error) => ({ error, usage: error.usage ?? {} }));
    }
  };
  await Promise.all(Array.from({ length: Math.min(AT_ONCE, groups.length) }, worker));
  if (answers.length && answers.every((a) => a.error)) throw answers[0].error;
  // one group after another, so a rename can't take a name an earlier group gave
  let p = proposal; const applied = []; const ignored = []; const usage = { input_tokens: 0, output_tokens: 0 };
  answers.forEach((a, i) => {
    usage.input_tokens += a.usage.input_tokens ?? 0; usage.output_tokens += a.usage.output_tokens ?? 0;
    if (a.error) { ignored.push(`Group ${i + 1} of ${groups.length} wasn't reviewed: ${a.error.message}`); return; }
    const r = applyPatch(p, dedupeRenames(a.patch, p.models.map((m) => m.name)));
    p = r.proposal; applied.push(...r.applied); ignored.push(...r.ignored);
  });
  if (reviewable(p).length > 1) {
    log(`AI review: merge pass over ${reviewable(p).length} models…`);
    const text = `Consolidate this catalog:\n${JSON.stringify(catalog(p))}`;
    const m = await call(text, { apiKey, model, fetchFn, system: MERGE_SYSTEM, schema: MERGE_SCHEMA }).catch((error) => ({ error, usage: error.usage ?? {} }));
    usage.input_tokens += m.usage.input_tokens ?? 0; usage.output_tokens += m.usage.output_tokens ?? 0;
    if (m.error) ignored.push(`The merge pass didn't run: ${m.error.message}`);
    else {
      const r = applyMergePass(p, m.patch);
      p = r.proposal; applied.push(...r.applied); ignored.push(...r.ignored);
    }
  }
  // what the merge pass left named from the markup (a refused merge's members): one small request, names only
  if (unnamed(p).length) {
    const text = `Name these models:\n${JSON.stringify(catalog(p, { only: unnamed(p) }))}`;
    const n = await call(text, { apiKey, model, fetchFn, system: NAME_SYSTEM, schema: NAME_SCHEMA }).catch((error) => ({ error, usage: error.usage ?? {} }));
    usage.input_tokens += n.usage.input_tokens ?? 0; usage.output_tokens += n.usage.output_tokens ?? 0;
    if (n.error) ignored.push(`The naming request didn't run: ${n.error.message}`);
    else {
      const r = applyMergePass(p, { renames: n.patch.renames });
      p = r.proposal; applied.push(...r.applied); ignored.push(...r.ignored);
    }
  }
  ignored.push(...stillUnnamed(p));
  const costUsd = (usage.input_tokens * USD_PER_MTOK.input + usage.output_tokens * USD_PER_MTOK.output) / 1e6;
  return { proposal: p, applied, ignored, costUsd, usage };
}

/** One request: these models' summary, with their pictures if there are any. Returns { patch, usage }. */
async function ask(proposal, names, { apiKey, model, fetchFn, log, images }) {
  const text = `Review this proposal:\n${JSON.stringify(summarize(proposal, { only: names }))}`;
  const pictures = images ? (await images(proposal.decisions.filter((d) => names.includes(d.model)))).slice(0, GROUP) : [];
  const content = pictures.length ? [{ type: 'text', text }, ...pictures.flatMap((x) => [
    { type: 'text', text: x.caption },
    ...(x.data ? [{ type: 'image', source: { type: 'base64', media_type: x.media_type, data: x.data } }] : []),
  ])] : text;
  return call(content, { apiKey, model, fetchFn, system: REVIEW_SYSTEM, schema: PATCH_SCHEMA, fallback: pictures.some((x) => x.data) ? text : null, log });
}

/** One Messages API call answered through the patch tool. `fallback`: the text-only content to retry with when the pictures are refused. */
async function call(content, { apiKey, model, fetchFn, system, schema, fallback = null, log = () => {} }) {
  const post = (c) => fetchFn('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({
      model,
      max_tokens: 8000,
      system: `${system}
Answer only by calling the patch tool, once.`,
      tools: [{ name: 'patch', description: 'The review, as a patch to the proposal.', input_schema: schema }],
      messages: [{ role: 'user', content: c }],
    }),
  });
  let res = await post(content);
  // a picture Claude won't take (too large, unreadable) shouldn't cost the review
  if (res.status === 400 && fallback) {
    const why = (await res.json().catch(() => ({}))).error?.message ?? 'HTTP 400';
    log(`The AI review couldn't use the screenshots (${why}); reviewing from text only`);
    res = await post(fallback);
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`AI review service: ${body.error?.message ?? `HTTP ${res.status}`}`);
  const patch = body.content?.find((c) => c.type === 'tool_use')?.input;
  if (!patch) throw Object.assign(new Error('The AI review returned no changes'), { usage: body.usage });
  return { patch, usage: body.usage ?? {} };
}
