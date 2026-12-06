# Tasks for a coding agent

Each file here is one GitHub issue: paste it as the issue body and assign it to Copilot. They are
independent; do them one per pull request. 02 and 04 can run side by side; do 03 after 04 (both
change the crawl and the importer); 05 any time (it shares `hosted/worker.js` and `onboard/onboard.js`
with 02 and 03, so expect to rebase).

Every task:

- Read [AGENTS.md](../../AGENTS.md) first. Its rules win over anything here.
- `npm test` must pass. It includes `test/scores.test.js`: the importer must keep 100% on the test
  app in all three content modes. Never edit `core/score.js` or `examples/testbed/expected/`.
- You can't deploy and have no Experience Workspace, Cloudflare or GitHub App credentials. Don't
  add any. A maintainer deploys after review (`npx wrangler deploy` in `hosted/` and `frontdoor/`).
- `core/` stays isomorphic (no Node APIs): the Onboard screen imports it in the browser.
- Workers code (`hosted/`, `frontdoor/`) is plain ES modules for Cloudflare Workers. No new npm
  dependencies without saying why in the PR.
- Browser code that ships inside the front door (`MARK` in `frontdoor/worker.js`) is a string run
  in customers' pages: keep it small, defensive (never throw), and put any logic you can into exported
  functions with Node tests.
- In the PR description: what changed, how you tested it, and what you couldn't test without a deploy.

| Task | What |
|---|---|
| [02](02-front-door-production.md) | Front door: fail open, time limits, caching, error reporting, per-site indexing |
| [03](03-front-door-coverage.md) | Front door: coverage score, verify after Apply, cookie banners, live content |
| [04](04-model-quality.md) | Model quality: split giant records, screenshot-aware review, review in parallel |
| [05](05-drift-detection.md) | Drift: notice when the app's content changed since the import |
| [06](06-review-fixes-drift-split.md) | Review fixes: drift's Take, removed sections, split lists' decisions |
| [07](07-review-fixes-front-door-crawl.md) | Review fixes: front door cache, redirects, record limits, crawl reloads, coverage |

| [08](08-review-fixes-take-merge.md) | Review fixes: concurrent Takes, retrying a Take, the CMS merge's references and schemas, where the reference guard runs |

06 and 07 touch different files and can run side by side. The front door is deployed with 07. The
runner (`hosted/`) waits for 08.
