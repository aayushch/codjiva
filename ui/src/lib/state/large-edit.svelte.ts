// One large file the user is changing in LargeSourceView.svelte.
//
// A large file is one of more than 2 MiB. Its changed text is not held as
// a list of all lines, as `EditFile` (edits.svelte.ts) holds the text of a
// smaller file. It is a list of pieces (lib/pieces.ts): runs of lines of
// the saved file, which are read from the chunks the view holds, and the
// lines the user changed. The keys that change text work on the lines
// around the caret (lib/window-buffer.ts).
//
// `edits` (edits.svelte.ts) keeps these objects beside the `EditFile`s, so
// that the file tabs, the question before a tab is closed and the save
// treat both alike.
//
// What differs from `EditFile`.
//   - A save writes the changed lines and copies every other line from
//     the file on disk (`api.fileSavePieces`). The steps of undo are
//     dropped by a save, because they name lines of the file as it was
//     before. Nothing can be changed while a save runs.
//   - The setting "Trim trailing whitespace on save" and the setting for
//     line endings are not applied. Every line keeps the line break it
//     has, and a new line gets the line break of the line beside it.
//   - A file that changed on disk while it has changes that are not saved
//     keeps those changes on screen. Its other lines can then be read only
//     as far as they are in memory.

import { api, type AppError, type LinesInfo } from '$lib/ipc';
import { Editor } from '$lib/edit-keys';
import { editedHtml } from '$lib/edit-html';
import { type Pos, UNDO_STEPS_KEPT } from '$lib/edit-text';
import { LARGE_FROM_BYTES } from '$lib/large-files.svelte';
import { escapeHtml } from '$lib/line-paint';
import { type Eol, Pieces } from '$lib/pieces';
import type { SourceFile } from '$lib/source-file';
import type { LineEnding } from '$lib/whitespace';
import { WindowBuffer } from '$lib/window-buffer';

// How a save ended (see `SaveResult` in edits.svelte.ts).
type SaveResult =
  { how: 'saved' | 'changed' | 'busy' } | { how: 'failed'; error: unknown };

// The most characters `LargeEdit.colour` gives the highlighter at a time:
// as many as two chunks of a file hold. The text it gives is one chunk of
// the saved file with what the user changed in it, so it is longer than
// this only after text of more than 2 MB was put into one chunk. The
// changed lines of such a chunk are drawn without colours until the file
// is saved. Colouring 2 MiB takes 0.7 to 1.6 seconds off the main thread
// (measured by highlight-blocks.test.ts).
const COLOUR_MOST_CHARS = 2 * LARGE_FROM_BYTES;

// What a `LargeEdit` tells the object that keeps it: `Edits.noteDirty`.
type Owner = { noteDirty(file: LargeEdit): void };

export class LargeEdit {
  readonly pieces: Pieces;
  readonly buffer: WindowBuffer;
  readonly editor: Editor<WindowBuffer>;
  // The stamp and the size of the saved file the pieces name lines of
  // (`LinesInfo.stamp`, `LinesInfo.bytes`).
  readonly stamp: string;
  readonly bytes: number;
  // The saved file with the chunks of it that are in memory. The lines of
  // the pieces of the file are read from it. LargeSourceView.svelte gives
  // another one with `attach` when it has read the file anew.
  source: SourceFile;
  // A number that is another one after every change of the lines.
  // Components read it to draw again.
  rev = $state(0);
  // True from the first change of the lines on.
  changed = $state(false);
  // True while the lines differ from the saved file.
  dirty = $state(false);
  // True while the file on disk is not the saved file the changes started
  // from, and this file has changes that are not saved. The file is not
  // saved while this is true. LargeSourceView.svelte sets it and shows a
  // bar that says so.
  diskChanged = $state(false);
  // True after the user hid that bar. The bar is shown again when a save
  // is not made because of the change on disk.
  noticeHidden = $state(false);
  // True while a save of the file is running.
  saving = $state(false);
  // What the core said of the file after a save wrote it, or null before.
  // From then on this object takes no more changes: the view reads the
  // file anew and forgets this object.
  written = $state.raw<LinesInfo | null>(null);
  // Called after every change of the lines: at the index `at` of the
  // text, `removed` lines were replaced with `added` lines. The view that
  // shows the file sets it.
  onChange: ((at: number, removed: number, added: number) => void) | null =
    null;

