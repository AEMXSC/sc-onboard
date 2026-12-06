# Review fixes: Take, the CMS merge, and the reference guard

A review of task 06 (PR #13) found these. The runner (`hosted/`) is **not deployed** until they're
fixed. Fix each one **test first**: write a test that fails on today's `main`, then make it pass.
One commit per fix.

## 1. Two Takes on the same record must not lose a write

`takeChange` (`hosted/drift.js`) reads the whole record, changes one field and PUTs the whole
record back. Two Takes on different fields of the same record, pressed close together, race: the
second PUT carries the first's old value, and the first field's write is lost. The saved baseline
(`drift-taken/`) still says the first was taken, so that field reads as `edited-in-ew` for good and
Take answers 409.

Fix both sides:
- **Runner:** Takes on the same record run one at a time. A per-record lock object in R2 is fine
  (`runs/<name>/taking/<path>`, written with `onlyIf` / conditional put, expires after 60 s). A
  second Take on a locked record answers 409 "Another Take on this record is running: try again".
- **Onboard screen** (`onboard/onboard.js`, the Take buttons): pressing Take disables every Take
  button for the same record until it answers.

Test: two concurrent Takes on `title` and `lede` of one record, with a stub fetch that **stores
the PUT body** (the existing "two Takes at once" test ignores it). Either both values end up in the
record, or the second answers 409 and the first is intact.

## 2. A Take whose publish fails can be retried

If the record PUT works but the publish fails, `takeChange` throws before it saves the baseline.
A retry then reads the app's text in the record, compares it with the import value and answers 409
"Edited in Experience Workspace".

Fix: save the baseline straight after the record write succeeds. Also treat "the record already
holds `c.now`" as safe to take, so a retry only publishes. Test: the publish fails once, the retry
succeeds and publishes.

## 3. Apply again resets the Take baselines

Apply rewrites the import values, but the `drift-taken/` objects stay, so a later check compares
the record with an old baseline and the field is `edited-in-ew` forever. Fix: a successful Apply
deletes the run's `drift-taken/` objects. Test it.

## 4. The CMS merge re-points references only when a record really matches

`matchRecord` (`core/merge.js`) returns the CMS record with the most shared values even when they
share none, and the merge then re-points the parent's references at it. Example: the CMS returns 10
of 20 split items (paging, or drafts). The parent's list becomes company-1 … company-10, then
company-1 ten more times. The 10 items that exist only in the app are dropped, and nothing reports
it.

Fix:
- `matchRecord` returns `null` when the best share is below the same threshold `matchLeaves` uses
  (`FIELD_HIT`), or is 0.
- A CMS record matched by two crawl records goes to the better match only.
- Unmatched crawl items stay as they are: their own records, with references to them. That's what
  the merge already does for models the CMS doesn't have.

Test: 20 split items, the CMS returns 10. The parent references the 10 CMS records plus the 10
remaining crawl records, with no duplicates.

## 5. The parent's schema names the model its references really use

When the CMS replaces a split list's items, the parent's schema keeps
`x-reference: { schemas: ["logo2"] }`, the crawl's item model, which is never written. When the item
model is renamed, it can even name an unrelated CMS model. SC Studio's record picker filters by
that name (`AEMXSC/sc-studio` `annotations.js`), so it offers no records or the wrong ones.

Fix: after the merge, set each reference field's `schemas` to the models its references actually
point at in the records, falling back to the item model when the list is empty. Use the same path
`renameModel` uses to update `x-reference`. Add a `validateProposal` check: every `x-reference`
schema name is a model in the proposal. Tests:
- the CMS-replaces-items case writes the CMS model's name;
- the rename case keeps the right name;
- a stale name is refused.

## 6. The dangling-reference guard runs at Apply only

The guard in `validateProposal` ("record X references Y, which isn't written") also runs at the
end of a run (`core/onboard.js`), on Claude's review (`core/refine.js`), and on the decision
endpoint. So:
- one skip of a referenced model (e.g. `author` while `post` is kept) throws away a whole Claude
  review;
- a person can't skip a model whose records already exist in Experience Workspace.

Fix: move it out of `validateProposal` into the Apply path (`approved()` or `core/apply.js`, before
any write). There, a reference to a path that isn't written **and** doesn't already exist in EW
(`checkExisting` already reads that) is refused, with the paths named. Tests:
- a review that skips a referenced model is applied, not thrown away;
- Apply with a reference to a record that exists in EW goes ahead;
- Apply with a reference to nothing is refused.

## 7. "Missing" uses the taken values too

In `compareToImport` (`core/drift.js`), the "another binding's text" check uses the other bindings'
`sample`s. After a Take, the same field bound on other routes (a header or footer) still carries the
old sample, so the app reverting that text reads as `missing`. Fix: use each binding's current
baseline (taken value, else import value, else sample). Test the revert case.

## Where

`hosted/drift.js`, `hosted/worker.js` (Apply clears baselines), `onboard/onboard.js`, `core/merge.js`,
`core/proposal.js`, `core/apply.js`, `core/drift.js`, tests in `test/drift.test.js`,
`test/importers.test.js`, `test/core.test.js`.

## Done when

- Every fix above has a test that failed before it.
- `npm test` passes, including `test/scores.test.js` (100% on the test app in all three modes).
- The PR lists each fix with its test name.
