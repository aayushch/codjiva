// What the keys that change a file do in the source view
// (SourceView.svelte), kept apart from the component so that it can be
// tested. `Editor` holds the caret and changes the lines of a buffer: an
// `EditBuffer` (edit-text.ts), or for a large file a `WindowBuffer`
// (window-buffer.ts).
//
// Two ways of editing. Which one is used depends on the setting
// `vimKeys`.
//   - With the Vim keys off, the user types into the line the caret is
//     in. `mode` is always "insert".
//   - With the Vim keys on, `mode` is "normal" or "insert", as in the Vim
//     editor. In the normal mode keys are commands (`key`). In the insert
//     mode the user types into the line, and Escape goes back to the
//     normal mode (`escape`).
//
// Typing. The component puts a text field on the line the caret is in.
// After every change of that field it calls `setLine` with the text of
// the field. The keys the field cannot handle by itself have a function
// each: `newline` for Enter, `joinPrevious` and `joinNext` for Backspace
// at the start and Delete at the end of a line, `tab` for the Tab key and
// `insertText` for pasted text. `replaceRange` is for every key that changes
// selected code.
//
// Indentation. A new line starts with the white space of the line it comes
// from, and is indented one level more inside a block (see `newline`). A
// closing bracket that is typed at the start of a line goes back to the
// indentation of the line that opened its block (see `setLine`).
//
// The commands of the normal mode. `{number}` in front of most of them repeats
// them, as in `3dd`.
//   - `h` `j` `k` `l` and the arrow keys move by one character or line.
//   - `w` `b` `e` move by words, and `W` `B` `E` by words that only white space
//     divides. `0` `^` `$` go to the start, to the first character that is not
//     white space, and to the end of the line. `gg` and `G` go to the first and
//     to the last line. `{` and `}` go to the next empty line above and below,
//     and `%` to the other one of two brackets.
//   - `f` and `F` with a character go to that character in the line, forward
//     and back. `t` and `T` stop in front of it. `;` repeats the last of them,
//     and `,` does so in the other direction.
//   - `i` `a` `I` `A` start typing at the caret, after it, at the first
//     character of the line that is not white space, and at the end of
//     the line. `o` and `O` open a line below and above and start typing
//     in it.
//   - `d` deletes, `c` deletes and starts typing, and `y` copies. Each is
//     followed by what it works on: one of the motions above, the same key
//     again for the line, or a text object. `iw` is the word at the caret, and
//     `i"` `i(` `i[` `i{` `i<` the text between two such characters. With `a`
//     in place of `i`, the characters are taken too, or the space beside the
//     word.
//   - `x` `X` `s` delete the character at the caret, the one in front of it,
//     and the one at the caret to start typing. `D` `C` do `d$` `c$`, and `S`
//     `Y` do `cc` `yy`.
//   - `r` with a character replaces the one at the caret, and `~` turns a
//     capital letter into a small one and back.
//   - `J` joins the line below to the end of the line of the caret.
//   - `>>` and `<<` indent the line more and less.
//   - `p` and `P` put what was deleted or copied last after and in front of the
//     caret. A line is put below and above the line of the caret.
//   - `.` makes the last change again.
//   - `u` takes the last change back, and Control with `r` makes it
//     again.
//   - `:` asks the component for a command line (see `exCommand`), and
//     Control with `d` or `u` asks it to move half a page.
// Any other key that types a character does nothing in the normal mode.
//
// How the keys are read is in vim-command.ts.

import {
  type EditBuffer,
  firstNonBlank,
  indentOf,
  kindOf,
  type LineBuffer,
  type Pos,
  widthAt,
  widthBefore,
} from './edit-text';
import {
  changesText,
  type CharacterSearch,
  joinedLines,
  matching,
  motionTarget,
  readCommand,
  type Span,
  spanOf,
  spanToDelete,
  textOf,
  type VimEdit,
} from './vim-command';