  // The save that is running, or null.
  private running: Promise<SaveResult> | null = null;

  // `source` is the saved file as the view shows it. `vim` is true while
  // the Vim keys are on. `owner` is told when `dirty` changes.
  //
  // The caret is put with `editorAt`, which is also what makes the first
  // window of lines for the keys.
  constructor(
    readonly path: string,
    source: SourceFile,
    vim: boolean,
    private readonly owner: Owner,
  ) {
    this.source = source;
    this.stamp = source.info.stamp;
    this.bytes = source.info.bytes;
    this.pieces = new Pieces(source.count, source.info.finalFeed);
    // The line break for a line that has none to take over: the one the
    // first line of the file ends with, when that line is in memory.
    const eol: Eol = source.endingOf(0) === 'crlf' ? '\r\n' : '\n';
    this.buffer = new WindowBuffer(this.pieces, source, eol, UNDO_STEPS_KEPT);
    this.buffer.onChange = (at, removed, added) =>
      this.take(at, removed, added);
    this.editor = new Editor(this.buffer, vim, { line: 0, col: 0 });
  }

  // Takes `source` as the saved file to read lines from. It must be the
  // file this object was made for: one with the stamp `stamp`.
  attach(source: SourceFile) {
    this.source = source;
    this.buffer.saved = source;
  }

  // True when the keys can change the text now: no save is running, and
  // none has written the file.
  get open(): boolean {
    return !this.saving && !this.written;
  }

  // The editor with its caret at column `col` of the line with the index
  // `index`, counted from 0 in the whole text. Null in two cases, in which
  // the key that asked is dropped:
  //   - The text cannot be changed now (`open`).
  //   - The lines around that line are not in memory. They are asked
  //     for, and a later key finds them.
  // `reach` is how many lines above and below that line the key needs.
  editorAt(index: number, col: number, reach = 0): Editor<WindowBuffer> | null {
    if (!this.open) return null;
    if (!this.buffer.ensure(index, reach)) {
      void this.want(...this.buffer.range(index, reach));
      return null;
    }
    const line = index - this.buffer.first;
    const at = this.editor.pos;
    if (at.line !== line || at.col !== col) this.editor.place({ line, col });
    return this.editor;
  }

  // Puts `text` in the place of the text from `from` up to `to`, which are
  // places in the whole text (see `WindowBuffer.replaceText`). Returns false
  // when nothing was changed.
  replaceText(from: Pos, to: Pos, text: string, typed: boolean): boolean {
    if (!this.open) return false;
    const { buffer, editor } = this;
    const caret = buffer.replaceText(editor.pos, from, to, text, typed);
    if (!caret) return false;
    editor.place(caret);
    this.sync();
    return true;
  }

  // Where the caret of the editor is in the whole text. After an undo or a
  // redo whose lines are not in memory, it is the place that step gives.
  caret(): Pos {
    const target = this.buffer.target;
    this.buffer.target = null;
    if (target && !this.buffer.ready) return target;
    const { line, col } = this.editor.pos;
    return { line: line + this.buffer.first, col };
  }

  // Ends typing without moving the caret: with the Vim keys the editor
  // goes back to the normal mode, and the step that collects what was
  // typed is closed. The view calls it when it cannot ask the editor to do
  // so (`Editor.escape`), because the lines around the caret are not in
  // memory or the user goes to another file.
  endTyping() {
    if (this.editor.vim) this.editor.mode = 'normal';
    this.buffer.finish(this.editor.pos);
    this.sync();
  }

