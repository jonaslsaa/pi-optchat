import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import { getCurrentSystemMessage, type SystemMessage } from '@earendil-works/pi-ai';
import { cap, flat, isView, type Memory } from './core/memory.ts';
import { completedExchange, logMessage as log, splitChildTask, textContent as text, withView } from './core/messages.ts';
import { parseSkillBlocks } from './skill-tokens.ts';
import { AT_WORK } from './core/prompts.ts';
import { runPageStart } from './core/tools.ts';
import { record } from './core/cache.ts';
import { DEFAULT_SETTINGS } from './settings.ts';
import { REPORT_RECEIPT } from './pending-reports.ts';
import { isActiveRun, type RunInfo } from './run-record.ts';
import { imageRef } from './images.ts';

export const RUN_BOUNDARY = 'optchat.run';
/** Sent on the wire and in Pi sessions for main-agent guidance delivered to connected windows. */
export const MAIN_GUIDANCE = '[Main agent guidance]\n';
/** Subagent traffic to the main agent: a custom message on screen, a plain user message to the model, `work` in memory. */
export const REPORT_TYPE = 'optchat-report';
/** The closing message that asks a remote window for its handoff (`windowHandoff`). */
export const HANDOFF_TYPE = 'optchat-handoff-request';
/** Records a persistent RPC window's durable run ID and opening task in its Pi session, so reopens keep the same conversation identity. */
export const WINDOW_TYPE = 'optchat-window';
/** Marks where a remote window's conversation completed in its Pi session (see `RunInfo.window.after`). */
export const COMPLETED_TYPE = 'optchat-window-completed';

/** A message's text, its images named by `imageRef` unless `images` is false. */
export const textContent = (content: unknown, images = true) => text(content, images ? imageRef : undefined);
/** What the user typed, as Pi's input event (and so the inbox) saw it: no image references, and without the
 * `[Image …]` notes Pi appends after the text when it resizes, converts or omits an attached image. */
export function typedText(content: unknown) {
  const text = textContent(content, false);
  return { text, bare: text.replace(/\n\n\[Image[ :][^\n]*\](?:\n\[Image[ :][^\n]*\])*$/, '') };
}
/** Pi's convertToLlm sends every custom message to the model as a user message. One that is shown, or that starts the run
 * (`input`, shown or hidden), is part of the chat, so it becomes a user message here too; another extension's starts with
 * "[customType] ", as the recipe marks background work, so the compactor never takes it for the user's words. Any other hidden
 * one (display false), such as context an extension injects each turn, stays custom: the model still sees it, and memory and
 * the replay leave it out. Reports reach the model and the previous-exchange replay as user messages; memory logs them as `work`. */
export function asUser(message: AgentMessage, input = false): AgentMessage {
  if (message.role !== 'custom' || !message.display && !input) return message;
  const { content, customType, timestamp } = message;
  if (customType === REPORT_TYPE) return { role: 'user', content, timestamp };
  const tag = `[${customType}] `;
  if (typeof content === 'string') return { role: 'user', content: tag + content, timestamp };
  const [first, ...rest] = content;
  if (first?.type === 'text') return { role: 'user', content: [{ ...first, text: tag + first.text }, ...rest], timestamp };
  return { role: 'user', content: [{ type: 'text', text: tag.trimEnd() }, ...content], timestamp };
}
/** Logs a message to memory; a user message with a report's receipt as `work`. */
export const logMessage = (memory: Memory, message: AgentMessage, receipt?: string) =>
  log(memory, message, { kind: receipt?.startsWith(REPORT_RECEIPT) ? 'work' : 'user', receipt, imageRef });

/** Default limit in bytes of text (16 KB, ~4,000 tokens). Most exchanges are 1-7 KB; a larger one, usually a big paste, is
 * left out entirely and the model falls back to its summaries in the memory view, zooming for the full text if it needs it. */
export const PREVIOUS_EXCHANGE = DEFAULT_SETTINGS.previousExchangeKB * 1000;

/** The latest successful run on this branch, skipping failed and unfinished runs; none if it is over `limit` bytes. */
export function previousExchange(branch: readonly SessionEntry[], limit = PREVIOUS_EXCHANGE) {
  const exchange = latestExchange(branch);
  const bytes = exchange.reduce((sum, message) => sum + Buffer.byteLength(textContent(message.content)), 0);
  return bytes <= limit ? exchange : [];
}

