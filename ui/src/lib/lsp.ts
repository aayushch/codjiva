// Helpers for the language servers (see state/lsp.svelte.ts): which lines
// of a text changed, the change that tells a server about them, and where
// the diagnostics of an older text are in the text on screen. Nothing here
// touches the page or the core, so all of it is tested in lsp.test.ts.
//
// A text is a list of lines without their line breaks. Positions in a
// list are counted from 0. The line numbers of a diagnostic and of a
// change for a server are counted from 1, as everywhere in ipc/types.ts.

import type { LspChange, LspDiagnostic } from './ipc/types';

// The lines that differ between an older text and the text as it is now.
// The lines of the older text from position `start` up to, and without,
// position `baseEnd` are now the lines from `start` up to, and without,
// `nowEnd`. Every line in front of `start` is the same in both texts, and
// so is every line after the region.
export type Region = { start: number; baseEnd: number; nowEnd: number };

// A region that says that every line may differ. It is used after the
// whole text was replaced.
export const EVERYTHING: Region = {
  start: 0,
  baseEnd: Infinity,
  nowEnd: Infinity,
};

// `region` after one more change of the text: at position `at`, `removed`
// lines were replaced with `added` lines. `region` is null when the two
// texts were the same before this change.
//
// The result is one region that covers the old region and the change.
// Lines between the two that did not change are then inside the region
// too, which costs a longer change for the server and nothing else.
export function grown(
  region: Region | null,
  at: number,
  removed: number,
  added: number,
): Region {
  if (!region) return { start: at, baseEnd: at + removed, nowEnd: at + added };
  const changeEnd = at + removed;
  // Lines after the old region are `baseEnd - nowEnd` lines further up or
  // down in the older text than they are now.
  let baseEnd = region.baseEnd;
  if (changeEnd > region.nowEnd) baseEnd += changeEnd - region.nowEnd;
  return {
    start: Math.min(region.start, at),
    baseEnd,
    nowEnd: Math.max(region.nowEnd, changeEnd) + added - removed,
  };
}

// True when the two regions name the same lines.
export const sameRegion = (a: Region | null, b: Region | null): boolean =>
  a === b ||
  (!!a &&
    !!b &&
    a.start === b.start &&
    a.baseEnd === b.baseEnd &&
    a.nowEnd === b.nowEnd);

// What is known about the text a server has.
//   - `count` is how many lines it has.
//   - `lastLength` is how many characters its last line has.
//   - `tail` is true when the text ends with a line break after its last
//     line. The server then counts one more, empty line after it.
export type Base = { count: number; lastLength: number; tail: boolean };

// The text of the lines `lines` as a server is told it: the lines with
// "\n" between them, and one more "\n" at the end when `tail` is true.
export function textOf(lines: readonly string[], tail: boolean): string {
  const text = lines.join('\n');
  return tail ? text + '\n' : text;
}

// What is known about the text of the lines `lines`, once a server was
// told that text.
export function baseOf(lines: readonly string[], tail: boolean): Base {
  return {
    count: lines.length,
    lastLength: lines[lines.length - 1]?.length ?? 0,
    tail,
  };
}