  // Takes a change of the lines.
  private take(at: number, removed: number, added: number) {
    this.changed = true;
    this.sync();
    this.rev++;
    this.retint(at, removed, added);
    this.onChange?.(at, removed, added);
  }

  // Tells the reactive fields what the buffer says after an undo, a redo
  // or a closed step that changed no line.
  sync() {
    this.dirty = !this.written && this.buffer.dirty;
    this.owner.noteDirty(this);
  }

  // ---- The lines of the changed text. LargeSourceView.svelte reads them
  // with the functions it reads a `SourceFile` with.

  // How many lines the changed text has.
  get count(): number {
    return this.pieces.count;
  }

  // The code of line `line`, counted from 1, or undefined while the line
  // is a line of the saved file that is not in memory. A line of the saved
  // file that ends with a carriage return and a line feed has the carriage
  // return at its end, as `SourceFile.textOf` gives it.
  textOf(line: number): string | undefined {
    const found = this.pieces.at(line - 1);
    if (!found) return undefined;
    const { piece, within } = found;
    if (piece.kind === 'text') return piece.text[within];
    return this.source.textOf(piece.first + within + 1);
  }

  // The text of line `line`, counted from 1, as the keys see it: without
  // the carriage return of its line break. An empty text while the line
  // is not in memory.
  lineText(line: number): string {
    const text = this.textOf(line) ?? '';
    const found = this.pieces.at(line - 1);
    if (found?.piece.kind !== 'file') return text;
    const ending = this.source.endingOf(found.piece.first + found.within);
    return ending === 'crlf' ? text.slice(0, -1) : text;
  }

  // The line with the index `index`, counted from 0, as HTML. Undefined
  // while the line is not in memory.
  //   - A line of the saved file has the colours its chunk has.
  //   - A line the user changed has the colours that were worked out for
  //     it (`tinted`).
  //   - A changed line without such colours is drawn with the colours of
  //     the line of the saved file it was made from, moved to where its
  //     text is now (`editedHtml`). The answer of the highlighter replaces
  //     them a moment later.
  //   - A line the user added, and one whose line of the saved file is
  //     not in memory, has no colours until then.
  htmlOf(index: number): string | undefined {
    const found = this.pieces.at(index);
    if (!found) return undefined;
    const { piece, within } = found;
    if (piece.kind === 'file') return this.source.htmlOf(piece.first + within);
    // Read so that a component draws again when colours arrive.
    void this.tints;
    const kept = this.tinted;
    const tint = kept?.html[index - kept.first];
    if (tint !== undefined) return tint;
    const text = piece.text[within];
    const saved = piece.from[within];
    const old = saved ? this.source.htmlOf(saved - 1) : undefined;
    if (old === undefined) return escapeHtml(text);
    return editedHtml([old], [text])[0];
  }

  // ---- The colours of changed lines
  //
  // The highlighter can start reading only where a chunk of the saved
  // file starts, because that is where it kept what it knows (see
  // `BlockColours` in highlight-core.ts). So the colours of the changed
  // lines on screen are worked out from the changed text between the
  // first line of the chunk those lines are in and the last line on
  // screen. That text is one chunk with what the user changed in it, and
  // at most COLOUR_MOST_CHARS characters are given to the highlighter.
  //
  // What this leaves out. The highlighter starts with what it knows of
  // the saved file at the start of the chunk. A change further up that
  // opens or closes a comment or a string which reaches into this chunk
  // is not seen here. A line of the saved file keeps the colours of the
  // saved file, also below a change that opens a comment.

  // The colours that were worked out last: `html[i]` is the line with the
  // index `first + i` as HTML. `rev` is the value `rev` had when they were
  // asked for. After a later change they are a guess until the next
  // answer arrives (`retint`). Null before the first answer.
  private tinted: { rev: number; first: number; html: string[] } | null = null;
  // A number that is another one whenever `tinted` has new colours.
  private tints = $state(0);
  // The lines `colour` was asked for last: the index of the first and the
  // index after the last.
  private page: [number, number] = [0, 0];
  // True while a request to the highlighter is running. At most one runs.
  private tinting = false;
  // True when `colour` was called while a request was running. The lines
  // are then asked for once more when the answer is there.
  private tintAgain = false;

