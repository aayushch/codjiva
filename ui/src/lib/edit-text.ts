// The text of a file while the user changes it in the source view
// (SourceView.svelte), kept apart from the component so that it can be
// tested.
//
// The text is a list of lines. A change replaces some lines of the list
// with other lines, so what a typed character costs does not grow with the
// length of the file.
//
// This file has three parts.
//   - `splitText` and `joinText` turn the text of a file into lines and
//     back, and keep what the lines do not hold: the kind of line break,
//     and whether the file ends with one.
//   - `EditBuffer` holds the lines, changes them, and remembers the
//     changes so that they can be undone.
//   - The functions at the end find words and indentation in a line. The
//     keys of the source view use them (edit-keys.ts).

import { replaceItems } from './replace-items';

// What a file has besides the text of its lines.
//   - `eol` is the line break `joinText` writes between two lines.
//   - `ownEol` is true when the file itself decides `eol`: the file has at
//     least one line break, and all its line breaks are of one kind.
//   - `finalNewline` is true when the file ends with a line break.
//   - `bom` is true when the file starts with a byte order mark, the
//     character U+FEFF that some editors on Windows write.
export type TextForm = {
  eol: '\n' | '\r\n';
  ownEol: boolean;
  finalNewline: boolean;
  bom: boolean;
};

// Turns the text of a file into its lines and its form. There is always
// at least one line: an empty file has one empty line.
//
// A file can have lines that end in "\r\n" and lines that end in "\n".
// `eol` is then the break most lines end in, and `ownEol` is false. A file
// without a line break has "\n" as `eol`, and `ownEol` is false too. With
// `ownEol` false, the code that saves the file can give `eol` another
// value (see `EditFile.settleLineBreak` in state/edits.svelte.ts).
// `joinText` writes every line with `eol`.
export function splitText(text: string): { lines: string[]; form: TextForm } {
  const bom = text.startsWith('﻿');
  const lines = (bom ? text.slice(1) : text).split('\n');
  // Every entry but the last one was followed by "\n". Such an entry that
  // ends in "\r" was followed by "\r\n".
  const breaks = lines.length - 1;
  let windows = 0;
  for (let i = 0; i < breaks; i++) {
    if (!lines[i].endsWith('\r')) continue;
    lines[i] = lines[i].slice(0, -1);
    windows++;
  }
  const finalNewline = breaks > 0 && lines[breaks] === '';
  if (finalNewline) lines.pop();
  return {
    lines,
    form: {
      eol: windows * 2 > breaks ? '\r\n' : '\n',
      ownEol: breaks > 0 && (windows === 0 || windows === breaks),
      finalNewline,
      bom,
    },
  };
}

// Turns lines back into the text of a file with the form `form`.
export function joinText(lines: readonly string[], form: TextForm): string {
  return (
    (form.bom ? '﻿' : '') +
    lines.join(form.eol) +
    (form.finalNewline ? form.eol : '')
  );
}

// A place in the text. `line` is the position of a line in the list of
// lines and `col` a position in the text of that line, both counted from
// 0. `col` counts the units of a JavaScript string, so a character such as
// an emoji takes two columns.
export type Pos = { line: number; col: number };

// What `Editor` (edit-keys.ts) needs of the lines it changes. `EditBuffer`
// has these for a file that is held as a list of all its lines.
// `WindowBuffer` (window-buffer.ts) has them for a large file, of which
// `lines` holds only the lines around the caret.
//   - `lines` is the lines the keys read. Only the buffer changes the list.
//   - `first` is the index of the first of them in the whole text.
//   - `hasAll` is true when `lines` is the whole text.
//   - `start` opens a step of undo unless one is open, `replace` changes
//     lines as a change of the open step, and `finish` closes the step.
//   - `undo` takes the last step back and `redo` makes it again. Both
//     return where the caret goes, or null when there is no such step.
export type LineBuffer = {
  readonly lines: readonly string[];
  readonly first: number;
  readonly hasAll: boolean;
  start(before: Pos): void;
  replace(at: number, count: number, added: readonly string[]): void;
  finish(after: Pos): void;
  undo(at: Pos): Pos | null;
  redo(at: Pos): Pos | null;
};

// How many steps the app lets one `EditBuffer` keep for undo (`stepsKept`).
// A step in which a few words were typed takes about 520 bytes, so the
// steps of one file take about 5 MB when there are this many. A step holds
// the lines it removed and the lines it added, so a step that pastes or
// deletes a long text is as large as that text.
export const UNDO_STEPS_KEPT = 10_000;

// One change: at position `at` of the list, the lines `removed` were
// replaced with the lines `added`.
type Change = { at: number; removed: string[]; added: string[] };

