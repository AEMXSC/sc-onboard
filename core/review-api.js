/*
 * Claude's review over the Messages API, for the hosted runner (a Worker has no Claude Code CLI).
 * Same instructions and patch schema as the CLI path; the answer comes back through one tool (newer
 * models don't take a forced tool_choice, so the instructions ask for it), then is checked and
 * applied by applyPatch. More than GROUP models are reviewed in groups, side by side; `images`
 * (decisions) => [{ caption, media_type, data }] adds pictures of the candidates (the hosted runner's crops;
 * a caption without data is sent as text). A group that fails is reported in `ignored`; the others are kept.
 */
import { PATCH_SCHEMA, REVIEW_SYSTEM, applyPatch, dedupeRenames, groupCandidates, summarize } from './refine.js';

export const REVIEW_MODEL = 'claude-sonnet-5-5';
// list prices per million tokens, for the run's cost line (estimated: check the current price list)
const USD_PER_MTOK = { input: 3, output: 15 };
const GROUP = 12; // models per request, and images per request
const AT_ONCE = 4;

export async function reviewWithApi(proposal, { apiKey, model = REVIEW_MODEL, fetchFn = fetch, log = () => {}, images = null } = {}) {
  if (!apiKey) throw new Error('No AI review key on the runner');
  const groups = groupCandidates(proposal, GROUP);
  log(`AI review of ${proposal.models.length} models${groups.length > 1 ? ` in ${groups.length} groups` : ''}…`);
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
  const costUsd = (usage.input_tokens * USD_PER_MTOK.input + usage.output_tokens * USD_PER_MTOK.output) / 1e6;
  return { proposal: p, applied, ignored, costUsd, usage };
}

/** One request: these models' summary, with their pictures if there are any. Returns { patch, usage }. */
async function ask(proposal, names, { apiKey, model, fetchFn, log, images }) {
  const text = `Review this proposal:\n${JSON.stringify(summarize(proposal, { only: names }))}`;
  const pictures = images ? (await images(proposal.decisions.filter((d) => names.includes(d.model)))).slice(0, GROUP) : [];
  const call = (content) => fetchFn('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({
      model,
      max_tokens: 8000,
      system: `${REVIEW_SYSTEM}
Answer only by calling the patch tool, once.`,
      tools: [{ name: 'patch', description: 'The review, as a patch to the proposal.', input_schema: PATCH_SCHEMA }],
      messages: [{ role: 'user', content }],
    }),
  });
  let res = await call(pictures.length ? [{ type: 'text', text }, ...pictures.flatMap((x) => [
    { type: 'text', text: x.caption },
    ...(x.data ? [{ type: 'image', source: { type: 'base64', media_type: x.media_type, data: x.data } }] : []),
  ])] : text);
  // a picture Claude won't take (too large, unreadable) shouldn't cost the review
  if (res.status === 400 && pictures.some((x) => x.data)) {
    const why = (await res.json().catch(() => ({}))).error?.message ?? 'HTTP 400';
    log(`The AI review couldn't use the screenshots (${why}); reviewing from text only`);
    res = await call(text);
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`AI review service: ${body.error?.message ?? `HTTP ${res.status}`}`);
  const patch = body.content?.find((c) => c.type === 'tool_use')?.input;
  if (!patch) throw Object.assign(new Error('The AI review returned no changes'), { usage: body.usage });
  return { patch, usage: body.usage ?? {} };
}
