// The files the user is changing in the source view. One instance, `edits`,
// is shared by every component.
//
// SourceView.svelte shows a file and lets the user change it. The changed
// text of a file is kept here, as an `EditFile`, and not in the component,
// for two reasons.
//   - It outlives the component's time with the file. When the user goes
//     to another file, the changes that are not saved stay here, and they
//     are on screen again when the user comes back.
//   - Other parts of the interface need it. The file tabs mark a file with
//     changes that are not saved, closing a tab asks about them, and the
//     outline and the lists of references translate their line numbers
//     (see "Two texts" below).
//
// Two texts. While a file has changes that are not saved, the lines on
// screen are the changed text, and the file on disk still has the saved
// text. The core answers about the file on disk. The functions `shownLine`,
// `savedLine` and the others at the end of `Edits` translate a line number
// of one text into the other, and components use them wherever a line
// number crosses between the core and the screen. For a file that is not
// being changed they return the number they were given.
//
// Large files. A file of more than 2 MiB is shown and changed by
// LargeSourceView.svelte, and its changed text is a `LargeEdit`
// (large-edit.svelte.ts) and not an `EditFile`. `Edits` keeps both kinds. A
// file is one or the other, never both. `of` gives the `EditFile` of a
// file and `large` its `LargeEdit`. The set of files with changes that are
// not saved, and the functions that translate line numbers, work for both.

import { SvelteSet } from 'svelte/reactivity';
import { api, type AppError, type FormatHunk, type Settings } from '$lib/ipc';
import {
  lineColours,
  type LineAnswer,
  type LineSession,
} from '$lib/edit-colours';
import { editedHtml } from '$lib/edit-html';
import { Editor } from '$lib/edit-keys';
import { LineOrigins } from '$lib/edit-origin';
import { applyHunks } from '$lib/format';
import {
  EditBuffer,
  indentStep,
  type Pos,
  UNDO_STEPS_KEPT,
} from '$lib/edit-text';
import { coloursFile } from '$lib/highlight-core';
import { replaceItems } from '$lib/replace-items';
import type { SourceFile } from '$lib/source-file';
import { LargeEdit } from './large-edit.svelte';
import { lsp } from './lsp.svelte';

const escaped = (text: string) =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// What a file was read as, when an `EditFile` is made for it.
//   - `text` is the text of the file and `stamp` the stamp `fileRead` gave
//     with it. A file without a stamp cannot be changed.
//   - `highlighter` is the app's id for the language of the file, or "".
//   - `html` is the lines of `text` as HTML, when the source view has them
//     coloured, or null.
export type EditSource = {
  text: string;
  stamp: string | null;
  highlighter: string;
  html: string[] | null;
};

// How a save ended.
//   - 'saved': the text was written.
//   - 'changed': the file on disk is not the file the changes started
//     from, or is gone, so nothing was written.
//   - 'failed': the text could not be written, and `error` says why.
//   - 'busy': a save of the file is running, or the file cannot be changed.
export type SaveResult =
  { how: 'saved' | 'changed' | 'busy' } | { how: 'failed'; error: unknown };

// One file the user is changing.
//
// It is made when the first key needs it: a key of the Vim keys that moves
// the caret inside a line, or a key that changes the text. Until the text
// changes, SourceView.svelte still draws the lines it read, and this
// object only holds the caret. From the first change on (`changed`), the
// component draws `buffer.lines` with the colours in `html`.
export class EditFile {
  readonly buffer: EditBuffer;
  readonly editor: Editor;
  // The lines of the text as HTML, one entry for each line of
  // `buffer.lines`. It is empty until the first change.
  html: string[] = [];
  // The stamp of the saved text the changes started from, or null for a
  // file that cannot be changed.
  stamp: string | null;
  // A number that is another one after every change of the lines and of
  // their colours. Components read it to draw again.
  rev = $state(0);
  // True from the first change of the lines on.
  changed = $state(false);
  // True while the lines differ from the saved text.
  dirty = $state(false);
  // True while the file on disk is not the saved text the changes started
  // from, because another program changed or removed it, and this file has
  // changes that are not saved. The file is not saved while this is true
  // (see `AppState.saveFile`). SourceView.svelte sets it and shows a bar
  // that says so.
  diskChanged = $state(false);
  // True after the user hid that bar. The bar is shown again when a save
  // is not made because of the change on disk, and when `diskChanged`
  // becomes true the next time.
  noticeHidden = $state(false);
  // How many times `save` has written the file.
  saves = 0;
  // True while a save of the file is running.
  saving = $state(false);
  // The line break the file is saved with: `buffer.form.eol`, as a field
  // that components can read to draw again when it changes.
  lineBreak = $state<'\n' | '\r\n'>('\n');
  // Called after every change of the lines, with what `EditBuffer` reports.
  // The SourceView that shows the file sets it.
  onChange: ((at: number, removed: number, added: number) => void) | null =
    null;