// What one undo takes back: some changes, and where the caret was before
// the first of them (`before`) and after the last (`after`). `id` is a
// number no other step of the buffer has.
type Step = { id: number; changes: Change[]; before: Pos; after: Pos };

// The lines of one file, and the changes that were made to them.
//
// Steps. Changes are collected in a step. `start` opens a step, every
// `replace` after it belongs to that step, and `finish` closes it. One
// `undo` takes back a whole step. A step can hold many changes: everything
// that is typed between entering and leaving the insert mode of the Vim
// keys is one step.
//
// How many steps are kept. At most `stepsKept` closed steps are kept. When
// one more is closed, the oldest is dropped, and what it changed can no
// longer be undone.
//
// Unsaved changes. `dirty` is true while the lines differ from the lines
// that were saved last. `markSaved` is called after a save. Undoing back
// to the saved lines makes `dirty` false again.
// The spaces and tabs at the end of a line.
const TRAILING = /[ \t]+$/;
// How many lines `EditBuffer.trimLineEnds` looks at for one change.
//
// Every change is reported to `onChange`, and the code that listens does
// work for each report: it sends the lines to the worker that colours them
// and updates the page. In a file where every other line ends with a
// space, one change for each such line is 20,000 reports for 40,000 lines,
// and the window did not answer for 290 ms (WebKit, a made-up file of 1.3
// MB). With blocks of 4,096 lines that file takes 10 reports.
//
// A change gives its lines to `Array.prototype.splice` as arguments, and an
// engine takes only so many arguments in one call (about 65,000 in
// WebKit). 4,096 is far below that.
//
// `applyHunks` in format.ts gives `EditBuffer.replace` at most this many
// lines in one call, for the same reason.
export const TRIM_BLOCK = 4096;

export class EditBuffer {
  readonly first = 0;
  readonly hasAll = true;
  // The lines as they are now. Only this class changes the list.
  readonly lines: string[];
  readonly form: TextForm;
  // Called after every change of `lines`, also by `undo` and `redo`: at
  // position `at`, `removed` lines were replaced with `added` lines. The
  // lines it names are only the ones that differ (see `splice`).
  onChange: ((at: number, removed: number, added: number) => void) | null =
    null;

  // The closed steps that can be undone, oldest first.
  private done: Step[] = [];
  // The steps that were undone and can be done again, oldest first.
  private undone: Step[] = [];
  // The step that collects changes now, or null.
  private open: Step | null = null;
  private nextId = 1;
  // The id of the step that was dropped last, or 0. With no step left to
  // undo, the lines are as that step left them.
  private dropped = 0;
  // The id of the step that was the last one when the lines were saved.
  private saved = 0;

  constructor(
    text: string,
    private readonly stepsKept: number,
  ) {
    const { lines, form } = splitText(text);
    this.lines = lines;
    this.form = form;
  }

  // The whole text, as it is written to the file.
  text(): string {
    return joinText(this.lines, this.form);
  }

  // Replaces `count` lines at position `at` with the lines `added`, and
  // reports the change to `onChange`.
  //
  // The report leaves out the lines at the start and at the end of the
  // replaced lines that have the same text before and after. Enter at the
  // start of a line replaces that line with an empty line and the line
  // itself, and is reported as one line added above it. `onChange` is not
  // called when no line differs.
  private splice(at: number, count: number, added: readonly string[]) {
    const most = Math.min(count, added.length);
    let head = 0;
    while (head < most && this.lines[at + head] === added[head]) head++;
    let tail = 0;
    while (
      tail < most - head &&
      this.lines[at + count - 1 - tail] === added[added.length - 1 - tail]
    )
      tail++;
    replaceItems(this.lines, at, count, added);
    const same = head + tail;
    if (count > same || added.length > same)
      this.onChange?.(at + head, count - same, added.length - same);
  }

  // Opens a step, unless one is open. `before` is where the caret is now.
  start(before: Pos) {
    this.open ??= {
      id: this.nextId++,
      changes: [],
      before: { ...before },
      after: { ...before },
    };
  }

  // Replaces `count` lines at position `at` with the lines `added`, as a
  // change of the open step. A step is opened when none is.
  //
  // Typing changes the same line again and again. Such a change is not
  // remembered by itself: the change before it, which left that one line,
  // is updated to leave the new text.
  replace(at: number, count: number, added: readonly string[]) {
    this.start({ line: at, col: 0 });
    const changes = this.open!.changes;
    const last = changes[changes.length - 1];
    const sameLine =
      last?.at === at &&
      last.added.length === 1 &&
      count === 1 &&
      added.length === 1;
    if (sameLine) last.added = [...added];
    else
      changes.push({
        at,
        removed: this.lines.slice(at, at + count),
        added: [...added],
      });
    this.splice(at, count, added);
  }

