/*
 * A new Experience Workspace site for an onboarded app. New sites start on Helix 6 (the Source
 * Bus: native versions, and where native JSON storage lands); Helix 5 on request. An existing
 * site is never changed: switching a site's content source later leaves it cached the old way.
 */
const ADMIN = 'https://admin.hlx.page/config';
const NAME = /^[a-z0-9][a-z0-9-]*$/;
const REPO = /^([\w.-]+)\/([\w.-]+)$/;

/** The site config to create. */
export function siteConfig({ org, site, helix6 = true, codeRepo }) {
  const [, owner, repo] = REPO.exec(codeRepo ?? '') ?? [];
  if (!owner) throw new Error('The code repository is <owner>/<repo>');
  return {
    code: { owner, repo, source: { type: 'github', url: `https://github.com/${owner}/${repo}` } },
    content: { source: helix6 ? { type: 'sourcebus' } : { type: 'markup', url: `https://content.da.live/${org}/${site}` } },
  };
}

/** Creates the site; refuses if it exists. `fetchFn` carries the person's sign-in. */
export async function createSite({ org, site, helix6 = true, codeRepo }, fetchFn) {
  if (!NAME.test(org ?? '') || !NAME.test(site ?? '')) throw new Error('The site is <org>/<site>: lowercase letters, digits and dashes');
  const url = `${ADMIN}/${org}/sites/${site}.json`;
  const found = await fetchFn(url);
  if (found.ok) throw new Error(`${org}/${site} already exists. Onboard into it, or pick a new name: an existing site is never changed.`);
  if (found.status !== 404) throw new Error(`Checking ${org}/${site} returned HTTP ${found.status}`);
  const res = await fetchFn(url, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(siteConfig({ org, site, helix6, codeRepo })) });
  if (res.status === 403) throw new Error(`Creating a site in ${org} needs an org admin`);
  if (!res.ok) throw new Error(`Creating ${org}/${site} returned HTTP ${res.status} ${res.headers.get('x-error') ?? ''}`);
  return { org, site, helix: helix6 ? 6 : 5 };
}
