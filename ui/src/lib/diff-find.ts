// Finding text in the two versions of a file that the diff view shows, kept
// apart from DiffView.svelte so it can be tested.

import type { Block } from './diff';
import { FIND_LIMIT, findPattern } from './find';
import type { Columns } from './mark-html';

// One place the text of the search stands.
//   - `line` is the number of the line, counted from 1. It is a line of the
//     new version when `fromNew` is true, and otherwise of the old version.
//   - `start` and `end` are the columns of the first character of the place
//     and of the character after its last.
export type DiffMatch = Columns & { fromNew: boolean; line: number };

// The parts of `text`, which is one line, that `pattern` matches.
export function partsFound(text: string, pattern: RegExp): Columns[] {
  return Array.from(text.matchAll(pattern), (match) => ({
    start: match.index,
    end: match.index + match[0].length,
  }));
}

// Every place `query` stands in the two versions, in the order the diff view
// shows them. `blocks` are the parts of the two versions (`blocksOf` in
// diff.ts), and `oldLines` and `newLines` are their lines.
//   - A line that is in both versions is searched once, as a line of the new
//     version. So the number of places is the same in one column and in two.
//   - In one column (`split` false), the removed lines of a change come
//     before its added lines.
//   - In two columns, the lines of a change are taken row by row, and in
//     each row the left column comes before the right one.
//
// Lines that are folded away are searched too. Capital and small letters
// count as the same unless `matchCase` is true. At most FIND_LIMIT places
// are returned, and an empty `query` has none.
export function findInDiff(
  blocks: readonly Block[],
  oldLines: readonly string[],
  newLines: readonly string[],
  query: string,
  matchCase: boolean,
  split: boolean,
): DiffMatch[] {
  const found: DiffMatch[] = [];
  if (!query) return found;
  const pattern = findPattern(query, matchCase);
  const search = (fromNew: boolean, line: number) => {
    const lines = fromNew ? newLines : oldLines;
    for (const part of partsFound(lines[line - 1] ?? '', pattern)) {
      if (found.length === FIND_LIMIT) return;
      found.push({ ...part, fromNew, line });
    }
  };
  for (const block of blocks) {
    if (found.length === FIND_LIMIT) break;
    if (block.kind === 'same') {
      for (let i = 0; i < block.lines; i++) search(true, block.next + i);
      continue;
    }
    if (!split) {
      for (let i = 0; i < block.oldLines; i++) search(false, block.old + i);
      for (let i = 0; i < block.newLines; i++) search(true, block.next + i);
      continue;
    }
    const most = Math.max(block.oldLines, block.newLines);
    for (let i = 0; i < most; i++) {
      if (i < block.oldLines) search(false, block.old + i);
      if (i < block.newLines) search(true, block.next + i);
    }
  }
  return found;
}
