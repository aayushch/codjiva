// How the diff view lays out two versions of a file, kept apart from the
// components so it can be tested.

import { agoOf } from './blame';
import type { ChangeLines, GitChange, GitHunk, GitSide } from './ipc';

// How many commits of a file the app lists at most. It is the same number
// as `HISTORY_LIMIT` in git_diff.rs.
export const HISTORY_LIMIT = 500;

// How many unchanged lines stay in view above and below a change when the
// rest of the unchanged lines are folded away.
export const CONTEXT = 3;

// A stretch of unchanged lines is folded away only when at least this many
// lines would be hidden. Hiding fewer would cost a row and save little.
const FOLD_MIN = 4;

// A part of the two versions, from the top of the file down.
//   - `same`: `lines` lines that are in both versions. They start at line
//     `old` of the old version and at line `next` of the new version.
//   - `change`: `oldLines` lines of the old version, from line `old`, that
//     were replaced by `newLines` lines of the new version, from line
//     `next`. One of the two counts can be 0.
// Lines are counted from 1.
export type Block =
  | { kind: 'same'; old: number; next: number; lines: number }
  | {
      kind: 'change';
      old: number;
      next: number;
      oldLines: number;
      newLines: number;
    };

// Splits the two versions into blocks. `hunks` are the runs of lines that
// differ, as git reports them. `oldCount` and `newCount` are the numbers of
// lines of the old and the new version.
export function blocksOf(
  hunks: GitHunk[],
  oldCount: number,
  newCount: number,
): Block[] {
  const blocks: Block[] = [];
  let old = 1;
  let next = 1;
  const same = (lines: number) => {
    if (lines > 0) blocks.push({ kind: 'same', old, next, lines });
  };
  for (const hunk of hunks) {
    // For a count of 0, git gives the line after which the other lines
    // belong. The block then starts at the line below it.
    const oldFrom = hunk.oldLines ? hunk.oldStart : hunk.oldStart + 1;
    const newFrom = hunk.newLines ? hunk.newStart : hunk.newStart + 1;
    same(oldFrom - old);
    blocks.push({
      kind: 'change',
      old: oldFrom,
      next: newFrom,
      oldLines: hunk.oldLines,
      newLines: hunk.newLines,
    });
    old = oldFrom + hunk.oldLines;
    next = newFrom + hunk.newLines;
  }
  same(Math.min(oldCount - old, newCount - next) + 1);
  return blocks;
}

// One row of the diff view.
//   - `line`: one line of code. `old` and `next` are its numbers in the old
//     and the new version, or null for a version that does not have it.
//     `change` is true for a line that was removed or added. In one column,
//     a changed row has only one of the two numbers. In two columns, a
//     changed row can have both: the removed line on the left and the added
//     line on the right.
//   - `fold`: `lines` unchanged lines that are hidden. `block` is the
//     position in the list of blocks of the block they belong to. The view
//     shows them when the user clicks the row.
export type DiffRow =
  | { kind: 'line'; old: number | null; next: number | null; change: boolean }
  | { kind: 'fold'; block: number; lines: number };

// The rows of the diff view for `blocks`.
//   - `split`: true for two columns, false for one.
//   - `whole`: true to show every line. With false, the unchanged lines
//     that are more than `CONTEXT` lines away from a change are folded into
//     one row, unless the position of their block is in `opened`.
export function rowsOf(
  blocks: Block[],
  options: { split: boolean; whole: boolean; opened: ReadonlySet<number> },
): DiffRow[] {
  const rows: DiffRow[] = [];
  const line = (old: number | null, next: number | null, change: boolean) =>
    rows.push({ kind: 'line', old, next, change });
  blocks.forEach((block, at) => {
    if (block.kind === 'change') {
      if (options.split) {
        const most = Math.max(block.oldLines, block.newLines);
        for (let i = 0; i < most; i++)
          line(
            i < block.oldLines ? block.old + i : null,
            i < block.newLines ? block.next + i : null,
            true,
          );
      } else {
        for (let i = 0; i < block.oldLines; i++)
          line(block.old + i, null, true);
        for (let i = 0; i < block.newLines; i++)
          line(null, block.next + i, true);
      }
      return;
    }
    // Unchanged lines stay in view only next to a change: below the change
    // before them and above the change after them.
    const head = at === 0 ? 0 : CONTEXT;
    const tail = at === blocks.length - 1 ? 0 : CONTEXT;
    const hidden = block.lines - head - tail;
    const folded =
      !options.whole && !options.opened.has(at) && hidden >= FOLD_MIN;
    for (let i = 0; i < block.lines; i++) {
      if (folded && i === head) {
        rows.push({ kind: 'fold', block: at, lines: hidden });
        i += hidden - 1;
      } else line(block.old + i, block.next + i, false);
    }
  });
  return rows;
}

