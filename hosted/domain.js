/*
 * Each site's own address on the front door, made on Apply: onboard-<customer>.<FRONTDOOR_DOMAIN>
 * gets a proxied DNS name and a route to the front door Worker. The Cloudflare token (secret
 * CF_API_TOKEN) is limited to that one zone (DNS edit, Workers Routes edit), and only onboard-*
 * names are ever touched: the zone's other names (production) are not.
 */
const CF = 'https://api.cloudflare.com/client/v4';
const FRONTDOOR = 'sc-onboard-frontdoor';

export const isOnboardHost = (host, domain) => {
  const label = host.endsWith(`.${domain}`) ? host.slice(0, -domain.length - 1) : '';
  return /^onboard-[a-z0-9](?:[a-z0-9-]{0,50}[a-z0-9])?$/.test(label);
};

/** Makes the host's DNS name and route if missing. Returns { changes } or { skipped } (no token yet). */
export async function ensureFrontdoorHost(host, env, fetchFn = fetch) {
  if (!isOnboardHost(host, env.FRONTDOOR_DOMAIN)) throw new Error(`${host} isn't an onboard-* address on ${env.FRONTDOOR_DOMAIN}`);
  if (!env.CF_API_TOKEN || !env.CF_ZONE_ID) return { skipped: 'The runner has no Cloudflare token for its domain yet' };
  const cf = async (path, init = {}) => {
    const res = await fetchFn(`${CF}/zones/${env.CF_ZONE_ID}${path}`, {
      ...init, headers: { Authorization: `Bearer ${env.CF_API_TOKEN.trim()}`, 'Content-Type': 'application/json' },
    });
    const body = await res.json().catch(() => ({}));
    return { ok: res.ok && body.success !== false, body, status: res.status };
  };
  const failed = (what, r) => new Error(`${what} returned HTTP ${r.status}: ${r.body.errors?.map((e) => e.message).join('; ') || 'no detail'}`);
  const changes = [];

  const dns = await cf(`/dns_records?name=${encodeURIComponent(host)}`);
  if (!dns.ok) throw failed('Reading DNS', dns);
  if (!dns.body.result?.length) {
    const made = await cf('/dns_records', { method: 'POST', body: JSON.stringify({ type: 'AAAA', name: host, content: '100::', proxied: true, comment: 'SC Onboard front door' }) });
    // a Worker custom domain holds the name already (it isn't listed as a record): that is fine
    if (!made.ok && !made.body.errors?.some((e) => /already exists/i.test(e.message))) throw failed('Adding the DNS name', made);
    if (made.ok) changes.push(`DNS: ${host}`);
  }
  const pattern = `${host}/*`;
  const routes = await cf('/workers/routes');
  if (!routes.ok) throw failed('Reading routes', routes);
  if (!routes.body.result?.some((r) => r.pattern === pattern)) {
    const made = await cf('/workers/routes', { method: 'POST', body: JSON.stringify({ pattern, script: FRONTDOOR }) });
    if (!made.ok) throw failed('Adding the route', made);
    changes.push(`route: ${pattern} → ${FRONTDOOR}`);
  }
  return { changes };
}
