# Model quality: split giant records, screenshot-aware review, review in parallel

## Why

On complex sites the proposal has generic names (`main7`, `label2`) and giant records: mux.com's home
page became a few records, one with hundreds of list items. A person then spends most of the
onboarding fixing it. Make the first proposal closer to what a person would choose.

## What to build

1. **Split giant records.** In `importers/dom.js`, when a model's record has a list field whose items
   each have two or more fields and there are more than `SPLIT_AT = 8` items, make the items their own
   collection model (named from the list's field name, singular, e.g. `logos` → `logo`), one record
   per item, and replace the list with a list of references (`kind: 'reference'`, `schemas: [<new model>]`,
   as `core/schema-map.js` supports). Bindings for the items move to the new records (`path` of the item
   record, `field` without the `list/N/` prefix). The front door and the PR brief must keep working with
   the new bindings: check `core/frontdoor.js` and `core/pr-brief.js`.
2. **Claude sees the candidates.** `core/review-api.js` sends Claude a text summary
   (`summarize()` in `core/refine.js`). For the hosted review, also send each candidate's crop as an
   image block: the crawl's screenshot (`proposal.decisions[].screenshot`, a JPEG in R2 at
   `runs/<name>/<screenshot>`) cropped to `decisions[].box`. Cropping can't use Node APIs in `core/`:
   do it in `hosted/worker.js` with the `Image` binding if available, else send the whole screenshot
   once per page with the boxes listed in text. Cap at 12 images per request. Update `REVIEW_SYSTEM` to
   say what the images are and to name models after what a person sees ("Customer logos", not "main7").
3. **Review in parallel.** When a proposal has more than 12 candidates, split them into groups of up to
   12 (keep a page's candidates together where possible), review the groups concurrently
   (`Promise.all`, max 4 at once), and merge the patches. Two groups' renames must not collide: rename
   with `applyPatch` in `core/refine.js`, which already refuses unsafe changes, and de-duplicate names
   (`name`, `name-2`). Add the costs.
4. **Measure it.** Add `scripts/quality.mjs`: for a saved crawl (`--capture path`), run `importDom` and
   print the share of model and field names that are generic (`/^(main|header|footer|section|item|text|label|title|image|link|url)\d*$/`),
   records per model, and the largest list. Run it on the test app's fixtures and put the numbers in the PR.

## Where

- `importers/dom.js` (1), `core/refine.js` and `core/review-api.js` (2, 3), `hosted/worker.js`
  (images), `scripts/quality.mjs` (4).
- The CLI review (`runner/refine.mjs`, Claude Code `claude -p`) can stay text-only.

## Done when

- `npm test` passes, including `test/scores.test.js`: the test app stays 100% in all three modes
  (its lists are small, so splitting must not change it; if it does, the split rule is wrong).
- New tests: a record with 20 two-field list items becomes 20 records of a new model plus a
  reference list, with bindings moved; parallel review merges two groups' patches without name clashes
  (stub `fetchFn` returning canned `patch` tool calls, like the existing review test in
  `test/core.test.js`).
- The PR lists the before/after numbers from `scripts/quality.mjs`.
