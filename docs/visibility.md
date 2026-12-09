# SEO and AI visibility of a page

EW Headless's **Visibility** tab asks `POST /api/visibility` how a page reads to search engines and AI
crawlers. Code: [core/visibility.js](../core/visibility.js) (pure: the findings, the score, the providers),
[hosted/visibility.js](../hosted/visibility.js) (the API). The tab is EW Headless's `ui/visibility.js`.

## The API

```
POST /api/visibility
Authorization: Bearer <the author's Experience Workspace token>
{ "org": "aemxsc", "site": "onboard-mux3", "path": "/mux/pages/home", "url": "https://onboard-mux3.aemxsc.com/?tier=preview" }

200 { "url": "…",
      "findings": [{ "id": "description-missing", "severity": "high", "title": "…", "detail": "…",
                     "fix": { "field": "description", "value": "…" } }],
      "score": 0-100,
      "readability": 0-100 | null,
      "providers": [{ "id": "semrush", "name": "Semrush", "on": false }] }
```

- `org` must be the runner's `ORG`; the token must list it in Experience Workspace (as `/api/compose`).
- `url` must be https, on a host with a front door config in KV (`frontdoor:<host>`) or one of the site's
  channels (its config's `channels` or `previews` sheet, read with the author's token). Anything else is 403.
- The page is fetched once (10 s timeout: 504; an error status: 502), as served, with no JavaScript. Its
  `X-Robots-Tag` header counts for noindex.
- **AI readability** needs the text people see after scripts run: the newest onboarding run of the site that
  crawled the URL's path (`runs/<name>/capture.json`, the route's elements). Without one, `readability` is
  null and there's no readability finding.
- `score` counts only the page's own findings (high 20, medium 8, low 3 off 100), not the providers'.
- Nothing is stored.

## The findings

| id | severity | fix |
|---|---|---|
| `title-missing` / `title-long` (> 60) / `title-short` (< 15) | high / medium / low | `title` (from the h1, or shortened on a word) |
| `description-missing` / `description-long` (> 160) / `description-short` (< 50) | high / low / low | `description` (from the first paragraph, or shortened) |
| `h1-missing` / `h1-many` | high / medium | `headline` (the title) / none |
| `heading-order` (h2 → h4) | low | none |
| `noindex` (robots meta or `X-Robots-Tag`) | high | none |
| `canonical-missing` | low | none |
| `structured-data-missing` (no `application/ld+json`) | medium | none |
| `images-alt` (images without an `alt`) | medium | none |
| `ai-readability` (< 60% of the rendered text in the HTML) | high | none |

A fix names a page field; EW Headless maps it to the page record's `title`/`metaTitle`/`seoTitle`,
`description`/`metaDescription`/`seoDescription`, or the first block with an empty `headline`/`heading`.

## Outside providers

Off unless their env vars are set on the hosted runner (`npx wrangler secret put <NAME>`); when off, the
response says so and the tab lists them as not connected. They never invent findings: a provider's error is
one low finding ("… didn't answer").

| Provider | Env vars | What it adds |
|---|---|---|
| Adobe LLM Optimizer (brand visibility) | `LLMO_API_URL`, `LLMO_API_KEY` | `GET <LLMO_API_URL>?url=<page>` with `Authorization: Bearer <LLMO_API_KEY>` must answer `{ findings: [{ id?, severity, title, detail }] }`; findings with another severity are dropped. LLM Optimizer has no public page API yet: point it at an adapter (for example over the brand-visibility MCP server). |
| Semrush | `SEMRUSH_API_KEY`, optional `SEMRUSH_DATABASE` (default `us`) | Semrush's `url_organic` report: the page's top 5 keywords with positions and volume (low), or "no keywords" (medium). Each call spends Semrush API units. |
