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
// `insertText` for pasted text.
//
// The commands of the normal mode.
//   - `h` `j` `k` `l` and the arrow keys move by one character or line.
//   - `w` `b` `e` move by words. `0` `^` `$` go to the start, to the first
//     character that is not white space, and to the end of the line.
//     `gg` and `G` go to the first and to the last line.
//   - `i` `a` `I` `A` start typing at the caret, after it, at the first
//     character of the line that is not white space, and at the end of
//     the line. `o` and `O` open a line below and above and start typing
//     in it.
//   - `x` deletes the character at the caret. `dd` deletes the line.
//     `dw` deletes up to the next word, and `diw` the word at the caret.
//   - `cw` and `ciw` delete to the end of the word, or the whole word,
//     and start typing there.
//   - `yy` copies the line. `p` and `P` put what was deleted or copied
//     last after and in front of the caret. A line is put below and
//     above the line of the caret.
//   - `u` takes the last change back, and Control with `r` makes it
//     again.
//   - `:` asks the component for a command line (see `exCommand`), and
//     Control with `d` or `u` asks it to move half a page.
// Any other key that types a character does nothing in the normal mode.

import {
  type EditBuffer,
  firstNonBlank,
  indentOf,
  kindOf,
  type LineBuffer,
  nextWordInLine,
  type Pos,
  runEnd,
  runStart,
  widthAt,
  widthBefore,
  wordBackward,
  wordEnd,
  wordForward,
} from './edit-text';

// What `Editor.key` answers.
//   - `used` is true when the key was a key of the editor. The component
//     then keeps the key from every other handler of the app.
//   - `ask` is set when the component has to do the rest: "command" to
//     show the command line, "halfPageDown" and "halfPageUp" to move the
//     caret by half of what the view shows, and "locked" to tell the user
//     that the file cannot be changed (see `Editor.canEdit`).
export type KeyResult = {
  used: boolean;
  ask?: 'command' | 'halfPageDown' | 'halfPageUp' | 'locked';
};

// The commands of the normal mode that change the text or start typing.
const CHANGING = new Set([
  'i',
  'a',
  'I',
  'A',
  'o',
  'O',
  'x',
  'dd',
  'dw',
  'diw',
  'cw',
  'ciw',
  'p',
  'P',
]);

// What was deleted or copied last, for `p` and `P`. `linewise` is true
// when it is a whole line. Every `Editor` shares it, so what was copied in
// one file can be put into another.
let yanked: { text: string; linewise: boolean } | null = null;