// What `Editor.key` answers.
//   - `used` is true when the key was a key of the editor. The component
//     then keeps the key from every other handler of the app.
//   - `ask` is set when the component has to do the rest: "command" to
//     show the command line, "halfPageDown" and "halfPageUp" to move the
//     caret by half of what the view shows, "locked" to tell the user
//     that the file cannot be changed (see `Editor.canEdit`), and "far" to tell
//     the user that the command needs lines of a large file that are too far
//     from the caret (see `LineBuffer.hasAll`).
export type KeyResult = {
  used: boolean;
  ask?: 'command' | 'halfPageDown' | 'halfPageUp' | 'locked' | 'far';
};

// What was deleted or copied last, for `p` and `P`. `linewise` is true
// when it is a whole line. Every `Editor` shares it, so what was copied in
// one file can be put into another.
let yanked: { text: string; linewise: boolean } | null = null;

// The last change, for `.`: its command, and what was typed after it until
// Escape, or null for a change that did not start typing. Every `Editor` shares
// it.
let lastChange: { command: VimEdit; typed: string | null } | null = null;

// The brackets that open a block, and the ones that close it, in the same
// order.
const OPENERS = '([{';
const CLOSERS = ')]}';

// The arrow keys, as the letters that move the same way.
const ARROWS: Record<string, string> = {
  ArrowLeft: 'h',
  ArrowDown: 'j',
  ArrowUp: 'k',
  ArrowRight: 'l',
};

export class Editor<Buffer extends LineBuffer = EditBuffer> {
  mode: 'normal' | 'insert';
  // Where the caret is. In the normal mode it is on a character, so `col`
  // is less than the length of the line, or 0 in an empty line. In the
  // insert mode it is between two characters, and `col` can be the length
  // of the line.
  pos: Pos;
  // The keys typed so far of a command of the normal mode that is not
  // complete, such as "d" before "dw". Empty when the next key starts a
  // command.
  pending = '';
  // False for a file that cannot be changed. The commands of the normal
  // mode that change the text then do nothing, and `key` answers with
  // `ask` set to "locked". The component does not call the functions for
  // typing for such a file.
  canEdit = true;
  // True while the Vim keys are on (see `setVim`).
  vim: boolean;
  // One level of indentation, for `>>` and `<<`: the text that is added, and
  // how many spaces are removed from a line that is indented with spaces. The
  // component sets it.
  indent = { text: '  ', width: 2 };
  // True for a file in which a line that ends with a colon opens a block, as
  // in Python. The component sets it.
  colonOpensBlock = false;
  // The last `f`, `F`, `t` or `T`, for `;` and `,`.
  private search: CharacterSearch | null = null;
  // True once the command that runs has changed the text or started typing.
  private didChange = false;
  // Where typing started, as a place in the whole text, for `.`.
  private typedFrom: Pos = { line: 0, col: 0 };
  // The column `j` and `k` try to keep. `$` sets it to infinity, so that
  // the caret stays at the end of every line it comes to.
  private wantCol = 0;

  constructor(
    readonly buffer: Buffer,
    vim: boolean,
    pos: Pos,
  ) {
    this.vim = vim;
    this.mode = vim ? 'normal' : 'insert';
    this.pos = { line: 0, col: 0 };
    this.place(pos);
  }

  // What was deleted or copied last (see `yanked`).
  get register(): { text: string; linewise: boolean } | null {
    return yanked;
  }
  set register(value: { text: string; linewise: boolean } | null) {
    yanked = value;
  }

  // Turns the Vim keys on or off, when the user changes the setting. With
  // the keys on, the editor is in the normal mode afterwards, and with
  // them off in the insert mode. The step that collects what was typed is
  // closed.
  setVim(on: boolean) {
    if (on === this.vim) return;
    this.buffer.finish(this.pos);
    this.vim = on;
    this.pending = '';
    this.mode = on ? 'normal' : 'insert';
    this.place(this.pos);
  }

  private get lines(): readonly string[] {
    return this.buffer.lines;
  }

  private get text(): string {
    return this.lines[this.pos.line];
  }

  // The greatest column the caret can have in a line with this text.
  private lastCol(text: string): number {
    if (this.mode === 'insert') return text.length;
    return Math.max(0, text.length - widthBefore(text, text.length));
  }