  // Which line of the saved text each line is (see edit-origin.ts).
  private origins: LineOrigins;
  // While a save runs: `origins` as it will be when the text of the save
  // is the saved text. Changes that are made during the save are told to
  // both, and this one takes the place of `origins` when the save is done.
  private nextOrigins: LineOrigins | null = null;
  // The lines the source view had as HTML when this object was made.
  private startHtml: string[] | null;
  // The session that colours the lines off the main thread, once the lines
  // have changed, for a file that is coloured at all.
  private colours: LineSession | null = null;
  private readonly coloured: boolean;
  // The changes of the lines that `colours` has been told of and has not
  // answered past yet, oldest first. `told` is how many changes it has
  // been told of in all. An answer says how many it had taken, and its
  // line numbers are moved by the changes after those.
  private unanswered: { at: number; removed: number; added: number }[] = [];
  private told = 0;
  // The app's id for the language of the file, or "".
  private readonly highlighter: string;
  // What `ownIndent` returned, or undefined while it was not asked for.
  private indentFound: string | null | undefined;
  // The line break most lines of the file had when it was read.
  private readonly mostBreaks: '\n' | '\r\n';
  // Counts the calls of `settleLineBreak`, so that a slow answer of git to
  // an earlier call does not replace the result of a later call.
  private breakAsks = 0;
  // The save that is running, or null.
  private running: Promise<SaveResult> | null = null;

  constructor(
    readonly path: string,
    source: EditSource,
    vim: boolean,
    pos: Pos,
    // The setting `lineEnding` of the app when this object was made.
    private readonly lineEnding: Settings['lineEnding'],
    private readonly owner: Edits,
  ) {
    this.buffer = new EditBuffer(source.text, UNDO_STEPS_KEPT);
    this.mostBreaks = this.lineBreak = this.buffer.form.eol;
    this.editor = new Editor(this.buffer, vim, pos);
    this.editor.canEdit = source.stamp != null;
    this.stamp = source.stamp;
    this.origins = new LineOrigins(this.buffer.lines);
    this.startHtml = source.html;
    this.coloured = coloursFile(
      source.highlighter,
      source.text.length,
      this.buffer.lines.length,
    );
    this.highlighter = source.highlighter;
    this.buffer.onChange = (at, removed, added) =>
      this.take(at, removed, added);
  }

  // One level of the indentation the file uses, or null for a file
  // without an indented line (see `indentStep`). It is worked out when it
  // is first asked for.
  get ownIndent(): string | null {
    if (this.indentFound === undefined)
      this.indentFound = indentStep(this.buffer.lines);
    return this.indentFound;
  }

  // Decides the line break the file is saved with, when the lines of the
  // file do not decide it (`TextForm.ownEol` is false). `setting` is the
  // setting `lineEnding` of the app.
  //   - 'lf' and 'crlf' are that line break.
  //   - 'git' is the line break git is set up to put in the working tree
  //     for the file. When git does not say, it is the line break most
  //     lines of the file had when it was read.
  // It is called at the first change of the lines, so that the marks for
  // line endings show what a save will write, and again by every save.
  async settleLineBreak(setting: Settings['lineEnding']) {
    const form = this.buffer.form;
    if (form.ownEol) return;
    const mine = ++this.breakAsks;
    let found = setting === 'git' ? null : setting;
    if (setting === 'git')
      found = await api.gitLineEnding(this.path).catch(() => null);
    if (mine !== this.breakAsks) return;
    form.eol =
      found === 'lf' ? '\n' : found === 'crlf' ? '\r\n' : this.mostBreaks;
    this.lineBreak = form.eol;
  }

  // Takes a change of the lines.
  private take(at: number, removed: number, added: number) {
    const lines = this.buffer.lines;
    // The language server of the file is told of the change (see
    // lsp.svelte.ts).
    lsp.edited(
      this.path,
      this.buffer,
      this.buffer.form.finalNewline,
      at,
      removed,
      added,
    );
    const now = lines.slice(at, at + added);
    if (!this.changed) {
      // `startHtml` has the lines as they were before this change.
      const before = lines.length - added + removed;
      const start = this.startHtml;
      this.html =
        start && start.length === before
          ? start.slice()
          : [
              ...lines.slice(0, at),
              ...Array(removed).fill(''),
              ...lines.slice(at + added),
            ].map(escaped);
      this.startHtml = null;
      void this.settleLineBreak(this.lineEnding);
      // The first line of a file with a byte order mark has that
      // character in the HTML the source view made, and not in `lines`.
      if (this.buffer.form.bom && this.html.length)
        this.html[0] = this.html[0].replace('﻿', '');
    }
    replaceItems(
      this.html,
      at,
      removed,
      editedHtml(this.html.slice(at, at + removed), now),
    );
    this.origins.change(lines, at, removed, added);
    this.nextOrigins?.change(lines, at, removed, added);
    if (this.coloured) {
      if (!this.colours) {
        this.colours = lineColours(this.highlighter, lines, (answer) =>
          this.paint(answer),
        );
      } else {
        this.colours.edit(at, removed, now);
        this.unanswered.push({ at, removed, added });
        this.told++;
      }
    }
    this.changed = true;
    this.dirty = this.buffer.dirty;
    this.owner.noteDirty(this);
    this.rev++;
    this.onChange?.(at, removed, added);
  }

