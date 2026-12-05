# Front door: production basics

## Why

`frontdoor/worker.js` serves a customer's app on `onboard-<site>.aemxsc.com` with Experience
Workspace (EW) values in it, so SC Studio can edit it. Today a slow or failing EW call, or any
exception, can break the customer's page. It must never be worse than the app on its own.

## What to build

1. **Fail open.** Wrap everything after the upstream fetch in `fetch()` in a try/catch. On any error
   return the upstream response unchanged (no rewriting) and add header
   `X-SC-Frontdoor-Error: <short reason>`. HTMLRewriter handlers must not throw either: guard them.
2. **Time limit on records.** `records()` fetches each record from `da-sc`. Give the whole batch a
   budget (`RECORDS_MS = 300`, an env var override `RECORDS_BUDGET_MS`). Records that miss the budget
   are left out (the page shows the app's own text), and the `X-SC-Frontdoor` header says how many
   were late: `…; 2 records late`.
3. **Cache the app's HTML.** For GET requests without cookies or `Authorization`, cache the upstream
   HTML response for `HTML_CACHE_S = 60` with the Cache API (`caches.default`), keyed by URL. Never
   cache when the request has a `Cookie` or `Authorization` header, or `?tier=preview`. Records already
   have their own 30 s cache on the live tier; keep that.
4. **Report errors.** On a caught error, also `ctx.waitUntil` a POST of `{ host, path, reason, at }`
   to the runner at `env.RUNNER_URL + '/api/frontdoor-errors'` (skip if `RUNNER_URL` is unset). In
   `hosted/worker.js` add that endpoint: no EW sign-in, but accept only hosts that have a
   `frontdoor:<host>` key in KV, keep the last 50 per host in KV under `frontdoor-errors:<host>`, rate
   limit per host (one write per 10 s). Show them in the Onboard screen's run report under the front
   door's address ("Front door errors in the last day: n").
5. **Per-site indexing.** Today every response gets `X-Robots-Tag: noindex, nofollow`. Read
   `config.indexable` (default `false`) from the site's KV config and only add the header when it isn't
   `true`. Don't add any UI to turn it on; a maintainer sets it per site for now. Document it in the
   comment at the top of `frontdoor/worker.js`.
6. **Logged-in pages and forms.** Don't change behaviour; add tests proving: cookies and
   `Set-Cookie` pass through unchanged, POST bodies reach the upstream, a 302 to the app's own origin is
   rewritten to the front door's origin, and a 302 to a third-party login (e.g. `https://login.example`)
   is left alone.

## Where

- `frontdoor/worker.js`: the work. Export new pure helpers (`withBudget`, `cacheable(request)`,
  `robotsHeader(config)`) and test them.
- `frontdoor/wrangler.toml`: document new vars (`RECORDS_BUDGET_MS`, `RUNNER_URL`); don't add secrets.
- `hosted/worker.js`, `onboard/onboard.js`: the error endpoint and the report line (4).
- Tests: `test/runner.test.js` already imports `frontdoor/worker.js`; add cases there or in a new
  `test/frontdoor-production.test.js`. Use `new Request`/`new Response`/`Headers` from Node; stub `fetch`
  and `caches`.

## Done when

- `npm test` passes, with tests for 1, 2, 3, 5, 6 (and the endpoint's host check and rate limit).
- A thrown error in any rewrite path returns the upstream page, byte for byte, with the error header.
- No behaviour change for a healthy page other than caching and the new headers.
