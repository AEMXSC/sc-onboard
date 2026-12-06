# Review fixes: front door, crawl and coverage

A review of tasks 02 and 03 (PRs #6 and #9) found bugs that the tests don't catch. Fix each one
**test first**: write a test that fails on today's `main`, then make it pass. One commit per fix.
The front door's rule stands: it must never be worse than the app on its own.

## 1. Don't cache pages the app says not to cache

`cacheable()` and `forCache` (`frontdoor/worker.js:83-88, 321-326`) cache any anonymous GET's HTML
for 60 s, ignoring the app's own headers, and the key is only the URL. Real failures: an app with a
per-request CSP nonce (marked `no-store`) serves one nonce to every visitor; an htmx/PJAX request
gets a page fragment that full-page visitors then see; a page negotiated on `Accept-Language` is
served in the first visitor's language.

Fix: don't store when the upstream `Cache-Control` has `private`, `no-store` or `no-cache`, or
when it has a `Vary` other than `Accept-Encoding`. Don't use the cache for requests with
`HX-Request`, `X-Requested-With`, `X-PJAX`, `X-Inertia`, or an `Accept` that doesn't include
`text/html`. The visitor's response keeps the app's own `Cache-Control`.
`test/frontdoor-production.test.js:157-169` asserts that a `private, no-store` page **is** cached:
that test is wrong; change it to assert the opposite, and add one for each header above.

## 2. A cache failure doesn't take the page down

`cache.match` sits inside the first try (`frontdoor/worker.js:455-460`), so if it throws the visitor
gets a 502. Fix: a cache error (match or put) is ignored and the page is fetched from the app as if
nothing was cached. Test with a stub `caches.default` that throws.

## 3. Redirects: only rewrite the app's own origin

The `Location` rewrite (`frontdoor/worker.js:402-403`) is a substring replace anywhere in the URL,
so `https://login.example/authorize?redirect_uri=https://app.example/cb` gets its `redirect_uri`
rewritten, and the sign-in fails. Fix: rewrite only when the `Location` **starts with** the app's
origin (or is relative). The existing "third-party login is left alone" test uses `?next=/`, which
can't catch this: add the `redirect_uri` case.

## 4. Pages with many records stay within limits

After a list is split (task 04), a page can bind hundreds of item records, and `records()`
(`frontdoor/worker.js:69-79`) fetches each one at once: a 200-item list is 201 fetches per page view.
That runs into Workers' open-connection and subrequest limits, and most miss the 300 ms budget.

Fix:
- Fetch at most 6 at a time.
- Keep fetches that miss the budget running with `ctx.waitUntil`, so the 30 s record cache fills
  and the next view is fast.
- Cap the record fetches per page view at `MAX_RECORDS = 100`. Records beyond the cap are left out,
  so the page shows the app's text.
- The `X-SC-Frontdoor` header counts late and capped records.

Tests: concurrency never exceeds 6, late fetches are passed to `waitUntil`, and the cap holds.

## 5. One page that reloads doesn't fail the crawl

`readPage` (`core/crawl.js:315-336`) has only try/finally, and the wave's `Promise.all` has no catch.
After `acceptConsent` clicks "accept", some banners (Cookiebot, some OneTrust setups) reload the
page, and the second read 3 s later widens the window. `page.evaluate` then throws "Execution
context was destroyed", and the whole run fails.

Fix: if a read throws, wait for the page's `load` and read once more. If that fails too, skip the
page with a log line (`skip /route: <message>`) and carry on. Test with a fake page whose
`evaluate` throws once, and one that always throws: the crawl returns the other pages.

## 6. Verify after Apply doesn't save results for pages that didn't load

`hosted/coverage.js:38-48` never checks the response. A 404 (no config yet), a 502, or a page served
as it came after an error waits 15 s, then saves "0 of 69", overwriting real beacon numbers. Apply
writes `frontdoor:<host>` and starts the check at once, and KV can take about 60 s to reach other
locations, so this happens on the first check.

Fix:
- Wait 60 s (`step.sleep`) before the first route.
- If the response isn't OK, or has `X-SC-Frontdoor-Error`, log `coverage /route: couldn't check
  (HTTP n)` and save nothing for that route.

Tests: a 404 route and an error-header route save nothing and log the line.

## 7. The coverage beacon can't make up numbers

`frontdoor/worker.js:176-194` stores what the browser sends, so anyone can post `{ records: {
found: 999, expected: 1 } }`, or post 100% every minute to hide a real drop.

Fix: the front door computes `expected` (records and fields) from the route's bindings in its
config. It counts `found` only from paths and fields that are in those bindings, capped at
`expected`. Test: an inflated beacon is stored with the server's `expected` and a capped `found`.

## 8. Error reports: check the size first

`recordFrontdoorError` (`hosted/frontdoor-errors.js:77`) reads the whole body before its
2000-character check. Fix: refuse with 413 when `Content-Length` is missing or over 4 KB, as the
coverage route does, before reading. Test it.

## Where

`frontdoor/worker.js`, `core/crawl.js`, `hosted/coverage.js`, `hosted/frontdoor-errors.js`, tests in
`test/frontdoor-production.test.js` and `test/crawl.test.js`. Keep the `MARK` script free of named
inner functions (esbuild's `__name` helper would break it in customers' pages).

## Done when

- Every fix above has a test that failed before it.
- `npm test` passes, including `test/scores.test.js`.
- The PR lists each fix with its test name.
- It says what can only be checked after deploy:
  - error reports arriving from the front door over `RUNNER_URL`, a workers.dev address; a Worker
    calling another Worker on the same account may need a service binding instead
  - the cache behaviour on a real app
