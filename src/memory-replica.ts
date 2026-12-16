import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { record } from './core/cache.ts';
import { readMemory, type Memory } from './memory.ts';
import { generationPath } from './profiles.ts';
import { memoryGeneration } from './replica-sync.ts';
import type { Context } from './remote/protocol.ts';
import { fingerprint } from './store.ts';

/** Children need a launch view, occasional refreshes, memory tools and somewhere to log events. Only Main owns writable memory. */
export interface ChildMemory {
  launch(signal?: AbortSignal): Promise<string>;
  view(previous?: string): string | Promise<string>;
  read(signal?: AbortSignal): Memory | Promise<Memory>;
  log(kind: 'user' | 'work', text: string, receipt?: string): void;
}
export function childMemory(source: Memory | ChildMemory): ChildMemory {
  if ('read' in source) return source;
  return {
    async launch(signal) { await source.settle(signal); return source.render(); },
    view: () => source.render(), read: () => source,
    log(kind, text, receipt) {
      if (!receipt || !source.root.some(entry => entry.receipt === receipt)) source.append(kind, text, undefined, receipt);
    },
  };
}

/** The final row of a frozen view tells us how many messages it already covers. */
function count(view: string) {
  const last = /^(\d+)\+(\d+)\|/.exec(view.split('\n').at(-2) ?? '');
  return last ? Number(last[1]) + Number(last[2]) : 0;
}

/** A worker starts on a frozen view, without waiting for the files. Only tools wait for the initial copy. */
export class MemoryReplica implements ChildMemory {
  private cached?: { generation: string; key: string; memory: Memory };
  constructor(private readonly dir: string, public seed: Pick<Context, 'view' | 'generation'>, readonly log: ChildMemory['log'], private readonly timeout = 30_000) {}

  private async snapshot() {
    let state: unknown, generation: string | undefined;
    try {
      const marker = join(this.dir, 'sync.json');
      const sync: unknown = existsSync(marker) ? JSON.parse(readFileSync(marker, 'utf8')) : undefined;
      if (record(sync)) state = sync.state;
      generation = memoryGeneration(this.dir);
      if (state === 'complete' && (!this.seed.generation || this.seed.generation === generation)) {
        const dir = generationPath(this.dir, generation), key = `${dir}:${fingerprint(dir)}`;
        if (key !== this.cached?.key) this.cached = { generation, key, memory: await readMemory(dir) };
      }
    } catch { /* Files changed during the read. Keep the last consistent snapshot and retry on the next read. */ }
    // Rebuilds renumber messages. Even a larger, previously cached log cannot answer for another generation.
    const matches = !this.seed.generation || generation === this.seed.generation && this.cached?.generation === generation;
    return { memory: matches ? this.cached?.memory : undefined, state };
  }
  launch() { return this.view(); }
  async view(previous = this.seed.view) {
    const { memory } = await this.snapshot();
    // Older persisted views have no generation stamp. Don't prefer one over a stamped launch just by row count.
    const frozen = !this.seed.generation && count(previous) >= count(this.seed.view) ? previous : this.seed.view;
    return memory && memory.root.length > count(frozen) ? memory.render() : frozen;
  }
  async read(signal?: AbortSignal) {
    const deadline = Date.now() + this.timeout;
    for (;;) {
      signal?.throwIfAborted();
      const { memory, state } = await this.snapshot();
      if (memory && memory.root.length >= count(this.seed.view)) return memory;
      const left = deadline - Date.now();
      if (state === 'offline' || state === 'failed' || left <= 0) {
        if (memory) return memory; // Offline or late: the previous sync can still answer older lookups.
        throw new Error(`Memory sync ${left <= 0 ? 'did not finish in time' : state === 'offline' ? 'is offline' : 'failed'}. Work from the <chat> view already in context and retry later.`);
      }
      await delay(Math.min(left, 100), undefined, { signal });
    }
  }
}
