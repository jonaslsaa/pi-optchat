import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { AssistantMessage, UserMessage } from '@earendil-works/pi-ai';
import type { ModelRegistry } from '@earendil-works/pi-coding-agent';
import { reasoningFor } from './compactor.ts';
import { isImage } from './core/images.ts';
import { isView } from './core/memory.ts';
import { splitChildTask, textContent, viewEnd } from './core/messages.ts';
import { noteLimits, noteRefusal } from './limits.ts';
import type { ModelChoice } from './profiles.ts';
import { HANDOFF_REQUEST, windowTitlePrompt } from './prompts.ts';
import { runMessages, type RunHistory } from './runs.ts';
import { MAIN_GUIDANCE, typedText } from './transcript.ts';
import type { WindowTitleOptions } from './window-client.ts';

// A large paste often has a question at one end and the relevant error at the other.
function shorten(text: string, limit: number) {
  if (text.length <= limit) return text;
  const half = Math.floor((limit - 3) / 2);
  return `${text.slice(0, half)}\n…\n${text.slice(-half)}`.toWellFormed();
}

/** Only what was said here. Terminal windows have the shared memory view in their first saved prompt. */
export function titleEvidence(messages: AgentMessage[], mode: WindowTitleOptions['mode'], vision: boolean): UserMessage['content'] | undefined {
  const turns: string[] = [];
  for (const message of messages) {
    if (message.role === 'user') {
      let text = typedText(message.content).bare.trim();
      if (isView(text)) text = splitChildTask(text)?.task ?? text.slice(viewEnd(text) ?? text.length).trim();
      if (text.startsWith(HANDOFF_REQUEST)) break;
      if (text.startsWith(MAIN_GUIDANCE)) continue;
      if (mode === 'initial') {
        const images = vision && Array.isArray(message.content) ? message.content.filter(isImage) : [];
        if (!text && !images.length) return;
        return [{ type: 'text', text: `USER:\n${shorten(text, 8000)}` }, ...images];
      }
      if (text) turns.push(`USER:\n${text}`);
    } else if (message.role === 'assistant') {
      const text = textContent(message.content).trim();
      if (text) turns.push(`ASSISTANT:\n${text}`);
    }
  }
  if (mode === 'initial' || !turns.length) return;
  // Reserve the opener, then take the most recent exchanges that fit, in conversation order.
  const first = shorten(turns[0], 2000), recent: string[] = [];
  let remaining = 8000 - first.length;
  for (let i = turns.length - 1; i > 0 && remaining > 32; i--) {
    const part = shorten(turns[i], Math.min(2000, remaining - 2));
    recent.push(part); remaining -= part.length + 2;
  }
  return [first, ...recent.reverse()].join('\n\n');
}

/** No brackets: a title is also part of the [id · title] prefix on reports. */
export function cleanTitle(raw: string) {
  return raw.trim().split(/[\r\n]/, 1)[0].replace(/[[\]]/g, '').replace(/\s+/g, ' ')
    .replace(/^[\s'"`“”‘’]+|[\s'"`“”‘’.,:;!?…]+$/g, '').slice(0, 128).trimEnd().toWellFormed();
}

/** One in-flight title per conversation, independent of the socket carrying the conversation itself. */
export function createWindowTitler(history: RunHistory, registry: ModelRegistry, choice: () => ModelChoice,
  usage: (message: AssistantMessage) => void, directory: string) {
  const pending = new Set<string>();
  return async (id: string, { mode, previousTitle }: WindowTitleOptions, disconnected: AbortSignal) => {
    const run = history.records.get(id);
    if (!run?.connected) throw new Error('Expected a connected conversation in this profile');
    if (mode === 'initial' && run.title) return run.title;
    if (pending.has(id)) throw new Error('Already generating a title for this conversation');
    const selected = choice(), model = registry.find(selected.provider, selected.model);
    if (!model || !registry.hasConfiguredAuth(model)) throw new Error('Profile compactor model unavailable or not signed in');
    const content = titleEvidence(runMessages(run), mode, model.input.includes('image'));
    if (!content) return;
    const signal = AbortSignal.any([disconnected, AbortSignal.timeout(30_000)]);
    pending.add(id);
    try {
      const reply = await registry.streamSimple(model, {
        systemPrompt: windowTitlePrompt(mode === 'regenerate' ? previousTitle ?? run.title ?? '' : undefined),
        messages: [{ role: 'user', content, timestamp: Date.now() }],
      }, { signal, reasoning: reasoningFor(model, 'off'), maxTokens: Math.min(512, model.maxTokens),
        onResponse: response => noteLimits(directory, response.headers) }).result();
      usage(reply); noteRefusal(directory, reply.errorMessage);
      signal.throwIfAborted();
      if (reply.stopReason !== 'stop') throw new Error(reply.errorMessage ?? `Title generation ended: ${reply.stopReason}`);
      const title = cleanTitle(textContent(reply.content));
      // Registration and handoff may replace the record while the model is answering. Never save a stale copy.
      const current = history.records.get(id);
      if (!title || !current?.connected || current.started !== run.started) return;
      const previous = current.title;
      current.title = title;
      try { history.save(current); }
      catch (error) { current.title = previous; throw error; }
      return title;
    } finally { pending.delete(id); }
  };
}
