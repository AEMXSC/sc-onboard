/*
 * The judgment step: Claude reviews the deterministic proposal and suggests names, titles,
 * kind fixes and decisions (core/refine.js checks and applies them). Runs `claude -p` with the
 * user's own Claude Code sign-in: no API key, no tools, no project context, structured output.
 */
import { spawn } from 'node:child_process';
import { PATCH_SCHEMA, REVIEW_SYSTEM as SYSTEM, applyPatch, summarize } from '../core/refine.js';


/** Runs the review. Returns { proposal, applied, ignored, costUsd }. */
export async function refine(proposal, { model = 'sonnet', timeoutMs = 300000, log = () => {} } = {}) {
  const input = JSON.stringify(summarize(proposal));
  const args = [
    '-p', '--model', model, '--tools', '', '--strict-mcp-config', '--setting-sources', '',
    '--disable-slash-commands', '--no-session-persistence', '--system-prompt', SYSTEM,
    '--output-format', 'json', '--json-schema', JSON.stringify(PATCH_SCHEMA),
  ];
  log(`asking Claude (${model}) to review ${proposal.models.length} models…`);
  const out = await new Promise((resolve, reject) => {
    const child = spawn('claude', args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }); // no shell: it would split the prompt and drop empty arguments
    let stdout = ''; let stderr = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error('Claude took too long to review the proposal')); }, timeoutMs);
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', (e) => { clearTimeout(timer); reject(new Error(`Couldn't run claude: ${e.message}. Is Claude Code installed?`)); });
    child.on('close', () => { clearTimeout(timer); resolve({ stdout, stderr }); });
    child.stdin.end(`Review this proposal:\n${input}`);
  });
  let result;
  try { result = JSON.parse(out.stdout); } catch { throw new Error(`Claude's answer wasn't JSON: ${(out.stderr || out.stdout).slice(0, 300)}`); }
  if (result.is_error) throw new Error(`Claude: ${String(result.result).slice(0, 300)}`);
  if (!result.structured_output) throw new Error('Claude returned no structured review');
  return { ...applyPatch(proposal, result.structured_output), costUsd: result.total_cost_usd };
}
