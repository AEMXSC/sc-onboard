---
name: onboard-app
description: Bring a running web app (Next.js, React, Astro, any front end) into Adobe Experience Workspace as structured content, keeping the app. Crawls the app (and its Contentful space, if given), proposes content models, records and bindings, has Claude review them, lets a person decide, writes them to Experience Workspace, then changes the app's code so it reads those records on the server and is editable in SC Studio. Use when someone says "onboard my app", "bring this app into Experience Workspace", "make this Next.js app editable", "move this off Contentful", or gives an app URL and an Experience Workspace site.
---

# Onboard an app into Experience Workspace

The app stays. Its content moves to Experience Workspace (EW) as structured content, and the
app reads it from there, on the server, so it is also in the HTML for search engines and AI
crawlers. Authors then edit the app in place with SC Studio (AEMXSC/sc-studio).

Say "Experience Workspace" to people; the APIs keep their `da` names.

## Inputs (ask for any you can't find)

- **The app's URL**, running (`http://localhost:3000/` or deployed). Same-origin pages it links to are read, up to `--pages` (default 12).
- **The app's code**: a local folder (a git repo), for the PR step.
- **The EW site**: `<org>/<site>`. Records go in one folder, `--root` (default: the app's name).
- **Optional, a Contentful space**: space id (and environment) on the command line, delivery token in `CONTENTFUL_TOKEN`. Never write a token into a file, a commit or a message.

## 1. Run

**Optional, better names: Stardust first.** In a folder for this app (say `runs/<name>-stardust/`), run
`/stardust:extract <app url> --prep` and then `/stardust:direct --prep` only to confirm and name the
components (no redesign). Pass that folder with `--stardust <folder>`: the crawl evaluates
Stardust's selectors in the live page, and models and fields take the names a person confirmed
there. Claude's review keeps them. Without it, the crawl names things itself and Claude's review
renames them.

```bash
node runner/cli.mjs run <app url> --site <org>/<site> --root <folder> [--contentful-space <id>] [--stardust <folder>]
```

(Git Bash: write `--root my-app` without a slash, or Bash rewrites it into a Windows path.)

This writes `runs/<name>/`: the crawl, screenshots, `proposal.json` and `run.json`. Tell the
person what it found, in a few lines: models, records, what was set aside and why, AI
readability, the AI cost and the time.

## 2. Review (a person decides)

```bash
node runner/cli.mjs serve      # then open http://localhost:4300/onboard/#<name>
```

Each candidate shows where it is on the page, its fields with sample values, where it came
from (the page or the CMS) and Claude's reason. The person sets **Model**, **Singleton** or
**Skip** on each. Don't skip this: "we get you most of the way, you decide the rest" is the
product. Live data (stock, hours, prices from a store system), cookie banners and site chrome
should be skipped; ask about headers and footers.

## 3. Apply to Experience Workspace (ask first)

A new site? Create it on Helix 6 (the screen's "This is a new site", or Settings' defaults); never switch an existing site's content source.

```bash
node runner/cli.mjs apply <name>                                   # dry run: show it to the person
node runner/cli.mjs apply <name> --write [--build-index]           # after they say yes
```

- Images are copied into each record's EW media folder (`--assets keep` keeps the app's URLs).
- Anything already there is backed up to `runs/<name>/backup-*`; an existing model with a different shape stops the write (`--overwrite` only when the person says so).
- `--build-index` POSTs the site's query index: **only once per new site, and only with the person's say-so**.
- Then route the folders to SC Studio and list the app as a channel, with the command `apply` prints, from AEMXSC/sc-studio (`scripts/setup-site.mjs`, dry run first; org config writes need an org admin).

## 4. Change the app (a branch and a PR)

In the app's repo, on a new branch `sc/onboard-<name>` off the default branch:

1. Copy `templates/sc.ts` into the app's `lib/` (or `src/lib/`). Set `SC_ORG`, `SC_SITE` and `SC_ROOT` (env, or replace `__ORG__` / `__SITE__` / `__ROOT__`; the root is the proposal's `site.root`). A run with page assembly (`--assemble`) has a `page` record per route: read it with `getPage(route, tier)` (its sections in order, references resolved) and render each section by its `_type`.
2. For each approved model in `proposal.json`, find where the app gets that content today. Search the code for a record's sample values (hardcoded strings, data files) or for the CMS call (`contentful`, `fetch(...cms...)`). Replace it with `getRecord(path, tier)` (one-off sections, singletons) or `listRecords(model, folder, tier)` (collections), **read on the server** (a Server Component, `getServerSideProps`, an Astro frontmatter, a loader). Map record fields to the props the component already takes; don't redesign components. An image field is `{ src, alt }` (the Structured Content standard): pass `imageSrc(value)` where the component takes a URL.
3. Pass the tier through: `tierOf(searchParams)` in pages, so SC Studio's `?tier=preview` shows drafts.
4. Mark what authors edit, from `bindings` in the proposal: on the element rendered from a record, spread `scRecord(path)`; on each element showing a field, spread `scField(field, type, label)` with the binding's `aue` type (`text`, `richtext`, `media`). Fields whose `aue` is null (enums, numbers, links) are edited in SC Studio's panel: leave them unmarked.
5. In the root layout: `<meta name="sc:site" content="<org>/<site>">` and `<script src="https://main--sc-studio--aemxsc.aem.live/bridge.js" defer>` (Next.js: `metadata.other` and `next/script`; see AEMXSC/sc-studio AGENTS.md for other frameworks).
6. Remove the code that only fed the old content (hardcoded copy, CMS client) once nothing uses it. Keep live-data code (it was skipped on purpose).
7. Build the app and run it.

## 5. Verify, then the PR (ask first)

```bash
node runner/cli.mjs verify <name> --url <changed app url>
```

It must show **parity 100%** (every text the app showed is still shown; the content now comes
from EW), every approved record marked, the `sc:site` tag and the bridge on every page, and
AI readability after. Fix and rerun until it does. Then show the person the diff and the
verify report; commit (`feat: read content from Experience Workspace (SC Onboard)`), push and
open the PR only when they say so. Put the verify report and the AI readability before/after
in the PR description.

Then the person opens `https://da.live/app/aemxsc/sc-studio/studio?app=<app url>`: clicking
content opens its record, typing updates the page, and Preview & Publish puts it live.

## Rules

- Never print, log, write or commit a token (EW or CMS). The runner reads the EW token itself.
- Never write to EW, POST a query index, change site or org config, push or open a PR without the person's yes.
- Never edit `core/score.js` or an answer key to make a run look better.
- Report what verify and score actually say, including misses.
