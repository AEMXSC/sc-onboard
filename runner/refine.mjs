/*
 * The judgment step: Claude reviews the deterministic proposal and suggests names, titles,
 * kind fixes and decisions (core/refine.js checks and applies them), then a merge pass sees the
 * whole catalog of kept models at once and merges those of the same kind. Runs `claude -p` with the
 * user's own Claude Code sign-in: no API key, no tools, no project context, structured output.
 */
import { spawn } from 'node:child_process';
import { MERGE_SCHEMA, MERGE_SYSTEM, NAME_SCHEMA, NAME_SYSTEM, PATCH_SCHEMA, REVIEW_SYSTEM, applyMergePass, applyPatch, catalog, reviewable, stillUnnamed, summarize, unnamed } from '../core/refine.js';

/** One `claude -p` request with structured output. Returns { patch, costUsd }. */
export async function askClaude({ system, schema, input }, { model = 'sonnet', timeoutMs = 300000 } = {}) {
  const args = [
    '-p', '--model', model, '--tools', '', '--strict-mcp-config', '--setting-sources', '',
    '--disable-slash-commands', '--no-session-persistence', '--system-prompt', system,
    '--output-format', 'json', '--json-schema', JSON.stringify(schema),
  ];
  const out = await new Promise((resolve, reject) => {
    const child = spawn('claude', args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }); // no shell: it would split the prompt and drop empty arguments
    let stdout = ''; let stderr = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error('The AI review took too long')); }, timeoutMs);
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', (e) => { clearTimeout(timer); reject(new Error(`Couldn't start the AI agent: ${e.message}. Is it set up on this computer (see the README)?`)); });
    child.on('close', () => { clearTimeout(timer); resolve({ stdout, stderr }); });
    child.stdin.end(input);
  });
  let result;
  try { result = JSON.parse(out.stdout); } catch { throw new Error(`The AI review's answer wasn't JSON: ${(out.stderr || out.stdout).slice(0, 300)}`); }
  if (result.is_error) throw new Error(`AI review: ${String(result.result).slice(0, 300)}`);
  if (!result.structured_output) throw new Error('The AI review returned no changes');
  return { patch: result.structured_output, costUsd: result.total_cost_usd ?? 0 };
}

/** Runs the review, then the merge pass. Returns { proposal, applied, ignored, costUsd }. `ask`: askClaude's stand-in (tests). */
export async function refine(proposal, { model = 'sonnet', timeoutMs = 300000, log = () => {}, ask = (q) => askClaude(q, { model, timeoutMs }) } = {}) {
  const kept = reviewable(proposal);
  log(`AI review of ${kept.length} models…`);
  const first = await ask({ system: REVIEW_SYSTEM, schema: PATCH_SCHEMA, input: `Review this proposal:\n${JSON.stringify(summarize(proposal, { only: kept }))}` });
  const r = applyPatch(proposal, first.patch);
  let { proposal: p } = r;
  const applied = [...r.applied]; const ignored = [...r.ignored];
  let costUsd = first.costUsd ?? 0;
  if (reviewable(p).length > 1) {
    log(`AI review: merge pass over ${reviewable(p).length} models…`);
    try {
      const m = await ask({ system: MERGE_SYSTEM, schema: MERGE_SCHEMA, input: `Consolidate this catalog:\n${JSON.stringify(catalog(p))}` });
      costUsd += m.costUsd ?? 0;
      const mr = applyMergePass(p, m.patch);
      p = mr.proposal; applied.push(...mr.applied); ignored.push(...mr.ignored);
    } catch (e) {
      ignored.push(`The merge pass didn't run: ${e.message}`);
    }
  }
  // what the merge pass left named from the markup (a refused merge's members): one small request, names only
  if (unnamed(p).length) {
    try {
      const n = await ask({ system: NAME_SYSTEM, schema: NAME_SCHEMA, input: `Name these models:\n${JSON.stringify(catalog(p, { only: unnamed(p) }))}` });
      costUsd += n.costUsd ?? 0;
      const nr = applyMergePass(p, { renames: n.patch.renames });
      p = nr.proposal; applied.push(...nr.applied); ignored.push(...nr.ignored);
    } catch (e) {
      ignored.push(`The naming request didn't run: ${e.message}`);
    }
  }
  ignored.push(...stillUnnamed(p));
  return { proposal: p, applied, ignored, costUsd: Math.round(costUsd * 1e6) / 1e6 };
}
