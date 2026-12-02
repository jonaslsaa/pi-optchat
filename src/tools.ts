import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { Memory } from './core/memory.ts';
import type { Peers } from './core/tools.ts';
import { memoryTools as tools } from './core/tools.ts';
import { runTranscript } from './transcript.ts';
import { readMemory } from './memory.ts';
import { dataHome, listProfiles, memoryDirectory, profilePath } from './profiles.ts';

/** zoom and date, where `runs` gives a subagent's messages by run id, live or finished; undefined for no such run. */
export const memoryTools = (memory: () => Memory, runs?: (id: string) => readonly AgentMessage[] | undefined, peers?: Peers) =>
  tools(memory, runs && (id => { const messages = runs(id); return messages && runTranscript(messages); }), peers);

/** Peers as the other profiles' memories under `home`, opened read-only (never locked, never summarized into) and cached
 * briefly, since an open re-reads the whole log. `self` names this session's profile, excluded from the list. */
export const peerMemories = (self: () => string | undefined, ttl = 60_000): Peers => {
  const cache = new Map<string, { memory: Memory; at: number }>();
  const names = () => listProfiles().filter(name => name !== self());
  return {
    names,
    async open(name: string) {
      if (!names().includes(name)) return undefined;
      const hit = cache.get(name);
      if (hit && Date.now() - hit.at < ttl) return hit.memory;
      let memory: Memory;
      try { memory = await readMemory(memoryDirectory(profilePath(name))); } catch { return undefined; }
      cache.set(name, { memory, at: Date.now() });
      return memory;
    },
  };
};
export const botsTool = (memory: () => Memory, peers: Peers) => tools(memory, undefined, peers).find(t => t.name === 'bots')!;