  // Puts the caret at `pos`, or at the nearest place the caret can be:
  // on a line that exists, at a column the line has, and not in the
  // middle of a character that takes two columns.
  place(pos: Pos) {
    const line = Math.max(0, Math.min(pos.line, this.lines.length - 1));
    const text = this.lines[line];
    let col = Math.max(0, Math.min(pos.col, this.lastCol(text)));
    if (col < text.length && widthBefore(text, col + 1) === 2) col--;
    this.pos = { line, col };
    this.wantCol = col;
  }

  // Puts the caret on line `line`, at the column `j` and `k` keep.
  private toLine(line: number) {
    const want = this.wantCol;
    this.place({ line, col: want });
    this.wantCol = want;
  }

  // Replaces the text of the line of the caret.
  private setText(text: string) {
    this.buffer.replace(this.pos.line, 1, [text]);
  }

  // ---- typing (the insert mode, and editing without the Vim keys)

  // The text field of the line of the caret now holds `text`, and its
  // caret is at `col`.
  //
  // Without the Vim keys, one undo takes back a word. The step that
  // collects the changes is closed in front of the first white space
  // that is typed after other characters. With the Vim keys, everything
  // typed until Escape is one step.
  //
  // A closing bracket that was typed as the first character of its line is
  // moved to where its block began (see `outdented`).
  setLine(text: string, col: number) {
    const old = this.text;
    const typedOne = text.length === old.length + 1;
    const typedSpace =
      typedOne &&
      col > 1 &&
      kindOf(text[col - 1]) === 0 &&
      kindOf(text[col - 2]) !== 0;
    if (!this.vim && typedSpace) this.buffer.finish(this.pos);
    this.buffer.start(this.pos);
    this.setText(text);
    this.place({ line: this.pos.line, col });
    if (typedOne) this.outdent();
  }

  // After a closing bracket was typed as the first character of its line: gives
  // the line the indentation of the line with the bracket that opens the block,
  // when that is less than it has. Without such a bracket the line stays as it
  // is.
  private outdent() {
    const { line, col } = this.pos;
    const text = this.text;
    const first = firstNonBlank(text);
    const typedCloser = col === first + 1 && CLOSERS.includes(text[first]);
    if (!typedCloser) return;
    const open = matching(this.lines, { line, col: first });
    if (!open || open.line === line) return;
    const indent = indentOf(this.lines[open.line]);
    if (indent.length >= first) return;
    this.setText(indent + text.slice(first));
    this.place({ line, col: indent.length + 1 });
  }

  // True when a line that ends with `text` opens a block: its last character
  // that is not white space is an opening bracket, or a colon in a file where a
  // colon opens a block. A comment at the end of the line is not looked for.
  private opensBlock(text: string): boolean {
    const last = text.trimEnd().slice(-1);
    if (!last) return false;
    return OPENERS.includes(last) || (last === ':' && this.colonOpensBlock);
  }

  // Enter: the line is divided at the caret. The new line starts with
  // the white space the line of the caret starts with.
  //   - After a line that opens a block (`opensBlock`), the new line is
  //     indented one level more.
  //   - Between a bracket and the bracket that closes it, as in `{|}`, the
  //     closing bracket also gets a line of its own, with the indentation of
  //     the first line. The caret is on the line between the two.
  newline() {
    this.buffer.start(this.pos);
    const { line, col } = this.pos;
    const before = this.text.slice(0, col);
    const after = this.text.slice(col);
    const indent = indentOf(this.text).slice(0, col);
    let inner = indent;
    if (this.opensBlock(before)) inner += this.indent.text;
    const rest = after.trimStart();
    const opener = before.trimEnd().slice(-1);
    const closesIt =
      inner !== indent &&
      rest !== '' &&
      rest[0] === CLOSERS[OPENERS.indexOf(opener)];
    if (closesIt) this.buffer.replace(line, 1, [before, inner, indent + rest]);
    else this.buffer.replace(line, 1, [before, inner + after]);
    this.place({ line: line + 1, col: inner.length });
    if (!this.vim) this.buffer.finish(this.pos);
  }

  // Backspace at the start of a line: the line is joined to the end of
  // the line above it. Returns false on the first line, where there is
  // nothing to join.
  joinPrevious(): boolean {
    const { line } = this.pos;
    if (line === 0) return false;
    this.buffer.start(this.pos);
    const above = this.lines[line - 1];
    this.buffer.replace(line - 1, 2, [above + this.text]);
    this.place({ line: line - 1, col: above.length });
    return true;
  }