// The change that turns the text a server has into the text `lines`.
// `region` says which lines differ, and `base` describes the text the
// server has.
//
// A region that ends in front of the last line of the server's text is
// sent as whole lines, each with its line break.
//
// A region that reaches the end of the server's text has no line break
// after its last line, unless the text ends with one (`base.tail`).
//   - When the text ends with a line break, the region is sent as whole
//     lines as well. It ends at the start of the empty line the server
//     counts after the last line.
//   - Otherwise the change ends at the last character of the server's
//     text. It starts at the end of the line in front of the region, so
//     that the line break between that line and the region is part of the
//     change. A region that starts at the first line starts at the first
//     character.
export function changeOf(
  region: Region,
  lines: readonly string[],
  base: Base,
): LspChange {
  const start = Math.min(region.start, lines.length);
  const nowEnd = Math.min(region.nowEnd, lines.length);
  const baseEnd = Math.min(region.baseEnd, base.count);
  const put = lines.slice(start, nowEnd);
  const reachesEnd = baseEnd >= base.count;
  if (!reachesEnd || base.tail)
    return {
      line: start + 1,
      column: 0,
      endLine: baseEnd + 1,
      endColumn: 0,
      text: put.map((line) => line + '\n').join(''),
    };
  if (start === 0)
    return {
      line: 1,
      column: 0,
      endLine: base.count,
      endColumn: base.lastLength,
      text: put.join('\n'),
    };
  return {
    line: start,
    column: lines[start - 1].length,
    endLine: base.count,
    endColumn: base.lastLength,
    text: put.map((line) => '\n' + line).join(''),
  };
}

// The change that replaces the whole text a server has with `lines`.
export function wholeChange(
  lines: readonly string[],
  tail: boolean,
): LspChange {
  return {
    line: null,
    column: 0,
    endLine: 0,
    endColumn: 0,
    text: textOf(lines, tail),
  };
}

// The diagnostics of one list as the view draws them.
//   - `items` are in the order of their first line, and for the same line
//     in the order of their first column.
//   - `longest` is the greatest number of lines one of them goes over,
//     less one. It says how far above a line a diagnostic can start that
//     still covers that line.
export type Sorted = { items: LspDiagnostic[]; longest: number };

export function sorted(items: readonly LspDiagnostic[]): Sorted {
  const inOrder = items
    .slice()
    .sort((a, b) => a.line - b.line || a.column - b.column);
  let longest = 0;
  for (const item of inOrder)
    longest = Math.max(longest, item.endLine - item.line);
  return { items: inOrder, longest };
}

// The diagnostic `item`, which was made for an older text, as it is in
// the text now. `region` says which lines differ between the two texts,
// and is null when none does.
//   - A diagnostic above the region is where it was.
//   - A diagnostic below the region has moved by as many lines as the
//     region has more or fewer lines now.
//   - A diagnostic that touches a line of the region is not known for the
//     text now, because that line changed. Null is returned for it.
export function movedItem(
  item: LspDiagnostic,
  region: Region | null,
): LspDiagnostic | null {
  if (!region) return item;
  // Positions counted from 0, as the region counts them.
  const first = item.line - 1;
  const last = item.endLine - 1;
  if (last < region.start) return item;
  if (first < region.baseEnd) return null;
  const by = region.nowEnd - region.baseEnd;
  return { ...item, line: item.line + by, endLine: item.endLine + by };
}

// The diagnostics of `list` that cover a line from `firstLine` to
// `lastLine` of the text now, both counted from 1, as they are in the
// text now (see `movedItem`). Only the diagnostics near those lines are
// looked at, and not the whole list.
export function itemsIn(
  list: Sorted,
  region: Region | null,
  firstLine: number,
  lastLine: number,
): LspDiagnostic[] {
  // After the whole text was replaced, no diagnostic of the older text
  // is known for the text now.
  if (region && !Number.isFinite(region.baseEnd)) return [];
  // The lines of the older text that can be the lines asked for.
  let from = firstLine;
  let to = lastLine;
  if (region) {
    const by = region.nowEnd - region.baseEnd;
    // A line below the region was `by` lines further up in the older
    // text. A line above it was where it is. So the lines asked for were
    // somewhere between these two in the older text.
    from = Math.min(firstLine, firstLine - by);
    to = Math.max(lastLine, lastLine - by);
  }
  from -= list.longest;
  // The first diagnostic that starts on line `from` or below it.
  let low = 0;
  let high = list.items.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (list.items[middle].line < from) low = middle + 1;
    else high = middle;
  }
  const found: LspDiagnostic[] = [];
  for (let at = low; at < list.items.length; at++) {
    const item = list.items[at];
    if (item.line > to) break;
    const now = movedItem(item, region);
    if (now && now.endLine >= firstLine && now.line <= lastLine)
      found.push(now);
  }
  return found;
}

