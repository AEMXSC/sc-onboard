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
      "brand": { "domain": "mux.com", "month": "2026-12", "visibility": 15, "mentions": 1185, … } | null,
      "providers": [{ "id": "brand-visibility", "name": "Adobe Brand Visibility", "on": true },
                    { "id": "semrush", "name": "Semrush", "on": false }] }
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

## Adobe Brand Visibility

On when `ABV_MCP_URL` is set (it is, in `hosted/wrangler.toml`: ABV's MCP server). Code:
[core/abv.js](../core/abv.js). No key: the runner calls the MCP server's `read-api` tool with the author's
own Experience Workspace (IMS) token, so it shows what that author may see in ABV.

- **Which URL**: the page's public URL. For a front door host, its KV config's `origin` with the page's path
  (`onboard-mux3.aemxsc.com/pricing` is asked about as `https://www.mux.com/pricing`); for a channel, its own
  URL. Never the query.
- **What it asks**: ABV's AI Visibility (Semrush's cross-web data: any domain, no tracked brand needed), in
  one `read-api` call: the dashboard for the bare domain with its cited pages searched by the page's URL; the
  domain's **topics** for the page's subject (its last path segment: `/pricing` → "pricing"; none for the
  home page), kept when half a topic's words are on the page (`relevant()`, the same source runs in ABV's
  sandbox), at most 5; and the questions behind the **gap**: the topic with the most search volume where
  the domain's AI visibility is under 10.
- **What it returns**: `brand: { domain, month, visibility, mentions, mentionsChange, citedPages,
  page: { url, prompts, markets }, subject, topics: [{ name, visibility, volume }], gap: { name, visibility,
  volume, prompts: [up to 3 questions] } | null }`. `prompts` is the AI prompts citing the page, summed over
  markets (ABV lists a page once per market; www, a trailing slash and the query don't count). A page no AI
  answer cites is one medium finding, `brand-visibility-not-cited`; the gap is another,
  `brand-visibility-topic-gap`. If ABV refuses or has no data, `brand` is null and there's one low finding,
  `brand-visibility-error`.
- Not used: ABV's competitor gaps (topic and source opportunities). For a domain it doesn't track, its
  suggested competitors are generic (apple.com, netflix.com for mux.com) and the gaps include off-topic and
  unsafe topics, even filtered.
- Two MCP calls (initialize, then the tool), 2 to 4 s, after reading the page (the topics need its words).

## Other providers

Off unless their env vars are set on the hosted runner (`npx wrangler secret put <NAME>`); when off, the
response says so and the tab lists them as not connected. They never invent findings: a provider's error is
one low finding ("… didn't answer").

| Provider | Env vars | What it adds |
|---|---|---|
| Semrush | `SEMRUSH_API_KEY`, optional `SEMRUSH_DATABASE` (default `us`) | Semrush's `url_organic` report: the page's top 5 keywords with positions and volume (low), or "no keywords" (medium). Each call spends Semrush API units. ABV's own SEO keyword data needs a tracked brand, so it isn't used here. |
