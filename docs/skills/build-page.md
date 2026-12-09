---
name: build-page
description: Build or edit a page of a site onboarded with SC Onboard (org aemxsc) with the EW Headless page tools (MCP server ew-headless). Use when an author asks to add a section, build a page from a description, change a block's text, reorder or remove blocks, or feature products on a page; never publishes.
status: approved
---

# Build a page with the EW Headless page tools

Pages are records at `<root>/pages/<name>` (e.g. `/mux/pages/home`); their blocks are typed by the page's
model. Every write is a draft: nothing is previewed or published.

1. **Find the page.** `list_pages { site }`. Match the author's words to a title or route; ask when two fit.
2. **Read its blocks.** `list_blocks { site, path }`: each block's fields and `shown`. Prefer blocks with
   `shown: true` (the app shows them on this page); if you use another, tell the author it won't appear
   until the page has one of it.
3. **A section from a sentence:** `build_page { site, path, prompt, mode: "add", after_index? }`. Use
   `mode: "replace"` only when the author asks for a new page. Pass the author's intent in the prompt; don't
   write the copy yourself first.
4. **Precise edits:** `get_page` for indexes and keys, then `add_block`, `update_block`, `move_block` or
   `remove_block`. Name a block by `key` when you can. Give only fields `list_blocks` lists; rich text is
   simple HTML (`<p>`, `<strong>`, `<em>`, lists, links).
5. **Products:** `search_products { site, phrase | category }`, confirm the picks with the author, then put the
   result's `value` in a featured-products block's `products` field (`add_block` or `update_block`).
6. **Read the result.** Mention anything in `notes` (fields left out, blocks the app won't show). On an error,
   fix the call (it says what's wrong) or ask the author; don't retry the same call.
7. **Never publish** or offer to. End with the result's EW Headless `link` so the author checks the page and
   finishes it visually (images, preview and publish are theirs).