// The keys of a command that is not complete yet, mapped to true.
const PREFIXES: Record<string, true> = {
  g: true,
  d: true,
  c: true,
  y: true,
  di: true,
  ci: true,
};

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
  setLine(text: string, col: number) {
    const old = this.text;
    const typedSpace =
      text.length === old.length + 1 &&
      col > 1 &&
      kindOf(text[col - 1]) === 0 &&
      kindOf(text[col - 2]) !== 0;
    if (!this.vim && typedSpace) this.buffer.finish(this.pos);
    this.buffer.start(this.pos);
    this.setText(text);
    this.place({ line: this.pos.line, col });
  }

  // Enter: the line is divided at the caret. The new line starts with
  // the white space the line of the caret starts with.
  newline() {
    this.buffer.start(this.pos);
    const { line, col } = this.pos;
    const indent = indentOf(this.text).slice(0, col);
    this.buffer.replace(line, 1, [
      this.text.slice(0, col),
      indent + this.text.slice(col),
    ]);
    this.place({ line: line + 1, col: indent.length });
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
    const col = this.pos.col - widthBefore(this.text, this.pos.col);
    this.mode = 'normal';
    this.place({ line: this.pos.line, col });
    this.buffer.finish(this.pos);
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
  // is true when the Control key is held. The caller leaves out every
  // key that is typed with Alt or Command held.
  key(key: string, control = false): KeyResult {
    if (this.mode !== 'normal') return { used: false };
    if (key === 'Escape') {
      const used = this.pending !== '';
      this.pending = '';
      return { used };
    }
    const letter = this.pending ? key : (ARROWS[key] ?? key);
    // A key with a longer name, such as Shift, is not a command.
    if (letter.length !== 1) return { used: false };
    if (control) {
      const first = !this.pending;
      this.pending = '';
      if (first && key === 'r') return this.did(() => this.redo());
      if (first && key === 'd') return { used: true, ask: 'halfPageDown' };
      if (first && key === 'u') return { used: true, ask: 'halfPageUp' };
      return { used: false };
    }
    const keys = this.pending + letter;
    this.pending = PREFIXES[keys] ? keys : '';
    if (this.pending) return { used: true };
    if (!this.canEdit && CHANGING.has(keys))
      return { used: true, ask: 'locked' };
    return this.run(keys);
  }

  private did(run: () => void): KeyResult {
    run();
    return { used: true };
  }

  // Runs the command with the keys `keys`. Keys that are no command do
  // nothing.
  private run(keys: string): KeyResult {
    const { line, col } = this.pos;
    const text = this.text;
    const last = this.lines.length - 1;
    switch (keys) {
      case 'h':
        this.place({ line, col: col - widthBefore(text, col) });
        break;
      case 'l':
        this.place({ line, col: col + widthAt(text, col) });
        break;
      case 'j':
        this.toLine(line + 1);
        break;
      case 'k':
        this.toLine(line - 1);
        break;
      case 'w':
        this.place(wordForward(this.lines, this.pos));
        break;
      case 'b':
        this.place(wordBackward(this.lines, this.pos));
        break;
      case 'e':
        this.place(wordEnd(this.lines, this.pos));
        break;
      case '0':
        this.place({ line, col: 0 });
        break;
      case '^':
        this.place({ line, col: firstNonBlank(text) });
        break;
      case '$':
        this.place({ line, col: text.length });
        this.wantCol = Infinity;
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
      case 'x':
        this.change(() => this.cut(col, col + widthAt(text, col)));
        break;
      case 'dd':
        this.change(() => this.cutLine());
        break;
      case 'dw':
        this.change(() => this.cut(col, nextWordInLine(text, col)));
        break;
      case 'diw':
        if (text.length)
          this.change(() => this.cut(runStart(text, col), runEnd(text, col)));
        break;
      case 'cw': {
        // On a word, `cw` leaves the white space after the word. On
        // white space it deletes up to the next word, as `dw` does.
        const onWord = text.length > 0 && kindOf(text[col]) !== 0;
        const end = onWord ? runEnd(text, col) : nextWordInLine(text, col);
        this.buffer.start(this.pos);
        this.cut(col, end);
        this.type(col);
        break;
      }
      case 'ciw': {
        const start = text.length ? runStart(text, col) : 0;
        this.buffer.start(this.pos);
        if (text.length) this.cut(start, runEnd(text, col));
        this.type(start);
        break;
      }
      case 'yy':
        this.register = { text, linewise: true };
        break;
      case 'p':
        this.change(() => this.put(true));
        break;
      case 'P':
        this.change(() => this.put(false));
        break;
      case 'u':
        this.undo();
        break;
      case ':':
        return { used: true, ask: 'command' };
    }
    return { used: true };
  }

  // Runs `edit` as one step of its own.
  private change(edit: () => void) {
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
  }

  // `o` and `O`: puts a new line in at position `at` and starts typing
  // in it. The new line starts with the white space the line of the
  // caret starts with.
  private openLine(at: number) {
    this.buffer.start(this.pos);
    const indent = indentOf(this.text);
    this.buffer.replace(at, 0, [indent]);
    this.mode = 'insert';
    this.place({ line: at, col: indent.length });
  }

  // Deletes the columns `from` to `to` of the line of the caret and
  // remembers them for `p`. The caret goes to `from`.
  private cut(from: number, to: number) {
    const text = this.text;
    if (to <= from) return;
    this.register = { text: text.slice(from, to), linewise: false };
    this.setText(text.slice(0, from) + text.slice(to));
    this.place({ line: this.pos.line, col: from });
  }

  // `dd`: deletes the line of the caret and remembers it for `p`. The
  // only line of a file is emptied, because a file has at least one
  // line.
  private cutLine() {
    const { line } = this.pos;
    this.register = { text: this.text, linewise: true };
    if (this.lines.length === 1) this.buffer.replace(0, 1, ['']);
    else this.buffer.replace(line, 1, []);
    const next = Math.min(line, this.lines.length - 1);
    this.place({ line: next, col: firstNonBlank(this.lines[next]) });
  }

  // `p` (`after` true) and `P` (`after` false): puts in what was deleted
  // or copied last.
  //   - A whole line is put below or above the line of the caret, and
  //     the caret goes to its first character that is not white space.
  //   - Other text is put after or in front of the character at the
  //     caret, and the caret goes to its last character.
  private put(after: boolean) {
    const kept = this.register;
    if (!kept) return;
    const { line, col } = this.pos;
    if (kept.linewise) {
      const at = after ? line + 1 : line;
      this.buffer.replace(at, 0, [kept.text]);
      this.place({ line: at, col: firstNonBlank(kept.text) });
      return;
    }
    const text = this.text;
    const at = after ? col + widthAt(text, col) : col;
    this.setText(text.slice(0, at) + kept.text + text.slice(at));
    this.place({ line, col: at + kept.text.length - 1 });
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