  // Takes lines that `colours` has coloured. The answer counts its lines
  // in the text as it was after `answer.version` changes. A line that a
  // later change replaced or removed is left out, because the answer has
  // its old text. A line below a later change is at another position now.
  private paint(answer: LineAnswer) {
    const first = this.told - this.unanswered.length;
    this.unanswered.splice(0, Math.max(0, answer.version - first));
    let drawn = false;
    answer.html.forEach((line, i) => {
      let at = answer.at + i;
      for (const change of this.unanswered) {
        if (at < change.at) continue;
        if (at < change.at + change.removed) return;
        at += change.added - change.removed;
      }
      if (at < this.html.length && this.html[at] !== line) {
        this.html[at] = line;
        drawn = true;
      }
    });
    if (drawn) this.rev++;
  }

  // Makes the lines a formatter changed (see state/format.svelte.ts), as
  // one step that undo takes back as a whole. The caret stays with its
  // line where that line is still there (see `caretAfter` in format.ts).
  format(hunks: readonly FormatHunk[]) {
    this.editor.place(applyHunks(this.buffer, this.editor.pos, hunks));
    this.sync();
  }

  // Tells the reactive fields what the buffer says after an undo, a redo
  // or a closed step that changed no line.
  sync() {
    this.dirty = this.buffer.dirty;
    this.owner.noteDirty(this);
  }

  // Writes the text to the file. The file is written only if it still is
  // the file the changes started from (see `fileSave`). `lineEnding` is
  // the setting of that name of the app (see `settleLineBreak`). With
  // `trim` true, the spaces and tabs at the end of every line are removed
  // first, as a change the user can take back
  // (`EditBuffer.trimLineEnds`). The lines may change while the save runs:
  // what was written is then the saved text, and the file still has
  // changes that are not saved.
  save(lineEnding: Settings['lineEnding'], trim: boolean): Promise<SaveResult> {
    if (this.running || this.stamp == null)
      return Promise.resolve({ how: 'busy' });
    const save = this.write(lineEnding, trim);
    this.running = save;
    void save.finally(() => (this.running = null));
    return save;
  }

  // Waits for the save that is running, if one is. After it, `stamp` is
  // the stamp of what that save wrote.
  async idle() {
    await this.running;
  }

  private async write(
    lineEnding: Settings['lineEnding'],
    trim: boolean,
  ): Promise<SaveResult> {
    this.saving = true;
    try {
      // The text that is written is the text at this point, after the
      // line break is decided and the ends of the lines are trimmed.
      await this.settleLineBreak(lineEnding);
      // A caret that was in the removed characters goes to the end of
      // its line.
      if (trim && this.buffer.trimLineEnds(this.editor.pos))
        this.editor.place(this.editor.pos);
      const point = this.buffer.savePoint(this.editor.pos);
      this.nextOrigins = new LineOrigins(this.buffer.lines);
      const { stamp } = await api.fileSave(
        this.path,
        this.buffer.text(),
        this.stamp!,
      );
      this.stamp = stamp;
      this.saves++;
      this.buffer.setSaved(point);
      this.origins = this.nextOrigins;
      this.diskChanged = false;
      this.rev++;
      lsp.saved(this.path);
      return { how: 'saved' };
    } catch (error) {
      if ((error as AppError)?.code === 'changed_on_disk')
        return { how: 'changed' };
      return { how: 'failed', error };
    } finally {
      this.nextOrigins = null;
      this.saving = false;
      this.sync();
    }
  }

  // Ends the colouring of the file. `Edits.close` calls it.
  end() {
    this.colours?.close();
    this.colours = null;
    this.onChange = null;
  }

  // The functions `Edits` translates line numbers with, for this file.
  // See edit-origin.ts.
  savedLine = (line: number) => this.origins.savedLine(line);
  shownLine = (line: number) => this.origins.shownLine(line);
  savedLineNear = (line: number) => this.origins.savedLineNear(line);
  shownLineNear = (line: number) => this.origins.shownLineNear(line);
  untouched = (line: number) => this.origins.untouched(this.buffer.lines, line);
}

