// The lines of a large file as the keys that change text see them
// (`Editor` in edit-keys.ts), kept apart from the component so that it can
// be tested.
//
// `Editor` works on a list of lines. The changed text of a large file is
// not such a list: it is a list of pieces (pieces.ts). `WindowBuffer` gives
// `Editor` a list of the lines around the caret, the window, and has the
// functions `Editor` calls on an `EditBuffer` (`LineBuffer` in
// edit-text.ts).
//   - A change `Editor` makes is made in the window and in the pieces.
//   - The steps of undo are kept as pieces, with their places in the whole
//     text, so a step can be taken back when its lines are not in the
//     window.
//
// Places. `Editor` counts lines from the first line of the window. Every
// function `Editor` calls here takes and returns such places. `first` is
// the index of the first line of the window in the whole text, and the
// code that owns the `Editor` adds it to get a line of the file.
//
// The window is made from the pieces (`ensure`). The lines of a piece of
// the file are read from the chunks that LargeSourceView.svelte holds
// (`SourceFile` in source-file.ts), so the window can be made only while
// those chunks are in memory.

import type { LineBuffer, Pos } from './edit-text';
import {
  type Eol,
  linesIn,
  type Piece,
  PIECE_LINES,
  Pieces,
  textPiece,
} from './pieces';
import type { LineEnding } from './whitespace';

// The lines of the saved file, as far as they are in memory. `SourceFile`
// has these functions.
//   - `textOf` is the text of line `line`, counted from 1, or undefined
//     while that line is not in memory. A line that ends with a carriage
//     return and a line feed has the carriage return at its end.
//   - `endingOf` says how the line with the index `index`, counted from 0,
//     ends, or null while that line is not in memory.
//   - `isCut` is true for a line of which only the start is in memory.
export type SavedLines = {
  textOf(line: number): string | undefined;
  endingOf(index: number): LineEnding | null;
  isCut(line: number): boolean;
};

// How many lines the window holds above the line it is made around, and
// how many below it.
//
// `Editor` reads the line of the caret and the lines beside it. The keys
// `w`, `b` and `e` read on over empty lines until they find a word, so in
// a run of more empty lines than the window holds they stop at the edge of
// the window. Making a window of 401 lines takes 0.03 ms (Node, measured
// by window-buffer.test.ts), and a window of this size seldom needs lines
// of a chunk that is not in memory.
export const WINDOW_RADIUS = 200;
// The window is made again when the caret is nearer than this many lines
// to its first or its last line, unless that line is the first or the
// last line of the text.
export const WINDOW_MARGIN = 50;

// The character the core puts in the place of bytes of a file that are not
// valid UTF-8.
const NOT_TEXT = '�';

// One change: at the index `at` of the whole text, the lines of the pieces
// `before` were replaced with the lines of the pieces `after`. `was` is
// the text the replaced lines had. It is empty for a change of `replaceText`.
type Change = {
  at: number;
  before: Piece[];
  after: Piece[];
  was: string[];
};

// What one undo takes back: some changes, and where the caret was before
// the first of them (`before`) and after the last (`after`), as places in
// the whole text. `id` is a number no other step of the buffer has.
type Step = { id: number; changes: Change[]; before: Pos; after: Pos };

export class WindowBuffer implements LineBuffer {
  // The lines of the saved file. The code that shows the file sets it.
  saved: SavedLines;
  // The index of the first line of the window in the whole text.
  first = 0;
  // True while `lines` holds the lines the text has now. It is false
  // before the first window is made, and after an undo or a redo when the
  // window could not be made again because lines of it are not in memory.
  ready = false;
  // After an undo or a redo: where the caret goes, as a place in the whole
  // text. The code that owns the `Editor` reads it and sets it to null.
  target: Pos | null = null;
  // True after `replace` did nothing because one of the lines it was to
  // replace cannot be changed (see `locked`). The code that owns the
  // `Editor` reads it and sets it to false.
  refused = false;
  // Called after every change of the text, also by `undo` and `redo`: at
  // the index `at` of the whole text, `removed` lines were replaced with
  // `added` lines.
  onChange: ((at: number, removed: number, added: number) => void) | null =
    null;

  // The window: the text of its lines, the line break of each, and for
  // each whether it cannot be changed. A line cannot be changed when only
  // its start is in memory, and when it holds the character NOT_TEXT,
  // because its text then may not be the bytes the file has.
  private text: string[] = [''];
  private eols: Eol[] = ['\n'];
  private locked: boolean[] = [false];

