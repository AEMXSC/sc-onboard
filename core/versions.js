/*
 * Saving a record as a version before it is changed, in whichever API keeps the site's versions: DA's
 * (admin.da.live/versionsource) or, for a Helix 6 site, the Source Bus's (api.aem.live …/.versions), as
 * AEMXSC/sc-studio's version-api.js `create` does. Experience Workspace's History lists either. Pure and
 * isomorphic: fetch is passed in, signed in as the person.
 */
const DA_ADMIN = 'https://admin.da.live';
const AEM_ADMIN = 'https://admin.hlx.page';
const AEM_API = 'https://api.aem.live';

/** Whether a site keeps its source in the Source Bus: AEM's admin ping says so with x-api-upgrade-available. */
export async function isSourceBus(fetchFn, org, site) {
  const res = await fetchFn(`${AEM_ADMIN}/ping/${org}/${site}`).catch(() => null);
  return res?.headers?.get('x-api-upgrade-available') != null;
}

/** Saves the record at `path` (no extension) as it is now, with a label. True when saved; never throws. */
export async function saveVersion({
  org, site, path, label,
}, fetchFn) {
  try {
    const file = `${path}.html`;
    if (await isSourceBus(fetchFn, org, site)) {
      // the Source Bus takes the label as a `comment` query parameter, with no body
      const url = new URL(`${AEM_API}/${org}/sites/${site}/source${file}/.versions`);
      if (label) url.searchParams.set('comment', label);
      return Boolean((await fetchFn(url.toString(), { method: 'POST' }))?.ok);
    }
    const res = await fetchFn(`${DA_ADMIN}/versionsource/${org}/${site}${file}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(label ? { label } : {}),
    });
    return Boolean(res?.ok);
  } catch {
    return false;
  }
}