  // Delete at the end of a line: the line below is joined to it. Returns
  // false on the last line.
  joinNext(): boolean {
    const { line } = this.pos;
    if (line + 1 >= this.lines.length) return false;
    this.buffer.start(this.pos);
    this.buffer.replace(line, 2, [this.text + this.lines[line + 1]]);
    return true;
  }

  // Puts `text` in at the caret, as pasted text is. `text` can have
  // several lines.
  insertText(text: string) {
    this.buffer.start(this.pos);
    const { line, col } = this.pos;
    const pieces = text.split(/\r?\n/);
    const last = pieces.length - 1;
    const rest = this.text.slice(col);
    const endCol = pieces[last].length;
    pieces[0] = this.text.slice(0, col) + pieces[0];
    pieces[last] += rest;
    this.buffer.replace(line, 1, pieces);
    this.place({
      line: line + last,
      col: last ? endCol : col + endCol,
    });
  }

  // Puts `text` in the place of the text from `from` up to `to`, for a key
  // that deletes, replaces, cuts or pastes over selected code. `text` can be
  // empty and can have several lines. The caret goes to the end of `text`.
  //
  // One undo brings the replaced text back. With `typed` true, `text` is a
  // character the user typed, and what is typed after it belongs to the same
  // step of undo. In the insert mode of the Vim keys, everything up to Escape
  // is one step.
  replaceRange(from: Pos, to: Pos, text: string, typed = false) {
    const oneStep = this.vim && this.mode === 'insert';
    if (!oneStep) this.buffer.finish(this.pos);
    this.buffer.start(this.pos);
    const head = this.lines[from.line].slice(0, from.col);
    const tail = this.lines[to.line].slice(to.col);
    const pieces = text.split(/\r?\n/);
    const last = pieces.length - 1;
    pieces[0] = head + pieces[0];
    const col = pieces[last].length;
    pieces[last] += tail;
    this.buffer.replace(from.line, to.line - from.line + 1, pieces);
    this.place({ line: from.line + last, col });
    if (!oneStep && !typed) this.buffer.finish(this.pos);
  }

  // Makes the changes of a completion the user chose (see `LspCompletion`
  // in ipc/types.ts). On the line of the caret, the characters from
  // `column` up to `endColumn` are replaced with `text`, and the caret
  // goes to the end of `text`. Each entry of `extra` is one more change
  // somewhere else in the text, such as the line that imports what was
  // completed. The lines of `extra` are counted from 1.
  //
  // All of it is one step of undo. Without the Vim keys, what the user
  // typed in front of the completion is a step of its own, so one undo
  // brings back the typed letters.
  //
  // The changes are made from the last place in the text to the first.
  // A change then never moves a place where a change is still to be
  // made. A change in front of the caret moves the caret with its text.
  // An entry of `extra` that names a line the text does not have is left
  // out.
  complete(
    column: number,
    endColumn: number,
    text: string,
    extra: readonly {
      line: number;
      column: number;
      endLine: number;
      endColumn: number;
      text: string;
    }[],
  ) {
    if (!this.vim) this.buffer.finish(this.pos);
    this.buffer.start(this.pos);
    const caretLine = this.pos.line;
    const changes = extra.map((one) => ({
      line: one.line - 1,
      column: one.column,
      endLine: one.endLine - 1,
      endColumn: one.endColumn,
      text: one.text,
      main: false,
    }));
    changes.push({
      line: caretLine,
      column,
      endLine: caretLine,
      endColumn,
      text,
      main: true,
    });
    changes.sort((a, b) => b.line - a.line || b.column - a.column);
    // Where the caret goes. It is set by the change on the line of the
    // caret, and every change made after that one, which is in front of
    // it in the text, moves it.
    let caret: Pos | null = null;
    for (const change of changes) {
      const known =
        change.line >= 0 &&
        change.line <= change.endLine &&
        change.endLine < this.lines.length;
      if (!known) continue;
      const before = this.lines[change.line].slice(0, change.column);
      const after = this.lines[change.endLine].slice(change.endColumn);
      const pieces = change.text.split(/\r?\n/);
      const last = pieces.length - 1;
      // The column after the last character of `change.text` in the
      // line it ends on.
      let textEnd = pieces[last].length;
      if (last === 0) textEnd += before.length;
      pieces[0] = before + pieces[0];
      pieces[last] += after;
      this.buffer.replace(
        change.line,
        change.endLine - change.line + 1,
        pieces,
      );
      if (change.main) {
        caret = { line: change.line + last, col: textEnd };
        continue;
      }
      if (!caret || change.endLine > caret.line) continue;
      // The caret was on the last line of this change, behind the
      // characters it replaced: it keeps its distance from them.
      if (change.endLine === caret.line)
        caret.col = textEnd + caret.col - change.endColumn;
      caret.line += last - (change.endLine - change.line);
    }
    if (caret) this.place(caret);
    if (!this.vim) this.buffer.finish(this.pos);
  }

