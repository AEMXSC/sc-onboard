# Drift: notice when the app's content changed since the import

## Why

Until a customer merges the PR, their app still reads its old CMS, and the front door paints
Experience Workspace (EW) values over it. If their team keeps editing in the old CMS, EW and the app
drift apart silently. We can't sync from their CMS (customers won't hand over its credentials), but we
can notice and tell them.

## What to build

1. **A drift check.** A new Workflow in `hosted/` (`DriftWorkflow`, bound in `hosted/wrangler.toml`
   like `PrWorkflow`) that, for one applied run: crawls the app's **own** URL (`run.url`, not the front
   door) with the existing `crawl()` and the routes in the run's bindings (`maxRoutes` = their count),
   and compares each binding's `sample` (what the crawl saw at import) with what the page shows now at
   the same element (reuse the locate-by-selector-then-text logic: `core/crawl.js`'s `locate` and the
   front door's text matching). Result per binding: `same`, `changed` (with the new text), or `missing`.
2. **What counts as drift.** Only `changed` matters. `missing` is reported separately (layout changed)
   and doesn't flag drift. A field already edited in EW since the import (its record's value differs
   from the binding's `sample`) is `edited-in-ew` and not drift: EW wins.
3. **Schedule and trigger.** A daily Cron Trigger (`[triggers] crons = ["0 6 * * *"]` in
   `hosted/wrangler.toml`) starts a drift check for each applied run (list `runs/` in R2, `status ===
   'applied'`, at most 20 per day). Plus `POST /api/runs/:name/drift` (EW sign-in required, like the
   other endpoints) to run it now.
4. **Report.** Save `runs/<name>/drift.json` `{ at, changed: [{ route, path, field, was, now }], missing: n, editedInEw: n }`
   and put a summary on `run.drift`. The Onboard screen's run list shows a "Drift" badge when
   `changed.length > 0`; the report tab lists the changes with "Take the app's text" (writes that value
   to the record and previews it, through the existing write path in `core/apply.js`, with the person's
   own sign-in) and "Keep Experience Workspace's" (dismisses it until the app's text changes again).
5. **Never overwrite silently.** Nothing is written to EW without a person pressing "Take the app's
   text".

## Where

- `hosted/drift.js` (new: the Workflow and the comparison), `hosted/worker.js` (endpoint, cron
  handler `scheduled()`, run summary), `hosted/wrangler.toml`, `onboard/onboard.js` (badge, report).
- Put the comparison in a pure function (`compareToImport(bindings, records, pageNow)` in `core/drift.js`,
  isomorphic) and test it in Node.

## Done when

- `npm test` passes, with tests for `compareToImport`: same, changed, missing, edited-in-EW.
- The cron handler skips runs that aren't applied and caps at 20.
- The PR says how a maintainer checks it after deploy: change some text on a test app, run
  `POST /api/runs/:name/drift`, see the change in the report, take it, see it in SC Studio.
