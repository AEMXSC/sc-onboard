# AGENTS.md: SC Onboard

Instructions for coding agents working in this repo.

- **Onboarding an app** (the usual task): follow [skills/onboard-app/SKILL.md](skills/onboard-app/SKILL.md).
- **Changing SC Onboard itself**: read below.

Vocabulary: **Experience Workspace** (EW) is Adobe's authoring app at da.live; call it that to
people. The APIs keep their `da` names. A **record** is one structured content item (JSON); a
**model** is its JSON Schema: the SC SDK's document schema, as `/.da/forms/schemas/<name>.json` on a
Helix 6 site (`.html` elsewhere, and on sites onboarded in the older shape: [docs/schema-standard.md](docs/schema-standard.md)). A **proposal** is what a run
found (`core/proposal.js` documents its shape).

## Working on the code

- `npm test` runs every unit test (`node --test`). Keep it green. It includes `test/scores.test.js`:
  the importer must score 100% on the test app in all three content modes, from saved crawls in
  `test/fixtures/captures/` (no browser needed).
- Tasks written for a coding agent are in [docs/tasks/](docs/tasks/README.md), one per pull request.
  You can't deploy: a maintainer runs `npx wrangler deploy` in `hosted/` and `frontdoor/` after review.
- `core/` must stay isomorphic (no Node APIs): the Onboard screen imports it in the browser.
- Deterministic work goes in `importers/` and `core/`; judgment goes to Claude (`runner/refine.mjs`), and its answer is checked by `core/refine.js` before it touches a proposal.
- `core/consolidate.js` runs after the import, before the review, and only merges what is near-certain (numbered duplicates, the same component, list items, named families); merging by meaning is the review's (`merges` in its patch, checked by `core/refine.js`, done by `core/merge-models.js`; a merge whose records would leave three quarters of its fields empty, a junk drawer, is refused, as Stardust's decide skill's schema alignment). Tune it in its lists (`CHROME`, `OTHER_SYSTEMS`, `FAMILIES`, `ENTITY_WORDS`); `node scripts/consolidate-check.mjs --capture <capture.json>` (or `--proposal`) shows before and after, with samples of each type.
- New source? Write `importers/<name>.js` that returns a proposal (`emptyProposal`), add a fixture test in `test/importers.test.js`, and let `core/merge.js` add the crawl's bindings.
- The front door's `/.sc-frontdoor/where`, its `#sc-only` / `#sc-record` addresses and the `{ scRecordHeight }` message are used by `blocks/da-form` in [aemxsc/sc-onboard-sites](https://github.com/aemxsc/sc-onboard-sites) (Experience Workspace's layout view of a record). Change them only together with that block.
- The hosted runner's `GET /api/blocks/<org>/<site>/<model>.jpg` is public (no sign-in): `<img>` tags in EW Headless's block picker load it from `<root>/.blocks.json`. Serve only crops of the crawled app's own screenshots there, and keep its `[a-z0-9-]+` checks (`hosted/blocks.js`).
- `core/patterns.js` (patterns: `{ _pattern, ...overrides }` merged under a pattern record) is imported by URL by EW Headless (`https://<ref>--sc-onboard--aemxsc.preview.da.live/core/patterns.js`) and copied in `templates/sc.ts`: keep it import-free, and change the merge in both (`test/sc-template.test.js` checks they agree).
- Data-bound blocks (`{ source, query }` fields: products from ACO, API Mesh queries): [docs/data-sources.md](docs/data-sources.md). A site's sources hold public storefront headers only; `parseSources` refuses credentials.
- The EW Headless page tools (`POST /api/mcp`, [docs/mcp.md](docs/mcp.md)): `hosted/mcp.js` → `core/mcp.js` (protocol, tool definitions) → `core/page-tools.js` (I/O injected) → `core/page-edit.js` (pure edits). They read and write as the caller's token only, one record write a call, never preview or publish; the caller's token goes to Experience Workspace and AEM hosts only, never to Claude or a catalog.
- **Never edit `core/score.js` or `examples/testbed/expected/` to make a run score better.** If the key is wrong, say so and fix it in its own commit, with why.
- `core/classify.js` runs after the review: each candidate's verdict (structured, shared, page content, dynamic, left out), by Stardust decide's rules in order, with its reason, evidence and confidence, on its decision and in `run.classification` (the Report's Models tab). Page assembly (`core/pages.js`) follows it: structured and shared models stay models; page content becomes sections, a page model's cards one list section, and records only page content references fold into it. The review gives each model its `role` (thing, layout, navigation, live).
- After an importer change: run the testbed in all three modes (`CONTENT_SOURCE=local|cms|cms-client`) and score each, and rerun a blind site (Contentful's marketing template is a good one). Report the numbers you got.

## Safety

- Credentials (EW sign-in, CMS tokens and keys) are read from the environment or the request, used in memory, and never written to runs, proposals, logs, commits or messages. `validateProposal` refuses a proposal that holds one.
- Never write to EW, build a query index, change site or org config, push, or open a PR without the person's yes.
- The runner listens on 127.0.0.1 only.
- Running `claude -p`: keep the lean flags in `runner/refine.mjs` (no tools, no MCP, no settings). A full session costs ~20× more per call.

## Conventions

Conventional commits. Branch off `main`. Match the surrounding style; small files and functions.
Windows: Git Bash rewrites `/path` arguments, so folders are written without a leading slash.
