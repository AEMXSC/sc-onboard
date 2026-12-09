# EW Headless page tools (MCP)

SC Onboard's hosted API serves an MCP server so an AI chat (Experience Workspace's assistant, Claude,
Cursor, any MCP client) can build pages of a site onboarded with SC Onboard, with the same checks as EW
Headless's AI tab. It reads and writes the site's page records (`<root>/pages/<name>`, e.g.
`/mux/pages/home`) as the signed-in person. **Nothing is previewed or published**: every write is a draft
the author finishes in EW Headless.

| | |
|---|---|
| Endpoint | `POST https://sc-onboard-api.compass-xsc.workers.dev/api/mcp` |
| Transport | Streamable HTTP, JSON answers only (no event stream: `GET` is 405), one JSON-RPC 2.0 message per request (no batches) |
| Protocol | `2025-06-18`; `2025-03-26` and `2024-11-05` when the client asks for them |
| Sign-in | `Authorization: Bearer <Experience Workspace IMS token>`, checked against the org (`aemxsc`); without it: 401 with `WWW-Authenticate` |
| Limits | org `aemxsc` only; site `[a-z0-9-]+`; page record paths only; 256 KB a request; one write a call |
| Code | `hosted/mcp.js` (HTTP, sign-in), `core/mcp.js` (protocol, tool definitions), `core/page-tools.js` (the tools), `core/page-edit.js` (the edits, pure) |

## Tools

| Tool | Input | What it does |
|---|---|---|
| `list_pages` | `{ site }` | The site's page records: `path`, `title`, `route` |
| `list_blocks` | `{ site, path }` | The page model's blocks: `name`, `title`, `fields` (`name`, `type`, `required`, enum `values`, list `items`), `onPage`, `thumbnail` (from `<root>/.blocks.json`) and `shown`: whether the app shows it on this route |
| `get_page` | `{ site, path }` | The record: title, route, blocks with `index`, `_type`, `_key`, `fields` (and `hidden`, `pattern`, `variants`) |
| `build_page` | `{ site, path, prompt, mode?: "add" \| "replace", after_index? }` | Claude composes blocks from the page's own blocks (`core/compose.js`, as the AI tab); invalid blocks and fields are left out and listed in `notes` |
| `add_block` | `{ site, path, type, fields, at? }` | One block, checked against its model; a fresh `_key` |
| `update_block` | `{ site, path, index \| key, fields }` | Changes those fields (`null` or `""` clears one) |
| `remove_block` | `{ site, path, index \| key }` | Removes it |
| `move_block` | `{ site, path, index \| key, to }` | Moves it to index `to` |
| `search_products` | `{ site, phrase?, category?, limit?, source? }` | The site's catalog (its ACO data source, [data-sources.md](data-sources.md)); `value` is ready for a featured-products block's `products` field |

Every tool also takes an optional `org` (only `aemxsc`). A result is one text content: a one-line summary,
then compact JSON. A tool that can't do what was asked answers `isError: true` with a sentence the agent can
act on (a missing required field, an unknown block, a stale index…), and writes nothing.

**Checks** (`core/page-edit.js`, reusing `core/compose.js`'s `validateFields`): unknown fields are dropped with
a note; values are coerced to their field's type (text, rich text made safe, enums, numbers, dates, links,
lists); required fields must be there; an image field takes an `https://` URL, a reference a record path; a
data field must name one of the site's sources with a valid query. `build_page` leaves images and references
for the author, as the AI tab does.

**Which blocks show.** The front door shows a new block by copying one of its model already on that page;
data blocks (featured-products) are drawn anyway. The front door's config (KV `frontdoor:<site>.aemxsc.com`,
`pages[route].types` and `templates`) says which those are. `list_blocks` reports it, `build_page` builds only
from those (when known), and `add_block` notes a block the app won't show yet.

**Writes.** Each write reads the record fresh, applies one change, saves the record as a version first
(DA's `versionsource`, or the Source Bus's `.versions` on Helix 6 sites, as SC Studio's History does; the
result says whether it was saved), and writes the record once through the SC API (as Apply and drift's
Take). The result gives the counts before and after and the EW Headless link
`https://da.live/app/aemxsc/ew-headless/workspace#/<org>/<site><path>`.

## Add it to a chat

