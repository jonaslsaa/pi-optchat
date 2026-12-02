import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { Entry, Memory } from './core/memory.ts';
import type { Peers } from './core/tools.ts';
import { memoryTools as tools } from './core/tools.ts';
import { runTranscript } from './transcript.ts';
import { readMemory } from './memory.ts';
import { storeFor } from './store.ts';
import { dataHome, describeOwner, listProfiles, memoryDirectory, profileOwner, profilePath } from './profiles.ts';
export type { Entry } from './core/memory.ts';

/** zoom and date, where `runs` gives a subagent's messages by run id, live or finished; undefined for no such run. */
export const memoryTools = (memory: () => Memory, runs?: (id: string) => readonly AgentMessage[] | undefined, peers?: Peers) =>
  tools(memory, runs && (id => { const messages = runs(id); return messages && runTranscript(messages); }), peers);

/** Peers as the other profiles' memories under `home`, opened read-only (never locked, never summarized into) and cached
 * briefly, since an open re-reads the whole log. `self` names this session's profile, excluded from the list. */
export const peerMemories = (self: () => string | undefined, ttl = 60_000): Peers => {
  const cache = new Map<string, { memory: Memory; at: number }>();
  const names = () => listProfiles().filter(name => name !== self());
  const open = async (name: string) => {
    if (!names().includes(name)) return undefined;
    const hit = cache.get(name);
    if (hit && Date.now() - hit.at < ttl) return hit.memory;
    let memory: Memory;
    try { memory = await readMemory(memoryDirectory(profilePath(name))); } catch { return undefined; }
    cache.set(name, { memory, at: Date.now() });
    return memory;
  };
  return {
    names,
    open,
    // Appends one message to a peer profile's memory: a fresh store per write (a store refuses to append over what it last saw),
    // the note entered as imported history so summarizers treat it as a record, never as a new request. Refuses while the
    // profile's own Pi is running, since its owner would then find its log grown under it and refuse its next save.
    async note(name: string, text: string) {
      if (name === self()) throw new Error(`"${name}" is this session's own profile; use your normal memory, not note.`);
      // A profile that doesn't exist yet becomes one: a dedicated knowledge base is created by its first note.
      const owner = await profileOwner(profilePath(name));
      if (owner) throw new Error(`Profile "${name}" is live (held by ${describeOwner(owner)}); refusing to write into its memory while its owner runs.`);
      const store = storeFor(memoryDirectory(profilePath(name)));
      const entries = (await store.load()).entries as Entry[];
      const entry: Entry = { i: entries.reduce((max, e) => Math.max(max, e?.i ?? -1), -1) + 1, kind: 'note', text,
        date: new Date().toISOString(),
        origin: { source: `bot:${self() ?? 'unknown'}`, conversation: 'knowledge-base', message: 'note', title: 'Shared knowledge base' } };
      store.append(entry);
      cache.delete(name);
      return `Noted into "${name}" as message ${entry.i}: the tree shows it once the profile's memory next opens.`;
    },
  };
};
export const botsTool = (memory: () => Memory, peers: Peers) => tools(memory, undefined, peers).find(t => t.name === 'bots')!;

