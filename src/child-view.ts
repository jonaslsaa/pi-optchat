import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { ExtensionAPI, SessionManager } from '@earendil-works/pi-coding-agent';
import { isView } from './core/memory.ts';
import { withView } from './core/messages.ts';

const SNAPSHOT = 'optchat-child-view';
const HOUR = 60 * 60 * 1000;
const CLOSE = '\n</chat>';

/** Keep the launch view while the prefix may still be cached. After a long gap, replace it in requests only:
 * the transcript keeps the original task, and a non-message entry carries the new prefix across warm reopens. */
export function childView(pi: ExtensionAPI, session: SessionManager, render: () => string, now = Date.now) {
  let view: string | undefined;
  let taskAt: number | undefined, replyAt: number | undefined, fallback: number | undefined;
  const remember = (message: AgentMessage) => {
    if (message.role === 'user') taskAt ??= message.timestamp;
    if (message.role !== 'assistant') return;
    if (message.stopReason !== 'aborted' && message.stopReason !== 'error') replyAt = message.timestamp;
    else fallback = message.timestamp;
  };
  // Read the full branch, even after compaction. A recovered run's `ended` dates the restart, not its last request.
  for (const entry of session.getBranch()) {
    if (entry.type === 'custom' && entry.customType === SNAPSHOT && typeof entry.data === 'string') view = entry.data;
    if (entry.type === 'message') { remember(entry.message); fallback = entry.message.timestamp; }
  }
  pi.on('message_end', ({ message }) => remember(message));
  pi.on('context_with_system', ({ messages }) => {
    // A new prompt (guidance, child report, etc.) must not reset the clock before this check.
    const last = replyAt ?? fallback ?? taskAt;
    if (last !== undefined && now() - last > HOUR) {
      const fresh = render();
      if (fresh !== view) {
        session.appendCustomEntry(SNAPSHOT, fresh);
        view = fresh;
      }
    }
    if (view !== undefined) return { messages: projectView(messages, view, taskAt) };
  });
}

/** Keep everything after the launch view byte-for-byte, including sibling notes and expanded skills. */
export function projectView(messages: AgentMessage[], view: string, taskAt: number | undefined) {
  const first = messages.find(m => m.role === 'user');
  if (first && first.timestamp === taskAt) {
    const [block, ...rest] = typeof first.content === 'string' ? [{ type: 'text' as const, text: first.content }] : first.content;
    if (block?.type === 'text' && isView(block.text)) {
      const close = block.text.indexOf(CLOSE);
      if (close >= 0) {
        const text = view + block.text.slice(close + CLOSE.length);
        const content = typeof first.content === 'string' ? text : [{ ...block, text }, ...rest];
        return messages.map(m => m === first ? { ...first, content } : m);
      }
    }
  }
  // Pi compacted the task away. Don't replay it. Mid-tool-call there may not be a retained user message yet.
  if (first) return withView(messages, view);
  const at = messages.findIndex(m => m.role === 'compactionSummary');
  if (at < 0) return messages;
  return [...messages.slice(0, at), { role: 'user' as const, content: view, timestamp: messages[at].timestamp }, ...messages.slice(at)];
}
