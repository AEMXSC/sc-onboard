/*
 * PrBox: one Linux container per PR run (Cloudflare's managed Node 24 image, Debian Trixie), used
 * as hands only. Credentials never enter it: the Worker downloads the repo and streams it in, and
 * Claude runs in the Worker and calls these methods to read, write, build and serve.
 */
import { DurableObject } from 'cloudflare:workers';

const IMAGE = 'cloudflare/debian-trixie';
const KEEP_MS = 45 * 60 * 1000; // a run with its build and verify; the box is destroyed after
const decode = (b) => new TextDecoder().decode(b);
const tail = (s, n = 12000) => (s.length > n ? `…${s.slice(-n)}` : s);
const streamOf = (data) => new Response(data).body;

export class PrBox extends DurableObject {
  get box() {
    const c = this.ctx.container;
    if (!c) throw new Error('This Durable Object has no container');
    return c;
  }

  async start() {
    if (!this.box.running) {
      this.box.start({ image: IMAGE, entrypoint: ['sleep', 'infinity'], enableInternet: true, instance: 'standard-2' });
    }
    await this.box.setInactivityTimeout(KEEP_MS);
    return { running: this.box.running };
  }

  /** Runs a command (no shell unless asked), with a time limit. Returns { code, out } (stdout + stderr, the end). */
  async run(argv, { cwd = '/', env = {}, seconds = 600, input } = {}) {
    const timed = ['timeout', '--kill-after=10', String(seconds), ...argv];
    const p = await this.box.exec(timed, { cwd, env: { HOME: '/root', ...env }, stderr: 'combined', ...(input != null ? { stdin: streamOf(input) } : {}) });
    const o = await p.output();
    return { code: o.exitCode, out: tail(decode(o.stdout)), timedOut: o.exitCode === 124 || o.exitCode === 137 };
  }

  /** A shell command line (bash -lc). */
  sh(line, opts) { return this.run(['bash', '-lc', line], opts); }

  async writeFile(path, text) {
    const r = await this.run(['node', '-e', 'const f=require("fs"),p=require("path");f.mkdirSync(p.dirname(process.argv[1]),{recursive:true});f.writeFileSync(process.argv[1],f.readFileSync(0))', path], { input: text, seconds: 30 });
    if (r.code !== 0) throw new Error(`Writing ${path}: ${r.out}`);
  }

  async readFile(path) {
    const p = await this.box.exec(['cat', path], {});
    const o = await p.output();
    if (o.exitCode !== 0) return null;
    return decode(o.stdout);
  }

  /** Unpacks a GitHub tarball the Worker fetched into dir (its top folder stripped). */
  async untar(url, headers, dir) {
    const res = await fetch(url, { headers });
    if (!res.ok) throw new Error(`Downloading the repository returned HTTP ${res.status}`);
    await this.run(['mkdir', '-p', dir], { seconds: 10 });
    const p = await this.box.exec(['tar', '-xz', '--strip-components=1', '-C', dir], { stdin: res.body, stderr: 'combined' });
    const o = await p.output();
    if (o.exitCode !== 0) throw new Error(`Unpacking the repository: ${decode(o.stdout).slice(-500)}`);
  }

  /** A request to a server listening in the box (the app, built and started). */
  async fetchPort(port, url, init = {}) {
    const res = await this.box.getTcpPort(port).fetch(url, init);
    return { status: res.status, headers: [...res.headers], body: await res.arrayBuffer() };
  }

  async destroy() {
    if (this.box.running) await this.box.destroy();
    return { running: false };
  }
}