  // Works out the colours of the changed lines among the lines with the
  // indexes `first` to `last`, without `last`, off the main thread.
  // LargeSourceView.svelte calls it for the lines in the page: after a
  // change of the text, when the page moves, and when a chunk was read or
  // coloured.
  //
  // Nothing is asked when those lines hold no changed line, and when
  // their colours are already there. One request runs at a time. A call
  // that comes while one runs is remembered, and the lines are asked for
  // once more when the answer is there.
  colour(first: number, last: number) {
    this.page = [first, last];
    if (this.tinting) return void (this.tintAgain = true);
    this.tinting = true;
    void this.colourOn().finally(() => (this.tinting = false));
  }

  private async colourOn() {
    do {
      this.tintAgain = false;
      await this.colourOnce();
    } while (this.tintAgain && !this.written);
  }

  private async colourOnce() {
    const source = this.source;
    const [first, last] = this.page;
    const rev = this.rev;
    if (!source.info.highlighter || last <= first) return;
    const parts = this.pieces.over(first, last);
    if (!parts.some(({ piece }) => piece.kind === 'text')) return;
    const kept = this.tinted;
    const isThere =
      !!kept &&
      kept.rev === rev &&
      kept.first <= first &&
      kept.first + kept.html.length >= last;
    if (isThere) return;
    // The chunk of the first line, and where that chunk starts in the
    // changed text. A line the user added counts to the chunk of the
    // nearest line of the saved file.
    const saved = this.pieces.savedLineNear(first + 1) - 1;
    const chunk = source.chunkOf(saved);
    const chunkFirst = source.linesOfChunk(chunk)[0];
    const start = Math.min(
      first,
      this.pieces.shownLineNear(chunkFirst + 1) - 1,
    );
    const texts: string[] = [];
    let chars = 0;
    for (let index = start; index < last; index++) {
      const text = this.textOf(index + 1);
      // A line of the saved file is not in memory. `colour` is called
      // again when its chunk was read.
      if (text === undefined) return;
      chars += text.length + 1;
      if (chars > COLOUR_MOST_CHARS) return;
      texts.push(text.endsWith('\r') ? text.slice(0, -1) : text);
    }
    const html = await source.colourText(
      chunk,
      texts.join('\n'),
      first - start,
    );
    if (this.rev !== rev || this.source !== source)
      return void (this.tintAgain = true);
    if (!html) return;
    this.tinted = { rev, first, html };
    this.tints++;
  }

  // Keeps `tinted` in step with a change of the lines: at the index `at`,
  // `removed` lines were replaced with `added` lines.
  //   - A change below the lines of `tinted` leaves it as it is.
  //   - A change above them moves it with its lines.
  //   - A change inside them gives the new lines a guess of their colours,
  //     made from the colours of the lines they replaced (`editedHtml`).
  //   - Any other change drops `tinted`: one that reaches over its first
  //     or its last line, and one that puts in more than one line more
  //     than it removes, as a paste of several lines does. The changed
  //     lines then have no colours until the next answer.
  private retint(at: number, removed: number, added: number) {
    const kept = this.tinted;
    if (!kept) return;
    const end = kept.first + kept.html.length;
    if (at >= end) return;
    if (at + removed <= kept.first) {
      kept.first += added - removed;
      return;
    }
    const isInside = at >= kept.first && at + removed <= end;
    if (!isInside || added - removed > 1) {
      this.tinted = null;
      return;
    }
    const now: string[] = [];
    for (let index = at; index < at + added; index++)
      now.push(this.lineText(index + 1));
    const from = at - kept.first;
    const old = kept.html.slice(from, from + removed);
    kept.html.splice(from, removed, ...editedHtml(old, now));
  }