// The positions in `rows` at which a run of changed rows starts. The
// buttons that go to the next and the previous change use them.
export function changeStarts(rows: DiffRow[]): number[] {
  const starts: number[] = [];
  rows.forEach((row, at) => {
    const changed = row.kind === 'line' && row.change;
    const before = rows[at - 1];
    if (changed && !(before?.kind === 'line' && before.change)) starts.push(at);
  });
  return starts;
}

// The smallest height of a tick, in pixels, so that a change of one line in
// a long file can still be seen and clicked.
const TICK_MIN = 3;

// A tick at the right edge of the diff view. It shows where one change is in
// the list of rows, or several changes that are too close together to have
// a tick each.
//   - `at`: the position in `rows` of the first row of the first change the
//     tick stands for. A click on the tick goes to that row.
//   - `top` and `height`: where the tick is drawn, in pixels from the top of
//     the view.
//   - `added`: true when the changes of the tick add lines.
//   - `removed`: true when the changes of the tick remove lines.
export type ChangeTick = {
  at: number;
  top: number;
  height: number;
  added: boolean;
  removed: boolean;
};

// The ticks for the runs of changed rows in `rows`, for a view that is
// `height` pixels tall. The whole list of rows is fitted into that height, so
// a tick is as far down the view as its change is down the list, and as tall
// as its change is long, but never less than TICK_MIN pixels. When a tick
// would touch or overlap the tick above it, the two become one tick that
// covers both and goes to the first of the two changes.
export function changeTicks(rows: DiffRow[], height: number): ChangeTick[] {
  const ticks: ChangeTick[] = [];
  const scale = height / Math.max(1, rows.length);
  const changed = (row: DiffRow | undefined) =>
    row?.kind === 'line' && row.change;
  let at = 0;
  while (at < rows.length) {
    if (!changed(rows[at])) {
      at++;
      continue;
    }
    const start = at;
    let added = false;
    let removed = false;
    for (; changed(rows[at]); at++) {
      const row = rows[at] as DiffRow & { kind: 'line' };
      if (row.next != null) added = true;
      if (row.old != null) removed = true;
    }
    const top = Math.min(Math.floor(start * scale), height - TICK_MIN);
    const bottom = Math.max(top + TICK_MIN, Math.ceil(at * scale));
    const last = ticks[ticks.length - 1];
    if (last && top <= last.top + last.height) {
      last.height = Math.max(last.height, bottom - last.top);
      last.added ||= added;
      last.removed ||= removed;
    } else ticks.push({ at: start, top, height: bottom - top, added, removed });
  }
  return ticks;
}

// A tick at the right edge of a column of the diff view, for a line that
// uses the selected name.
//   - `line`: the number of the line, in the version the name was selected
//     in. A click on the tick goes to that line.
//   - `top`: where the tick is drawn, in pixels from the top of the view.
//   - `selected`: true when the tick stands for the line the name was
//     selected on.
export type UseTick = { line: number; top: number; selected: boolean };

// The ticks for `lines`, the lines that use the selected name, for a view
// that is `height` pixels tall. The whole list of rows, which has `rowCount`
// rows, is fitted into that height, as it is for the ticks of the changes.
//   - `rowOf` gives the position in the list of rows of the row that shows a
//     line, or null for a line that has no tick.
//   - `selectedLine` is the line the name was selected on.
// Lines whose ticks would be at the same height share one tick, which goes
// to the first of them. So there are never more ticks than the view has
// pixels of height.
export function useTicks(
  lines: Iterable<number>,
  rowOf: (line: number) => number | null,
  rowCount: number,
  height: number,
  selectedLine: number,
): UseTick[] {
  const ticks: UseTick[] = [];
  const scale = height / Math.max(1, rowCount);
  const inOrder = [...lines].sort((a, b) => a - b);
  for (const line of inOrder) {
    const at = rowOf(line);
    if (at == null) continue;
    const middle = Math.round((at + 0.5) * scale) - 1;
    const top = Math.max(0, Math.min(middle, height - TICK_MIN));
    const selected = line === selectedLine;
    const last = ticks[ticks.length - 1];
    if (last?.top === top) {
      last.selected ||= selected;
      continue;
    }
    ticks.push({ line, top, selected });
  }
  return ticks;
}

// How many lines the hunks add and remove in all.
export function countsOf(hunks: GitHunk[]): {
  added: number;
  removed: number;
} {
  let added = 0;
  let removed = 0;
  for (const hunk of hunks) {
    added += hunk.newLines;
    removed += hunk.oldLines;
  }
  return { added, removed };
}