A token: `npx github:adobe-rnd/da-auth-helper token` saves your Experience Workspace sign-in to
`~/.aem/da-token.json` (it expires: get a new one when the tools answer 401).

**Experience Workspace's assistant.** In the site's config (`https://da.live/config#/aemxsc/<site>/`), sheet
`mcp-servers`, add a row: key `ew-headless`, url `https://sc-onboard-api.compass-xsc.workers.dev/api/mcp`.
Experience Workspace forwards the signed-in author's identity only to servers on `*.adobe.io` or on its
trusted-domain list: ask the platform team to add `sc-onboard-api.compass-xsc.workers.dev`. Until then the
server answers 401. (A fixed `Authorization` header in the server's headers works for a demo, but it is one
person's token for everyone, and it expires.)

**Claude Desktop** (`claude_desktop_config.json`), through `mcp-remote`:

```json
{
  "mcpServers": {
    "ew-headless": {
      "command": "npx",
      "args": ["-y", "mcp-remote", "https://sc-onboard-api.compass-xsc.workers.dev/api/mcp", "--header", "Authorization:${EW_AUTH}"],
      "env": { "EW_AUTH": "Bearer <token>" }
    }
  }
}
```

**Cursor** (`~/.cursor/mcp.json`):

```json
{
  "mcpServers": {
    "ew-headless": {
      "url": "https://sc-onboard-api.compass-xsc.workers.dev/api/mcp",
      "headers": { "Authorization": "Bearer ${env:EW_TOKEN}" }
    }
  }
}
```

**Claude Code**: `claude mcp add --transport http ew-headless https://sc-onboard-api.compass-xsc.workers.dev/api/mcp --header "Authorization: Bearer $EW_TOKEN"`.

For chats, the skill [skills/build-page.md](skills/build-page.md) says how to use the tools.

## Example calls

PowerShell:

```powershell
$t = Get-Content "$HOME\.aem\da-token.json" | ConvertFrom-Json
$token = if ($t.access_token) { $t.access_token } else { $t.token }
$mcp = 'https://sc-onboard-api.compass-xsc.workers.dev/api/mcp'
$h = @{ Authorization = "Bearer $token"; Accept = 'application/json, text/event-stream' }
$call = { param($body) Invoke-RestMethod $mcp -Method Post -Headers $h -ContentType 'application/json' -Body ($body | ConvertTo-Json -Depth 20 -Compress) }
& $call @{ jsonrpc = '2.0'; id = 1; method = 'tools/list' } | ConvertTo-Json -Depth 20
(& $call @{ jsonrpc = '2.0'; id = 2; method = 'tools/call'; params = @{ name = 'list_blocks'; arguments = @{ site = 'onboard-mux3'; path = '/mux/pages/home' } } }).result.content[0].text
```

curl (bash):

```bash
curl -s https://sc-onboard-api.compass-xsc.workers.dev/api/mcp \
  -H "Authorization: Bearer $EW_TOKEN" -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"list_blocks","arguments":{"site":"onboard-mux3","path":"/mux/pages/home"}}}'
```

A write, from a sentence:

```json
{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"build_page","arguments":{
  "site":"onboard-mux3","path":"/mux/pages/home","prompt":"A section on our new live-streaming pricing","mode":"add","after_index":0}}}
```

answers (one text content):

```
Added to /mux/pages/home: hero (3 → 4 blocks). Saved as a draft in Experience Workspace, not published; finish it in EW Headless: https://da.live/app/aemxsc/ew-headless/workspace#/aemxsc/onboard-mux3/mux/pages/home
{"path":"/mux/pages/home","before":3,"after":4,"mode":"add","added":[{"index":1,"_type":"hero","_key":"s…"}],"version":"saved before the change (Experience Workspace › History)","published":false,…}
```

## Deploy and check

A maintainer deploys after review: `cd hosted; npx wrangler deploy` (no new binding or secret: it uses
`KV`, `ANTHROPIC_API_KEY` and `ORG`, already there). Then, read-only first:

1. `tools/list` (above) answers 9 tools; without the `Authorization` header it answers 401.
2. `list_pages { site: "onboard-mux3" }`, `list_blocks` and `get_page` for `/mux/pages/home`.
3. On a throwaway page record (copy one in Experience Workspace first), `add_block`, then open the EW Headless
   link from the result: the block is there as a draft, and History has the version saved before it.
