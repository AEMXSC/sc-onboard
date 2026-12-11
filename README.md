# SC Onboard

**Keep your app. Get Experience Workspace.**

Point SC Onboard at a running app (Next.js, React, Astro, anything with a URL) and, if it has
one, its CMS. It proposes the content models, records and bindings; Claude reviews them; a
person decides. Then it writes them to Adobe Experience Workspace (EW) and changes the app so
it reads that content on the server, where search engines and AI crawlers can read it, and
authors edit the app in place with [SC Studio](https://github.com/AEMXSC/sc-studio).

Experience Modernization Agent turns a site into Edge Delivery pages. SC Onboard is its
counterpart for apps a customer won't replatform: the app stays where it is; its content
moves to EW.

## What it does

1. **Reads the app.** A headless browser visits its pages and records every piece of content, where it sits, which items repeat (cards become collections), and the JSON the app fetches in the browser.
2. **Reads the CMS, if there is one.** Contentful, Contentstack or Sanity: their own content model wins. With no CMS connected, content JSON the app already fetches is used, with no credentials.
3. **Proposes.** Models (EW structured content schemas), records (today's content), bindings (which element shows which field), and a decision for each candidate: model, singleton or skip. Live data (store hours, stock), text that changes between two reads of a page (personalized or live), cookie banners and site chrome are set aside, with the reason. Then the model is **consolidated** (`core/consolidate.js`), with only the merges that are near-certain: site chrome the crawl kept as content (skip links, sign-in, ?, legal links) is set aside first; numbered duplicates (customer logos found on three pages are one list), the same component on several pages (same tag tree, whatever its classes) and named families (hero, docs-hero) become one type; list items go back inside their section unless they're an entity; data another system owns (transcripts, prices, job listings) is set aside. A guard keeps short labels and paragraphs apart. The report lists each change.
4. **Claude reviews it.** Names, kinds, what to skip, and which models are the same kind of content (heroes or testimonials of several pages): it merges those, and `core/refine.js` checks each merge. Only kept models are reviewed; after the review, one merge pass sees all of them at once, so one-off sections of the same kind (intros, calls to action) can share a type. About 3¢ and 10 seconds a run (`claude -p`, your own Claude Code sign-in; no API key).
5. **A person decides** on the Onboard screen: each candidate with a crop of where it is on the page, its fields and sample values, and Model · Singleton · Skip.
6. **Applies.** Models and records are written, previewed and published. Images go to EW media (default) or **AEM Assets** (direct binary upload and publish; `AEM_TOKEN`). Anything already there is backed up first.
7. **Changes the app** (with repo access). **Prepare code changes** clones the repo (this machine's `gh` sign-in; no token pasted anywhere), branches, adds a small data layer (`templates/sc.ts`) and has Claude Code rewire the components to read records on the server with SC Studio's markup; it builds, starts and `verify`s the changed app (parity, records marked, AI readability after). **Open PR** is a separate step, after you've seen the diff.
8. **Or, with no repo: the front door.** `frontdoor/` is a Cloudflare Worker in front of the app, wherever it runs: it applies the bindings at the edge (record wrappers, `data-aue-*`, the `sc:site` tag and the bridge) and serves EW's published values in the HTML. The app is editable in SC Studio and readable by AI crawlers without a code change; Edge Delivery pages can share the domain. Each page reports how many of its records and fields the browser marked; after Apply the runner checks every bound page in a browser, and the report shows the coverage page by page.
9. **Notices drift** (hosted). Each day the hosted runner crawls applied apps again and lists text the app changed since the import (a run's **Drift** badge). **Take the app's text** writes it to the record with your sign-in; **Keep Experience Workspace's** hides it until the app's text changes again. Nothing is written without that press.

**Page builder** (opt-in: Options › Page builder, `--assemble`). After the review, `core/pages.js` makes one `page` record per page, at `<root>/pages/<name>` (`/` → `home`, `/pricing` → `pricing`, `/blog/a-post` → `blog--a-post`, other routes get a short hash): its title, route and sections, in the page's order. A section is a record shown on that page only that isn't an entity (posts, authors, plans stay collections) or one of several cards; its model becomes one of the page model's section types (`$defs`, `oneOf`), as SC Studio's Compose reads them. Records shown on several pages stay records (v1). The app reads a page with `getPage(route, tier)` (`templates/sc.ts`); with no code change, the front door's page script shows the record's sections in order and follows Compose's adds, removals and moves.

**Patterns** (EW Headless, task 05). A block kept as its own record and placed on several pages. A pattern record is at `<root>/patterns/<name>`, of the page model, its one block in `sections` (`{ _type, _key, ...fields, "x-locked": [field] }`); any record of a block's own model can be placed too. A page's entry places it as `{ _type, _key, _pattern: "<record path>", ...overrides }`. `core/patterns.js` merges the pattern under the overrides: a field the entry leaves empty (missing, `""`, `null`, `[]`) is the pattern's, a locked one always is. The front door merges at the edge (one more round of record reads, same tier and budget), so the app and the page script see whole blocks; `getPage` merges the same way (`templates/sc.ts` has its own copy, tested to agree), and EW Headless imports `core/patterns.js` by URL for its drafts. Editing a pattern changes every page that places it once the pattern is previewed (or published, for the live site).

**Block picker catalog** (hosted runner, with page records). After the `editor.path` rows, Apply writes `<root>/.blocks.json` for [EW Headless](https://github.com/AEMXSC/ew-headless)'s block picker: `{ blocks: [{ name, title, description, thumbnail }] }`, one entry per section model. `core/blocks.js` finds each model's best place in the crawl (the union of its fields' boxes, at least 200 × 60, the most complete then widest, its top 900 px, padded); the runner crops it from the page's screenshot with the Images binding (640 px JPEG), keeps it in R2 at `blocks/<org>/<site>/<model>.jpg` and serves it, without sign-in, at `GET /api/blocks/<org>/<site>/<model>.jpg`. A model with no usable box gets no thumbnail (the picker shows its icon). A failure is logged and never fails Apply; `POST /api/runs/<name>/blocks` writes it again for a run applied earlier. The file there before is backed up to the run.

**Records in Experience Workspace.** A record has no page of its own; its layout is the app. Apply adds `editor.path` rows to the site's config (Helix 6 sites read only their own; the `data` sheet goes first, as Experience Workspace reads a config's first sheet) so a site's records open in SC Studio, and, with page records, a row for `<root>/pages` so pages open in the [EW Headless](https://github.com/AEMXSC/ew-headless) page builder (Experience Workspace uses the longest matching folder). In the document editor's **Layout** view, the shared site code ([aemxsc/sc-onboard-sites](https://github.com/aemxsc/sc-onboard-sites), `blocks/da-form`) asks the front door which page shows the record (`/.sc-frontdoor/where`) and shows the record alone, in the app's own styles (`#sc-only`). New sites are created on that code (`CODE_REPO`, or Settings' code repository); Apply notes when a site runs on other code. A record no front door page shows is laid out as its fields. Sites applied with the local runner have no front door in KV, so their records show as fields too.

**A page from a sentence** (hosted, for EW Headless's AI tab). `POST /api/compose` with the page's blocks (each `$def`'s fields) and the author's prompt asks Claude for a `sections` list; `core/compose.js` keeps only the page's own blocks and fields, coerced to their types (no images or references, HTML only in rich text, at most 8 blocks), and the workspace applies them as an undoable draft. Nothing is stored or published.

**EW Headless page tools (MCP)** (hosted). `POST /api/mcp` is an MCP server (Streamable HTTP, JSON answers) so Experience Workspace's assistant (the site config's `mcp-servers` sheet), Claude, Cursor or any MCP client builds pages of an onboarded site: `list_pages`, `list_blocks` (fields, thumbnails, and which blocks the app shows on that route), `get_page`, `build_page` (the AI tab's compose, from a sentence), `add_block`, `update_block`, `remove_block`, `move_block` and `search_products`. It signs in with the caller's Experience Workspace token and reads and writes as them; each write reads the page record fresh, is checked against the page's model as the AI tab checks Claude's blocks, saves a version first and writes once. Nothing is previewed or published: results end with the EW Headless link. Setup and examples: [docs/mcp.md](docs/mcp.md); a skill for chats: [docs/skills/build-page.md](docs/skills/build-page.md).

**SEO and AI visibility of a page** (hosted, for EW Headless's Visibility tab). `POST /api/visibility` reads a page of the site's front door or channels as served and returns findings by severity (title, description, headings, noindex, canonical, structured data, alt text, AI readability from the site's crawl), each with a fix for a page field when there is one, and a score. Adobe Brand Visibility adds the domain's AI visibility and how many AI prompts cite the page, through ABV's MCP server as the signed-in author; Semrush adds its keywords when its key is set. See [docs/visibility.md](docs/visibility.md).

**Settings**, as Experience Modernization Agent's: the project's connections (GitHub through this computer's `gh` sign-in, Experience Workspace, Claude Code, an AEM token), defaults (site, code repository for new sites, **Helix 6 for new sites**), and two agent permissions that start off: writing to EW and AEM with your sign-in, and Claude Code using your git credentials (optionally with a fine-grained token scoped to the app's repository). Custom tokens stay in the runner's memory.

**New sites start on Helix 6** (the Source Bus): records, images, the index and publishing all work there (tested on `aemxsc/sc-onboard-h6`). An existing site is never switched.

**Optional: Stardust names.** Run `/stardust:extract <url> --prep` and `/stardust:direct --prep` (adobe/skills v0.55+), pass the folder with `--stardust`: the crawl evaluates Stardust's confirmed components in the live page, and models and fields take the names a person confirmed there.

## Results so far

| App | How | Models · fields · types · bindings · skips | AI cost | Time |
|---|---|---|---|---|
| `examples/testbed` (hardcoded, AI-built style) | pages only, no review | 100% · 100% · 100% · 100% · 100% | $0 | 10s |
| `examples/testbed` (mock Contentful, products rendered in the browser) | pages + Contentful + review | 100% · 100% · 100% · 100% · 100% | $0.024 | 17s |
| Contentful's own marketing template (`marketing-site.templates.contentful.com`), blind | pages only + review | no answer key: 15 candidates, named by the review | $0.030 | ~40s |

Read the testbed numbers with care: the importers were built against that app. The Contentful
template run is the honest one, and it found real gaps (div-only layouts, CSS-in-JS class
names) that are now handled. A blind run against an app with its own answer key is next.

**AI readability**, the share of the content in the HTML before any script runs (what GPTBot,
ClaudeBot and most SEO tools see): testbed in browser-rendered mode 91% (the product grid is
invisible to crawlers, as on sites that render their CMS content client-side); Contentful's
template 96%. After onboarding, the app reads records on the server, so `verify` reports the
"after".

## Quick start

```bash
npm install
npx github:adobe-rnd/da-auth-helper token          # once: your EW sign-in, saved to ~/.aem/da-token.json

# the test app (another terminal): CONTENT_SOURCE=local | cms | cms-client
cd examples/testbed && npm install && npm run build && npm start

node runner/cli.mjs run http://localhost:3200/ --site <org>/<site> --root ridgeline
node runner/cli.mjs serve                          # http://localhost:4300/onboard/ : review, report, apply
node runner/cli.mjs apply <run>                    # dry run; --write to write
node runner/cli.mjs apply <run> --schema legacy    # the older shape (default: the standard, docs/schema-standard.md)
node scripts/standard-check.mjs --proposal runs/<run>/proposal.json   # the SDK's view, legacy vs standard
node runner/cli.mjs pr <run> --repo <owner/repo | folder> [--app-dir sub/folder]   # prepare the app's changes
node runner/cli.mjs pr <run> --open                # commit, push, open the PR
node runner/cli.mjs frontdoor <run>                # then in frontdoor/: npx wrangler dev | deploy
node runner/cli.mjs verify <run> --url <changed app>
node runner/cli.mjs score <run> --key examples/testbed/expected/answer-key.json
```

Git Bash: write `--root ridgeline` without a slash (Bash rewrites `/ridgeline` into a Windows path).

Content sources: `--contentful-space <id>` (`CONTENTFUL_TOKEN`), `--contentstack-env <env>`
(`CONTENTSTACK_API_KEY`, `CONTENTSTACK_TOKEN`), `--sanity-project <id>` (`SANITY_TOKEN` only
for a private dataset). Tokens are read from the environment, used in memory and never written.

From Claude Code, the [onboard-app skill](skills/onboard-app/SKILL.md) runs the whole flow,
PR included.

## How it's built

| Folder | What |
|---|---|
| `core/` | Isomorphic ES modules, shared by the CLI, the runner and the screen: the proposal format and its checks, field kinds → EW schemas, merging a CMS import with the crawl, consolidating the model, page assembly, apply, AI readability, scoring |
| `importers/` | Each source → the same proposal: the page crawl (`dom.js`), Contentful, Contentstack, Sanity and any JSON API |
| `runner/` | Node: the crawler (Playwright), the pipeline, Claude's review, apply, verify, the CLI and the local server for the screen |
| `onboard/` | The Onboard screen, in Experience Workspace's look (Spectrum 2, as SC Studio) |
| `templates/sc.ts` | The data layer the PR adds to an app |
| `frontdoor/` | The front-door Worker: the app editable and AI-readable with no code change |
| `examples/testbed/` | A test app with an answer key (`expected/`): hardcoded, mock-Contentful and browser-rendered modes |

Every run writes `runs/<name>/`: the crawl, screenshots, `proposal.json` and `run.json` with
timings, counts, AI readability and the AI cost (the cost of one onboarding).

## Not yet

- **Hosting readiness**: whether the app builds for Cloudflare, per customer.
- **Front door and browser-rendered content**: content an app renders only in the browser isn't in the HTML the edge sees; the PR (server reads) covers it. The crawl records each element's selector in the server's HTML too (JavaScript off), since React apps' server HTML and hydrated page differ; elements it can't find there (about 1 in 6 on Contentful's template) aren't rewritten at the edge.
- **Dynamic Media delivery URLs** for AEM Assets (today: the publish URL).
- **Nested list fields** edit in SC Studio's panel, not in place.
- **A hosted runner**, for people without Node and Claude Code.

## Credits

The visible-content walk follows paolomoz/stardust-lite's `content-dump`. Storage conventions,
the bridge and the editing experience are AEMXSC/sc-studio's; the data layer comes from
AEMXSC/wknd-next; the image save from AEMXSC/ew-image-studio.
