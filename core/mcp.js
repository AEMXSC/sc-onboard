/*
 * MCP (Model Context Protocol) for the EW Headless page tools (core/page-tools.js), over Streamable HTTP
 * without a stream: one JSON-RPC 2.0 message per POST, answered with application/json (hosted/mcp.js).
 * Pure: the tools are called through `call(name, args)`.
 *   methods    initialize, notifications/initialized (and any notification: no answer), ping, tools/list,
 *              tools/call. Batches are refused (one request, so at most one write, per call).
 *   versions   2025-06-18, or the client's when it asks for an older one this speaks
 *   results    a tool's { summary, data } as one text content: the summary line, then compact JSON;
 *              a tool that fails answers isError with the reason (the agent can correct its call)
 */

export const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
export const SERVER_INFO = { name: 'ew-headless', title: 'EW Headless page tools', version: '1.0.0' };

const INSTRUCTIONS = `Builds pages of sites onboarded with SC Onboard (org aemxsc), as EW Headless does. A page record is
<root>/pages/<name> (e.g. /mux/pages/home); its blocks ("sections") are typed by the page's model.
Start with list_pages, then list_blocks for the page. Use build_page to write a section from a sentence, add_block /
update_block / remove_block / move_block for precise edits, search_products to fill a featured-products block.
Every write is saved as a draft: nothing is previewed or published. End by giving the author the EW Headless link
from the result so they finish the page visually.`;

const site = { type: 'string', description: 'The site\'s name in the aemxsc org, e.g. "onboard-mux3".', pattern: '^[a-z0-9][a-z0-9-]*$' };
const org = { type: 'string', description: 'Optional: the org, always "aemxsc".', enum: ['aemxsc'] };
const path = { type: 'string', description: 'The page record\'s path on the site, e.g. "/mux/pages/home" (from list_pages).' };
const index = { type: 'integer', minimum: 0, description: 'The block\'s index on the page (0 is the first; get_page lists them).' };
const key = { type: 'string', description: 'The block\'s _key (from get_page): steadier than an index when the page may have changed.' };
const page = (extra = {}, required = []) => ({
  type: 'object', properties: { org, site, path, ...extra }, required: ['site', 'path', ...required], additionalProperties: false,
});

const READ = { readOnlyHint: true, openWorldHint: false };
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };

export const TOOLS = [
  {
    name: 'list_pages',
    title: 'List page records',
    description: 'Lists the page records of a site onboarded with SC Onboard: each page\'s record path (use it as `path` in the other tools), title and route (its URL path on the site).',
    inputSchema: {
      type: 'object', properties: { org, site }, required: ['site'], additionalProperties: false,
    },
    annotations: READ,
  },
  {
    name: 'list_blocks',
    title: 'List a page\'s blocks',
    description: 'Lists the blocks a page can hold (its model\'s block types): each block\'s name (its _type), title, fields (name, type, required; enum values; list item fields), how many are on the page now, a thumbnail URL, and `shown`: whether the app shows that block on this page\'s route. The app shows a new block only by copying one already on the page (data blocks such as featured-products are drawn anyway), so prefer blocks with shown: true; shown: null means unknown. Read this before add_block or update_block.',
    inputSchema: page(),
    annotations: READ,
  },
  {
    name: 'get_page',
    title: 'Read a page',
    description: 'Reads a page record as it is now: title, route and its blocks in order, each with index, _type, _key and fields (plus hidden, pattern or audience variants when it has them). Field types are in list_blocks.',
    inputSchema: page(),
    annotations: READ,
  },
  {
    name: 'build_page',
    title: 'Build blocks from a sentence',
    description: 'Writes blocks for a page from a plain-language request, as EW Headless\'s AI tab does: Claude composes them from the page\'s own blocks (those the app shows on this page, when known), and anything that isn\'t one of its blocks or fields is left out and listed in notes. mode "add" (default) puts them after the block at after_index, or at the end; "replace" replaces all of the page\'s blocks (a version is saved first). Images and references are left for the author. Up to 8 blocks per call. Saved as a draft; not published.',
    inputSchema: page({
      prompt: { type: 'string', description: 'What to build, in the author\'s words, e.g. "a hero for our spring video sale and three reasons to switch".', maxLength: 2000 },
      mode: { type: 'string', enum: ['add', 'replace'], default: 'add', description: '"add" keeps the page\'s blocks; "replace" removes them all first.' },
      after_index: { type: 'integer', minimum: 0, description: 'With mode "add": insert after the block at this index (default: at the end).' },
    }, ['prompt']),
    annotations: { ...WRITE, destructiveHint: true },
  },
  {
    name: 'add_block',
    title: 'Add a block',
    description: 'Adds one block of the page\'s model with the fields you give, checked against the model: values are coerced to the field\'s type, unknown fields are dropped (listed in notes), required fields must be there. Rich-text fields take simple HTML (p, strong, em, ul, ol, li, a); image fields an https:// URL; a data field { source, query: { skus } } (from search_products). The block gets a new _key. Saved as a draft; not published.',
    inputSchema: page({
      type: { type: 'string', description: 'The block\'s name (_type) from list_blocks, e.g. "hero".' },
      fields: { type: 'object', description: 'The block\'s fields by name, e.g. { "heading": "…", "body": "<p>…</p>" }.', additionalProperties: true },
      at: { type: 'integer', minimum: 0, description: 'Insert at this index (0 = first; default: at the end).' },
    }, ['type', 'fields']),
    annotations: WRITE,
  },
  {
    name: 'update_block',
    title: 'Change a block\'s fields',
    description: 'Changes fields of one block, named by index or key: the fields you give replace those values (null or "" clears a field), checked against the block\'s model as in add_block; the other fields stay. A block that places a pattern keeps it (your values override it, except fields the pattern locks). Saved as a draft; not published.',
    inputSchema: page({
      index, key, fields: { type: 'object', description: 'The fields to change, by name.', additionalProperties: true },
    }, ['fields']),
    annotations: WRITE,
  },
  {
    name: 'remove_block',
    title: 'Remove a block',
    description: 'Removes one block from the page, named by index or key. A version is saved first. Saved as a draft; not published.',
    inputSchema: page({ index, key }),
    annotations: { ...WRITE, destructiveHint: true },
  },
  {
    name: 'move_block',
    title: 'Move a block',
    description: 'Moves one block, named by index or key, to index `to` (0 = first). Saved as a draft; not published.',
    inputSchema: page({ index, key, to: { type: 'integer', minimum: 0, description: 'Its index after the move.' } }, ['to']),
    annotations: WRITE,
  },
  {
    name: 'search_products',
    title: 'Search the site\'s catalog',
    description: 'Searches the site\'s product catalog (its Adobe Commerce data source) by phrase and/or category path. Returns products (name, sku, price, image, url), categories to narrow by, and `value`: the { source, query: { skus } } to put in a featured-products block\'s products field with add_block or update_block.',
    inputSchema: {
      type: 'object',
      properties: {
        org,
        site,
        phrase: { type: 'string', maxLength: 100, description: 'Words to search for, e.g. "running shoes".' },
        category: { type: 'string', maxLength: 200, description: 'A category path from a previous result\'s categories, e.g. "gear/bags".' },
        limit: { type: 'integer', minimum: 1, maximum: 24, default: 12, description: 'How many products (at most 24).' },
        source: { type: 'string', description: 'The data source\'s id; default: the site\'s first catalog.' },
      },
      required: ['site'],
      additionalProperties: false,
    },
    annotations: { ...READ, openWorldHint: true },
  },
];

