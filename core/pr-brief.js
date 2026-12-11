/*
 * What Claude is asked to change in the app (the same brief on a computer and in the cloud), with
 * everything it needs from the proposal. Isomorphic.
 */
import { approved } from './proposal.js';

/** What Claude is asked to do, with everything it needs from the proposal. */
export function brief(proposal, { libPath }) {
  const p = approved(proposal);
  const models = p.models.map((m) => ({
    model: m.name,
    kind: m.kind,
    folder: `${p.site.root}/${m.folder}`,
    fields: Object.keys(m.schema.properties),
    records: p.records.filter((r) => r.model === m.name).map((r) => ({ path: r.path, data: r.data })),
  }));
  const bindings = p.bindings.map(({ route, selector, path, field, aue, sample }) => ({ route, selector, path, field, aue, sample }));
  return `You are changing this app so it reads its content from Adobe Experience Workspace structured content,
on the server, and is editable in SC Studio. Change as little as possible; keep every page looking and
reading exactly as it does now.

1. ${libPath} is already added (from SC Onboard). In it, replace __ORG__ with "${p.site.org}", __SITE__ with "${p.site.site}" and __ROOT__ with "${p.site.root}".${p.pages?.length ? `
   This site's pages are built from sections: model "page" has one record per route (${p.pages.map((x) => x.route).join(', ')}).
   Read it with getPage(route, tier) and render its sections in their order, each by its _type, with the
   component that renders that section today.` : ''}
2. For each model below, find where the app gets that content today: search the code for the records'
   values (hardcoded strings, data files) or for the CMS call. Replace it with getRecord(path, tier) for a
   singleton or listRecords(model, folder, tier) for a collection, read ON THE SERVER (a Server Component,
   getServerSideProps, an Astro frontmatter, a loader). Map record fields to the props components already
   take (an image field is { src, alt }: pass imageSrc(value) where a URL is taken). Content rendered in
   the browser today must be read on the server now.
3. Pass the tier through: tierOf(searchParams) in pages, so ?tier=preview shows drafts.
4. Mark what authors edit, from the bindings: spread scRecord(path) on the element rendered from a record
   and scField(field, aue, label) on each element showing a field with a non-null aue. Fields with
   aue null (enums, numbers, links) stay unmarked.
5. In the root layout: <meta name="sc:site" content="${p.site.org}/${p.site.site}"> and
   <script src="https://main--sc-studio--aemxsc.aem.live/bridge.js" defer> (Next.js: metadata.other and next/script).
6. Remove code that only fed the old content once nothing uses it. Keep live-data code (the store hours API
   and the like were skipped on purpose).
7. Run the build (npm run build) and fix what it reports. Do not commit, push or install new packages.

Models and records:
${JSON.stringify(models)}

Bindings (route, CSS selector on the page today, record path, field, edit type, the value shown):
${JSON.stringify(bindings)}`;
}
