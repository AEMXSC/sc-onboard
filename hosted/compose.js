/*
 * POST /api/compose: a page's blocks from a sentence, for EW Headless's AI tab. The caller is signed in
 * with Experience Workspace (worker.js checks it against the org); the request and Claude's answer are
 * checked by core/compose.js, which drops whatever isn't one of the page's blocks and fields.
 *   body     { org, site, path, prompt, blocks: [{ name, title, schema }], page: { title, route }, mode }
 *   200      { sections: [{ _type, ...fields }], dropped: ['<why>'…], model, usage }
 *   errors   { error } with 400 (the request), 403 (another org), 413 (too large), 502 (the AI's answer),
 *            503 (no AI key), 504 (no answer in 40 s)
 * Nothing is stored; the log line has the page and counts only, never the token or the text.
 */
import { composeInput, composePage } from '../core/compose.js';

const MAX_BODY = 256 * 1024;

const fail = (message, status) => Object.assign(new Error(message), { status });

export async function compose(request, env) {
  const text = await request.text();
  if (text.length > MAX_BODY) throw fail('The request is too large: send fewer blocks', 413);
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    throw fail('Send the request as JSON', 400);
  }
  const input = composeInput(body);
  if (input.org !== env.ORG) throw fail(`Pages are built here for sites in ${env.ORG}`, 403);
  const started = Date.now();
  const r = await composePage(input, { apiKey: env.ANTHROPIC_API_KEY });
  console.log(`compose ${input.org}/${input.site}${input.path} (${input.mode}): ${r.sections.length} blocks, ${r.dropped.length} left out, ${Date.now() - started} ms`);
  return Response.json({
    sections: r.sections, dropped: r.dropped, model: r.model, usage: r.usage,
  }, { headers: { 'Cache-Control': 'no-store' } });
}
