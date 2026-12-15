import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWrite } from '../store.ts';
import type { Event } from './protocol.ts';

type Message = Pick<Event, 'text' | 'parent' | 'count' | 'quiet'>;
type Journal = { ackedSeq: number; events: Event[]; held: Record<string, Message> };

/** Only the oldest unacknowledged event is on the wire. Home uses its stable ID as a PendingReports receipt. */
export class Outbox {
  private readonly file: string;
  private journal: Journal;
  constructor(dir: string, private readonly publish: (event: Event) => void) {
    this.file = join(dir, 'outbox.json');
    this.journal = existsSync(this.file) ? JSON.parse(readFileSync(this.file, 'utf8')) : { ackedSeq: 0, events: [], held: {} };
    // As for local PendingReports, release partial groups if the worker restarted.
    for (const [key, message] of Object.entries(this.journal.held)) this.record(message, key);
  }
  private save(next: Journal) {
    atomicWrite(this.file, JSON.stringify(next));
    this.journal = next;
  }
  replay() { if (this.journal.events.length) this.publish(this.journal.events[0]); }
  hold(key: string, message?: Message) {
    const held = { ...this.journal.held };
    if (message) held[key] = message;
    else if (held[key]) delete held[key];
    else return;
    this.save({ ...this.journal, held });
  }
  record(message: Message, batch?: string) {
    const { ackedSeq, events } = this.journal, held = { ...this.journal.held };
    if (batch) delete held[batch];
    this.save({ ackedSeq, held, events: [...events, { ...message, seq: ackedSeq + events.length + 1, id: randomUUID() }] });
    if (!events.length) this.replay();
  }
  ack(seq: number) {
    if (this.journal.events[0]?.seq !== seq) return;
    this.save({ ...this.journal, ackedSeq: seq, events: this.journal.events.slice(1) });
    this.replay();
  }
}