  // The Tab key: puts in `step`, which is a tab character or the spaces
  // of one level of indentation (see `tabStep` in SourceView.svelte).
  // Spaces are added up to the next column that is a multiple of their
  // number.
  tab(step: string) {
    const width = step.length;
    this.insertText(
      step === '\t' ? step : ' '.repeat(width - (this.pos.col % width)),
    );
  }

  // The caret was put somewhere else with the mouse or with an arrow key
  // while typing. The step that collects the changes is closed, so that
  // an undo takes back what was typed at one place.
  moveTyping(pos: Pos) {
    this.buffer.finish(this.pos);
    this.place(pos);
  }

  // Escape while typing with the Vim keys: back to the normal mode. The
  // caret goes one character to the left, as in Vim.
  escape() {
    if (!this.vim || this.mode !== 'insert') return;
    if (lastChange) {
      lastChange.typed = this.typedText();
      this.typeAgain(lastChange.command, lastChange.typed);
    }
    const col = this.pos.col - widthBefore(this.text, this.pos.col);
    this.mode = 'normal';
    this.place({ line: this.pos.line, col });
    this.buffer.finish(this.pos);
  }

  // With a count in front of the key that started typing, as in `3ix` or `3ox`,
  // what was typed is put in as many times, or on as many new lines.
  private typeAgain({ operator, name, count }: VimEdit, typed: string) {
    const more = (count ?? 1) - 1;
    if (operator || more < 1) return;
    if ('iaIA'.includes(name)) this.insertText(typed.repeat(more));
    if (!'oO'.includes(name)) return;
    const { line } = this.pos;
    const opened = this.lines.slice(
      this.typedFrom.line - this.buffer.first,
      line + 1,
    );
    const lines: string[] = [];
    for (let i = 0; i < more; i++) lines.push(...opened);
    this.buffer.replace(line + 1, 0, lines);
    const last = lines[lines.length - 1];
    this.place({ line: line + lines.length, col: last.length });
  }

  // What was typed since typing started, from that place up to the caret. It is
  // empty when the caret is in front of that place.
  private typedText(): string {
    const { line, col } = this.typedFrom;
    const from = { line: line - this.buffer.first, col };
    const to = this.pos;
    const isGone = from.line < 0 || from.line > to.line;
    const isBack = from.line === to.line && from.col > to.col;
    if (isGone || isBack) return '';
    return textOf(this.lines, { from, to, linewise: false });
  }

  // Takes the last step back. Returns false when there is none.
  undo(): boolean {
    const to = this.buffer.undo(this.pos);
    if (to) this.place(to);
    return !!to;
  }

  // Makes the step that was taken back last again.
  redo(): boolean {
    const to = this.buffer.redo(this.pos);
    if (to) this.place(to);
    return !!to;
  }

  // ---- the normal mode of the Vim keys