  // Closes the open step. `after` is where the caret is now. A step that
  // changed nothing is not kept.
  finish(after: Pos) {
    const step = this.open;
    this.open = null;
    if (!step) return;
    step.changes = step.changes.filter(
      (change) =>
        change.removed.length !== change.added.length ||
        change.removed.some((line, i) => line !== change.added[i]),
    );
    if (!step.changes.length) return;
    step.after = { ...after };
    this.done.push(step);
    this.undone = [];
    if (this.done.length > this.stepsKept) this.dropped = this.done.shift()!.id;
  }

  // Removes the spaces and tabs at the end of every line, as one step
  // that `undo` takes back as a whole. `at` is where the caret is now, and
  // an open step is closed first. Returns false, and keeps no step, when
  // no line ends with a space or a tab.
  //
  // The file is gone through in blocks of `TRIM_BLOCK` lines. In a block,
  // the lines from the first to the last one that ends with a space or a
  // tab are replaced in one change, so `onChange` is called at most once
  // for a block. It is then also told of the lines between those two that
  // did not change.
  trimLineEnds(at: Pos): boolean {
    this.finish(at);
    const lines = this.lines;
    let changed = false;
    for (let block = 0; block < lines.length; block += TRIM_BLOCK) {
      const end = Math.min(lines.length, block + TRIM_BLOCK);
      let from = block;
      while (from < end && !TRAILING.test(lines[from])) from++;
      if (from === end) continue;
      let to = end;
      while (!TRAILING.test(lines[to - 1])) to--;
      if (!changed) this.start(at);
      changed = true;
      this.replace(
        from,
        to - from,
        lines.slice(from, to).map((line) => line.replace(TRAILING, '')),
      );
    }
    if (!changed) return false;
    const col = Math.min(at.col, lines[at.line]?.length ?? 0);
    this.finish({ line: at.line, col });
    return true;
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
      this.splice(change.at, change.added.length, change.removed);
    }
    this.undone.push(step);
    return { ...step.before };
  }

  // Makes the changes of the step that was undone last again and returns
  // where the caret was after it, or null when no step was undone.
  redo(at: Pos): Pos | null {
    this.finish(at);
    const step = this.undone.pop();
    if (!step) return null;
    for (const change of step.changes)
      this.splice(change.at, change.removed.length, change.added);
    this.done.push(step);
    return { ...step.after };
  }

  // The id of the step the lines are at: the last step that is done.
  private get current(): number {
    const last = this.done[this.done.length - 1];
    return last ? last.id : this.dropped;
  }

  get dirty(): boolean {
    return !!this.open?.changes.length || this.current !== this.saved;
  }

  // Says that the lines are saved as they are now. `at` is where the
  // caret is. An open step is closed first.
  markSaved(at: Pos) {
    this.setSaved(this.savePoint(at));
  }

  // A save takes time, and the lines can change while it runs. So a save
  // is told to the buffer in two parts. `savePoint` is called when the
  // text is taken to be written, and returns a number that names the
  // lines as they are then. `at` is where the caret is, and an open step
  // is closed first. `setSaved` is called with that number when the text
  // has been written.
  savePoint(at: Pos): number {
    this.finish(at);
    return this.current;
  }
  setSaved(point: number) {
    this.saved = point;
  }
}

// ---- words and indentation

// The kinds of characters a word is made of, as the Vim editor sees them.
//   - 0: white space.
//   - 1: a letter, a digit or an underscore.
//   - 2: any other character, such as a bracket or an operator.
// A word is a run of characters of kind 1, or a run of characters of
// kind 2. The functions below take another such function for words that are
// divided in another way, as the Vim keys `W`, `B` and `E` see them.
const WORD_CHARACTER = /[\p{L}\p{N}_]/u;
export type KindOf = (character: string) => 0 | 1 | 2;
export function kindOf(character: string): 0 | 1 | 2 {
  if (character === ' ' || character === '\t') return 0;
  return WORD_CHARACTER.test(character) ? 1 : 2;
}

// The column after the run of characters of one kind that the character
// at `col` is in. `text` must have a character at `col`.
export function runEnd(text: string, col: number, kinds = kindOf): number {
  const kind = kinds(text[col]);
  let end = col + 1;
  while (end < text.length && kinds(text[end]) === kind) end++;
  return end;
}

// The column at which the run of characters of one kind starts that the
// character at `col` is in. `text` must have a character at `col`.
export function runStart(text: string, col: number, kinds = kindOf): number {
  const kind = kinds(text[col]);
  let start = col;
  while (start > 0 && kinds(text[start - 1]) === kind) start--;
  return start;
}

