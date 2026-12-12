// The text of a large file while the user changes it in
// LargeSourceView.svelte, kept apart from the component so that it can be
// tested.
//
// A large file is one of more than 2 MiB (see large-files.svelte.ts). The
// app does not hold such a file as one text, so its changed text is not a
// list of all lines, as it is for a smaller file (`EditBuffer` in
// edit-text.ts). It is a list of pieces, in the order they have in the
// text.
//   - A piece of the file is a run of lines of the saved file: the number
//     of its first line and how many lines it has. It holds no text.
//   - A piece of text holds lines the user typed, pasted or changed.
// A file without changes is one piece of the file. Typing in a line cuts
// that piece in two and puts a piece of text with the one changed line
// between them. What is kept in memory is as large as what the user
// changed, and not as large as the file.
//
// Pieces are never changed after they are made. A change of the text makes
// new pieces and puts them in the place of old ones (`Pieces.splice`), so
// the pieces a step of undo keeps stay as they were.
//
// Lines are counted from 0 where a name says "index" and from 1 where it
// says "line", as in the rest of the source view.

import type { SavePiece } from './ipc/types';

// The line break a line is written with when another line follows it.
export type Eol = '\n' | '\r\n';

// A run of lines of the saved file: `count` lines from the line with the
// index `first` on.
export type FilePiece = { kind: 'file'; first: number; count: number };

// Lines that are held in memory.
//   - `text` is the text of each line, without its line break.
//   - `eols` is the line break of each line.
//   - `from` says for each line which line of the saved file it took the
//     place of: the number of that line, counted from 1, or 0 for a line
//     the saved file does not have. The numbers that are not 0 rise.
export type TextPiece = {
  kind: 'text';
  text: readonly string[];
  eols: readonly Eol[];
  from: readonly number[];
  count: number;
};

export type Piece = FilePiece | TextPiece;

// The most lines one piece of text holds. Longer text is kept as several
// pieces.
//
// A change inside a piece of text makes new pieces from its lines, which
// copies the three lists of the piece. So this number bounds what one typed
// character costs in pasted text of any length: 0.05 to 0.08 ms in a piece
// of 4,096 lines (Node, measured by pieces.test.ts).
export const PIECE_LINES = 4096;

// The most pieces `Pieces.splice` gives to `Array.prototype.splice` as
// arguments in one call.
const SPLICE_MOST = 1024;

// A piece of text with the given lines. `from` is 0 for every line when it
// is left out.
export function textPiece(
  text: readonly string[],
  eols: readonly Eol[],
  from?: readonly number[],
): TextPiece {
  return {
    kind: 'text',
    text,
    eols,
    from: from ?? text.map(() => 0),
    count: text.length,
  };
}

// The lines of `piece` from position `from` up to, and without, position
// `to`, as a piece.
function part(piece: Piece, from: number, to: number): Piece {
  if (piece.kind === 'file')
    return { kind: 'file', first: piece.first + from, count: to - from };
  return textPiece(
    piece.text.slice(from, to),
    piece.eols.slice(from, to),
    piece.from.slice(from, to),
  );
}

// The two pieces as one, or null when they cannot be one piece: a piece of
// the file and a piece of text, two pieces of the file whose lines do not
// follow each other in the file, and two pieces of text that have more
// than PIECE_LINES lines together.
function joined(a: Piece, b: Piece): Piece | null {
  if (a.kind === 'file' && b.kind === 'file') {
    if (a.first + a.count !== b.first) return null;
    return { kind: 'file', first: a.first, count: a.count + b.count };
  }
  if (a.kind !== 'text' || b.kind !== 'text') return null;
  if (a.count + b.count > PIECE_LINES) return null;
  return textPiece(
    a.text.concat(b.text),
    a.eols.concat(b.eols),
    a.from.concat(b.from),
  );
}

// How many lines `pieces` have together.
export function linesIn(pieces: readonly Piece[]): number {
  let lines = 0;
  for (const piece of pieces) lines += piece.count;
  return lines;
}

export class Pieces {
  // How many lines the changed text has.
  count: number;
  // The pieces, in the order of the text. No piece is empty, and no two
  // neighbours could be one piece (see `joined`).
  private list: Piece[];
  // `starts[i]` is the index of the first line of `list[i]` in the changed
  // text. It has one entry more than `list`, which is `count`.
  private starts: number[];
  // The pieces of the file among `list`, as their positions in `list`, in
  // the order of the text. It is null after `list` changed, and made
  // again when it is asked for (`filePieces`).
  private files: number[] | null = null;

  // `savedLines` is how many lines the saved file has. `finalFeed` is true
  // when its last line ends with a line feed (`LinesInfo.finalFeed`).
  constructor(
    readonly savedLines: number,
    readonly finalFeed: boolean,
  ) {
    this.list = [{ kind: 'file', first: 0, count: savedLines }];
    this.starts = [0, savedLines];
    this.count = savedLines;
  }

  // How many pieces the text is made of.
  get length(): number {
    return this.list.length;
  }