function latestExchange(branch: readonly SessionEntry[]) {
  let end = -1;
  let legacyEnd = branch.length;
  // A run's first message is its input, a hidden custom one too: Pi puts it before any context it or other extensions inject.
  const messages = (entries: readonly SessionEntry[], run = false) => entries.flatMap(entry => {
    const message: AgentMessage | undefined = entry.type === 'message' ? entry.message : entry.type === 'custom_message'
      ? { role: 'custom', customType: entry.customType, content: entry.content, display: entry.display, timestamp: Date.parse(entry.timestamp) } : undefined;
    if (!message) return [];
    const input = run; if (message.role !== 'system') run = false;
    return [asUser(message, input)];
  });
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    if (entry.type !== 'custom' || entry.customType !== RUN_BOUNDARY || !record(entry.data)) continue;
    legacyEnd = i;
    if (entry.data.state === 'end') end = i;
    else if (entry.data.state === 'start') {
      if (end >= 0) {
        const exchange = completedExchange(messages(branch.slice(i + 1, end), true), imageRef);
        if (exchange.length) return exchange;
      }
      end = -1;
    }
  }
  // Older sessions have no run markers. Recover a successful exchange best-effort;
  // text-only steering boundaries cannot be reconstructed for those old runs.
  const legacy = messages(branch.slice(0, legacyEnd));
  let boundary = 0;
  let latest: ReturnType<typeof completedExchange> = [];
  for (let i = 0; i < legacy.length; i++) {
    const message = legacy[i];
    if (message.role !== 'assistant' || message.stopReason === 'toolUse') continue;
    const exchange = completedExchange(legacy.slice(boundary, i + 1), imageRef);
    if (exchange.length) latest = exchange;
    boundary = i + 1;
  }
  return latest;
}

/** Ends every subagent report, so the parent knows it can check the report against what the child did. */
export const fullChat = (id: string) => `Full chat: zoom("${id}")`;
export const withoutFullChat = (text: string) => text.replace(/\n\nFull chat: zoom\("[\w-]+"\)$/gm, '');
/** Tool calls and results keep their head and tail in the overview. */
export const RUN_ITEM_PAGE = 1_000;
const READ_MORE = '[Read more: zoom(';
interface TranscriptLine { kind: 'user' | 'talk' | 'tool' | 'echo'; text: string; item?: number }
/** Tool items are numbered in retained transcript order, independently of provider call IDs. */
function* transcriptLines(messages: readonly AgentMessage[], selected?: number): Generator<TranscriptLine> {
  const task = messages.find(message => message.role === 'user');
  let item = 0;
  for (const message of messages) {
    if (message.role === 'user' && selected === undefined) {
      const text = textContent(message.content, false);
      const input = message === task && isView(text) ? splitChildTask(text) : undefined;
      yield { kind: 'user', text: input?.withHeader ?? text };
    } else if (message.role === 'toolResult') {
      item++;
      if (selected === undefined || selected === item) yield { kind: 'echo', text: `${message.toolName}: ${textContent(message.content, false)}`, item };
    } else if (message.role === 'assistant') {
      for (const block of message.content) {
        if (block.type === 'text' && selected === undefined && block.text.trim()) yield { kind: 'talk', text: block.text };
        else if (block.type === 'toolCall') {
          item++;
          if (selected === undefined || selected === item) yield { kind: 'tool', text: `${block.name} ${JSON.stringify(block.arguments)}`, item };
        }
      }
      if (selected === undefined && (message.stopReason === 'error' || message.stopReason === 'aborted'))
        yield { kind: 'echo', text: `Agent ${message.stopReason}: ${message.errorMessage ?? 'No further details'}` };
    }
  }
}
/** The usual clipped overview, with an explicit read call where a tool item's middle was omitted. */
export function runTranscript(messages: readonly AgentMessage[], run?: RunInfo | string, itemHints = true) {
  if (!messages.length && run && typeof run !== 'string' && !isActiveRun(run)) {
    return `No conversation was recorded. Run status: ${run.state}.${run.report ? `\nReport: ${run.report}` : ''}`;
  }
  const id = typeof run === 'string' ? run : run?.id;
  const lines: string[] = [];
  for (const { kind, text, item } of transcriptLines(messages)) {
    const more = itemHints && item && text.length > RUN_ITEM_PAGE ? id === undefined ? `\n[full text: item ${item}]`
      : `\n${READ_MORE}${JSON.stringify({ id, item, offset: 0, limit: RUN_ITEM_PAGE })})]` : '';
    lines.push(`${kind}|${item ? cap(text, RUN_ITEM_PAGE) : text}${more}`);
  }
  return lines.join('\n');
}
/** Leave a complete expansion call for the next page when it would straddle the boundary. */
export function overviewLimit(text: string, requested: number, limit: number) {
  const offset = runPageStart(text, requested), end = offset + limit;
  if (end >= text.length) return limit;
  const start = text.lastIndexOf('\n', end - 1) + 1;
  if (start <= offset || !text.startsWith(READ_MORE, start)) return limit;
  const newline = text.indexOf('\n', start), after = newline < 0 ? text.length : newline;
  return after > end && after - start <= limit ? start - offset : limit;
}

