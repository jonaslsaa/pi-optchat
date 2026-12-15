import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWrite } from '../store.ts';
import type { Socket } from 'node:net';
import type { Children } from '../agents.ts';
import { isRun } from '../run-record.ts';
import { listen, receive, send, type Announcement, type Operation, type Reply, type Request, type ToHome } from './protocol.ts';

type Pending = { machine: string; request: Request; finish: (reply: Reply) => void };

/** Local app announcements outlive individual links. A reconnect reissues unanswered requests with the same opId. */
export class RemoteHome {
  private readonly catalogs = new Map<Socket, string[]>();
  private readonly links = new Map<string, Socket>();
  private readonly pending = new Map<string, Pending>();
  private closing = false;
  private readonly ready = new Set<Socket>();
  // Main already has PendingReports receipts. For windows, remember the one event per machine
  // that might be replayed: no second event is sent until the worker has persisted our ACK.
  private delivered: Map<string, string>;
  constructor(private readonly receipts: string, private readonly children: Children, private readonly available: () => boolean, private readonly retryMs = 3000) {
    this.delivered = new Map(existsSync(receipts) ? JSON.parse(readFileSync(receipts, 'utf8')) : []);
  }
  get machines() { return [...new Set([...this.catalogs.values()].flat().concat([...this.links.keys()]))]; }
  private connect(machine: string) {
    for (const [socket, names] of this.catalogs) if (names.includes(machine)) send(socket, { kind: 'connect', machine });
  }
  accept(socket: Socket, warn: (text: string) => void) {
    let machine: string | undefined;
    socket.on('close', () => {
      this.catalogs.delete(socket); this.ready.delete(socket);
      if (machine && this.links.get(machine) === socket) {
        this.links.delete(machine);
        if ([...this.pending.values()].some(p => p.machine === machine)) this.connect(machine);
      }
    });
    receive<ToHome | Announcement>(socket, async frame => {
      if (frame.kind === 'machines' && !machine) {
        this.catalogs.set(socket, frame.machines);
        for (const p of this.pending.values()) if (!this.links.has(p.machine)) this.connect(p.machine);
        return;
      }
      if (frame.kind === 'link' && !machine && frame.machine) {
        machine = frame.machine;
        this.links.get(machine)?.destroy(); this.links.set(machine, socket);
        send(socket, { kind: 'hello', version: 1 }); return;
      }
      if (!machine || this.links.get(machine) !== socket || !this.available()) throw new Error('Home unavailable or no machine attached.');
      switch (frame.kind) {
        case 'ready': {
          const known = new Set(frame.ids);
          for (const run of this.children.history.records.values()) if (run.machine === machine && !known.has(run.id)) this.children.forget(machine, run.id);
          this.ready.add(socket);
          for (const p of this.pending.values()) if (p.machine === machine) send(socket, p.request);
          break;
        }
        case 'run':
          if (!isRun(frame.run) || frame.run.window || frame.run.connected) throw new Error('Invalid remote projection.');
          this.children.project(machine, frame.run); break;
        case 'deleted': this.children.forget(machine, frame.id); break;
        case 'event':
          if (this.delivered.get(machine) !== frame.event.id) {
            await this.children.remoteReport(frame.event);
            if (frame.event.parent) {
              const next = new Map(this.delivered).set(machine, frame.event.id);
              atomicWrite(this.receipts, JSON.stringify([...next]));
              this.delivered = next;
            }
          }
          send(socket, { kind: 'ack', seq: frame.event.seq }); break;
        case 'reply': {
          const p = this.pending.get(frame.opId);
          if (p?.machine === machine) p.finish(frame);
          break;
        }
        default: throw new Error('Unexpected worker frame.');
      }
    }, warn);
  }
  async call(machine: string, operation: Operation, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (this.closing || !this.available()) throw new Error('Profile is importing or closing.');
    if (operation.action === 'spawn' && !this.machines.includes(machine)) throw new Error(`Unknown machine: ${machine}. Available: ${this.machines.join(', ') || 'none'}.`);
    const opId = randomUUID(), request: Request = { kind: 'request', opId, operation };
    const { promise, resolve, reject } = Promise.withResolvers<string>();
    const cancel = () => reject(signal?.reason);
    signal?.addEventListener('abort', cancel, { once: true });
    this.pending.set(opId, { machine, request, finish: reply => 'error' in reply ? reject(new Error(reply.error)) : resolve(reply.text) });
    const timeout = setTimeout(() => reject(new Error(`${machine} is offline or unreachable. ${operation.action} was not confirmed. Check its agents before retrying.`)),
      operation.action === 'tell' ? this.retryMs : 30_000);
    const retry = setInterval(() => { if (!this.links.has(machine)) this.connect(machine); }, 500);
    try {
      const socket = this.links.get(machine);
      if (socket && this.ready.has(socket)) send(socket, request); else this.connect(machine);
      return await promise;
    } finally {
      clearTimeout(timeout); clearInterval(retry); signal?.removeEventListener('abort', cancel); this.pending.delete(opId);
    }
  }
  get busy() { return [...this.pending.values()].some(p => p.request.operation.action !== 'zoom'); }
  close() {
    this.closing = true;
    for (const { request: { opId }, finish } of this.pending.values()) finish({ kind: 'reply', opId, error: 'Home is closing.' });
  }
}

export async function serveHome(dir: string, children: Children, available: () => boolean, warn: (text: string) => void, retryMs?: number) {
  const home = new RemoteHome(join(dir, 'remote-window-receipts.json'), children, available, retryMs);
  const close = await listen(dir, socket => home.accept(socket, warn));
  children.remote = home;
  return async () => { children.remote = undefined; home.close(); await close(); };
}
