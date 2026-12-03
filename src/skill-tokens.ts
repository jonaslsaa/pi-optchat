/** Pi's skill name grammar (`validateName` in Pi's `core/skills.ts`): lowercase letters, digits and hyphens. */
const SKILL_TOKEN = /(?<=^|\s)\/skill:([a-z0-9][a-z0-9-]*)(?![\w-])/g;
/** Opening of a CommonMark fenced code block (3+ backticks or tildes, up to 3 leading spaces). */
const FENCE_OPEN = / {0,3}(`{3,}|~{3,})([^\r\n]*)/y;
/** Leading `<cite>` / `<comment>` head produced by `optchat-app`: quoted `/skill:` tokens inside citations must not load skills. */
const CITE_HEAD = /^(?:<cite(?: zoom="[\d+]+")?(?:\/>|>[\s\S]*?<\/cite>)(?:\r?\n<comment>[\s\S]*?<\/comment>)?(?:\r?\n)?)+/;
/** One expanded `<skill>` block, matching Pi's `_expandSkillCommand` / `parseSkillBlock`. */
const SKILL_BLOCK = /<skill name="([^"]+)" location="([^"]+)">\n([\s\S]*?)\n<\/skill>(?:\n\n|$)/y;

export interface ParsedSkillBlocks {
  names: string[];
  body: string;
}

/** Ranges of fenced code blocks (CommonMark ``` / ~~~) and single-line inline backtick spans in `text`. */
function codeRanges(text: string): [number, number][] {
  const ranges: [number, number][] = [];
  let i = 0;
  while (i < text.length) {
    if (i === 0 || text[i - 1] === '\n') {
      FENCE_OPEN.lastIndex = i;
      const open = FENCE_OPEN.exec(text);
      if (open && !(open[1][0] === '`' && open[2].includes('`'))) {
        const fenceChar = open[1][0], fenceLen = open[1].length;
        const start = i;
        const firstNl = text.indexOf('\n', FENCE_OPEN.lastIndex);
        if (firstNl < 0) {
          ranges.push([start, text.length]);
          break;
        }
        let lineStart = firstNl + 1, closed = false;
        while (lineStart < text.length) {
          const nl = text.indexOf('\n', lineStart);
          const lineEnd = nl < 0 ? text.length : nl;
          const line = text.slice(lineStart, lineEnd).replace(/\r$/, '');
          const closeMatch = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
          if (closeMatch && closeMatch[1][0] === fenceChar && closeMatch[1].length >= fenceLen) {
            i = nl < 0 ? text.length : nl + 1;
            ranges.push([start, i]);
            closed = true;
            break;
          }
          if (nl < 0) break;
          lineStart = nl + 1;
        }
        if (!closed) {
          ranges.push([start, text.length]);
          break;
        }
        continue;
      }
    }
    if (text[i] === '`') {
      let end = i;
      while (text[end] === '`') end++;
      const len = end - i;
      let j = end, found = false;
      while (j < text.length && text[j] !== '\n' && text[j] !== '\r') {
        if (text[j] === '`') {
          let closeEnd = j;
          while (text[closeEnd] === '`') closeEnd++;
          if (closeEnd - j === len) {
            ranges.push([i, closeEnd]);
            i = closeEnd;
            found = true;
            break;
          }
          j = closeEnd;
        } else {
          j++;
        }
      }
      if (!found) i = end;
      continue;
    }
    i++;
  }
  return ranges;
}

/** All `/skill:<name>` occurrences in `text` after any leading `<cite>`/`<comment>` head and outside code spans, in order. */
export function findSkillTokens(text: string): string[] {
  const head = CITE_HEAD.exec(text)?.[0];
  const prose = head ? text.slice(head.length) : text;
  const afterSpace = !head || /\s$/.test(head);
  const skipped = codeRanges(prose);
  const names: string[] = [];
  for (const match of prose.matchAll(SKILL_TOKEN)) {
    const start = match.index;
    if (start === 0 && !afterSpace) continue;
    if (skipped.some(([from, to]) => start >= from && start < to)) continue;
    names.push(match[1]);
  }
  return names;
}

/** Unique `/skill:<name>` names referenced in `text` outside leading citations and code spans, in order of first appearance. */
export function scanSkillTokens(text: string): string[] {
  return [...new Set(findSkillTokens(text))];
}

/** Leading `<skill name="..." location="...">...</skill>` blocks emitted by Pi or `expandSkills`, plus the remaining body. */
export function parseSkillBlocks(text: string): ParsedSkillBlocks | null {
  const names: string[] = [];
  let at = 0;
  for (let match: RegExpExecArray | null; SKILL_BLOCK.lastIndex = at, (match = SKILL_BLOCK.exec(text)); at = SKILL_BLOCK.lastIndex) {
    names.push(match[1]);
  }
  if (!names.length) return null;
  return { names, body: text.slice(at) };
}

/** Reconstructs what the user typed from a message with leading `<skill>` blocks (Pi's native single-leading or OptChat's multi/mid-message expansion). */
export function stripSkillBlocks(typed: string): string {
  const parsed = parseSkillBlocks(typed);
  if (!parsed) return typed;
  const inline = new Set(scanSkillTokens(parsed.body));
  const missing = parsed.names.filter(name => !inline.has(name));
  const rest = parsed.body.trim();
  if (!missing.length) return rest;
  return [...missing.map(name => `/skill:${name}`), rest].filter(Boolean).join(' ');
}
