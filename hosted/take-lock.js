/*
 * One Take at a time per run (hosted/drift.js takeChange): a Durable Object per run name. Its
 * storage calls hold back other requests until they finish, so a read then a write here can't
 * interleave with another caller's.
 */
import { DurableObject } from 'cloudflare:workers';

export class TakeLock extends DurableObject {
  /** True when this caller now holds the lock for ms (free, or the last holder's time ran out). */
  async acquire(ms) {
    const until = (await this.ctx.storage.get('until')) ?? 0;
    if (Date.now() < until) return false;
    await this.ctx.storage.put('until', Date.now() + ms);
    return true;
  }

  async release() {
    await this.ctx.storage.delete('until');
  }
}
