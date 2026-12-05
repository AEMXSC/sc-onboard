/*
 * The crawl on this computer: Playwright's Chromium, and files under the run's folder.
 * The crawl itself is core/crawl.js (the hosted runner uses it with Browser Rendering and R2).
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { chromium } from 'playwright';
import { crawl } from '../core/crawl.js';

export { nextRoutes, textWithoutJs } from '../core/crawl.js';

/** A store that writes under a folder. */
export const folderStore = (dir) => ({
  async put(name, data) {
    await mkdir(dirname(join(dir, name)), { recursive: true });
    await writeFile(join(dir, name), data);
  },
});

export function capture(url, outDir, opts = {}) {
  return crawl(url, { ...opts, launch: () => chromium.launch(), store: folderStore(outDir) });
}
