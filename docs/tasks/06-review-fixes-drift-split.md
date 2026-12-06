# Review fixes: drift and split records

A review of tasks 04 and 05 (PRs #7 and #8) found bugs that the tests don't catch. Fix each one
**test first**: write a test that fails on today's `main`, then make it pass. One commit per fix.

## 1. Take must never overwrite an edit made in Experience Workspace

`core/drift.js` decides "edited in EW" and `safeToTake` by comparing the record with the binding's
`sample`. The sample is cut at 160 characters, and `matches` compares only its start, lowercased,
with tags removed. So:

- A 300-character paragraph: an author edits the end in EW, the app changes the start. The check
  says `changed`, `safeToTake` says yes, and Take overwrites the author's edit.
- `safeToTake('Welcome to ACME', 'Welcome to acme')` and a change that only adds `<strong>` both say
  yes.

Fix: compare the record with the **full value written at import** (`proposal.records[].data` at the
binding's `field`, from `runs/<name>/proposal.json`), exactly (whitespace collapsed, nothing else
normalized). Pass those values into `compareToImport` (e.g. `compareToImport(bindings, records,
pageNow, imported)`) and into `takeChange`. Keep `sample` for finding the element on the page
only. Tests: the 300-character case, the case-only edit and the formatting-only edit are all
`edited-in-ew`, and `takeChange` refuses them with 409.

## 2. A removed section isn't a "change"

`compareToImport` (`core/drift.js:40-42`): if the imported text is gone and another element now
sits at the same selector, the result is `changed` with that element's text, and Take writes an
unrelated section's text into the record. Example: sample "Our story began in 1999…", and the page
now shows "Contact us at our office downtown" at that selector.

Fix: the result is `missing`, not `changed`, when the text now at the selector is another binding's
import value or sample (on any route), or when the element's kind differs from the import (text vs
image, or a different tag if the binding records one). Test the example above.

## 3. After a Take, keep checking that field

The baseline is always the import value, so once Take writes the app's new text, every later check
says `edited-in-ew` and further changes are never reported. Fix: Take records what it wrote
(`run.drift.taken[path|field] = value`, or in `drift.json`), and the comparison uses that as the
field's baseline from then on. Test: take a change, change the app's text again, the next check
reports `changed`.

## 4. A failed start doesn't leave the run "checking"

`startDrift` (`hosted/drift.js:80-82`) saves `run.drift.checking` before `env.DRIFT.create`. If the
create throws, or the workflow dies before its last step, the run shows "Checking the app for
changes…" for 20 minutes, a manual check gets 409 and the cron skips it. Fix: clear `checking`
(and save `error`) when the create throws, and in the workflow clear it in a final step that also
runs on failure (catch around the steps). Test with a stub `DRIFT.create` that throws.

## 5. A split list's items follow their parent's decision

`importers/dom.js:468`: the item model made by a split copies the parent's decision at import time,
then each is toggled on its own. If the person keeps the parent and the items stay skipped, Apply
writes references to records that don't exist; the other way round, it writes orphan item records.
(Example: a footer with more than 8 links is skipped by default; the person flips it to singleton;
its link records are never written.)

Fix:
- The item model's decision says `follows: '<parent model>'`. `approved()` (`core/proposal.js`)
  keeps or drops it with its parent. The Onboard screen (`onboard/onboard.js`) shows it as "Kept
  with <parent>" with no toggle of its own.
- As a guard, `approved()` (or `validateProposal`) refuses a proposal whose kept records reference a
  path that isn't among the records being written, and names the paths.
- Tests: flip a split parent to kept and both are written; flip it to skipped and neither is; a
  dangling reference is refused.

## Where

`core/drift.js`, `hosted/drift.js`, `importers/dom.js`, `core/proposal.js`, `onboard/onboard.js`,
tests in `test/drift.test.js`, `test/importers.test.js`, `test/core.test.js`.

Don't change: Take writes **and publishes** in one step (the maintainer decided that), and Keep.

## Done when

- Every fix above has a test that failed before it.
- `npm test` passes, including `test/scores.test.js` (100% on the test app in all three modes).
- The PR lists each fix with its test name.