export class Edits {
  // The files that are being changed, by their path in the workspace.
  private files = new Map<string, EditFile>();
  // The large files that are being changed, by their path in the
  // workspace. No path is in both maps.
  private larges = new Map<string, LargeEdit>();
  // A number that is another one whenever a file was added to `files` or
  // removed from it.
  private count = $state(0);
  // The paths of the files with changes that are not saved.
  readonly unsaved = new SvelteSet<string>();
  // What the app was last told about `unsaved`: true when it had a path.
  private told = false;

  // Tells the app whether any file has changes that are not saved, when
  // that changed. While one has, closing the window does not end the app
  // (see `unsaved_set` in the Rust side).
  private tell() {
    const any = this.unsaved.size > 0;
    if (any === this.told) return;
    this.told = any;
    api.unsavedSet(any).catch(() => {});
  }

  // The file at `path` as it is being changed, or null when it is not.
  of(path: string | null): EditFile | null {
    void this.count;
    return (path && this.files.get(path)) || null;
  }

  // Starts changing the file at `path`. `vim` is true while the Vim keys
  // are on, `pos` is where the caret is, and `lineEnding` is the setting
  // of that name of the app.
  open(
    path: string,
    source: EditSource,
    vim: boolean,
    pos: Pos,
    lineEnding: Settings['lineEnding'],
  ): EditFile {
    this.close(path);
    const file = new EditFile(path, source, vim, pos, lineEnding, this);
    this.files.set(path, file);
    this.count++;
    return file;
  }

  // The large file at `path` as it is being changed, or null when it is
  // not.
  large(path: string | null): LargeEdit | null {
    void this.count;
    return (path && this.larges.get(path)) || null;
  }

  // Starts changing the large file at `path`. `source` is the file as
  // LargeSourceView.svelte shows it, and `vim` is true while the Vim keys
  // are on.
  openLarge(path: string, source: SourceFile, vim: boolean): LargeEdit {
    this.close(path);
    const file = new LargeEdit(path, source, vim, this);
    this.larges.set(path, file);
    this.count++;
    return file;
  }

  // Forgets the file at `path` with its changes. The source view then
  // shows the file as it is on disk.
  close(path: string) {
    const file = this.files.get(path) ?? this.larges.get(path);
    if (!file) return;
    file.end();
    lsp.dropped(path);
    this.files.delete(path);
    this.larges.delete(path);
    this.unsaved.delete(path);
    this.tell();
    this.count++;
  }

  // Forgets every file, when the folder is closed.
  closeAll() {
    const paths = [...this.files.keys(), ...this.larges.keys()];
    for (const path of paths) this.close(path);
  }

  // Keeps `unsaved` in line with `file.dirty`. `EditFile` and `LargeEdit`
  // call it.
  noteDirty(file: EditFile | LargeEdit) {
    const kept = this.files.get(file.path) ?? this.larges.get(file.path);
    if (kept !== file) return;
    if (file.dirty) this.unsaved.add(file.path);
    else this.unsaved.delete(file.path);
    this.tell();
  }

  // The file at `path` when the source view draws its changed text, or
  // null. Reading it makes the caller run again after every change.
  private changed(path: string | null): EditFile | LargeEdit | null {
    const file = this.of(path) ?? this.large(path);
    if (!file?.changed) return null;
    void file.rev;
    return file;
  }

  // Line numbers count from 1. "Saved" is the text on disk, and "shown"
  // is the text on screen.

  // The line on screen that line `line` of the saved text is, or null
  // when that line was removed.
  shownLine(path: string, line: number): number | null {
    const file = this.changed(path);
    return file ? file.shownLine(line) : line;
  }

  // As `shownLine`, and for a removed line the nearest line below it that
  // is left, or else the nearest above.
  shownLineNear(path: string, line: number): number {
    const file = this.changed(path);
    return file ? file.shownLineNear(line) : line;
  }

  // The line of the saved text that line `line` on screen is, or null for
  // a line the saved text does not have.
  savedLine(path: string, line: number): number | null {
    const file = this.changed(path);
    return file ? file.savedLine(line) : line;
  }

  // As `savedLine`, and for a line the saved text does not have, the
  // nearest line below it that the saved text has, or else the nearest
  // above.
  savedLineNear(path: string, line: number): number {
    const file = this.changed(path);
    return file ? file.savedLineNear(line) : line;
  }

  // True when line `line` on screen has the text it has in the saved
  // text. Only then are the columns the core gives for the line the
  // columns on screen.
  untouched(path: string, line: number): boolean {
    const file = this.changed(path);
    return file ? file.untouched(line) : true;
  }

  // How many lines the file at `path` has on screen, or null when it is
  // not being changed.
  lineCount(path: string | null): number | null {
    const file = this.changed(path);
    if (!file) return null;
    if (file instanceof LargeEdit) return file.count;
    return file.buffer.lines.length;
  }
}

export const edits = new Edits();
