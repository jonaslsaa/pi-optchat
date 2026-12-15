import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ReportOptions } from './agents.ts';
import { record } from './core/cache.ts';
import type { Memory } from './memory.ts';
import { atomicWrite } from './store.ts';
import { reportReceipt } from './transcript.ts';

type SavedReport = { text: string } & Pick<ReportOptions, 'count' | 'quiet'>;
/** `steered` describes this process's Pi queue only: Esc or a dequeue can clear it unseen. */
export type Report = SavedReport & { steered?: boolean };

/** Journals written before batches held plain strings. */
const isPendingReport = (s: unknown): s is string | SavedReport =>
  typeof s === 'string' || record(s) && typeof s.text === 'string' && (s.count === undefined || typeof s.count === 'number') && (s.quiet === undefined || typeof s.quiet === 'boolean');

/** Main's reports between arrival and logging in memory. A partial batch is durable but not ready to send. */
export class PendingReports {
  private readonly file: string;
  private items: (Report & { batch?: string })[];
  constructor(directory: string) {
    this.file = join(directory, 'pending-reports.json');
    const saved: unknown = existsSync(this.file) ? JSON.parse(readFileSync(this.file, 'utf8')) : [];
    if (!Array.isArray(saved) || !saved.every(isPendingReport)) throw new Error('Invalid pending report journal.');
    // A crash ended the wait for unfinished siblings: drop the batch markers and deliver what we have.
    this.items = saved.map(s => typeof s === 'string' ? { text: s } : { text: s.text, count: s.count, quiet: s.quiet });
  }
  private save() {
    atomicWrite(this.file, JSON.stringify(this.items, (key, value: unknown) => key === 'steered' ? undefined : value));
  }
  get length() { return this.items.length; }
  get ready(): Report[] { return this.items.filter(r => !r.batch); }
  isQuiet(text: string) { return this.items.some(r => r.quiet && r.text === text); }
  recover(memory: Memory) {
    const logged = new Set(memory.root.map(e => e.receipt));
    this.items = this.items.filter(r => !logged.has(reportReceipt(r.text)));
    this.save();
  }
  record(text: string, memory: Memory, { once, count, quiet }: ReportOptions = {}): Report | undefined {
    if (once) {
      const receipt = reportReceipt(text);
      if (memory.root.some(e => e.receipt === receipt) || this.items.some(r => r.text === text)) return;
    }
    const report = { text, count, quiet };
    this.items.push(report); this.save();
    return report;
  }
  hold(batch: string, texts: string[]) {
    this.items = this.items.filter(r => r.batch !== batch);
    if (texts.length) this.items.push({ text: texts.join('\n\n'), count: texts.length, batch });
    this.save();
  }
  /** A retry after a lost steer can still arrive twice. Count unlogged copies so distinct reports with identical text get through. */
  receiptFor(text: string, memory: Memory, unlogged: readonly (string | undefined)[]) {
    const receipt = reportReceipt(text), copies = unlogged.filter(r => r === receipt).length;
    if (this.items.filter(r => !r.batch && r.text === text).length <= copies && (copies > 0 || memory.root.some(e => e.receipt === receipt))) return;
    return receipt;
  }
  acknowledge(text: string) {
    const index = this.items.findIndex(r => !r.batch && r.text === text);
    if (index >= 0) { this.items.splice(index, 1); this.save(); }
  }
}
