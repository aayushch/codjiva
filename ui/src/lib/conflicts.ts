// Finding the conflict markers git leaves in a file, kept apart from
// SourceView.svelte so it can be tested.
//
// When git cannot join two changes by itself, it writes both into the file
// and puts marker lines around them:
//
//   <<<<<<< HEAD
//   the lines of the branch that is checked out
//   ||||||| 1a2b3c4      (only with the "diff3" and "zdiff3" conflict styles)
//   the lines as they were before both changes
//   =======
//   the lines of the other branch
//   >>>>>>> other-branch

// One conflict: the lines of its first and of its last marker, counted from
// 1. A conflict of which only one marker is left has the same number twice.
export type Conflict = { start: number; end: number };

export type Conflicts = {
  // The line of every marker, counted from 1.
  markers: ReadonlySet<number>;
  // The conflicts, in the order of the file.
  blocks: Conflict[];
};

const NO_CONFLICTS: Conflicts = { markers: new Set(), blocks: [] };

// A marker is seven times the same character at the start of a line, and
// then a space or the end of the line. A file with Windows line endings can
// have a "\r" at the end of the line.
const MARKER = /^(?:<{7}|\|{7}|={7}|>{7})(?=[ \r]|$)/;

// The conflicts in `lines`, the lines of a file.
//   - A line that starts with `<<<<<<<` or `>>>>>>>` is always a marker, so
//     one that was left behind by mistake is found as well.
//   - A line that starts with `=======` or `|||||||` is a marker only after
//     a `<<<<<<<` whose `>>>>>>>` has not come yet. Elsewhere it is text,
//     such as the line under a heading in Markdown.
export function conflictsIn(lines: readonly string[]): Conflicts {
  const markers = new Set<number>();
  const blocks: Conflict[] = [];
  // The conflict whose `>>>>>>>` has not come yet, or null.
  let open: Conflict | null = null;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    const kind = line[0];
    const canBeMarker =
      kind === '<' || kind === '|' || kind === '=' || kind === '>';
    if (!canBeMarker || !MARKER.test(line)) continue;
    const number = index + 1;
    if (kind === '<') {
      open = { start: number, end: number };
      blocks.push(open);
    } else if (open) {
      open.end = number;
      if (kind === '>') open = null;
    } else if (kind === '>') {
      blocks.push({ start: number, end: number });
    } else {
      continue;
    }
    markers.add(number);
  }
  return blocks.length ? { markers, blocks } : NO_CONFLICTS;
}

// A tick at the right edge of the source view. It stands for one conflict,
// or for several that are too close together to have a tick each.
//   - `line` is the line of the first marker of the first of them.
//   - `top` and `height` are where the tick is drawn, in pixels from the top
//     of the view.
export type ConflictTick = { line: number; top: number; height: number };

// The least height of a tick, in pixels. A tick of any other kind is 3
// pixels tall.
const TICK_MIN = 6;

// The ticks for `blocks`, in a file of `lineCount` lines shown in a view of
// `height` pixels. A tick is as far down the view as its conflict is down
// the file, and as tall as the conflict is long. A tick that would touch the
// one above it is joined with it.
export function conflictTicks(
  blocks: readonly Conflict[],
  lineCount: number,
  height: number,
): ConflictTick[] {
  const ticks: ConflictTick[] = [];
  const scale = height / Math.max(1, lineCount);
  for (const { start, end } of blocks) {
    const wanted = Math.floor((start - 1) * scale);
    const top = Math.max(0, Math.min(wanted, height - TICK_MIN));
    const bottom = Math.max(top + TICK_MIN, Math.ceil(end * scale));
    const last = ticks[ticks.length - 1];
    if (last && top <= last.top + last.height) {
      last.height = Math.max(last.height, bottom - last.top);
      continue;
    }
    ticks.push({ line: start, top, height: bottom - top });
  }
  return ticks;
}