// How severe a diagnostic is, as a number: the lower, the more severe.
export const SEVERITY_ORDER: Record<LspDiagnostic['severity'], number> = {
  error: 0,
  warning: 1,
  info: 2,
  hint: 3,
};

// The characters of line `line` that the diagnostic `item` covers, as the
// columns of that line, or null when it covers none. `length` is how many
// characters the line has.
//   - A diagnostic that goes over several lines covers its first line from
//     its first column, its last line up to its last column, and every
//     line between them whole.
//   - A diagnostic that covers no character, which a server gives for
//     something that is missing, is given the character at its place, so
//     that there is something to draw. At the end of a line that is the
//     last character of the line.
//   - A line without characters has nothing to cover.
export function columnsIn(
  item: LspDiagnostic,
  line: number,
  length: number,
): { column: number; endColumn: number } | null {
  if (line < item.line || line > item.endLine || length === 0) return null;
  let column = 0;
  if (line === item.line) column = Math.min(item.column, length);
  let endColumn = length;
  if (line === item.endLine) endColumn = Math.min(item.endColumn, length);
  if (endColumn < column) return null;
  if (endColumn > column) return { column, endColumn };
  // No character is covered. A diagnostic of several lines that ends at
  // the start of this line, or starts at the end of it, covers nothing
  // here.
  const oneLine = item.line === item.endLine;
  if (!oneLine) return null;
  if (column >= length) column = length - 1;
  return { column, endColumn: column + 1 };
}

// One part of what a server says about a name: `code` is true for a
// block of code and false for a paragraph of text.
export type HoverBlock = { code: boolean; text: string };

// What a server says about a name, as the blocks the card shows. The
// text is shown as text and never as HTML, because it comes from the
// files of the workspace.
//   - Plain text is one paragraph.
//   - In Markdown, the lines between two lines that start with three
//     backticks are a block of code. Everything else is paragraphs, which
//     an empty line or a line of dashes ends.
//   - In a paragraph, the marks of Markdown that would only be noise are
//     removed: a backslash in front of a punctuation mark, and the
//     brackets and the address of a link, of which the text is kept.
export function hoverBlocks(text: string, markdown: boolean): HoverBlock[] {
  if (!markdown) {
    const plain = text.trim();
    return plain ? [{ code: false, text: plain }] : [];
  }
  const blocks: HoverBlock[] = [];
  let lines: string[] = [];
  let inCode = false;
  // Ends the block that `lines` holds, which is a block of code when
  // `code` is true.
  const close = (code: boolean) => {
    let joined = lines.join('\n');
    if (!code) joined = cleaned(joined).trim();
    if (joined.trim()) blocks.push({ code, text: joined });
    lines = [];
  };
  for (const line of text.split(/\r?\n/)) {
    const fence = line.trimStart().startsWith('```');
    if (fence) {
      close(inCode);
      inCode = !inCode;
    } else if (!inCode && (!line.trim() || /^\s*(-{3,}|\*{3,})\s*$/.test(line)))
      close(false);
    else lines.push(line);
  }
  close(inCode);
  return blocks;
}

// A paragraph of Markdown without the marks that would only be noise
// (see `hoverBlocks`).
function cleaned(text: string): string {
  return text
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\\([\\`*_{}[\]()#+\-.!<>|])/g, '$1');
}

// The part of a name in front of column `column` of the line `text`: the
// letters, digits, `_` and `$` that end there. It is what the user has
// typed of the name the caret is in, and can be empty.
export function prefixAt(text: string, column: number): string {
  let start = column;
  while (start > 0 && /[\w$]/.test(text[start - 1])) start--;
  return text.slice(start, column);
}
