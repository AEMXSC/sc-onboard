/*
 * The runner's settings, as Experience Modernization Agent's: the project (connections and
 * defaults) and the agent's permissions. Permissions are off until a person turns them on:
 *   write  write to Experience Workspace and AEM with this person's sign-in (apply, publish, new sites)
 *   git    let Claude Code use this person's git credentials (clone, push, open PRs)
 * Switches and defaults are saved in runs/settings.json. Custom tokens (a scoped git token, an
 * IMS token, an AEM token) are kept in this process's memory only: never written, never logged.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { RUNS, readJson } from './pipeline.mjs';

const FILE = join(RUNS, 'settings.json');
const DEFAULTS = {
  permissions: { write: false, git: false },
  defaults: { site: '', helix6: true, codeRepo: 'aemxsc/sc-onboard-sites', aemRepo: '' },
};
const memory = { gitToken: null, imsToken: null, aemToken: null };

export async function loadSettings() {
  const saved = await readJson(FILE, {});
  return { permissions: { ...DEFAULTS.permissions, ...saved.permissions }, defaults: { ...DEFAULTS.defaults, ...saved.defaults } };
}

const SITE = /^$|^[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9-]*$/;
const REPO = /^[\w.-]+\/[\w.-]+$/;

/** Saves switches and defaults; holds tokens in memory ("" clears one). */
export async function saveSettings(input) {
  const current = await loadSettings();
  const next = {
    permissions: { write: Boolean(input.permissions?.write ?? current.permissions.write), git: Boolean(input.permissions?.git ?? current.permissions.git) },
    defaults: { ...current.defaults, ...input.defaults },
  };
  if (!SITE.test(next.defaults.site)) throw new Error('The default site is <org>/<site>');
  if (!REPO.test(next.defaults.codeRepo)) throw new Error('The code repository for new sites is <owner>/<repo>');
  next.defaults.helix6 = Boolean(next.defaults.helix6);
  for (const k of ['gitToken', 'imsToken', 'aemToken']) {
    if (typeof input.tokens?.[k] === 'string') memory[k] = input.tokens[k].trim() || null;
  }
  await writeFile(FILE, JSON.stringify(next, null, 1));
  return next;
}

export const tokens = () => ({ ...memory });

/** What's connected on this computer (never the tokens themselves). */
export function status() {
  const gh = spawnSync('gh', ['auth', 'status', '--active'], { encoding: 'utf8', windowsHide: true });
  const login = /account (\S+)/.exec(`${gh.stdout}${gh.stderr}`)?.[1] ?? null;
  const claude = spawnSync('claude', ['--version'], { encoding: 'utf8', windowsHide: true });
  let ew = null;
  const file = join(homedir(), '.aem', 'da-token.json');
  if (existsSync(file)) {
    try {
      const t = JSON.parse(readFileSync(file, 'utf8'));
      const exp = t.expires_at ?? t.expiresAt ?? (t.created_at && t.expires_in ? Number(t.created_at) + Number(t.expires_in) * 1000 : null);
      ew = { saved: true, expires: exp ? new Date(Number(exp)).toISOString() : null };
    } catch { ew = { saved: false }; }
  }
  return {
    github: { connected: gh.status === 0, login, customToken: Boolean(memory.gitToken) },
    ew: { local: ew, customToken: Boolean(memory.imsToken) },
    claude: { available: claude.status === 0, version: (claude.stdout ?? '').trim() || null },
    aem: { token: Boolean(memory.aemToken || process.env.AEM_TOKEN) },
  };
}

/** Refuses an action the person hasn't allowed, with what to do about it. */
export async function requirePermission(permission) {
  const s = await loadSettings();
  if (!s.permissions[permission]) {
    throw new Error(permission === 'write'
      ? 'Writing to Experience Workspace and AEM is off. Turn it on in Settings → Agent permissions.'
      : 'Using your git credentials is off. Turn it on in Settings → Agent permissions.');
  }
}