const NAMES = new Set(TOOLS.map((t) => t.name));

export const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });
const reply = (id, result) => ({ jsonrpc: '2.0', id, result });

/** The version both speak: the client's when this speaks it, else the latest. */
export const negotiate = (asked) => (PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0]);

/** A tool's answer as MCP content: the summary line, then compact JSON. */
export const toolResult = ({ summary, data }) => ({ content: [{ type: 'text', text: `${summary}\n${JSON.stringify(data)}` }] });

/** A JSON-RPC message the server can't take, or null. */
export function invalid(msg) {
  if (Array.isArray(msg)) return rpcError(null, -32600, 'Batches aren\'t supported: send one JSON-RPC message per request');
  if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') return rpcError(msg?.id, -32600, 'Not a JSON-RPC 2.0 message');
  return null;
}

/**
 * One message's answer, or null for a notification or a response (HTTP 202, no body).
 * call(name, args) → { summary, data }, or throws (status, message): the tool's error, for the agent.
 */
export async function handleMessage(msg, { call, log = () => {} }) {
  const bad = invalid(msg);
  if (bad) return bad;
  if (!('id' in msg) || typeof msg.method !== 'string') return null;
  const { id, method, params = {} } = msg;
  switch (method) {
    case 'initialize':
      return reply(id, {
        protocolVersion: negotiate(params?.protocolVersion),
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions: INSTRUCTIONS,
      });
    case 'ping':
      return reply(id, {});
    case 'tools/list':
      return reply(id, { tools: TOOLS });
    case 'tools/call': {
      const name = params?.name;
      if (!NAMES.has(name)) return rpcError(id, -32602, `Unknown tool "${String(name).slice(0, 60)}": tools/list lists them`);
      const args = params.arguments ?? {};
      if (!args || typeof args !== 'object' || Array.isArray(args)) return rpcError(id, -32602, 'arguments must be an object');
      try {
        const result = toolResult(await call(name, args));
        log({ tool: name, ok: true });
        return reply(id, result);
      } catch (e) {
        log({ tool: name, ok: false, status: e.status ?? 500 });
        return reply(id, { content: [{ type: 'text', text: `${e.status && e.status < 500 ? '' : 'Error: '}${e.message}` }], isError: true });
      }
    }
    default:
      return rpcError(id, -32601, `Method not found: ${String(method).slice(0, 60)}`);
  }
}
