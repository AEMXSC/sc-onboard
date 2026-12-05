/*
 * The runner's GitHub access, as the SC Onboard GitHub App (contents + pull requests, only on the
 * repos it is installed on). The App's key (secret GITHUB_APP_PRIVATE_KEY) signs a 9-minute JWT;
 * the JWT buys a 1-hour token for one repo. Neither is stored or logged.
 */
const API = 'https://api.github.com';
const b64url = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const text64 = (s) => b64url(new TextEncoder().encode(s));

// DER: a length, and a tagged value
const len = (n) => (n < 128 ? [n] : n < 256 ? [0x81, n] : [0x82, n >> 8, n & 255]);
const der = (tag, bytes) => [tag, ...len(bytes.length), ...bytes];

/** GitHub's key is PKCS#1 ("BEGIN RSA PRIVATE KEY"); WebCrypto reads PKCS#8, so wrap it. */
export function pkcs8(pem) {
  const body = Uint8Array.from(atob(pem.replace(/-----[^-]+-----|\s/g, '')), (c) => c.charCodeAt(0));
  if (!/BEGIN RSA PRIVATE KEY/.test(pem)) return body; // already PKCS#8
  const rsa = [0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00];
  return Uint8Array.from(der(0x30, [0x02, 0x01, 0x00, ...rsa, ...der(0x04, [...body])]));
}

/** A JWT that proves the runner is the App (RS256, valid 9 minutes, backdated 1 for clock skew). */
export async function appJwt(appId, pem, now = Math.floor(Date.now() / 1000)) {
  const key = await crypto.subtle.importKey('pkcs8', pkcs8(pem), { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const unsigned = `${text64(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${text64(JSON.stringify({ iat: now - 60, exp: now + 540, iss: String(appId) }))}`;
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(unsigned));
  return `${unsigned}.${b64url(sig)}`;
}

const gh = (fetchFn, token) => async (path, init = {}) => {
  const res = await fetchFn(`${API}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'User-Agent': 'sc-onboard', 'X-GitHub-Api-Version': '2022-11-28', ...init.headers },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`GitHub ${path.split('?')[0]} returned HTTP ${res.status}: ${body.message ?? 'no detail'}`);
  return body;
};

const ready = (env) => Boolean(env.GITHUB_APP_ID && env.GITHUB_APP_PRIVATE_KEY);

/** A token for one repo ("owner/name"), limited to it. Throws if the App isn't installed there. */
export async function repoToken(env, repo, fetchFn = fetch) {
  if (!ready(env)) throw new Error('The runner has no GitHub App yet');
  const [owner, name] = repo.split('/');
  const asApp = gh(fetchFn, await appJwt(env.GITHUB_APP_ID, env.GITHUB_APP_PRIVATE_KEY));
  const inst = await asApp(`/repos/${owner}/${name}/installation`).catch(() => null);
  if (!inst) throw new Error(`The SC Onboard GitHub App isn't installed on ${repo}`);
  const t = await asApp(`/app/installations/${inst.id}/access_tokens`, { method: 'POST', body: JSON.stringify({ repositories: [name] }) });
  return t.token;
}

/** For Settings: the App and the repos it can open pull requests on. No tokens in the answer. */
export async function githubStatus(env, fetchFn = fetch) {
  if (!ready(env)) return { connected: false };
  const asApp = gh(fetchFn, await appJwt(env.GITHUB_APP_ID, env.GITHUB_APP_PRIVATE_KEY));
  const app = await asApp('/app');
  const installs = await asApp('/app/installations');
  const repos = [];
  for (const i of installs) {
    const t = await asApp(`/app/installations/${i.id}/access_tokens`, { method: 'POST', body: '{}' });
    const list = await gh(fetchFn, t.token)('/installation/repositories?per_page=100');
    repos.push(...list.repositories.map((r) => r.full_name));
  }
  return { connected: true, app: app.slug, install: `https://github.com/apps/${app.slug}/installations/new`, repos };
}
