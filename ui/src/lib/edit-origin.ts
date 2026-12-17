// Which line of the saved file each line of a changed file is.
//
// While the user changes a file in the source view, the lines on screen are
// the changed text, and the file on disk still has the saved text. The
// core answers about the file on disk: where a name is defined, who
// changed a line last, where a discussion is. This file translates the
// line numbers between the two texts, so that those answers are shown on
// the right lines of the changed text.
//
// Lines are counted from 1 in everything this file takes and returns,
// except in `change`, which takes what `EditBuffer` reports.

import { replaceItems } from './replace-items';

// The number a line has after the change `EditBuffer` reports as
// (`at`, `removed`, `added`): at position `at` of the lines, counted from
// 0, `removed` lines were replaced with `added` lines. Null for a line the
// change removed.
//   - A line above the change keeps its number.
//   - A line below the change moves by the number of lines that were
//     added or removed.
//   - Of the replaced lines, the first is the first new line, the second
//     the second, and so on. A replaced line with no new line is removed.
export function shiftedLine(
  line: number,
  at: number,
  removed: number,
  added: number,
): number | null {
  const position = line - 1;
  if (position < at) return line;
  if (position >= at + removed) return line + added - removed;
  return position - at < added ? line : null;
}

export class LineOrigins {
  // The lines of the saved text.
  private saved: readonly string[];
  // For each line of the changed text, in order: the number of the line of
  // the saved text it is, or 0 for a line the saved text does not have.
  // The numbers that are not 0 rise from the first line to the last.
  private from: number[];
  // For each line of the saved text, at the position of its number: the
  // number it has in the changed text, or 0 when it is gone. It is made
  // from `from` when it is asked for, and null after `from` changed.
  private where: Int32Array | null = null;

  // `saved` is the lines of the saved text, which is also the changed
  // text at this moment.
  constructor(saved: readonly string[]) {
    this.saved = saved.slice();
    this.from = saved.map((_, at) => at + 1);
  }

  // Takes a change of the text, as `EditBuffer` reports it. `lines` is the
  // changed text after the change.
  //
  // The first new line is the line the first replaced line was, the second
  // the second, and so on, so a line that is typed in stays the same line.
  // Two cases differ from that.
  //   - More lines were replaced than there are new lines, as when two
  //     lines are joined. The last new line may then be a line the saved
  //     text does not have. It becomes the first of the remaining replaced
  //     lines that is a line of the saved text.
  //   - There are more new lines than replaced lines, as when Enter splits
  //     a line. The last replaced line is then looked for among the new
  //     lines after it: the one that has its saved text becomes that line.
  //
  // A new line that is still no line of the saved text becomes one when
  // it has the text of the saved line that belongs at its place: the
  // saved line after the one the nearest line above is, provided the
  // nearest line below is a later one. That is so after an undo that
  // brings a removed line back.
  change(lines: readonly string[], at: number, removed: number, added: number) {
    const before = this.from.slice(at, at + removed);
    const now: number[] = [];
    for (let i = 0; i < added; i++) now.push(i < removed ? before[i] : 0);
    if (added > 0 && added < removed && !now[added - 1])
      now[added - 1] = before.slice(added).find((saved) => saved) ?? 0;
    const last = removed - 1;
    const kept = added > removed && removed > 0 ? before[last] : 0;
    if (kept && lines[at + last] !== this.saved[kept - 1]) {
      const found = lines
        .slice(at + removed, at + added)
        .indexOf(this.saved[kept - 1]);
      if (found >= 0) {
        now[last] = 0;
        now[removed + found] = kept;
      }
    }
    replaceItems(this.from, at, removed, now);
    // For each new line: the nearest line below it that is a line of the
    // saved text, as the number it has there. The lines are gone through once
    // from the last to the first, and once from the first to the last, so
    // that the work grows with the number of new lines and not with its
    // square.
    const end = at + added;
    let below = this.saved.length + 1;
    for (let i = end; i < this.from.length; i++)
      if (this.from[i]) {
        below = this.from[i];
        break;
      }
    const limits: number[] = new Array(added);
    for (let i = end - 1; i >= at; i--) {
      limits[i - at] = below;
      if (this.from[i]) below = this.from[i];
    }
    // The nearest line above that is a line of the saved text.
    let above = 0;
    for (let i = at + removed - 1; i >= 0 && !above; i--) above = this.from[i];
    for (let i = at + removed; i < end; i++) {
      if (!this.from[i]) {
        const wanted = above + 1;
        const belongs =
          wanted < limits[i - at] && this.saved[wanted - 1] === lines[i];
        if (belongs) this.from[i] = wanted;
      }
      if (this.from[i]) above = this.from[i];
    }
    this.where = null;
  }

  // Makes the changed text `lines` the saved text, after a save.
  rebase(lines: readonly string[]) {
    this.saved = lines.slice();
    this.from = lines.map((_, at) => at + 1);
    this.where = null;
  }

  private places(): Int32Array {
    if (this.where) return this.where;
    const where = new Int32Array(this.saved.length + 1);
    this.from.forEach((saved, at) => {
      if (saved) where[saved] = at + 1;
    });
    return (this.where = where);
  }

  // The number in the saved text of line `line` of the changed text, or
  // null for a line the saved text does not have.
  savedLine(line: number): number | null {
    return this.from[line - 1] || null;
  }

  // The number in the changed text of line `line` of the saved text, or
  // null when that line is gone.
  shownLine(line: number): number | null {
    return this.places()[line] || null;
  }

  // True when line `line` of the changed text, whose lines are `lines`, is
  // a line of the saved text and has the text it has there. Only then are
  // the columns the core gives for that line the columns on screen.
  untouched(lines: readonly string[], line: number): boolean {
    const saved = this.from[line - 1];
    return !!saved && this.saved[saved - 1] === lines[line - 1];
  }

  // As `savedLine`, and for a line the saved text does not have, the
  // nearest line below it that the saved text has, or else the nearest
  // above. 1 when the changed text has no line of the saved text.
  savedLineNear(line: number): number {
    for (let at = line - 1; at < this.from.length; at++)
      if (this.from[at]) return this.from[at];
    for (let at = Math.min(line, this.from.length) - 1; at >= 0; at--)
      if (this.from[at]) return this.from[at];
    return 1;
  }

  // As `shownLine`, and for a line that is gone, the nearest line of the
  // saved text below it that is still there, or else the nearest above.
  // 1 when no line of the saved text is left.
  shownLineNear(line: number): number {
    const where = this.places();
    for (let at = Math.max(1, line); at < where.length; at++)
      if (where[at]) return where[at];
    for (let at = Math.min(line, where.length - 1); at >= 1; at--)
      if (where[at]) return where[at];
    return 1;
  }
}