  // The closed steps that can be undone, oldest first.
  private done: Step[] = [];
  // The steps that were undone and can be done again, oldest first.
  private undone: Step[] = [];
  // The step that collects changes now, or null.
  private open: Step | null = null;
  private nextId = 1;
  // The id of the step that was dropped last, or 0. With no step left to
  // undo, the text is as that step left it.
  private dropped = 0;

  // `eol` is the line break a line gets that has none to take over: the
  // last line of a file that does not end with a line break, and a line
  // that is put into an empty file. At most `stepsKept` closed steps are
  // kept for undo.
  constructor(
    readonly pieces: Pieces,
    saved: SavedLines,
    readonly eol: Eol,
    private readonly stepsKept: number,
  ) {
    this.saved = saved;
  }

  // The lines of the window.
  get lines(): readonly string[] {
    return this.text;
  }

  // True when the window holds the whole text.
  get hasAll(): boolean {
    return this.text.length === this.pieces.count;
  }

  // The indexes in the whole text of the first line a window around the
  // line with the index `index` holds, and of the line after its last. `reach`
  // is how many lines above and below that line a key needs at least.
  range(index: number, reach = 0): [number, number] {
    const radius = Math.max(WINDOW_RADIUS, reach);
    return [
      Math.max(0, index - radius),
      Math.min(this.pieces.count, index + radius + 1),
    ];
  }

  // The line at position `i` of `piece`: its text, its line break, and
  // whether it cannot be changed (see `locked`). Null while the line is not
  // in memory.
  private read(
    piece: Piece,
    i: number,
  ): { text: string; eol: Eol; locked: boolean } | null {
    if (piece.kind === 'text')
      return { text: piece.text[i], eol: piece.eols[i], locked: false };
    const saved = piece.first + i;
    const line = this.saved.textOf(saved + 1);
    const ending = this.saved.endingOf(saved);
    if (line === undefined || ending == null) return null;
    const locked = this.saved.isCut(saved + 1) || line.includes(NOT_TEXT);
    if (ending === 'crlf')
      return { text: line.slice(0, -1), eol: '\r\n', locked };
    return { text: line, eol: ending === 'lf' ? '\n' : this.eol, locked };
  }

  // Makes the window around the line with the index `index`. Returns
  // false, and leaves the window as it is, when a line it needs is not in
  // memory.
  private make(index: number, reach = 0): boolean {
    const [first, last] = this.range(index, reach);
    const text: string[] = [];
    const eols: Eol[] = [];
    const locked: boolean[] = [];
    for (const { piece, start } of this.pieces.over(first, last)) {
      const from = Math.max(first, start) - start;
      const to = Math.min(last, start + piece.count) - start;
      for (let i = from; i < to; i++) {
        const line = this.read(piece, i);
        if (!line) return false;
        text.push(line.text);
        eols.push(line.eol);
        locked.push(line.locked);
      }
    }
    this.text = text;
    this.eols = eols;
    this.locked = locked;
    this.first = first;
    this.ready = true;
    return true;
  }

  // Makes sure the window is right for a key at the line with the index
  // `index` of the whole text: it holds the lines the text has now, and
  // that line is at least WINDOW_MARGIN lines from its first and from its
  // last line, unless the window starts or ends where the text does. A
  // window that has become long is made again as well.
  // Returns false when the window is not right and could not be made,
  // because a line it needs is not in memory. `first` can be another
  // number afterwards. `reach` is how many lines above and below that line the
  // key needs, when that is more than WINDOW_MARGIN.
  ensure(index: number, reach = 0): boolean {
    const end = this.first + this.text.length;
    const margin = Math.max(WINDOW_MARGIN, reach);
    const roomAbove = this.first === 0 || index - this.first >= margin;
    const roomBelow = end >= this.pieces.count || end - 1 - index >= margin;
    // Lines that are typed or pasted make the window longer. It is made
    // again once it holds twice the lines it is made with.
    const small = this.text.length <= 2 * (2 * WINDOW_RADIUS + 1);
    const inside = index >= this.first && index < end;
    if (this.ready && inside && roomAbove && roomBelow && small) return true;
    return this.make(index, reach);
  }

  // True when the line with the index `index` of the whole text is in the
  // window and cannot be changed (see `locked`).
  isLocked(index: number): boolean {
    return !!this.locked[index - this.first];
  }

  // A place of the window as a place in the whole text.
  private whole(pos: Pos): Pos {
    return { line: pos.line + this.first, col: pos.col };
  }

  // Opens a step, unless one is open. `before` is where the caret is now.
  start(before: Pos) {
    const at = this.whole(before);
    this.open ??= { id: this.nextId++, changes: [], before: at, after: at };
  }