// What stands for a change in the list of changes and on its button: the
// first line of the commit message, or "Uncommitted changes" for the
// changes that are not committed. A commit without a message is shown by
// the start of its hash.
export const changeTitle = (change: GitChange) =>
  change.commit == null
    ? 'Uncommitted changes'
    : change.summary || change.commit.slice(0, 7);

// The second line of a change in the list: the start of the hash, the
// author and how long ago the commit was made. `now` is the present time in
// seconds since the start of 1970. For the changes that are not committed
// it says what they are compared with.
export const changeDetail = (change: GitChange, now: number) =>
  change.commit == null
    ? change.old
      ? 'Compared with the last commit'
      : 'A new file that is not committed'
    : `${change.commit.slice(0, 7)} · ${change.author} · ${agoOf(change.time, now)}`;

// A name for a change that stays the same when the list of changes is read
// again: the hash of the commit, or an empty string for the changes that
// are not committed.
export const changeKey = (change: GitChange) => change.commit ?? '';

// The two versions the diff view compares when the change on screen is
// `change`.
//   - Without `base`, they are the two versions of `change`: the file
//     before the change and the file after it.
//   - With `base`, an older change of the same file, they are the file
//     after `base` and the file after `change`. The lines `base` itself
//     changed are then not part of the comparison.
export const sidesOf = (
  change: GitChange,
  base: GitChange | null,
): { old: GitSide | null; new: GitSide } =>
  base
    ? { old: base.new, new: change.new }
    : { old: change.old, new: change.new };

// A short name for the file as a change left it: the start of the hash of
// the commit, or "Uncommitted" for the file on disk.
export const versionName = (change: GitChange) =>
  change.commit == null ? 'Uncommitted' : change.commit.slice(0, 7);

// What stands for a comparison of two versions on the button of the list of
// changes and in the bar of the diff view: the short names of the older and
// the newer version with an arrow between them.
export const compareTitle = (base: GitChange, change: GitChange) =>
  `${versionName(base)} → ${versionName(change)}`;

// Says which changes lie between two compared versions, such as "3 commits"
// or "2 commits and the uncommitted changes". `changes` is the list of
// changes of the file, newest first. `index` is the position of the newer
// version and `baseIndex` the position of the older one. The changes from
// `index` up to the one in front of `baseIndex` are the ones counted.
export function compareDetail(
  changes: GitChange[],
  index: number,
  baseIndex: number,
): string {
  const between = changes.slice(index, baseIndex);
  const commits = between.filter((change) => change.commit != null).length;
  const pending = commits < between.length;
  const counted = `${commits} ${commits === 1 ? 'commit' : 'commits'}`;
  if (!pending) return counted;
  return commits
    ? `${counted} and the uncommitted changes`
    : 'the uncommitted changes';
}

// The lines of the rows `from` to `to` of `rows`, both counted from 0, as
// they are sent with a question about a change. `oldLines` and `newLines`
// are the lines of the old and of the new version.
//
// The numbers are the first and the last line of each version among the
// rows. The text has one line for each line of code: a space in front of a
// line that is in both versions, `-` in front of a line that is only in the
// old version, and `+` in front of a line that is only in the new version.
// The removed lines of a run of changed rows come before its added lines,
// in one column and in two.
//
// Returns null when the rows hold no line of code, which is so for rows of
// folded lines.
export function linesOfRows(
  rows: DiffRow[],
  from: number,
  to: number,
  oldLines: string[],
  newLines: string[],
): ChangeLines | null {
  const olds: number[] = [];
  const news: number[] = [];
  const text: string[] = [];
  let removed: string[] = [];
  let added: string[] = [];
  const flush = () => {
    text.push(...removed, ...added);
    removed = [];
    added = [];
  };
  for (const row of rows.slice(Math.max(0, from), to + 1)) {
    if (row.kind !== 'line') {
      flush();
      continue;
    }
    if (row.old != null) olds.push(row.old);
    if (row.next != null) news.push(row.next);
    if (!row.change) {
      flush();
      text.push(` ${newLines[(row.next ?? 0) - 1] ?? ''}`);
      continue;
    }
    if (row.old != null) removed.push(`-${oldLines[row.old - 1] ?? ''}`);
    if (row.next != null) added.push(`+${newLines[row.next - 1] ?? ''}`);
  }
  flush();
  if (!text.length) return null;
  return {
    oldStart: olds.length ? Math.min(...olds) : undefined,
    oldEnd: olds.length ? Math.max(...olds) : undefined,
    newStart: news.length ? Math.min(...news) : undefined,
    newEnd: news.length ? Math.max(...news) : undefined,
    text: text.join('\n'),
  };
}
