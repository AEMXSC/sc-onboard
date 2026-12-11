# The Structured Content schema standard, and where SC Onboard differs

Engineering's [Schema Editor](https://da.live/app/adobe-rnd/aem-apps/tools/apps/schema-editor/schema-editor)
(live December 2026) is the default for Structured Content in Experience Workspace. Its format
is the SC SDK's [schema spec](https://github.com/adobe/da-sc-sdk/blob/main/docs/schema-spec.md)
(`@adobe/da-sc-sdk` 0.9.0). The editor's own spec is in
[adobe-rnd/aem-apps](https://github.com/adobe-rnd/aem-apps/blob/main/tools/apps/schema-editor/docs/spec.md).

**Decision (December 2026):** new projects start from the standard. Our additions (the
annotations below) are kept as extensions on top of it, not as a separate format. SC Onboard
writes the standard by default and SC Studio reads it (see "Where SC Onboard differs today").

## What the standard is

- **A document schema.** The root has exactly `metadata` and `data`:
  - `metadata` is a `$ref` to `https://headless.adobe.net/schemas/shared/metadata/versions/1.0.0`;
  - `data` holds the fields;
  - `required: ["metadata", "data"]` and `additionalProperties: false`;
  - `$defs` sits on the root.

  The SDK's `toDocumentSchema({ schema })` wraps an older data schema.
- **Storage:**
  - on Helix 6, `/{org}/{site}/.da/forms/schemas/{name}.json`, written to the Source Bus as
    `POST https://api.aem.live/{org}/sites/{site}/source/.da/forms/schemas/{name}.json` with the
    JSON as the body;
  - on older sites, the same JSON in the single `<pre><code>` of `{name}.html`.

  A site is Helix 6 when the admin ping (`admin.hlx.page/ping/{org}/{site}`) answers with
  `x-api-upgrade-available`. On Helix 6, only document schemas open.
- **Images and files** are a `$ref` to `https://headless.adobe.net/schemas/shared/image/versions/1.1.0`
  (or `file`). The value is an object, `{ src, alt }`. Only `title`, `description`, `readOnly`,
  `default` and `required` may sit next to the `$ref`.
- **`x-semantic-type`** allows only `long-text` and `rich-text`.
- **The spec is an allowlist.** It has no record-to-record reference type.
- **Every node has a `title`.** Keys start with a letter and use only letters, digits and hyphens.

## Where SC Onboard differs today

Apply writes the standard (`core/standard.js`): the CLI, the Onboard screen and the hosted
runner. A site that already has models in the older shape keeps that shape, so one site never
mixes the two (`schemaFormatOf`; `--schema standard|legacy` in the CLI, `schema` in the API, to
choose). `node scripts/standard-check.mjs --proposal <proposal.json>` checks both shapes with the SDK.

Everything that reads a record's images takes `{ src, alt }` as well as a URL:
- **The front door:** an image binding shows the `src`.
- **SC Studio:** EW's SDK draws the field as a group with `src` and `alt`, and `assets.js` turns
  `src` into the image card.
- **The page tools** (`core/page-tools.js`): they read a Helix 6 site's `.json` model first.
- **The app's code:** `imageSrc(value)` in `templates/sc.ts`.

**mux.com, December 2026.** The same 17 approved models (`runs/mux-com`), as each shape:

| | Before: `.html` data schemas (`aemxsc/onboard-mux3`) | After: the standard (`aemxsc/onboard-mux-std`) |
|---|---|---|
| Files | `.da/forms/schemas/*.html`: the Schema Editor shows "No schemas yet" on a Helix 6 site | `.da/forms/schemas/*.json` on the Source Bus: the Schema Editor lists them |
| SDK warnings | 62: 17 `missing-document-schema`, 25 `missing-title`, 18 `unsupported-semantic-type`, 2 `invalid-key` | 4: 2 references, 2 `invalid-key` (fixed in the importer: a fresh run, `runs/mux-std`, has 0) |
| Can't compile | 1, the page model | 1, the page model |

**What the standard shape does:**
- **Models:** document schemas. On Helix 6 they are written as `.json` to the Source Bus; elsewhere as the `.html` code block.
- **Images:** the shared Image `$ref`. A record holds `{ src, alt }`, with `alt` taken from its `<field>Alt` field. The `<field>Alt` field stays, because the app's bindings use it.
- **Titles:** every node gets one.

**What the importer fixes, in both shapes:**
- A class starting with a digit no longer names a field, so keys start with a letter.
- A `<time>` that holds a duration (`PT2S`) or a time of day is text, not a date.

Still different:

| What | Why | When |
|---|---|---|
| The page model doesn't compile (`unsupported-composition`) | Its sections are a list of several models (`items.oneOf`); the standard has no such list yet. Only the page model is wrapped, and its page records stay as they are | When the standard has a list of several models, or the page builder stores sections another way |
| References keep `x-semantic-type: reference` (a warning) | The standard has no record-to-record type; SC Studio's record picker and EW Headless's publish find references by it | When the standard has a reference type |

### What the warnings were (the older shape)

Checked with `validateSchema` on the 116 models of an earlier mux.com run: all valid, but with these warnings.

| Warning | Count | Why | Now |
|---|---|---|---|
| `missing-document-schema` | 116 | Models are written as data schemas, as `.html`, also on Helix 6 sites | Standard mode writes the document schema: `.json` on the Source Bus for Helix 6, the `.html` code block elsewhere (`planApply`, `runApply`; `checkExisting` reads the same place) |
| `unsupported-semantic-type` | 61 | Images are `x-semantic-type: asset`; references are `x-semantic-type: reference` | Standard mode: images are the shared Image `$ref`, values `{ src, alt }`. The front door (media values), the PR brief and `templates/sc.ts` still read string images. References: see below. |
| `missing-title` | 81 | List items and some fields have no `title` | Standard mode titles every node (`core/standard.js`) |
| `invalid-key` | 6 | Keys such as `25Title` and `5s`, from class names | Fixed where keys are made (`importers/infer.js` `fieldName`) |

**References:** left as they are, as a text path plus our `x-reference` annotation. The SDK
ignores `x-reference` itself; only `x-semantic-type: reference` is reported.

## SC Studio's side (AEMXSC/sc-studio)

- `live.js` reads a Helix 6 site's `.da/forms/schemas/{name}.json` from the Source Bus first,
  then the `.html`, and unwraps a document schema to its data schema (`metadata-schema.js`
  `dataSchemaOf`).
- `annotations.js` finds the record picker by `x-semantic-type: reference`. A shared Image field
  opens as an image card: EW's SDK draws it as a group with `src` and `alt`, and `assets.js` cards
  the `src`. The Outline shows it as an image, and selecting the image in the app goes to its card
  (AEMXSC/sc-studio#45).
- The form engine already loads the platform's SDK (`da.live/nx/deps/da-sc-sdk`), which accepts
  document schemas.

Our annotations (proposal: `sc-hls-prototype` `docs/annotations.md`) stay as the extension
layer: `x-reference`, `x-taxonomy`, `x-unique`, `x-translatable`. When we move, `asset` becomes
the shared Image, and the rest stay as extras, which the new editor keeps untouched.
