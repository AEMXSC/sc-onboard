/*
 * Claude changes the app, in the cloud: the Messages API with a few file tools, run in the Worker
 * (the Claude key stays here); each tool call is carried out in the PrBox container, inside the
 * app's folder only. The same brief as Claude Code on a computer (core/pr-brief.js).
 */
export const CODE_MODEL = 'claude-sonnet-5-5';
// list prices per million tokens (estimated: check the current price list); cache reads at 10%, writes at 125%
const USD = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };
const MAX_TURNS = 60;
const SKIP = ['node_modules', '.next', '.git', 'dist', 'build', '.turbo', '.vercel', 'coverage'];

const SYSTEM = `You are a careful senior engineer changing an app's code in a fresh checkout, through these tools only.
Paths are relative to the app's folder. Read before you edit; keep edits small and in the code's own style.
Run the build when your changes are done, fix what it reports, then call done with a short summary of what you changed.
Never add dependencies or touch lockfiles, CI or deployment config.`;

const TOOLS = [
  { name: 'list_files', description: 'List the files under a folder (default: the whole app), without node_modules and build output.', input_schema: { type: 'object', properties: { dir: { type: 'string' } } } },
  { name: 'read_file', description: 'Read a text file.', input_schema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } },
  { name: 'search', description: 'Search the code for a regular expression (grep -E). Returns file:line:text.', input_schema: { type: 'object', properties: { pattern: { type: 'string' }, dir: { type: 'string' } }, required: ['pattern'] } },
  { name: 'edit_file', description: 'Replace one exact, unique piece of text in a file.', input_schema: { type: 'object', properties: { path: { type: 'string' }, old_text: { type: 'string' }, new_text: { type: 'string' } }, required: ['path', 'old_text', 'new_text'] } },
  { name: 'write_file', description: 'Create a file, or replace a whole file.', input_schema: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] } },
  { name: 'delete_file', description: 'Delete a file the app no longer uses.', input_schema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } },
  { name: 'run_build', description: 'Run the app\'s build (npm run build) and return the end of its output.', input_schema: { type: 'object', properties: {} } },
  { name: 'done', description: 'Finish: the changes are made and the build passes.', input_schema: { type: 'object', properties: { summary: { type: 'string' } }, required: ['summary'] } },
];

/** A path inside the app, or an error: no absolute paths, no "..", nothing in node_modules. */
export function safePath(p = '.') {
  const clean = String(p).replace(/\\/g, '/').replace(/^\.\/+/, '');
  if (!clean || clean === '.') return '.';
  if (clean.startsWith('/') || clean.split('/').some((s) => s === '..') || clean.split('/').includes('node_modules')) throw new Error(`Not a path in the app: ${p}`);
  return clean;
}

/** Carries out one tool call in the box; returns its text result. */
export async function runTool(box, app, name, input) {
  const at = (p) => `${app}/${safePath(p)}`;
  const prune = SKIP.map((d) => `-name ${d}`).join(' -o ');
  switch (name) {
    case 'list_files': {
      const r = await box.sh(`cd ${JSON.stringify(at(input.dir))} && find . \\( ${prune} \\) -prune -o -type f -print | sed 's|^\\./||' | sort | head -500`, { seconds: 30 });
      return r.out || '(empty)';
    }
    case 'read_file': {
      const text = await box.readFile(at(input.path));
      if (text == null) return `No such file: ${input.path}`;
      return text.length > 60000 ? `${text.slice(0, 60000)}\n…(cut at 60000 characters)` : text;
    }
    case 'search': {
      const excl = SKIP.map((d) => `--exclude-dir=${d}`).join(' ');
      const r = await box.run(['bash', '-lc', `grep -rnE ${excl} -I -e "$PATTERN" . | head -200`], { cwd: at(input.dir), env: { PATTERN: input.pattern }, seconds: 30 });
      return r.out || 'No matches';
    }
    case 'edit_file': {
      const text = await box.readFile(at(input.path));
      if (text == null) return `No such file: ${input.path}`;
      const n = text.split(input.old_text).length - 1;
      if (n !== 1) return `old_text was found ${n} times in ${input.path}; it must be exactly once. Read the file and give a unique piece.`;
      await box.writeFile(at(input.path), text.replace(input.old_text, () => input.new_text));
      return `Edited ${input.path}`;
    }
    case 'write_file':
      await box.writeFile(at(input.path), input.content);
      return `Wrote ${input.path}`;
    case 'delete_file': {
      const r = await box.run(['rm', '-f', '--', at(input.path)], { seconds: 10 });
      return r.code === 0 ? `Deleted ${input.path}` : `Couldn't delete ${input.path}: ${r.out}`;
    }
    case 'run_build': {
      const r = await box.run(['npm', 'run', 'build'], { cwd: app, seconds: 600, env: { NEXT_TELEMETRY_DISABLED: '1', CI: '1' } });
      return `${r.code === 0 ? 'Build passed' : `Build failed (exit ${r.code})`}\n${r.out.slice(-6000)}`;
    }
    default:
      return `Unknown tool ${name}`;
  }
}

const costOf = (u) => ((u.input_tokens ?? 0) * USD.input + (u.output_tokens ?? 0) * USD.output
  + (u.cache_read_input_tokens ?? 0) * USD.cacheRead + (u.cache_creation_input_tokens ?? 0) * USD.cacheWrite) / 1e6;

/** The loop. Returns { summary, turns, usd, built } (built: the last build passed). */
export async function changeApp({ box, app, brief, apiKey, model = CODE_MODEL, log = () => {}, fetchFn = fetch }) {
  if (!apiKey) throw new Error('No coding agent key on the runner');
  const messages = [{ role: 'user', content: brief }];
  let usd = 0;
  let built = false;
  for (let turn = 1; turn <= MAX_TURNS; turn += 1) {
    // cache the conversation so far: each turn re-sends it
    const last = messages[messages.length - 1];
    const blocks = typeof last.content === 'string' ? [{ type: 'text', text: last.content }] : [...last.content];
    blocks[blocks.length - 1] = { ...blocks[blocks.length - 1], cache_control: { type: 'ephemeral' } };
    const res = await fetchFn('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({ model, max_tokens: 16000, system: SYSTEM, tools: TOOLS, messages: [...messages.slice(0, -1), { ...last, content: blocks }] }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`Coding agent service: ${body.error?.message ?? `HTTP ${res.status}`}`);
    usd += costOf(body.usage ?? {});
    messages.push({ role: 'assistant', content: body.content });
    const calls = body.content.filter((c) => c.type === 'tool_use');
    if (!calls.length) return { summary: body.content.find((c) => c.type === 'text')?.text ?? '', turns: turn, usd, built };
    const results = [];
    for (const c of calls) {
      if (c.name === 'done') return { summary: c.input.summary, turns: turn, usd, built };
      let out;
      try { out = await runTool(box, app, c.name, c.input ?? {}); } catch (e) { out = `Error: ${e.message}`; }
      if (c.name === 'run_build') built = out.startsWith('Build passed');
      log(`${c.name} ${c.input?.path ?? c.input?.pattern ?? c.input?.dir ?? ''}`.trim());
      results.push({ type: 'tool_result', tool_use_id: c.id, content: out });
    }
    messages.push({ role: 'user', content: results });
  }
  throw new Error(`The coding agent didn't finish in ${MAX_TURNS} turns`);
}