  // True when the text is the saved file: one piece with all its lines.
  get untouched(): boolean {
    const only = this.list[0];
    return (
      this.list.length === 1 &&
      only.kind === 'file' &&
      only.first === 0 &&
      only.count === this.savedLines
    );
  }

  // The position in `list` of the piece that holds the line with the index
  // `index`. An index of `count` or more gives `list.length`.
  private pieceAt(index: number): number {
    if (index >= this.count) return this.list.length;
    let low = 0;
    let high = this.list.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if (this.starts[middle] <= index) low = middle;
      else high = middle - 1;
    }
    return low;
  }

  // Works out `starts` again from the piece at position `from` on.
  private resum(from: number) {
    this.starts.length = this.list.length + 1;
    let sum = from > 0 ? this.starts[from] : 0;
    for (let at = from; at < this.list.length; at++) {
      this.starts[at] = sum;
      sum += this.list[at].count;
    }
    this.starts[this.list.length] = sum;
    this.count = sum;
    this.files = null;
  }

  // Makes sure that a piece starts at the line with the index `index`, by
  // dividing the piece that holds that line in two if it has to. Returns
  // the position in `list` of the piece that starts there, which is
  // `list.length` for an index of `count`.
  private cut(index: number): number {
    const at = this.pieceAt(index);
    if (at === this.list.length || this.starts[at] === index) return at;
    const piece = this.list[at];
    const within = index - this.starts[at];
    this.list.splice(
      at,
      1,
      part(piece, 0, within),
      part(piece, within, piece.count),
    );
    this.resum(at);
    return at + 1;
  }

  // Replaces `count` lines from the index `at` on with the lines of
  // `put`, and returns the pieces that held the replaced lines. Putting
  // those pieces back in the place of the lines of `put` takes the change
  // back.
  //
  // The cost does not grow with the number of lines that are replaced or
  // put in. It grows with the number of pieces, because the places of the
  // pieces after the change are worked out again: 0.05 ms with 20,000
  // pieces and 0.26 ms with 100,000 (Node, measured by pieces.test.ts).
  splice(at: number, count: number, put: readonly Piece[]): Piece[] {
    const end = this.cut(at + count);
    const size = this.list.length;
    const start = this.cut(at);
    const stop = end + this.list.length - size;
    const removed = this.list.slice(start, stop);
    const kept = put.filter((piece) => piece.count > 0);
    // Neighbours that can be one piece are made one: the piece in front
    // of the change with the first new piece, the new pieces with each
    // other, and the last new piece with the piece after the change.
    const from = Math.max(0, start - 1);
    const run = [
      ...this.list.slice(from, start),
      ...kept,
      ...this.list.slice(stop, stop + 1),
    ];
    const made: Piece[] = [];
    for (const piece of run) {
      const last = made[made.length - 1];
      const one = last ? joined(last, piece) : null;
      if (one) made[made.length - 1] = one;
      else made.push(piece);
    }
    const until = Math.min(this.list.length, stop + 1);
    // A list of many pieces is not given to `Array.prototype.splice` as
    // arguments, because an engine takes only so many arguments (about
    // 65,000 in WebKit).
    if (made.length <= SPLICE_MOST)
      this.list.splice(from, until - from, ...made);
    else
      this.list = this.list.slice(0, from).concat(made, this.list.slice(until));
    this.resum(from);
    return removed;
  }

  // The pieces that hold the lines with the indexes `first` to `last`,
  // without `last`, each with the index of its first line in the changed
  // text. The first and the last of them can reach beyond those lines.
  over(first: number, last: number): { piece: Piece; start: number }[] {
    const found: { piece: Piece; start: number }[] = [];
    const end = Math.min(last, this.count);
    for (
      let at = this.pieceAt(Math.max(0, first));
      at < this.list.length && this.starts[at] < end;
      at++
    )
      found.push({ piece: this.list[at], start: this.starts[at] });
    return found;
  }

  // Where the line with the index `index` is: its piece, and its position
  // in that piece. Null for an index the text does not have.
  at(index: number): { piece: Piece; within: number } | null {
    if (index < 0 || index >= this.count) return null;
    const at = this.pieceAt(index);
    return { piece: this.list[at], within: index - this.starts[at] };
  }

  // ---- Which line of the saved file a line is (see edit-origin.ts, which
  // does the same for a smaller file). Lines are counted from 1 here.

  // The number in the saved file of line `line` of the changed text, or
  // null for a line the saved file does not have.
  savedLine(line: number): number | null {
    const found = this.at(line - 1);
    if (!found) return null;
    const { piece, within } = found;
    if (piece.kind === 'file') return piece.first + within + 1;
    return piece.from[within] || null;
  }

  // True when line `line` of the changed text is a line of the saved file
  // that was not changed. Only then are the columns the core gives for
  // that line the columns on screen. A line the user changed back to the
  // text it has in the saved file still counts as changed.
  untouchedLine(line: number): boolean {
    return this.at(line - 1)?.piece.kind === 'file';
  }

  // The positions in `list` of the pieces of the file.
  private filePieces(): number[] {
    if (this.files) return this.files;
    const files: number[] = [];
    this.list.forEach((piece, at) => {
      if (piece.kind === 'file') files.push(at);
    });
    return (this.files = files);
  }

  // The number in the changed text of line `line` of the saved file, or
  // null when that line is gone.
  //
  // The lines of the saved file keep their order in the changed text. So
  // the piece of the file that holds the line, or the last one in front
  // of the line, is found by halving. A line that is in no piece of the
  // file is looked for in the pieces of text between that piece and the
  // next piece of the file.
  shownLine(line: number): number | null {
    const index = line - 1;
    if (index < 0 || index >= this.savedLines) return null;
    const files = this.filePieces();
    let low = -1;
    let high = files.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      const piece = this.list[files[middle]] as FilePiece;
      if (piece.first <= index) low = middle;
      else high = middle - 1;
    }
    if (low >= 0) {
      const piece = this.list[files[low]] as FilePiece;
      if (index < piece.first + piece.count)
        return this.starts[files[low]] + index - piece.first + 1;
    }
    const from = low >= 0 ? files[low] + 1 : 0;
    const to = low + 1 < files.length ? files[low + 1] : this.list.length;
    for (let at = from; at < to; at++) {
      const within = (this.list[at] as TextPiece).from.indexOf(line);
      if (within >= 0) return this.starts[at] + within + 1;
    }
    return null;
  }

  // As `savedLine`, and for a line the saved file does not have, the
  // nearest line below it that the saved file has, or else the nearest
  // above. 1 when the changed text has no line of the saved file.
  savedLineNear(line: number): number {
    const start = Math.min(Math.max(1, line), this.count);
    const from = this.pieceAt(start - 1);
    for (let at = from; at < this.list.length; at++) {
      const piece = this.list[at];
      const within = at === from ? start - 1 - this.starts[at] : 0;
      if (piece.kind === 'file') return piece.first + within + 1;
      for (let i = within; i < piece.count; i++)
        if (piece.from[i]) return piece.from[i];
    }
    for (let at = Math.min(from, this.list.length - 1); at >= 0; at--) {
      const piece = this.list[at];
      const within =
        at === from ? start - 1 - this.starts[at] : piece.count - 1;
      if (piece.kind === 'file') return piece.first + within + 1;
      for (let i = within; i >= 0; i--) if (piece.from[i]) return piece.from[i];
    }
    return 1;
  }

  // As `shownLine`, and for a line that is gone, the nearest line of the
  // saved file below it that is still there, or else the nearest above.
  // 1 when no line of the saved file is left.
  shownLineNear(line: number): number {
    const wanted = Math.min(Math.max(1, line), this.savedLines);
    const exact = this.shownLine(wanted);
    if (exact != null) return exact;
    // The first line of the changed text that is a later line of the
    // saved file than `wanted`, and the last one that is an earlier line.
    let above = 0;
    for (let at = 0; at < this.list.length; at++) {
      const piece = this.list[at];
      if (piece.kind === 'file') {
        if (piece.first + 1 > wanted) return this.starts[at] + 1;
        above = this.starts[at] + piece.count;
        continue;
      }
      for (let i = 0; i < piece.count; i++) {
        const saved = piece.from[i];
        if (!saved) continue;
        if (saved > wanted) return this.starts[at] + i + 1;
        above = this.starts[at] + i + 1;
      }
    }
    return above || 1;
  }

  // ---- Saving

  // The changed text for `api.fileSavePieces`. `eol` is the line break
  // that is written after the last line of the saved file, when that line
  // has no line break in the file and is not the last line any more.
  //
  // The changed text ends with a line break exactly when the saved file
  // does (`finalFeed`), as the text of a smaller file does (`TextForm` in
  // edit-text.ts). So when the saved file has no line break at its end,
  // the last line of the changed text is written without one.
  forSave(eol: Eol): SavePiece[] {
    const out: SavePiece[] = [];
    const add = (text: string) => {
      const last = out[out.length - 1];
      if (last?.kind === 'text') last.text += text;
      else if (text) out.push({ kind: 'text', text });
    };
    this.list.forEach((piece, at) => {
      const isLast = at === this.list.length - 1;
      const bareEnd = isLast && !this.finalFeed;
      if (piece.kind === 'file') {
        const endsFile = piece.first + piece.count === this.savedLines;
        const hasBreak = this.finalFeed || !endsFile;
        out.push({
          kind: 'file',
          first: piece.first,
          lines: piece.count,
          bare: bareEnd && hasBreak,
        });
        if (!isLast && !hasBreak) add(eol);
        return;
      }
      let text = '';
      for (let i = 0; i < piece.count; i++) {
        text += piece.text[i];
        if (!bareEnd || i < piece.count - 1) text += piece.eols[i];
      }
      add(text);
    });
    return out;
  }

  // How many characters the pieces of text hold together, for the tests
  // that check what is kept in memory.
  get textLength(): number {
    let length = 0;
    for (const piece of this.list)
      if (piece.kind === 'text')
        for (const line of piece.text) length += line.length;
    return length;
  }
}
