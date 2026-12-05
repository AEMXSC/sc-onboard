/*
 * Claude's review over the Messages API, for the hosted runner (a Worker has no Claude Code CLI).
 * Same instructions and patch schema as the CLI path; the answer comes back through one tool (newer
 * models don't take a forced tool_choice, so the instructions ask for it), then is checked and
 * applied by applyPatch.
 */
import { PATCH_SCHEMA, REVIEW_SYSTEM, applyPatch, summarize } from './refine.js';

export const REVIEW_MODEL = 'claude-sonnet-5-5';
// list prices per million tokens, for the run's cost line (estimated: check the current price list)
const USD_PER_MTOK = { input: 3, output: 15 };

export async function reviewWithApi(proposal, { apiKey, model = REVIEW_MODEL, fetchFn = fetch, log = () => {} } = {}) {
  if (!apiKey) throw new Error('No Claude API key on the runner');
  log(`asking Claude (${model}) to review ${proposal.models.length} models…`);
  const res = await fetchFn('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({
      model,
      max_tokens: 8000,
      system: `${REVIEW_SYSTEM}
Answer only by calling the patch tool, once.`,
      tools: [{ name: 'patch', description: 'The review, as a patch to the proposal.', input_schema: PATCH_SCHEMA }],
      messages: [{ role: 'user', content: `Review this proposal:\n${JSON.stringify(summarize(proposal))}` }],
    }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Claude API: ${body.error?.message ?? `HTTP ${res.status}`}`);
  const patch = body.content?.find((c) => c.type === 'tool_use')?.input;
  if (!patch) throw new Error('Claude returned no review');
  const u = body.usage ?? {};
  const costUsd = ((u.input_tokens ?? 0) * USD_PER_MTOK.input + (u.output_tokens ?? 0) * USD_PER_MTOK.output) / 1e6;
  return { ...applyPatch(proposal, patch), costUsd, usage: u };
}
