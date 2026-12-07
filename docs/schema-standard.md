# The Structured Content schema standard, and where SC Onboard differs

Engineering's [Schema Editor](https://da.live/app/adobe-rnd/aem-apps/tools/apps/schema-editor/schema-editor)
(live December 2026) is the default for Structured Content in Experience Workspace. Its format
is the SC SDK's [schema spec](https://github.com/adobe/da-sc-sdk/blob/main/docs/schema-spec.md)
(`@adobe/da-sc-sdk` 0.9.0). The editor's own spec is in
[adobe-rnd/aem-apps](https://github.com/adobe-rnd/aem-apps/blob/main/tools/apps/schema-editor/docs/spec.md).

**Decision (December 2026):** new projects start from the standard. Our additions (the
annotations below) are kept as extensions on top of it, not as a separate format. SC Onboard and
SC Studio still write and read the older shape. They change together, when SC Studio reads the
standard.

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

Checked with `validateSchema` on the 116 models of the mux.com run (`runs/mux-com`): all valid,
but with these warnings.

| Warning | Count | Why | Change when we move |
|---|---|---|---|
| `missing-document-schema` | 116 | Models are written as data schemas, as `.html`, also on Helix 6 sites | Write the document schema: `.json` on the Source Bus for Helix 6, the `.html` code block elsewhere (`core/apply.js` `planApply` / `runApply`, and `checkExisting` reads the same place) |
| `unsupported-semantic-type` | 61 | Images are `x-semantic-type: asset`; references are `x-semantic-type: reference` | Images become the shared Image `$ref`, and record values become `{ src, alt }`, merging the separate alt field. That also touches the front door (media values), the PR brief and `templates/sc.ts`. References: see below. |
| `missing-title` | 81 | List items and some fields have no `title` | Give every node a title (`core/schema-map.js`) |
| `invalid-key` | 6 | Keys such as `25Title` and `5s`, from class names | Make keys start with a letter where they are made (`importers/infer.js`) |

**References:** left as they are, as a text path plus our `x-reference` annotation. The SDK
ignores `x-reference` itself; only `x-semantic-type: reference` is reported.

## SC Studio's side (AEMXSC/sc-studio)

- `live.js` `loadSchema` reads only `.da/forms/schemas/{name}.html`.
- `annotations.js` walks the schema root as `/data`, so a document schema puts its pointers at
  `/data/data/…`. It finds image cards and the record picker by `x-semantic-type: asset` and
  `reference`.
- The form engine already loads the platform's SDK (`da.live/nx/deps/da-sc-sdk`), which accepts
  document schemas.

Our annotations (proposal: `sc-hls-prototype` `docs/annotations.md`) stay as the extension
layer: `x-reference`, `x-taxonomy`, `x-unique`, `x-translatable`. When we move, `asset` becomes
the shared Image, and the rest stay as extras, which the new editor keeps untouched.