  // Replaces `count` lines at position `at` of the window with the lines
  // `added`, as a change of the open step. A step is opened when none is.
  //
  // The lines at the start and at the end of the replaced lines that have
  // the same text before and after are left as they are. Enter at the
  // start of a line replaces that line with an empty line and the line
  // itself, and only puts one empty line in above it.
  //
  // A new line has the line break of the line it takes the place of. A
  // line that takes the place of no line has the line break of the last
  // replaced line, or with no replaced line that of the line above it.
  //
  // Typing changes the same line again and again. Such a change is not
  // remembered by itself: the change before it, which left that one line,
  // is updated to leave the new text.
  //
  // Nothing happens when one of the replaced lines cannot be changed, and
  // `refused` is true afterwards.
  replace(at: number, count: number, added: readonly string[]) {
    this.start({ line: at, col: 0 });
    for (let i = at; i < at + count; i++)
      if (this.locked[i]) return void (this.refused = true);
    const most = Math.min(count, added.length);
    let head = 0;
    while (head < most && this.text[at + head] === added[head]) head++;
    let tail = 0;
    while (
      tail < most - head &&
      this.text[at + count - 1 - tail] === added[added.length - 1 - tail]
    )
      tail++;
    const from = at + head;
    const removed = count - head - tail;
    const put = added.slice(head, added.length - tail);
    if (!removed && !put.length) return;
    const whole = this.first + from;

    // The line break of each new line, and the line of the saved file it
    // takes the place of.
    const spare = this.eols[from + removed - 1] ?? this.eols[from] ?? this.eol;
    const eols = put.map((_, i) => (i < removed ? this.eols[from + i] : spare));
    const origin = (i: number) => this.pieces.savedLine(whole + i + 1) ?? 0;
    const origins = put.map((_, i) => (i < removed ? origin(i) : 0));
    // Fewer new lines than replaced lines, as when two lines are joined:
    // the last new line is the first of the remaining replaced lines that
    // is a line of the saved file, when it is none itself.
    const lastPut = put.length - 1;
    if (put.length > 0 && put.length < removed && !origins[lastPut])
      for (let i = put.length; i < removed && !origins[lastPut]; i++)
        origins[lastPut] = origin(i);

    const after: Piece[] = [];
    for (let i = 0; i < put.length; i += PIECE_LINES)
      after.push(
        textPiece(
          put.slice(i, i + PIECE_LINES),
          eols.slice(i, i + PIECE_LINES),
          origins.slice(i, i + PIECE_LINES),
        ),
      );
    const was = this.text.slice(from, from + removed);
    const before = this.pieces.splice(whole, removed, after);
    this.text = this.text
      .slice(0, from)
      .concat(put, this.text.slice(from + removed));
    this.eols = this.eols
      .slice(0, from)
      .concat(eols, this.eols.slice(from + removed));
    this.locked = this.locked.slice(0, from).concat(
      put.map(() => false),
      this.locked.slice(from + removed),
    );

    const changes = this.open!.changes;
    const last = changes[changes.length - 1];
    const sameLine =
      last?.at === whole &&
      linesIn(last.after) === 1 &&
      removed === 1 &&
      put.length === 1;
    if (sameLine) last.after = after;
    else changes.push({ at: whole, before, after, was });
    this.onChange?.(whole, removed, put.length);
  }

  // Closes the open step. `after` is where the caret is now. A step that
  // changed nothing is not kept.
  //
  // A step of one change that left the lines with the text they had, as
  // when a character is typed and removed again, is taken back in the
  // pieces. The lines are then lines of the saved file again, if they were
  // before.
  finish(after: Pos) {
    const step = this.open;
    this.open = null;
    if (!step || !step.changes.length) return;
    const only = step.changes.length === 1 ? step.changes[0] : null;
    if (only && this.leftAsItWas(only)) {
      const lines = only.was.length;
      this.pieces.splice(only.at, lines, only.before);
      this.onChange?.(only.at, lines, lines);
      return;
    }
    this.close(step, this.whole(after));
  }

  // Keeps `step` as the step that is undone next. `after` is where the caret
  // is after it, as a place in the whole text.
  private close(step: Step, after: Pos) {
    step.after = after;
    this.done.push(step);
    this.undone = [];
    if (this.done.length > this.stepsKept) this.dropped = this.done.shift()!.id;
  }