/** One original tool call or result; the caller pages it before returning it to the model. */
export function runTranscriptItem(messages: readonly AgentMessage[], item: number) {
  for (const line of transcriptLines(messages, item)) return `${line.kind}|${line.text}`;
  throw new Error(`No tool item ${item} in this run. Read its transcript for available items.`);
}

type RunLabel = { id: string; task: string; title?: string };
/** A short, quoted label for the main status line and sibling lists. */
export function runLabel({ id, task, title }: RunLabel) {
  const words = flat(title ?? task).replaceAll('"', "'").split(/\s+/).filter(Boolean), start = words.slice(0, 6).join(' ');
  // Six words, but never more than 60 characters: a task can be one long word.
  const preview = [...start].slice(0, 60).join('');
  return `${id} "${preview}${words.length > 6 || preview.length < start.length ? '…' : ''}"`;
}
export const AGENT_OPENED_WINDOW = /^\[Opened by (?:Main chat|connected window [0-9a-f]{8}) agent, not the user\]\n\n/;
function windowLabel({ id, task, title }: RunLabel) {
  return runLabel({ id, task: title ?? (parseSkillBlocks(task)?.body ?? task).replace(AGENT_OPENED_WINDOW, '') });
}
/** Open windows may be idle. Keep them distinct from the agents whose reports are due. */
export function atWork(runs: readonly RunLabel[], windows: readonly RunLabel[] = []) {
  const parts = [];
  if (runs.length) parts.push(`Agents at work now: ${runs.map(runLabel).join(', ')}.`);
  if (windows.length) parts.push(`Open connected windows: ${windows.map(windowLabel).join(', ')}.`);
  return parts.length ? AT_WORK + parts.join(' ') : undefined;
}

/** Keep one completed exchange plus the current run; all other history comes from the view.
 * `status` goes last, after everything cached, so it never moves the cached prefix (see cachePayload). It comes with new input only
 * (the user, a report, a restart note): a call that follows a tool result is the same turn, which already had it. */
export function buildContext(canonical: AgentMessage[], run: AgentMessage[], view: string, prompt: string,
  previous: readonly AgentMessage[] = [], status?: string): AgentMessage[] {
  // Keep request-time prompt/tool edits and named sections, so later extensions can still update or remove a section.
  // Keep profile `instructions` after `project_context` and `skills` if Pi's patch replay re-inserted them later.
  const current = getCurrentSystemMessage(canonical);
  const head: SystemMessage = current ? orderedInstructions(current) : { role: 'system', content: prompt, timestamp: 0 };
  if (!run.some(m => m.role === 'user')) throw new Error('OptChat has no current user message; refusing to send historical context.');
  const messages = withView([...previous, ...run].filter(m => m.role !== 'system'), view);
  return [head, ...messages, ...status && messages.at(-1)?.role !== 'toolResult' ? [{ role: 'user' as const, content: [{ type: 'text' as const, text: status }], timestamp: 0 }] : []];
}

/** Pi replays removed-then-restored sections at the end, which can put `project_context` or `skills` after profile `instructions`. */
function orderedInstructions(head: SystemMessage): SystemMessage {
  const sections = head.sections;
  if (!sections || !Object.hasOwn(sections, 'instructions')) return head;
  const keys = Object.keys(sections), at = keys.indexOf('instructions');
  const after = Math.max(keys.indexOf('project_context'), keys.indexOf('skills'));
  if (after <= at) return head;
  const reordered = keys.filter(name => name !== 'instructions');
  reordered.splice(reordered.lastIndexOf(keys[after]) + 1, 0, 'instructions');
  return { ...head, sections: Object.fromEntries(reordered.map(name => [name, sections[name]])) };
}

/** The share of the model's window the current turn's verbatim messages may fill before they move into memory (#146): the
 * profile's Turn refresh threshold, unless `OPTCHAT_REFRESH_AT` gives one (0 turns it off). */
export function refreshFraction(setting: number, env = process.env.OPTCHAT_REFRESH_AT) {
  const override = env?.trim() ? Number(env) : NaN;
  return Number.isFinite(override) ? override : setting;
}
