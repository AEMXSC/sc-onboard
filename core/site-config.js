/*
 * A site's Experience Workspace config: add the front door as a channel (so SC Studio edits it)
 * and sc-studio.form = live. Add only: other rows and sheets are kept as they are.
 * From AEMXSC/sc-studio scripts/setup-site.mjs (asMultiSheet, addSiteSettings).
 */
const sheet = (rows) => ({ total: rows.length, limit: rows.length, offset: 0, data: rows });

export function asMultiSheet(cfg) {
  if (!cfg || !Object.keys(cfg).length) return { ':names': [], ':version': 3, ':type': 'multi-sheet' };
  if (cfg[':type'] === 'sheet') return { data: sheet(cfg.data ?? []), ':names': ['data'], ':version': 3, ':type': 'multi-sheet' };
  return structuredClone(cfg);
}

const withSheet = (cfg, name, rows) => ({ ...cfg, [name]: sheet(rows), ':names': [...new Set([...(cfg[':names'] ?? []), name])] });

/** The site config with the channels added and sc-studio.form = live, and what changed. */
export function addSiteSettings(cfg, channels) {
  let next = asMultiSheet(cfg);
  const changes = [];
  const name = next.channels ? 'channels' : next.previews ? 'previews' : 'channels';
  const rows = [...(next[name]?.data ?? [])];
  for (const c of channels) {
    if (rows.some((r) => (r.schema ?? '') === c.schema && r.url === c.url && r.device === c.device)) continue;
    rows.push(c);
    changes.push(`site ${name}: add ${c.label} | ${c.url}`);
  }
  if (changes.length) next = withSheet(next, name, rows);
  const data = [...(next.data?.data ?? [])];
  const form = data.find((r) => r.key === 'sc-studio.form');
  if (form?.value !== 'live') {
    changes.push('site data: sc-studio.form = live');
    next = withSheet(next, 'data', [...data.filter((r) => r.key !== 'sc-studio.form'), { key: 'sc-studio.form', value: 'live' }]);
  }
  return { cfg: next, changes };
}

/** Adds the front door to a site's channels. Returns { changes, backup } (backup: the config before). */
export async function addFrontdoorChannel({ org, site, url }, fetchFn) {
  const at = `https://admin.da.live/config/${org}/${site}/`;
  const res = await fetchFn(at);
  if (!res.ok && res.status !== 404) throw new Error(`Reading ${org}/${site}'s config returned HTTP ${res.status}`);
  const before = res.ok ? await res.json() : null;
  const { cfg, changes } = addSiteSettings(before, [{ schema: '', label: 'App (SC Onboard front door)', url: `${url.replace(/\/$/, '')}/?tier={tier}`, device: 'desktop' }]);
  if (!changes.length) return { changes, backup: before };
  const body = new FormData();
  body.append('config', JSON.stringify(cfg));
  const saved = await fetchFn(at, { method: 'POST', body });
  if (!saved.ok) throw new Error(`Saving ${org}/${site}'s config returned HTTP ${saved.status}`);
  return { changes, backup: before };
}