  // Puts `text` in the place of the text from `from` up to `to`, for a key
  // that changes selected code. The selection can reach over any number of
  // lines, for example over the whole file, so the two places are places in
  // the whole text and the change is made in the pieces. Only the first and
  // the last of the replaced lines are read, for the parts of them that stay.
  // A `to.col` of infinity stands for the end of the last line, which is then
  // not read.
  //
  // `at` is where the caret is now, as a place of the window. With `typed`
  // true, what is typed afterwards belongs to the same step of undo.
  //
  // Returns where the caret goes, as `undo` does. Returns null when nothing
  // was changed, because a line whose part stays is not in memory, or cannot
  // be changed. `refused` is true in the second case.
  replaceText(
    at: Pos,
    from: Pos,
    to: Pos,
    text: string,
    typed: boolean,
  ): Pos | null {
    const lineAt = (index: number) => {
      const found = this.pieces.at(index);
      return found && this.read(found.piece, found.within);
    };
    const first = lineAt(from.line);
    const last = lineAt(to.line);
    const keepsHead = from.col > 0;
    const keepsTail = Number.isFinite(to.col);
    if ((keepsHead && !first) || (keepsTail && !last)) return null;
    const cannotChange =
      (keepsHead && first?.locked) || (keepsTail && last?.locked);
    if (cannotChange) {
      this.refused = true;
      return null;
    }
    const head = keepsHead ? first!.text.slice(0, from.col) : '';
    const tail = keepsTail ? last!.text.slice(to.col) : '';
    const lines = text.split(/\r?\n/);
    lines[0] = head + lines[0];
    const end = lines.length - 1;
    const caret = { line: from.line + end, col: lines[end].length };
    lines[end] += tail;

    // The first new line takes the place of the first replaced line. Its line
    // break is also that of the new lines after it, and the last new line has
    // the line break of the last replaced line.
    const eol = first?.eol ?? this.eol;
    const eols = lines.map((_, i) => (i === end ? (last?.eol ?? eol) : eol));
    const origin = this.pieces.savedLine(from.line + 1) ?? 0;
    const origins = lines.map((_, i) => (i === 0 ? origin : 0));
    const after: Piece[] = [];
    for (let i = 0; i < lines.length; i += PIECE_LINES)
      after.push(
        textPiece(
          lines.slice(i, i + PIECE_LINES),
          eols.slice(i, i + PIECE_LINES),
          origins.slice(i, i + PIECE_LINES),
        ),
      );

    this.finish(at);
    this.start(at);
    const step = this.open!;
    const count = to.line - from.line + 1;
    const before = this.pieces.splice(from.line, count, after);
    // The text of the replaced lines is not kept in `was`, because most of
    // them may not be in memory. `before` brings them back.
    step.changes.push({ at: from.line, before, after, was: [] });
    if (!typed) {
      this.open = null;
      this.close(step, caret);
    }
    this.onChange?.(from.line, count, lines.length);
    return this.moved(caret);
  }

  // True when the lines `change` left have the text of the lines it
  // replaced.
  private leftAsItWas(change: Change): boolean {
    if (linesIn(change.after) !== change.was.length) return false;
    let at = 0;
    for (const piece of change.after) {
      if (piece.kind !== 'text') return false;
      for (const line of piece.text)
        if (line !== change.was[at++]) return false;
    }
    return true;
  }

  // After an undo or a redo: notes that the caret goes to `to`, a place
  // in the whole text, and makes the window around it. Returns that place
  // as a place of the window. When the window cannot be made, `ready` is
  // false and the place returned is not one to use.
  private moved(to: Pos): Pos {
    this.target = { ...to };
    this.ready = false;
    if (!this.make(Math.min(to.line, this.pieces.count - 1)))
      return { line: 0, col: 0 };
    return { line: to.line - this.first, col: to.col };
  }

  // Takes back the last step and returns where the caret was before it,
  // or null when there is no step to take back. `at` is where the caret
  // is now. An open step is closed first.
  undo(at: Pos): Pos | null {
    this.finish(at);
    const step = this.done.pop();
    if (!step) return null;
    for (let i = step.changes.length - 1; i >= 0; i--) {
      const change = step.changes[i];
      const lines = linesIn(change.after);
      this.pieces.splice(change.at, lines, change.before);
      this.onChange?.(change.at, lines, linesIn(change.before));
    }
    this.undone.push(step);
    return this.moved(step.before);
  }

  // Makes the changes of the step that was undone last again and returns
  // where the caret was after it, or null when no step was undone.
  redo(at: Pos): Pos | null {
    this.finish(at);
    const step = this.undone.pop();
    if (!step) return null;
    for (const change of step.changes) {
      const lines = linesIn(change.before);
      this.pieces.splice(change.at, lines, change.after);
      this.onChange?.(change.at, lines, linesIn(change.after));
    }
    this.done.push(step);
    return this.moved(step.after);
  }

  // True while the text differs from the saved file: a step is done that
  // was not taken back, or the open step holds a change.
  get dirty(): boolean {
    const last = this.done[this.done.length - 1];
    const current = last ? last.id : this.dropped;
    return !!this.open?.changes.length || current !== 0;
  }
}