// The column of the next word of the line after `col`: the rest of the
// word at `col` is passed, and the white space after it. It is the length
// of the line when no word follows.
export function nextWordInLine(
  text: string,
  col: number,
  kinds = kindOf,
): number {
  let at = col;
  if (at < text.length && kinds(text[at]) !== 0) at = runEnd(text, at, kinds);
  while (at < text.length && kindOf(text[at]) === 0) at++;
  return at;
}

// The column of the first character of the line that is not white space.
// It is the length of the line when there is none.
export function firstNonBlank(text: string): number {
  let at = 0;
  while (at < text.length && kindOf(text[at]) === 0) at++;
  return at;
}

// The place the Vim key `w` goes to from `pos`: the start of the next
// word. An empty line counts as a word, and a line of white space is
// passed. From the last word of the file it is the last character.
export function wordForward(
  lines: readonly string[],
  pos: Pos,
  kinds = kindOf,
): Pos {
  const col = nextWordInLine(lines[pos.line], pos.col, kinds);
  if (col < lines[pos.line].length) return { line: pos.line, col };
  for (let line = pos.line + 1; line < lines.length; line++) {
    const first = firstNonBlank(lines[line]);
    if (first < lines[line].length || !lines[line].length)
      return { line, col: first };
  }
  const last = lines.length - 1;
  return { line: last, col: Math.max(0, lines[last].length - 1) };
}

// The place the Vim key `b` goes to from `pos`: the start of the word
// `pos` is in, or of the word before when `pos` is at the start of one.
// An empty line counts as a word. From the first word of the file it is
// the start of the file.
export function wordBackward(
  lines: readonly string[],
  pos: Pos,
  kinds = kindOf,
): Pos {
  let col = pos.col - 1;
  for (let line = pos.line; line >= 0; line--) {
    const text = lines[line];
    if (line !== pos.line) {
      if (!text.length) return { line, col: 0 };
      col = text.length - 1;
    }
    while (col >= 0 && kindOf(text[col]) === 0) col--;
    if (col >= 0) return { line, col: runStart(text, col, kinds) };
  }
  return { line: 0, col: 0 };
}

// The place the Vim key `e` goes to from `pos`: the last character of the
// word `pos` is in, or of the next word when `pos` is at the end of one.
// From the last word of the file it is the last character.
export function wordEnd(
  lines: readonly string[],
  pos: Pos,
  kinds = kindOf,
): Pos {
  let col = pos.col + 1;
  for (let line = pos.line; ; line++) {
    const text = lines[line];
    while (col < text.length && kindOf(text[col]) === 0) col++;
    if (col < text.length) return { line, col: runEnd(text, col, kinds) - 1 };
    if (line + 1 >= lines.length)
      return { line, col: Math.max(0, text.length - 1) };
    col = 0;
  }
}

// How many columns the character at `col` takes: 2 for a character that a
// JavaScript string holds as two units, such as an emoji, and 1 for any
// other. It is 0 at the end of the line.
export function widthAt(text: string, col: number): number {
  const code = text.codePointAt(col);
  if (code === undefined) return 0;
  return code > 0xffff ? 2 : 1;
}

// How many columns the character in front of `col` takes (see `widthAt`).
// It is 0 at the start of the line.
export function widthBefore(text: string, col: number): number {
  if (col <= 0) return 0;
  const second = text.charCodeAt(col - 1);
  const first = col > 1 ? text.charCodeAt(col - 2) : 0;
  const pair =
    second >= 0xdc00 && second <= 0xdfff && first >= 0xd800 && first <= 0xdbff;
  return pair ? 2 : 1;
}

// The white space a line starts with.
export function indentOf(text: string): string {
  return text.slice(0, firstNonBlank(text));
}

// One level of the indentation that a file with these lines uses, or null
// for a file without an indented line. It is a tab character when more of
// the indented lines start with a tab than with a space, and otherwise as
// many spaces as the least indented line starts with. Every line is read,
// so this is called once for a file and not for a key.
export function indentStep(lines: readonly string[]): string | null {
  let tabs = 0;
  let spaces = 0;
  let least = Infinity;
  for (const text of lines) {
    if (text[0] === '\t') tabs++;
    if (text[0] !== ' ') continue;
    const width = firstNonBlank(text);
    // A line of only spaces, and the one space in front of the lines of a
    // block comment, say nothing about the indentation.
    if (width === text.length || width < 2) continue;
    spaces++;
    least = Math.min(least, width);
  }
  if (tabs > spaces) return '\t';
  return Number.isFinite(least) ? ' '.repeat(least) : null;
}

// One level of indentation by the settings of the app: a tab character
// when `indentWith` is 'tabs', and otherwise `size` spaces. `size` is how
// far apart the tab stops are (`tabSizeOf` in lib/whitespace.ts).
export function indentBySetting(how: 'spaces' | 'tabs', size: number): string {
  return how === 'tabs' ? '\t' : ' '.repeat(size);
}