  // Handles one key of the normal mode. `key` is the `key` of a keyboard
  // event, so a capital letter is the letter typed with Shift. `control`
  // is true when the Control key is held. `count` is the digits that were typed
  // in front of the key. The caller leaves out every key that is typed with Alt
  // or Command held.
  key(key: string, control = false, count = ''): KeyResult {
    if (this.mode !== 'normal') return { used: false };
    if (key === 'Escape') {
      const used = this.pending !== '';
      this.pending = '';
      return { used };
    }
    const letter = this.pending ? key : (ARROWS[key] ?? key);
    // A key with a longer name, such as Shift, is not a command.
    if ([...letter].length !== 1) return { used: false };
    if (control) {
      const first = !this.pending;
      this.pending = '';
      if (first && key === 'r') return this.did(() => this.redo());
      if (first && key === 'd') return { used: true, ask: 'halfPageDown' };
      if (first && key === 'u') return { used: true, ask: 'halfPageUp' };
      return { used: false };
    }
    const typed = (this.pending || count) + letter;
    const command = readCommand(typed);
    this.pending = command === 'more' ? typed : '';
    if (command === 'more' || !command) return { used: true };
    const changes = changesText(command);
    if (!this.canEdit && changes) return { used: true, ask: 'locked' };
    if (command.name === '.') return this.again(command.count);
    this.didChange = false;
    const result = this.run(command);
    // A command that found nothing to change is not what `.` repeats.
    if (changes && this.didChange) lastChange = { command, typed: null };
    return result;
  }

  // How many lines from the caret the command needs at most whose keys are
  // typed so far, going by its counts. `count` is the digits typed in front of
  // the next key.
  reach(count = ''): number {
    const counts = (this.pending || count).match(/\d+/g) ?? [];
    return counts.reduce((all, one) => all * Number(one), 1);
  }

  private did(run: () => void): KeyResult {
    run();
    return { used: true };
  }

  // `.`: makes the last change again, at the caret. `count` takes the place of
  // the count it had, also for the next `.`.
  private again(count: number | null): KeyResult {
    if (!lastChange) return { used: true };
    if (count != null) lastChange.command = { ...lastChange.command, count };
    const { command, typed } = lastChange;
    const result = this.run(command);
    if (this.mode === 'insert') {
      if (typed) this.insertText(typed);
      this.escape();
    }
    return result;
  }

  // Runs a command.
  private run(command: VimEdit): KeyResult {
    const { name, count, character } = command;
    if ('fFtT'.includes(name)) this.search = { name, character };
    if (command.operator) return this.operate(command);
    const { line, col } = this.pos;
    const text = this.text;
    const last = this.lines.length - 1;
    const times = count ?? 1;
    switch (name) {
      case 'j':
        this.toLine(line + times);
        break;
      case 'k':
        this.toLine(line - times);
        break;
      case 'gg':
        this.place({ line: 0, col: firstNonBlank(this.lines[0]) });
        break;
      case 'G':
        this.place({ line: last, col: firstNonBlank(this.lines[last]) });
        break;
      case 'i':
        this.type(col);
        break;
      case 'a':
        this.type(col + widthAt(text, col));
        break;
      case 'I':
        this.type(firstNonBlank(text));
        break;
      case 'A':
        this.type(text.length);
        break;
      case 'o':
        this.openLine(line + 1);
        break;
      case 'O':
        this.openLine(line);
        break;
      case 'r':
        this.replaceCharacters(times, character);
        break;
      case '~':
        this.turnCase(times);
        break;
      case 'J': {
        // `J` and `2J` both join two lines.
        const lines = Math.max(2, times);
        if (this.isFar(line + lines)) return { used: true, ask: 'far' };
        this.joinBelow(lines);
        break;
      }
      case 'p':
        this.change(() => this.put(true));
        break;
      case 'P':
        this.change(() => this.put(false));
        break;
      case 'u':
        for (let i = 0; i < times; i++) if (!this.undo()) break;
        break;
      case ':':
        return { used: true, ask: 'command' };
      default: {
        const target = motionTarget(this.lines, this.pos, command, this.search);
        if (!target) return this.notFound(name);
        this.place(target.pos);
        if (name === '$') this.wantCol = Infinity;
      }
    }
    return { used: true };
  }

  // True when the line `line` is below the lines the buffer has, but not below
  // the end of the text.
  private isFar(line: number): boolean {
    return !this.buffer.hasAll && line > this.lines.length;
  }