  // How the line with the index `index` ends in the text a save writes,
  // or null while that is not known.
  //   - The last line of the text ends as the last line of the saved file
  //     does: without a line break when that one has none.
  //   - A line the user changed has the line break it is kept with.
  //   - A line of the saved file has the line break it has in the file.
  //     The last line of a saved file that has no line break gets the
  //     line break of `buffer.eol` when another line follows it now.
  endingOf(index: number): LineEnding | null {
    const found = this.pieces.at(index);
    if (!found) return null;
    const isLast = index === this.pieces.count - 1;
    if (isLast && !this.pieces.finalFeed) return 'none';
    const { piece, within } = found;
    const kindOf = (eol: Eol) => (eol === '\r\n' ? 'crlf' : 'lf');
    if (piece.kind === 'text') return kindOf(piece.eols[within]);
    const ending = this.source.endingOf(piece.first + within);
    if (ending === 'none') return kindOf(this.buffer.eol);
    return ending;
  }

  // True when only the start of line `line`, counted from 1, is in memory,
  // because the line is longer than a chunk.
  isCut(line: number): boolean {
    const found = this.pieces.at(line - 1);
    if (found?.piece.kind !== 'file') return false;
    return this.source.isCut(found.piece.first + found.within + 1);
  }

  // The runs of lines of the saved file among the lines with the indexes
  // `first` to `last`, without `last`: for each the index of its first
  // line in the saved file and the index after its last.
  private savedRuns(first: number, last: number): [number, number][] {
    const runs: [number, number][] = [];
    for (const { piece, start } of this.pieces.over(first, last)) {
      if (piece.kind !== 'file') continue;
      const from = Math.max(first, start) - start;
      const to = Math.min(last, start + piece.count) - start;
      runs.push([piece.first + from, piece.first + to]);
    }
    return runs;
  }

  // Reads the chunks that hold the lines with the indexes `first` to
  // `last`, without `last`, as far as they are lines of the saved file
  // (see `SourceFile.want`).
  want(first: number, last: number): Promise<void> {
    const reads = this.savedRuns(first, last).map(([from, to]) =>
      this.source.want(from, to),
    );
    return Promise.all(reads).then(() => {});
  }

  // True when those lines are in memory (see `SourceFile.has`).
  has(first: number, last: number): boolean {
    return this.savedRuns(first, last).every(([from, to]) =>
      this.source.has(from, to),
    );
  }

  // ---- Saving

  // Writes the changed text to the file (see `api.fileSavePieces`). The
  // file is written only if it still is the file the changes started
  // from. Nothing is written while a save runs, and after one wrote the
  // file.
  save(): Promise<SaveResult> {
    if (this.running || this.written) return Promise.resolve({ how: 'busy' });
    const save = this.write();
    this.running = save;
    void save.finally(() => (this.running = null));
    return save;
  }

  // Waits for the save that is running, if one is.
  async idle() {
    await this.running;
  }

  private async write(): Promise<SaveResult> {
    this.saving = true;
    try {
      this.buffer.finish(this.editor.pos);
      this.written = await api.fileSavePieces(
        this.path,
        this.pieces.forSave(this.buffer.eol),
        this.stamp,
        this.bytes,
      );
      this.diskChanged = false;
      return { how: 'saved' };
    } catch (error) {
      if ((error as AppError)?.code === 'changed_on_disk')
        return { how: 'changed' };
      return { how: 'failed', error };
    } finally {
      this.saving = false;
      this.sync();
    }
  }

  // Ends the use of this object. `Edits.close` calls it.
  end() {
    this.onChange = null;
  }

  // ---- The functions `Edits` translates line numbers with (see "Two
  // texts" in edits.svelte.ts). Lines are counted from 1.

  savedLine = (line: number) => this.pieces.savedLine(line);
  shownLine = (line: number) => this.pieces.shownLine(line);
  savedLineNear = (line: number) => this.pieces.savedLineNear(line);
  shownLineNear = (line: number) => this.pieces.shownLineNear(line);
  untouched = (line: number) => this.pieces.untouchedLine(line);
}
