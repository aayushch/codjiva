// Where the caret of the source view is in its file: the line, the column
// and the byte. SourceView.svelte works it out with the functions of this
// file and puts it in `app.caret`. FileTabs.svelte shows it at the right
// end of the row of file tabs.

// The place of the caret in the file at `path`.
//   - `line` is the line of the caret, counted from 1.
//   - `column` is the column the caret is drawn in, counted from 1 (see
//     `columnOf`).
//   - `byte` is how many bytes of the file are in front of the caret. It
//     is null for a file whose bytes are not all valid UTF-8, because the
//     text on screen does not say how many bytes such a file has.
export type CaretPlace = {
  path: string;
  line: number;
  column: number;
  byte: number | null;
};

// True for the first half of a character that a JavaScript string holds
// as two units, such as an emoji, when the second half follows it before
// position `end`.
function pairAt(text: string, at: number, end: number): boolean {
  const first = text.charCodeAt(at);
  if (first < 0xd800 || first > 0xdbff || at + 1 >= end) return false;
  const second = text.charCodeAt(at + 1);
  return second >= 0xdc00 && second <= 0xdfff;
}

// How many bytes the characters of `text` from position `from` up to, and
// without, position `to` take in a file that is written as UTF-8.
export function utf8Bytes(text: string, from = 0, to = text.length): number {
  let bytes = 0;
  for (let at = from; at < to; at++) {
    const code = text.charCodeAt(at);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (pairAt(text, at, to)) {
      bytes += 4;
      at++;
    } else bytes += 3;
  }
  return bytes;
}

// The column a caret in front of position `col` of the line `text` is
// drawn in, counted from 1. It is the column the margin line counts
// (`marginColumn` in the settings): a caret in column 81 is right behind
// 80 characters.
//   - A tab reaches to the next tab stop. The tab stops are `tabSize`
//     columns apart.
//   - A character that a JavaScript string holds as two units, such as an
//     emoji, is one column.
//   - Every other character is one column.
// A `col` behind the end of the line counts as the end of the line.
export function columnOf(text: string, col: number, tabSize: number): number {
  const end = Math.min(col, text.length);
  let columns = 0;
  for (let at = 0; at < end; at++) {
    if (text.charCodeAt(at) === 9) columns += tabSize - (columns % tabSize);
    else {
      columns++;
      if (pairAt(text, at, end)) at++;
    }
  }
  return columns + 1;
}

// Works out at which byte of a file a line starts, for a text that is held
// as a list of lines.
//
// Adding up the bytes of every line in front of the caret takes longer the
// further down the caret is. So the object remembers the line it was last
// asked about and the byte that line starts at. The next answer is
// counted from there, over the lines between the two. A caret that moves
// by a line, or stays in its line while the user types, therefore costs
// the bytes of one line at most.
export class LineStarts {
  // The list the remembered line belongs to, and how many bytes the line
  // break behind each of its lines has.
  private lines: readonly string[] | null = null;
  private breakBytes = 0;
  // The position of the remembered line in `lines`, counted from 0, and
  // how many bytes the lines in front of it take with their line breaks.
  private line = 0;
  private start = 0;

  // How many bytes the lines of `lines` in front of position `index`,
  // counted from 0, take in the file. `breakBytes` is how many bytes the
  // line break behind each line has.
  //
  // The count starts at the remembered line when `lines` is the list that
  // was asked about last, with the same `breakBytes`. It starts at the
  // first line for another list, and when `index` is nearer to the first
  // line than to the remembered line.
  of(lines: readonly string[], index: number, breakBytes: number): number {
    const to = Math.max(0, Math.min(index, lines.length));
    const same = lines === this.lines && breakBytes === this.breakBytes;
    if (!same || to < this.line - to) {
      this.lines = lines;
      this.breakBytes = breakBytes;
      this.line = 0;
      this.start = 0;
    }
    while (this.line < to)
      this.start += utf8Bytes(lines[this.line++]) + breakBytes;
    while (this.line > to)
      this.start -= utf8Bytes(lines[--this.line]) + breakBytes;
    return this.start;
  }

  // Called when lines of the list were changed in place, from position
  // `at` on, counted from 0. A remembered line behind `at` may start at
  // another byte now, so it is forgotten and the next count starts at the
  // first line. A remembered line at `at` or in front of it still starts
  // where it did.
  changed(at: number) {
    if (at >= this.line) return;
    this.line = 0;
    this.start = 0;
  }
}
