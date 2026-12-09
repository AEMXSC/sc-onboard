# Data-bound blocks

A block field of kind `data` holds `{ source, query }`. The front door and `getPage` resolve it when the page is
asked for, so the app gets products, not a query. Code: [core/data-sources.js](../core/data-sources.js) (pure),
[hosted/data.js](../hosted/data.js) (the API), [frontdoor/data.js](../frontdoor/data.js) (the edge and the browser),
`resolveData` in [templates/sc.ts](../templates/sc.ts). The picker is EW Headless's `ui/data-field.js`.

## A site's sources

One KV value per site, `data-sources:<org>/<site>`, in the KV namespace the front door and the hosted runner share:

```json
{ "sources": [
  { "id": "catalog", "kind": "aco", "title": "Luma catalog (ACO demo)",
    "endpoint": "https://na1.api.commerce.adobe.com/WbqPAxMhK9b37TKrp8htRx/graphql",
    "headers": { "AC-View-ID": "72495d51-6294-46fc-a9ca-b9ca5bdafc0a" },
    "productUrl": "https://main--boilerplate-aco--adobe-commerce.aem.live/products/{urlKey}/{sku}" },
  { "id": "offers", "kind": "mesh", "title": "Offers", "endpoint": "https://edge-graph.adobe.io/api/<mesh id>/graphql",
    "headers": {},
    "queries": { "featured": { "title": "Featured offers", "query": "{ offers { id title price { value currency } img link } }",
      "items": "offers", "map": { "name": "title", "sku": "id", "price": "price.value", "currency": "price.currency", "image": "img", "url": "link" } } } }
] }
```

- `aco`: Adobe Commerce Optimizer's storefront GraphQL API (`products(skus)`, `productSearch`). A Catalog Service
  endpoint works the same with its headers (`Magento-Environment-Id`, `x-api-key`, `Magento-Store-Code`…).
- `mesh`: API Mesh (or any GraphQL endpoint) and the named queries an author may pick; `items` is the list's path in
  `data`, `map` each item field's path in a list entry.
- `headers` are the public storefront headers a browser sends anyway. `Authorization`, `Cookie` and the like are
  refused; so are `http:` endpoints. A source left out is logged with why.
- `productUrl` (optional) builds a product's link from `{urlKey}` and `{sku}` when the API gives none.

The demo catalog above is the public Luma catalog behind Adobe's ACO storefront boilerplate
(`main--boilerplate-aco--adobe-commerce.aem.live/config.json`): 409 products, categories such as `gear/bags`.

## The field and the block

```json
"products": { "source": "catalog", "query": { "skus": ["24-MB01", "24-MB02"] } }
"products": { "source": "catalog", "query": { "category": "gear/bags", "limit": 4 } }
"products": { "source": "offers", "query": { "name": "featured" } }
```

Resolved, the same value also has `items: [{ name, sku, price, currency, image, url }]` (and `stale: true` when the
source failed and this is its last value, or `error`). Values are cached 5 minutes (memory, then the Cache API, kept a
day for the fail-open).

`FEATURED_PRODUCTS` is the block (`heading`, `products`); `node scripts/data-block.mjs page.html > page.new.html` adds
it to a page model. On a page whose app has no such block, the front door draws it: a grid of cards in the app's own
font and colors, placed where the block is in the page's order, and follows drafts like any block.

## Routes

| Route | Who | What |
|---|---|---|
| `GET /api/data/:org/:site/sources` | signed in | the sources, without endpoints or headers |
| `POST /api/data/:org/:site/search` | signed in | `{ source, phrase, category, limit }` → `{ items, total, categories }` |
| `POST /api/data/:org/:site/resolve` | public | `{ fields: [{ source, query }] }` → `{ results }` (getPage) |
| `GET /.sc-frontdoor/data?source=&query=` | public | one field's items, for the page script's drafts |

## Set up a site (onboard-mux3)

```sh
# 1. the sources (a maintainer; the hosted runner and the front door read the same KV)
cd hosted
npx wrangler kv key put --remote --binding KV "data-sources:aemxsc/onboard-mux3" --path ../examples/data-sources/onboard-mux3.json
# 2. deploy both workers
npx wrangler deploy
cd ../frontdoor && npx wrangler deploy && cd ..
# 3. the page model gets the block (with the author's yes: this writes to EW)
curl -sH "Authorization: Bearer $TOKEN" https://admin.da.live/source/aemxsc/onboard-mux3/.da/forms/schemas/page.html > page.html
node scripts/data-block.mjs page.html > page.new.html
curl -sX POST -H "Authorization: Bearer $TOKEN" -F "data=@page.new.html;type=text/html" \
  https://admin.da.live/source/aemxsc/onboard-mux3/.da/forms/schemas/page.html
```

Then in EW Headless (`/mux/pages/home`): add a Featured products block, pick products or a category; the preview
shows them at once (a draft), and Preview or Publish shows them on the live app.
