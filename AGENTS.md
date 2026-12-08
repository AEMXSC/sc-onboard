# AGENTS.md: SC Onboard

Instructions for coding agents working in this repo.

- **Onboarding an app** (the usual task): follow [skills/onboard-app/SKILL.md](skills/onboard-app/SKILL.md).
- **Changing SC Onboard itself**: read below.

Vocabulary: **Experience Workspace** (EW) is Adobe's authoring app at da.live; call it that to
people. The APIs keep their `da` names. A **record** is one structured content item (JSON); a
**model** is its JSON Schema at `/.da/forms/schemas/<name>.html`. A **proposal** is what a run
found (`core/proposal.js` documents its shape).

## Working on the code

- `npm test` runs every unit test (`node --test`). Keep it green. It includes `test/scores.test.js`:
  the importer must score 100% on the test app in all three content modes, from saved crawls in
  `test/fixtures/captures/` (no browser needed).
- Tasks written for a coding agent are in [docs/tasks/](docs/tasks/README.md), one per pull request.
  You can't deploy: a maintainer runs `npx wrangler deploy` in `hosted/` and `frontdoor/` after review.
- `core/` must stay isomorphic (no Node APIs): the Onboard screen imports it in the browser.
- Deterministic work goes in `importers/` and `core/`; judgment goes to Claude (`runner/refine.mjs`), and its answer is checked by `core/refine.js` before it touches a proposal.
- `core/consolidate.js` runs after the import, before the review: one type per kind of section, list items in their section, one collection per entity. Its word lists (`FAMILIES`, `ENTITY_WORDS`, `OTHER_SYSTEMS`) are where to tune it; `node scripts/consolidate-check.mjs --proposal <file>` shows a saved proposal before and after.
- New source? Write `importers/<name>.js` that returns a proposal (`emptyProposal`), add a fixture test in `test/importers.test.js`, and let `core/merge.js` add the crawl's bindings.
- **Never edit `core/score.js` or `examples/testbed/expected/` to make a run score better.** If the key is wrong, say so and fix it in its own commit, with why.
- After an importer change: run the testbed in all three modes (`CONTENT_SOURCE=local|cms|cms-client`) and score each, and rerun a blind site (Contentful's marketing template is a good one). Report the numbers you got.

## Safety

- Credentials (EW sign-in, CMS tokens and keys) are read from the environment or the request, used in memory, and never written to runs, proposals, logs, commits or messages. `validateProposal` refuses a proposal that holds one.
- Never write to EW, build a query index, change site or org config, push, or open a PR without the person's yes.
- The runner listens on 127.0.0.1 only.
- Running `claude -p`: keep the lean flags in `runner/refine.mjs` (no tools, no MCP, no settings). A full session costs ~20× more per call.

## Conventions

Conventional commits. Branch off `main`. Match the surrounding style; small files and functions.
Windows: Git Bash rewrites `/path` arguments, so folders are written without a leading slash.
