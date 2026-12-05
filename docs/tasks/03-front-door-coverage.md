# Front door: coverage, verify after Apply, cookie banners, live content

## Why

The front door marks the app's elements for SC Studio from where the crawl saw them. On real sites
some aren't found: the page shifts (a cookie banner that doesn't load on our address), React rebuilds
it, or the content is personalized. On mux.com 31 of 69 records weren't found, and nobody could tell
without opening the browser's console. Make it measurable, and fix what can be fixed automatically.

## What to build

1. **Coverage, from the browser.** In the `MARK` script (`frontdoor/worker.js`), after marking settles
   (when the MutationObserver disconnects), count records and fields found vs expected for this page and
   `navigator.sendBeacon` them to `/.sc-frontdoor/coverage` on the front door itself, at most once per
   page view: `{ path, records: { found, expected }, fields: { found, expected }, missing: [field paths, max 50] }`.
   The front door stores the latest per route in KV `coverage:<host>:<route>` (expire 7 days). Only
   accept it for routes that have bindings, cap the body at 20 KB.
2. **Coverage in the Onboard screen.** The runner (`hosted/worker.js`) exposes it with the run
   (`GET /api/runs/:name` adds `coverage: { route: { records, fields, at } }` read from KV for the run's
   front door host). The report tab shows a table: page, "38 of 69 records", "207 of 260 fields", when
   measured, and the first missing fields. Under 80% records: amber.
3. **Verify after Apply.** At the end of Apply in `hosted/worker.js` (after the address is made), start
   a step that loads each bound route of the front door in Browser Rendering (the `crawl` launch
   wrapper already exists in `hosted/worker.js`; reuse it), waits for marking (poll for
   `document.querySelectorAll('[data-content-path]')` to stop growing, max 15 s), and saves the
   coverage the same way. Run it with `ctx.waitUntil` or a Workflow step so Apply's response isn't
   delayed. Log `coverage /: 38/69 records` lines into `run.applied.log`.
4. **Cookie and consent banners.** In `core/crawl.js`, before reading a page, try to dismiss known
   consent banners (OneTrust `#onetrust-accept-btn-handler`, CookieYes `.cky-btn-accept`, Osano
   `.osano-cm-accept-all`, Cookiebot `#CybotCookiebotDialogBodyLevelButtonLevelOptinAllowAll`, Didomi
   `#didomi-notice-agree-button`; keep the list in one exported array). And in the page's `inventory`
   function, ignore elements inside those banners' containers (`#onetrust-consent-sdk`, `.cky-consent-container`,
   `.osano-cm-window`, `#CybotCookiebotDialog`, `#didomi-host`), so banner text never becomes content.
   (mux.com captured CookieYes text as a field named `ckyNoticeDes`.)
5. **Live and personalized content.** In `core/crawl.js`, read each page's text twice (a second
   `page.evaluate(inventory)` about 3 s after the first). Elements whose text differs between the two
   reads get `el.changing = true`. In `importers/dom.js`, a field whose elements are all `changing` is
   left out of the model and recorded as a skip decision with reason "Changes between two reads of the
   page: live or personalized content". (mux.com's demo widget showed "nsfw: 0.182" in one read and
   "nsfw: error" in another.)

## Where

- `frontdoor/worker.js`: the beacon in `MARK` and the `/.sc-frontdoor/coverage` route. Put counting
  logic in an exported function (`coverageOf(marks, foundPaths, foundFields)`) and test it in Node.
- `core/crawl.js`, `importers/dom.js`: 4 and 5. `crawl()` is shared by the local runner and the cloud
  runner; it must keep working with both (`launch`, `store`, `fetchFn` options).
- `hosted/worker.js`, `onboard/onboard.js`: 2 and 3.

## Done when

- `npm test` passes, including `test/scores.test.js` (the importer still 100% on the test app) and
  new tests: the consent selectors are skipped by `inventory` (test with a saved HTML string and a
  fake DOM, or by unit-testing the filter), `changing` fields become skip decisions, `coverageOf`
  counts correctly.
- The PR says how a maintainer can check it after deploy: Apply a run, open its report, see a
  coverage table; open the front door, see the KV key appear.