  // The answer for a bracket that was not found. In a large file it may be in
  // lines that are not near the caret.
  private notFound(name: string): KeyResult {
    const needsBracket = name === '%' || /^[ia][^w"'`]$/.test(name);
    if (needsBracket && !this.buffer.hasAll) return { used: true, ask: 'far' };
    return { used: true };
  }

  // Runs a command with an operator (see vim-command.ts).
  private operate(command: VimEdit): KeyResult {
    const { operator, name, count } = command;
    const { line, col } = this.pos;
    if (name === 'line' && this.isFar(line + (count ?? 1)))
      return { used: true, ask: 'far' };
    const found = spanOf(this.lines, this.pos, command, this.search);
    if (!found) return this.notFound(name);
    const span = operator === 'd' ? spanToDelete(this.lines, found) : found;
    if (operator === '>' || operator === '<') {
      this.change(() => this.shift(span, operator === '>'));
      return { used: true };
    }
    const { from, linewise } = span;
    const picked = textOf(this.lines, span);
    if (picked || linewise) this.register = { text: picked, linewise };
    if (operator === 'y') {
      // After `yj` the caret keeps its column, and after `yi{` it goes to the
      // start of the lines.
      const keepsColumn = linewise && name.length < 2;
      const isLine = linewise && name === 'line';
      this.place(keepsColumn || isLine ? { line: from.line, col } : from);
    } else if (operator === 'd') {
      if (picked || linewise) this.change(() => this.remove(span));
    } else {
      this.buffer.start(this.pos);
      if (linewise) {
        const indent = indentOf(this.lines[from.line]);
        this.buffer.replace(from.line, span.to.line - from.line + 1, [indent]);
        this.place({ line: from.line, col: indent.length });
        this.type(indent.length);
      } else {
        this.remove(span);
        this.type(from.col);
      }
    }
    return { used: true };
  }

  // Removes the text of `span`. The caret goes to where it was. The only lines
  // of a file are replaced by an empty one, because a file has at least one
  // line.
  private remove({ from, to, linewise }: Span) {
    const count = to.line - from.line + 1;
    if (!linewise) {
      const head = this.lines[from.line].slice(0, from.col);
      const tail = this.lines[to.line].slice(to.col);
      this.buffer.replace(from.line, count, [head + tail]);
      this.place(from);
      return;
    }
    const isAll = count === this.lines.length;
    this.buffer.replace(from.line, count, isAll ? [''] : []);
    const next = Math.min(from.line, this.lines.length - 1);
    this.place({ line: next, col: firstNonBlank(this.lines[next]) });
  }

  // `>` and `<`: indents the lines of `span` one level more, or one level less.
  // An empty line stays empty.
  private shift({ from, to }: Span, more: boolean) {
    const { text: step, width } = this.indent;
    const spaces = new RegExp(`^(\\t| {1,${width}})`);
    const shifted = this.lines.slice(from.line, to.line + 1).map((line) => {
      if (more) return line && step + line;
      return line.replace(spaces, '');
    });
    this.buffer.replace(from.line, shifted.length, shifted);
    this.place({ line: from.line, col: firstNonBlank(shifted[0]) });
  }

  // `r`: replaces `times` characters from the caret on with `character`, and
  // puts the caret on the last of them. Nothing happens when the line has fewer
  // characters there.
  private replaceCharacters(times: number, character: string) {
    const { line, col } = this.pos;
    const text = this.text;
    const left = [...text.slice(col)];
    if (left.length < times) return;
    const put = character.repeat(times);
    this.change(() => {
      this.setText(text.slice(0, col) + put + left.slice(times).join(''));
      this.place({ line, col: col + put.length - character.length });
    });
  }

  // `~`: turns `times` capital letters into small ones and the other way round,
  // and puts the caret after them.
  private turnCase(times: number) {
    const { line, col } = this.pos;
    const text = this.text;
    const left = [...text.slice(col)];
    const turned = left.slice(0, times).map((one) => {
      const small = one.toLowerCase();
      return one === small ? one.toUpperCase() : small;
    });
    if (!turned.length) return;
    const put = turned.join('');
    this.change(() => {
      this.setText(text.slice(0, col) + put + left.slice(times).join(''));
      this.place({ line, col: col + put.length });
    });
  }

  // Runs `edit` as one step of its own.
  private change(edit: () => void) {
    this.didChange = true;
    this.buffer.start(this.pos);
    edit();
    this.buffer.finish(this.pos);
  }

  // Starts typing at column `col` of the line of the caret. The step
  // that is open then stays open until Escape.
  private type(col: number) {
    this.buffer.start(this.pos);
    this.mode = 'insert';
    this.place({ line: this.pos.line, col });
    this.noteTyping();
  }

  // Notes that typing starts at the caret (see `typedText`).
  private noteTyping() {
    this.didChange = true;
    const { line, col } = this.pos;
    this.typedFrom = { line: line + this.buffer.first, col };
  }

  // `o` and `O`: puts a new line in at position `at` and starts typing
  // in it. The new line starts with the white space the line of the
  // caret starts with. It is indented one level more inside a block:
  //   - below a line that opens a block (`opensBlock`),
  //   - above a line that starts with a closing bracket.
  private openLine(at: number) {
    this.buffer.start(this.pos);
    const text = this.text;
    const isBelow = at > this.pos.line;
    const first = text[firstNonBlank(text)] ?? '';
    const isInside = isBelow
      ? this.opensBlock(text)
      : first !== '' && CLOSERS.includes(first);
    let indent = indentOf(text);
    if (isInside) indent += this.indent.text;
    this.buffer.replace(at, 0, [indent]);
    this.mode = 'insert';
    this.place({ line: at, col: indent.length });
    this.noteTyping();
  }

  // `J`: joins `count` lines from the line of the caret on, as the Vim editor
  // does it (see `joinedLines`). The caret goes to where the last of them was
  // added. Nothing happens on the last line.
  private joinBelow(count: number) {
    const { line } = this.pos;
    const lines = this.lines.slice(line, line + count);
    if (lines.length < 2) return;
    const { text, col } = joinedLines(lines);
    this.change(() => {
      this.buffer.replace(line, lines.length, [text]);
      this.place({ line, col });
    });
  }

  // `p` (`after` true) and `P` (`after` false): puts in what was deleted
  // or copied last.
  //   - Whole lines are put below or above the line of the caret, and
  //     the caret goes to the first character of the first of them that is not
  //     white space.
  //   - Other text is put after or in front of the character at the
  //     caret, and the caret goes to its last character. With a line break in
  //     it, the caret goes to its first character.
  private put(after: boolean) {
    const kept = this.register;
    if (!kept) return;
    const { line, col } = this.pos;
    if (kept.linewise) {
      const at = after ? line + 1 : line;
      const lines = kept.text.split('\n');
      this.buffer.replace(at, 0, lines);
      this.place({ line: at, col: firstNonBlank(lines[0]) });
      return;
    }
    const text = this.text;
    const at = after ? col + widthAt(text, col) : col;
    const put = (text.slice(0, at) + kept.text + text.slice(at)).split('\n');
    this.buffer.replace(line, 1, put);
    const isOneLine = put.length === 1;
    this.place({ line, col: isOneLine ? at + kept.text.length - 1 : at });
  }
}

// A command that is typed after `:` (see QuickOpen.svelte).
//   - "write" saves the file.
//   - "quit" closes the tab of the file. With changes that are not saved
//     it does so only with `force`, and those changes are then dropped.
//   - "writeQuit" saves the file and then closes its tab.
//   - "line" goes to the line with the number `line`, counted from 1.
export type ExCommand =
  | { kind: 'write' | 'writeQuit' }
  | { kind: 'quit'; force: boolean }
  | { kind: 'line'; line: number };

// Reads what was typed after the `:`. Returns null for anything that is
// not one of these commands.
export function exCommand(typed: string): ExCommand | null {
  const text = typed.trim();
  if (/^\d+$/.test(text)) return { kind: 'line', line: Number(text) };
  switch (text) {
    case 'w':
    case 'write':
      return { kind: 'write' };
    case 'wq':
    case 'x':
      return { kind: 'writeQuit' };
    case 'q':
    case 'quit':
      return { kind: 'quit', force: false };
    case 'q!':
    case 'quit!':
      return { kind: 'quit', force: true };
  }
  return null;
}
