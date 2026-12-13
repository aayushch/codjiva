// Helpers for formatting a file with a formatter program (see
// state/format.svelte.ts): the text a formatter is sent, making the lines
// it changed in the editor, and where the caret is afterwards. Nothing
// here touches the page or the core, so all of it is tested in
// format.test.ts.

import { TRIM_BLOCK, type LineBuffer, type Pos } from './edit-text';
import type { FormatHunk } from './ipc/types';

// The text of the lines `lines` as a formatter is sent it: "\n" after
// every line, also after the last one. The line break the file has on
// disk does not matter to a formatter, and the editor keeps it apart from
// the lines (see `TextForm` in edit-text.ts).
export function formatInput(lines: readonly string[]): string {
  return lines.join('\n') + '\n';
}

// Where a caret that is at `pos` is after the changes `hunks` are made to
// the lines. `hunks` are in the order of the text and name positions in
// the lines before any of them is made. `lines` are the lines after the
// changes.
//   - A caret above a change stays where it is.
//   - A caret below a change moves up or down with its line.
//   - A caret in the lines a change replaces stays as many lines below
//     the start of the change as it was, or goes to the last line the
//     change added when it added fewer lines than that.
// The caret is then moved left to the end of its line when the line is
// shorter than the column it was in.
export function caretAfter(
  pos: Pos,
  hunks: readonly FormatHunk[],
  lines: readonly string[],
): Pos {
  let line = pos.line;
  // How many lines the changes above the caret added, less the lines
  // they removed.
  let moved = 0;
  for (const hunk of hunks) {
    const below = hunk.at + hunk.removed;
    if (pos.line < hunk.at) break;
    if (pos.line >= below) {
      moved += hunk.added.length - hunk.removed;
      continue;
    }
    const lastAdded = Math.max(hunk.added.length - 1, 0);
    line = hunk.at + Math.min(pos.line - hunk.at, lastAdded);
    break;
  }
  line = Math.max(0, Math.min(line + moved, lines.length - 1));
  return { line, col: Math.min(pos.col, lines[line]?.length ?? 0) };
}

// The most changes of a formatter that are made one by one. With more
// than this many, the changes that start in the same block of TRIM_BLOCK
// lines are made as one change (see `grouped`).
//
// Every change is reported to the code that colours the lines and draws
// the page, and that code does work for each report. Measured in WebKit
// on made-up Go files in which every other line changes, so that every
// changed line is a change of its own, the window did not draw for:
//   -  1,000 changes:  33 ms when formatting,    53 ms when undoing
//   -  5,000 changes:  45 ms when formatting,   116 ms when undoing
//   - 20,000 changes:  75 ms when formatting,   360 ms when undoing
//   - 50,000 changes: 141 ms when formatting, 1,447 ms when undoing
// With the changes of a block made as one, 50,000 changes in 100,000
// lines are 25 changes.
//
// What grouping costs: the lines between two changes of a block are
// reported as changed too. A bookmark, a pin or the line of the last
// change of a line (`blame`) that is on such a line can then be a few
// lines off after the formatting.
export const EXACT_HUNKS = 1000;

// `hunks` with the changes that start in the same block of TRIM_BLOCK
// lines joined into one change. `lines` are the lines before any change.
// The joined change replaces the lines from the first line of the first
// change to the last line of the last change, and adds the lines of all
// the changes with the lines between them, which stay as they are.
function grouped(
  hunks: readonly FormatHunk[],
  lines: readonly string[],
): FormatHunk[] {
  const groups: FormatHunk[] = [];
  for (const hunk of hunks) {
    const last = groups[groups.length - 1];
    const sameBlock =
      !!last &&
      Math.floor(last.at / TRIM_BLOCK) === Math.floor(hunk.at / TRIM_BLOCK);
    if (!last || !sameBlock) {
      groups.push({
        at: hunk.at,
        removed: hunk.removed,
        added: [...hunk.added],
      });
      continue;
    }
    // The lines between the end of the group and this change.
    for (let at = last.at + last.removed; at < hunk.at; at++)
      last.added.push(lines[at]);
    for (const line of hunk.added) last.added.push(line);
    last.removed = hunk.at + hunk.removed - last.at;
  }
  return groups;
}

// Makes the changes `hunks` of a formatter to the lines of `buffer`, as
// one step that undo takes back as a whole. `pos` is where the caret is
// now, and a step that is open is closed first. Returns where the caret
// is afterwards (see `caretAfter`).
//
// The changes are made from the last one in the text to the first. A
// change then never moves the lines of a change that is still to be made.
//
// A change of more than TRIM_BLOCK lines is made in parts of at most that
// many lines, because the buffer cannot take more lines than that in one
// call (see TRIM_BLOCK in edit-text.ts). Part `n` replaces the lines the
// change removes from position `n * TRIM_BLOCK` on with the lines it adds
// from that position on. The parts are made from the last to the first as
// well.
//
// More than EXACT_HUNKS changes are first joined by blocks of lines (see
// `grouped`), so that the window does not pause while they are made.
export function applyHunks(
  buffer: LineBuffer,
  pos: Pos,
  hunks: readonly FormatHunk[],
): Pos {
  buffer.finish(pos);
  buffer.start(pos);
  let changes = hunks;
  if (hunks.length > EXACT_HUNKS) changes = grouped(hunks, buffer.lines);
  for (let index = changes.length - 1; index >= 0; index--) {
    const hunk = changes[index];
    const longest = Math.max(hunk.removed, hunk.added.length);
    const parts = Math.max(1, Math.ceil(longest / TRIM_BLOCK));
    for (let part = parts - 1; part >= 0; part--) {
      const from = part * TRIM_BLOCK;
      const removed = Math.max(0, Math.min(TRIM_BLOCK, hunk.removed - from));
      const added = hunk.added.slice(from, from + TRIM_BLOCK);
      // The lines a part removes are below the lines the earlier parts
      // remove. A part that only adds lines puts them below those too.
      const at = hunk.at + Math.min(from, hunk.removed);
      buffer.replace(at, removed, added);
    }
  }
  const after = caretAfter(pos, hunks, buffer.lines);
  buffer.finish(after);
  return after;
}
