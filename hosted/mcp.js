/*
 * POST /api/mcp: the EW Headless page tools (core/page-tools.js) as an MCP server over Streamable HTTP, for
 * Experience Workspace's chat (the site config's mcp-servers sheet), Claude, Cursor or any MCP client
 * (docs/mcp.md). One JSON-RPC message per POST, answered with application/json (core/mcp.js); GET (no SSE
 * stream here) and other methods are 405.
 *   auth     Authorization: Bearer <the caller's Experience Workspace IMS token>, proven against the org
 *            (worker.js ewUser); every Experience Workspace read and write is done as the caller with it.
 *            No token: 401 with WWW-Authenticate. Claude and the catalog are called without it.
 *   limits   the org is env.ORG; site and path checked by the tools; a body of at most 256 KB; one
 *            message (so at most one write) per request; an Origin, when sent, must be one the API allows
 * The log line has the method, tool and outcome only: never the token, the prompt or field values.
 */
import { composePage } from '../core/compose.js';
import { handleMessage, invalid, rpcError } from '../core/mcp.js';
import { pageTools } from '../core/page-tools.js';

export const MAX_BODY = 256 * 1024;
const REALM = 'Bearer realm="Experience Workspace"';

const answer = (body, status = 200, headers = {}) => new Response(body === null ? null : JSON.stringify(body), {
  status, headers: { ...(body === null ? {} : { 'Content-Type': 'application/json' }), 'Cache-Control': 'no-store', ...headers },
});

/** fetch signed in as the caller (as worker.js authed): Experience Workspace and AEM's admin take either header. */
export const signedFetch = (token, fetchFn = fetch) => (url, init = {}) => fetchFn(url, {
  ...init, headers: { ...init.headers, Authorization: `Bearer ${token}`, 'x-content-source-authorization': `Bearer ${token}` },
});

/**
 * opts: signedIn() proves the caller's sign-in against the org (worker.js ewUser; throws with a status);
 * origins: the Origin pattern the API answers; fetchFn: fetch with no sign-in; compose: Claude (tests mock it).
 */
export async function mcp(request, env, {
  signedIn, origins = null, fetchFn = fetch, compose = null, random,
} = {}) {
  if (request.method !== 'POST') {
    return answer(rpcError(null, -32000, 'Send JSON-RPC messages with POST (this server has no event stream)'), 405, { Allow: 'POST' });
  }
  const origin = request.headers.get('Origin');
  if (origin && origins && !origins.test(origin)) return answer(rpcError(null, -32000, 'This origin can\'t call the page tools'), 403);
  if (Number(request.headers.get('Content-Length') ?? 0) > MAX_BODY) return answer(rpcError(null, -32600, 'The request is too large (256 KB at most)'), 413);
  const text = await request.text();
  if (new TextEncoder().encode(text).length > MAX_BODY) return answer(rpcError(null, -32600, 'The request is too large (256 KB at most)'), 413);
  let msg;
  try {
    msg = JSON.parse(text);
  } catch {
    return answer(rpcError(null, -32700, 'Parse error: send one JSON-RPC message as JSON'), 400);
  }
  const bad = invalid(msg);
  if (bad) return answer(bad, 400);
  const token = /^Bearer (\S+)$/.exec(request.headers.get('Authorization') ?? '')?.[1];
  if (!token) {
    return answer(rpcError(msg.id, -32001, 'Sign in: send Authorization: Bearer <your Experience Workspace IMS token>'), 401, { 'WWW-Authenticate': REALM });
  }
  try {
    await signedIn();
  } catch (e) {
    const status = e.status === 401 ? 401 : 403;
    return answer(rpcError(msg.id, -32001, e.message), status, status === 401 ? { 'WWW-Authenticate': `${REALM}, error="invalid_token"` } : {});
  }
  const tools = pageTools({
    org: env.ORG,
    frontdoorDomain: env.FRONTDOOR_DOMAIN,
    daFetch: signedFetch(token, fetchFn),
    fetchFn,
    kv: env.KV,
    compose: compose ?? ((input) => composePage(input, { apiKey: env.ANTHROPIC_API_KEY, fetchFn })),
    ...(random ? { random } : {}),
  });
  const started = Date.now();
  const site = msg.params?.arguments?.site;
  const out = await handleMessage(msg, {
    call: (name, args) => tools[name](args),
    log: ({ tool, ok, status }) => console.log(`mcp ${tool} ${/^[a-z0-9-]{1,60}$/.test(site ?? '') ? site : '-'}: ${ok ? 'ok' : `failed (${status})`}, ${Date.now() - started} ms`),
  });
  return out ? answer(out) : answer(null, 202);
}
