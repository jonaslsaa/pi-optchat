import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { Type, type Static } from 'typebox';
import { PAGE } from './core/memory.ts';
import { memoryTools as tools, result, runPage, type GetMemory, type PageRequest, type RunText } from './core/tools.ts';
import type { RunInfo } from './run-record.ts';
import { RUN_ITEM_PAGE, runTranscript, runTranscriptItem } from './transcript.ts';

/** Format at the machine holding the transcript, so only the requested page crosses the wire. */
export function transcriptPage(messages: readonly AgentMessage[], run: RunInfo | string, { item, offset = 0, limit }: PageRequest) {
  if (item === undefined) return { page: runPage(runTranscript(messages, run), offset, limit) };
  const id = typeof run === 'string' ? run : run.id;
  const size = Math.min(limit ?? RUN_ITEM_PAGE, PAGE);
  return { page: runPage(runTranscriptItem(messages, item), offset, size,
    next => `continue with zoom(${JSON.stringify({ id, item, offset: next, limit: size })})`) };
}

type Transcript = readonly AgentMessage[] | RunText;
/** Local runs can give messages directly. A remote lookup already returns a formatted page. */
export function memoryTools(memory: GetMemory, runs?: (id: string, page: PageRequest, signal?: AbortSignal) => Transcript | Promise<Transcript>) {
  if (!runs) return tools(memory);
  const read = async (id: string, page: PageRequest, signal?: AbortSignal) => {
    const transcript = await runs(id, page, signal);
    return typeof transcript === 'object' && !('page' in transcript) ? transcriptPage(transcript, id, page) : transcript;
  };
  const [zoom, date] = tools(memory, read);
  const parameters = Type.Object({ ...zoom.parameters.properties,
    item: Type.Optional(Type.Integer({ minimum: 1, description: 'Tool call or result number from Read more in a run transcript. Offset is zero-based within the item. Limit defaults to 1,000 characters, up to 25,000.' })) });
  return [{ ...zoom, parameters,
    description: zoom.description + ' Long tool calls and results show their head and tail. Follow Read more to page through just that item.',
    async execute(call: string, args: Static<typeof parameters>, signal?: AbortSignal) {
      if (args.item === undefined) return zoom.execute(call, args, signal);
      const { id, item, n, offset = 0, limit = RUN_ITEM_PAGE } = args;
      if (typeof id !== 'string') throw new Error('item is only available with a subagent run ID or connected window ID.');
      if (n !== undefined) throw new Error('n selects memory tree lines; omit it when reading a run item.');
      if (!Number.isSafeInteger(item) || item < 1) throw new Error('item must be a positive integer from the run transcript.');
      if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('offset must be a nonnegative integer.');
      if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('limit must be a positive integer.');
      const transcript = await read(id, { item, offset, limit: Math.min(limit, PAGE) }, signal);
      if (transcript === undefined) throw new Error(`No run ${id}.`);
      if (typeof transcript === 'string') throw new Error(`No tool items available for run ${id}.`);
      return result(transcript.page);
    },
  }, date] as const;
}
