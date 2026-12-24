<script lang="ts">
  import {
    api,
    type Blame,
    type Bookmark,
    type NavSpan,
    type Scope,
  } from '$lib/ipc';
  import type { LspCompletion, LspDiagnostic } from '$lib/ipc/types';
  import { agoOf, blameLabel, dateOf, whoOf } from '$lib/blame';
  import { nextBookmark, reanchored } from '$lib/bookmarks';
  import {
    findCount,
    findMatches,
    firstMatchFrom,
    matchFromLine,
  } from '$lib/find';
  import { conflictsIn, conflictTicks } from '$lib/conflicts';
  import { FILE_KINDS } from '$lib/artifacts';
  import { asMade, sameScope, scopeTitle, type FileScope } from '$lib/discuss';
  import { highlightLines, linesOf, plainLines } from '$lib/highlight';
  import { columnsIn, hoverBlocks, prefixAt, type HoverBlock } from '$lib/lsp';
  import { inspect, inspectLabel } from '$lib/inspect';
  import { largeFiles } from '$lib/large-files.svelte';
  import { selectBarPlace, type BarPlace } from '$lib/select-bar';
  import { sourceCache, type KeptSource } from '$lib/source-cache';
  import {
    endingsOf,
    markLine,
    tabSizeOf,
    type LineEnding,
  } from '$lib/whitespace';
  import { columnOf, LineStarts, utf8Bytes } from '$lib/caret-place';
  import {
    HeldSelection,
    isWithin,
    RightClickSelection,
    type CodeLines,
    type CodePlace,
    type CodeRange,
  } from '$lib/code-selection';
  import { MarkRepaint } from '$lib/mark-repaint';
  import { setPageMark } from '$lib/page-marks';
  import { hasPrototypes, importAt, wordAt } from '$lib/nav';
  import { NO_KEYS, vimKey, type VimCommand } from '$lib/vim';
  import type { Editor } from '$lib/edit-keys';
  import { shiftedLine } from '$lib/edit-origin';
  import { indentBySetting, widthAt } from '$lib/edit-text';
  import {
    app,
    CODE_FONT_DEFAULT,
    codeFontSize,
    type MenuItem,
  } from '$lib/state/app.svelte';
  import { discuss } from '$lib/state/discuss.svelte';
  import type { Pane } from '$lib/state/pane.svelte';
  import { edits, type EditFile } from '$lib/state/edits.svelte';
  import { fileSource, lsp } from '$lib/state/lsp.svelte';
  import { tick, untrack } from 'svelte';
  import CaretPlace from './CaretPlace.svelte';
  import CompletionList from './CompletionList.svelte';
  import FindBar from './FindBar.svelte';
  import Icon from './Icon.svelte';
  import LspCard from './LspCard.svelte';

  // The source viewer shows the text of a file and lets the user change it
  // (see "Changing the file" below). Lines are `lineHeight` pixels tall and
  // only the lines in view are in the page, so a file of many thousand lines
  // scrolls smoothly. At least OVERSCAN more lines are kept in the page
  // above and below the view, so that a fast scroll does not show an empty
  // area (see `first` and `last`).
  //
  // `scrollTop` and `height` are copies of the view's scroll position and
  // height. `measure` reads them from the view. It runs when the view scrolls,
  // when its size changes and when a file has been loaded, so the lines in the
  // page always follow what the view shows.
  //
  // Code navigation. The names in the code can be followed.
  //   - A click on a name selects it. Its other uses in the file are marked,
  //     and the panel on the right of the window lists where it is defined
  //     and where it is used. A click anywhere else selects nothing.
  //   - A click with Command held (Control outside macOS) goes to the
  //     definition of the name. While that key is held, the name under the
  //     pointer is underlined.
  //   - A right-click on a name opens a menu with the same commands.
  //   - F12 goes to the definition of a name, and Shift with F12 lists its
  //     references. While the view shows a caret, the name is the one the
  //     caret is on (`nameAtCaret`). Otherwise it is the selected name.
  //   - Escape selects nothing.
  // Dragging over the code selects text as in any page and follows no name.
  // The app's state (`app` in app.svelte.ts) asks the core what a name is;
  // this component only finds which name is under the pointer and draws the
  // marks.
  //
  // Whitespace marks. While `app.showWhitespace` is on, each space and tab
  // in the code has a mark. While `app.showLineEndings` is on, each line has
  // a mark for its ending: LF, CRLF or CR. The toolbar's whitespace menu
  // turns them on and off. See $lib/whitespace for how the marks are drawn
  // and why they are never part of copied text.
  //
  // Finding text. Command with F (Control with F outside macOS) opens a small
  // bar in the top right corner of the view. Every place the typed text
  // stands in the file is marked, and the view shows one of them, which is
  // marked more strongly. Enter and the down button go to the next place,
  // Shift with Enter and the up button to the one before, and both start
  // again at the other end of the file. Command with G does the same from
  // the code. The "Aa" button tells capital letters from small ones. Escape
  // and the ✕ button close the bar and remove the marks. The whole file is
  // searched, also the lines that are not in the page (`findMatches` in
  // lib/find.ts).
  //
  // Bookmarks. A double click on a line number puts a bookmark on that line,
  // and a second one takes it away. A bookmarked line has an amber number
  // and a small ribbon in front of it. F2 goes to the next bookmark of the
  // file and Shift with F2 to the one before, starting again at the other
  // end of the file. Each bookmark also has a tick on the right edge of the
  // view, at the height its line has in the file, and a click on the tick
  // goes to the line. The bookmark button of Toolbar.svelte lists them. The
  // app keeps them between runs (`app.bookmarks`), and after the file
  // changed each one is put on the line that has its code now (`reanchored`
  // in lib/bookmarks.ts).
  //
  // Pinned lines. A double click on a line number with the Alt key held
  // (Option on a Mac) pins that line, and a second one removes the pin. The
  // menu of a right-click on a name has a command for the same. A pinned
  // line has a cyan number, a cyan ribbon in front of it and a cyan tick on
  // the right edge of the view. A line can be bookmarked and pinned
  // together. Such a line has an amber number, one ribbon that is amber
  // above and cyan below, and one tick that is amber on the left and cyan
  // on the right. The pinned lines of all files are listed
  // together in the Trail tab of the sidebar (TrailPanel.svelte). The app
  // keeps them between runs (`app.pins`) and puts them on the right line
  // after the file changed, as it does for bookmarks. F2 and the bookmark
  // button of the toolbar leave them out.
  //
  // Conflicts. A line with a conflict marker of git, such as `<<<<<<< HEAD`,
  // has a purple background (`conflictsIn` in lib/conflicts.ts). Each
  // conflict has a purple tick in a lane of its own at the right edge of the
  // view. The tick is as tall as the conflict is long, and a click on it goes
  // to the first marker. The markers are found in the text on screen, so they
  // follow what the user types, and git is not asked.
  //
  // The last change of a line. A click on a line asks git who changed that
  // line last, and the answer is written after the code of the line in a
  // muted colour: the author, how long ago, and the first line of the commit
  // message. While the pointer is over that text, a card shows the whole
  // commit message, the day and time, and the commit's hash with a button
  // that copies it. Nothing is shown for a file git does not track or in a
  // folder that is not a repository.
  //
  // Discussing and visualising selected code. When the user has selected
  // lines of code, a small bar appears near the end of the selection. Its
  // buttons start a discussion about that code, or make a visual of just
  // that code. Both open in the panel on the right of the window (see
  // SourcePanel.svelte). When the selection lies inside a function or a
  // type, the bar lets the user choose between the selected lines and the
  // whole definition. A right-click on the selection offers the same.
  //   - Code that has a discussion or a visual has a mark in front of its
  //     first line: a speech bubble for a discussion, and a small diagram
  //     for a visual without a discussion. A click on the mark opens it in
  //     the panel.
  //   - The lines of the code that is open in the panel have a tinted
  //     background.
  //
  // Vim keys. While the setting `vimKeys` is on, the keys of the Vim editor
  // that move through a file work in this view (lib/vim.ts lists them), and
  // so do its keys that move inside a line and change the text
  // (lib/edit-keys.ts lists them). One line of the file then has the line
  // cursor (`cursor`), and one character of that line has the caret, which
  // is drawn as a block (`col`). The line cursor has no drawing of its own:
  // the caret shows which line it is on.
  //   - `j`, `k` and the other keys that move, move the line cursor, and
  //     the view scrolls to keep its line in view.
  //   - A click on a line puts the line cursor on that line. A jump to a
  //     line, such as "Go to line" or going to a definition, puts it on the
  //     line the jump led to.
  //   - When the user scrolls the line of the cursor out of view, the line
  //     cursor moves to the nearest line that is in view.
  // `onCodeKey` says when the keys work and which other keys they replace.
  //
  // Changing the file. The user changes the text of the file in this view,
  // and saves it with Command and S (Control and S outside macOS), with
  // the Save button of the toolbar, or with the Vim command `:w`.
  //   - Without the Vim keys, a click in the code puts the caret there, and
  //     what the user types goes into the text.
  //   - With the Vim keys, the view is in the normal mode of Vim until a
  //     key such as `i` or `o` starts typing, and Escape ends it.
  // A file that was read with bytes that are not valid UTF-8 cannot be
  // changed, because it could not be written back as it is.
  //
  // Where the changed text is kept. `edits` (lib/state/edits.svelte.ts)
  // holds the text of every file the user is changing, as an `EditFile`,
  // with the history of the changes for undo. `edit` is the one of the
  // file on screen. It is made by the first key that needs it
  // (`startEdit`). Until the user changes a line, this view draws the
  // lines it read (`lines`). From the first change on (`editing`), it
  // draws the lines of `edit`, and it does so again when the user comes
  // back to a file with changes that are not saved.
  //
  // How typing works. A text field (`field`) lies over the line of the
  // caret, and the browser types into it. After every change of the
  // field, the line becomes the text of the field. The text of the field
  // itself is not drawn, so the user sees the coloured line under it. The
  // colours of a changed line are worked out off the main thread
  // (lib/edit-colours.ts). Until they arrive, the line keeps the colours
  // it had (lib/edit-html.ts).
  //
  // What the rest of this view does with a changed text. The search, the
  // bookmarks, the pins, the marks of discussions, the text about the last
  // change of a line and the uses of a name all stay on their lines while
  // lines are added and removed (`onEdited`). The core knows the file as
  // it is on disk, so a line number is translated between the text on
  // screen and the saved text wherever the core is asked or its answer is
  // drawn (`savedPlace`, `shownPlace` and the functions of `edits`). A name
  // on a line that was changed since the last save can be followed once
  // the file is saved.
  //
  // The file on disk can change while the user changes it here. Without
  // changes that are not saved, the view shows the file as it is on disk
  // now. With such changes, the view keeps showing them and a bar says
  // that the file changed on disk. The file is not saved from then on
  // (`app.saveFile`), so that the change on disk is not written over. The
  // button "Load from disk" of the bar loads the file from disk after
  // asking, which drops the changes. Closing the tab without saving and
  // opening the file again shows the file from disk too. The bar lies over
  // the first lines of the code, so it can be hidden. It is shown again
  // when a save is not made.
  //
  // The language server of the file. When the user has a language server
  // for the language of the file, such as gopls for Go, the view uses it
  // (see lib/state/lsp.svelte.ts for which files a server is told about
  // and how it is told of a change).
  //   - The errors and warnings of the server are underlined in the code
  //     with a wavy line, and each has a tick at the right edge of the
  //     view (`diagnostics`, `diagnosticTicks`).
  //   - When the pointer rests on code, a card shows the errors and
  //     warnings at that place and what the server says about the name
  //     there, such as its type (`overCode`).
  //   - While the user types a name, a list shows what can be typed
  //     there (`wantCompletion`).
  // A file without a language server has none of these.
  //
  // The props:
  //   - `relPath` is the file to show.
  //   - `line` is the line to scroll to and highlight, or null for none.
  //   - `span` names characters of that line to mark, when what led here
  //     was a name and not only a line.
  //   - `top`, when it is not null, is the first line to have in view. It
  //     is used in place of `line` for scrolling when the user comes back
  //     to a file.
  //   - `reveal` is a number that changes each time the view is asked to
  //     show `line` again. The view scrolls whenever it changes.
  //   - `refresh` is a number that changes when the file changed on disk.
  //     The file is then read again and the view stays where it is.
  //   - `pane` is the side of the editor area this view is in (see
  //     lib/state/pane.svelte.ts). The view writes into it where the user is
  //     in the file.
  //   - `focused` is true while that side has the focus. The keys the view
  //     listens for on the whole window work only then.
  //
  // The size of the code is the setting `codeFontSize`, which the user
  // changes in Settings under Appearance. A line is 20 pixels tall at the
  // default size of 13 pixels and keeps that proportion at every other size.
  // Both are given to the styles as `--source-font-size` and
  // `--source-line-height`.
  const fontSize = $derived(codeFontSize(app.settings?.codeFontSize));
  const lineHeight = $derived(Math.round((fontSize * 20) / CODE_FONT_DEFAULT));
  const OVERSCAN = 60;
  // The lines that are in the page change only when the view has scrolled
  // past a multiple of this many lines (see `first` and `last`). While the
  // lines in the page stay the same, a scroll step changes nothing in the
  // page, and the browser has no line to draw again. When they change, the
  // browser draws every line in the page again, so a smaller number means
  // more of that work. A larger number means more lines are made at once
  // and more lines are kept in the page. The number is the one
  // DiffView.svelte uses (`ROW_STEP` there). Measured on a file of 1,000 lines
  // with the whitespace marks on, the browser's work for a frame while
  // scrolling was 5.1 ms with 1 and 1.8 ms with 20.
  const ROW_STEP = 20;

  let {
    relPath,
    line = null,
    span = null,
    top = null,
    reveal = 0,
    refresh = 0,
    pane,
    focused,
  }: {
    relPath: string;
    line?: number | null;
    span?: NavSpan | null;
    top?: number | null;
    reveal?: number;
    refresh?: number;
    pane: Pane;
    focused: boolean;
  } = $props();

  let viewport: HTMLDivElement | undefined = $state();
  // The element around `viewport`. It also holds the ticks at the right
  // edge of the view, which are not inside `viewport` and so do not move
  // or change when the code scrolls.
  let frame: HTMLDivElement | undefined = $state();
  // The element that holds the lines in the page.
  let rows: HTMLDivElement | undefined = $state();
  // The lines of the file as HTML, and the same lines as plain text.
  let lines = $state<string[]>([]);
  let text: string[] = [];
  // How each line of the file ends, in the order of `lines`.
  let endings = $state.raw<LineEnding[]>([]);
  let truncated = $state(false);
  let problem = $state<string | null>(null);
  let loading = $state(true);
  let scrollTop = $state(0);
  let height = $state(600);
  // How wide the scroll bar is that the view draws beside the code, in
  // pixels. It is 0 where the scroll bar is drawn over the code, as on
  // macOS. The ticks are placed this far from the right edge of `frame`,
  // so that they are beside the scroll bar and not under it.
  let barWidth = $state(0);
  // How tall the scroll bar is that the view draws below the code, in
  // pixels. It is 0 where the scroll bar is drawn over the code.
  let barHeight = $state(0);
  // The path of the file whose lines are in `lines`, and the entry of
  // `sourceCache` those lines were made from. Both are null while no file is
  // on screen. `coloured` is true when `lines` holds the coloured lines of
  // that entry, and false when it holds its lines without colours.
  let shownPath: string | null = null;
  let shown: KeptSource | null = null;
  let coloured = false;
  // A number this component changes to have the file read again.
  //   - It changes after the changes of the user were dropped.
  //   - It changes when a read has ended and the file changed on disk
  //     while that read was running (see `reading`).
  let reread = $state(0);
  // The read of a file that is running, or null when none is. A read
  // runs from the moment the file is asked for until its coloured lines
  // are on screen.
  //   - `key` is the key of the file in `sourceCache`.
  //   - `stopped` is true when the answer is not wanted any more, because
  //     another file is on screen or this component was removed.
  //   - `again` is true when the same file has to be read once more after
  //     this read, because it was asked for while this read was running.
  let reading: { key: string; stopped: boolean; again: boolean } | null = null;
  // True from the moment the changed text of the user is no longer what
  // the view draws until lines of the file on disk are on screen.
  let dropped = false;

  // The file as the user is changing it, or null (see edits.svelte.ts).
  // `editing` is true once the user has changed its lines. From then on
  // the lines on screen are the lines of `edit`, and not `lines` and
  // `text`, which hold the file as it was read.
  const edit = $derived(edits.of(relPath));
  const editing = $derived(!!edit?.changed);
  // How many lines the text on screen has.
  const lineCount = $derived.by(() => {
    if (!edit?.changed) return lines.length;
    void edit.rev;
    return edit.buffer.lines.length;
  });
  // The lines of the text on screen, without the "\n" at their ends.
  const code = (): readonly string[] =>
    edit?.changed ? edit.buffer.lines : text;
  // How many characters line `number` has in `code()` and in the page in
  // front of its first character in `lineText(number)`: 1 for the first
  // line of a file that starts with a byte order mark and has no change
  // yet, and 0 for every other line.
  const marksBefore = (number: number) =>
    !edit?.changed && number === 1 && text[0]?.startsWith('\uFEFF') ? 1 : 0;
  // The text of line `number` as the user changes it, which is the text
  // the lines of `edit` have (see `splitText` in lib/edit-text.ts). The
  // caret and the text field count their columns in it.
  //   - A line of `edit` is returned as it is.
  //   - A line of a file that has no change yet is the text as it was
  //     read. It is returned without the "\r" at its end, which a file
  //     with the line endings of Windows has, and the first line without
  //     the byte order mark at the start of the file.
  function lineText(number: number): string {
    const line = code()[number - 1] ?? '';
    if (edit?.changed) return line;
    const end = line.endsWith('\r') ? line.length - 1 : line.length;
    return line.slice(marksBefore(number), end);
  }

  // The lines that are in the page are those from position `first` up to,
  // and without, position `last`, counted from 0.
  //   - `first` is the first line in view, rounded down to a multiple of
  //     ROW_STEP, less OVERSCAN lines.
  //   - `last` is the line after the last line in view, rounded up to a
  //     multiple of ROW_STEP, plus OVERSCAN lines.
  // So at least OVERSCAN lines, and fewer than OVERSCAN + ROW_STEP lines,
  // are in the page above the view and below it, and both numbers stay the
  // same while the view scrolls between two multiples of ROW_STEP lines.
  // The first line in the page is never past the end of the file, whatever
  // `scrollTop` says.
  const first = $derived(
    Math.min(
      Math.max(
        0,
        Math.floor(Math.floor(scrollTop / lineHeight) / ROW_STEP) * ROW_STEP -
          OVERSCAN,
      ),
      Math.max(0, lineCount - 1),
    ),
  );
  const last = $derived(
    Math.min(
      lineCount,
      Math.ceil(Math.ceil((scrollTop + height) / lineHeight) / ROW_STEP) *
        ROW_STEP +
        OVERSCAN,
    ),
  );
  const gutter = $derived(String(lineCount).length);
  // The lines in the page as HTML.
  const pageRows = $derived.by(() => {
    if (!edit?.changed) return lines.slice(first, last);
    void edit.rev;
    return edit.html.slice(first, last);
  });
  // How line `number` of the text on screen ends, for the mark of its
  // line ending. A file that is being changed is written with one kind of
  // line break (see `TextForm` in lib/edit-text.ts).
  function endingOf(number: number): LineEnding | null {
    if (!edit?.changed) return endings[number - 1] ?? null;
    if (number === lineCount && !edit.buffer.form.finalNewline) return 'none';
    return edit.lineBreak === '\r\n' ? 'crlf' : 'lf';
  }

  // The width of the longest line that has been in the page since the file
  // was put on screen, in pixels, and the font size it was measured at.
  // The width is 0 while no line has been wider than the view.
  // `.source-sizer` is at least `leastWidth` pixels wide, so the view can
  // scroll as far sideways as that line needs after the line has left the
  // page. Without it the room to scroll sideways would shrink when a long
  // line leaves the page, and the lines in view would move sideways.
  let widest = $state({ fontSize: 0, width: 0 });
  // A width that was measured at another font size is not used.
  const leastWidth = $derived(widest.fontSize === fontSize ? widest.width : 0);
  // Measures the lines in the page whenever they change. `.source-rows` is
  // as wide as its longest line, and never narrower than `.source-sizer`,
  // which is as wide as the view or `leastWidth`. So a width greater than
  // both of those is the width of a line.
  // Nothing is measured while the text about the last change of a line
  // (`blame`) is in the page, because that text makes its line longer.
  $effect(() => {
    void pageRows;
    const [view, holder, size] = [viewport, rows, fontSize];
    if (!view || !holder) return;
    if (blame?.found && blame.line > first && blame.line <= last) return;
    const least = untrack(() => leastWidth);
    const drawn = holder.offsetWidth;
    if (drawn > Math.max(least, view.clientWidth))
      widest = { fontSize: size, width: drawn };
  });

  // Tells `pane` the first line in view when the view is scrolled to
  // `scrolled` pixels. While another file is being read, the view is empty and
  // its scroll position says nothing about either file.
  function noteTop(scrolled: number) {
    if (!shownPath || untrack(() => loading)) return;
    pane.scrolledTo(shownPath, Math.floor(scrolled / lineHeight) + 1);
  }

  // `measure` only writes `scrollTop` and `height` and never reads them, so
  // that an effect which calls it does not run again on every scroll.
  // `lastScrolled` is the scroll position `measure` saw last.
  let lastScrolled = 0;
  function measure() {
    if (!viewport) return;
    const scrolled = viewport.scrollTop;
    // The bar for the selected lines is placed in the window, so it would
    // stay behind when the code scrolls away under it. `lastScrolled` is a
    // plain variable, so that reading it here makes no effect run again.
    // The bar belongs to the side that has the focus.
    if (scrolled !== lastScrolled) {
      if (untrack(() => focused)) discuss.clearSelection();
      blameCard = null;
      app.saveScrollSoon();
    }
    lastScrolled = scrolled;
    scrollTop = scrolled;
    height = viewport.clientHeight;
    barWidth = viewport.offsetWidth - viewport.clientWidth;
    barHeight = viewport.offsetHeight - viewport.clientHeight;
    noteTop(scrolled);
    untrack(keepCursorInView);
  }

  // The wheel and the trackpad while the pointer is over a tick. The ticks
  // are not inside `viewport`, so the browser does not scroll the code by
  // itself there. This scrolls it by the distance the wheel reports.
  function onTickWheel(event: WheelEvent) {
    if (event.ctrlKey || !viewport) return;
    const unit =
      event.deltaMode === 1 ? lineHeight : event.deltaMode === 2 ? height : 1;
    viewport.scrollBy(event.deltaX * unit, event.deltaY * unit);
  }

  // The key of a file in `sourceCache`: the folder of the workspace and the
  // path of the file inside it, so that files of two workspaces with the
  // same path are kept apart.
  const cacheKey = (path: string) =>
    untrack(() => `${app.workspace?.root ?? ''}\n${path}`);

  // Puts the lines `html` of `file` on screen as the file at `path`. `html`
  // is either `file.html` or the same lines without colours.
  function show(path: string, file: KeptSource, html: string[]) {
    lines = html;
    if (file !== shown || dropped) {
      text = linesOf(file.text);
      endings = endingsOf(file.text);
      truncated = file.truncated;
      // The file may have changed since its bookmarks and its pinned lines
      // were made.
      const marks = app.bookmarksOf(path);
      const now = reanchored(marks, text);
      if (now !== marks) app.setBookmarks(path, now);
      app.setPins(path, reanchored(app.pinsOf(path), text));
      shown = file;
      // The language server of the file is told the text that is on
      // screen now.
      lsp.show(path, fileSource(file.text), file.text.endsWith('\n'));
    }
    coloured = html === file.html;
    problem = null;
    if (path !== shownPath) widest = { fontSize: 0, width: 0 };
    shownPath = path;
    loading = false;
    dropped = false;
  }

  // Called when the file on screen is about to be replaced by another
  // one, and when this component is removed.
  //   - Typing ends.
  //   - A file with changes that are not saved stays in `edits`, so the
  //     changes are on screen again when the user comes back.
  //   - A file without such changes is forgotten there. If it was changed
  //     and saved, `sourceCache` is given the saved text, so that the file
  //     is not shown with its older text when the user comes back.
  //   - The language server of the file is told that the file is no
  //     longer on screen (`lsp.hide`).
  function leave() {
    held.forget();
    const path = shownPath;
    typing = false;
    col = 0;
    vimPending = NO_KEYS;
    const made = path ? edits.of(path) : null;
    closeCompletion();
    hideCard();
    if (!path) return;
    if (!made) return lsp.hide(path, false);
    made.editor.escape();
    made.buffer.finish(made.editor.pos);
    made.sync();
    // The language server keeps a file with changes that are not saved.
    lsp.hide(path, made.dirty);
    if (made.dirty) return;
    if (made.changed && shown)
      sourceCache.keep(cacheKey(path), {
        text: made.buffer.text(),
        highlighter: shown.highlighter,
        truncated: false,
        stamp: made.stamp,
      });
    edits.close(path);
  }
  $effect(() => () => leave());

  // Drops the changes of the file `made`, which is the file on screen, so
  // that the view shows the file as it is on disk. The user is asked
  // first, because the changes cannot be brought back.
  async function loadFromDisk(made: EditFile) {
    const path = made.path;
    const answer = await app.choose({
      title: 'Load the file from disk?',
      text:
        `Your changes to ${path.split('/').pop()} that are not saved ` +
        'are lost.',
      answers: [
        { id: 'cancel', label: 'Cancel' },
        { id: 'load', label: 'Load from disk', primary: true },
      ],
    });
    if (answer === 'load' && edits.of(path) === made) edits.close(path);
  }

  // When the changes of the user are dropped while their file is on
  // screen, the file is read again and shown as it is on disk. The
  // changes are dropped by `loadFromDisk`.
  let wasEditing = false;
  $effect(() => {
    const [now, path] = [editing, relPath];
    untrack(() => {
      if (wasEditing && !now && path === shownPath) {
        dropped = true;
        typing = false;
        reread++;
      }
      wasEditing = now;
    });
  });

  // Reads the file whenever a different file is shown, and again when
  // `refresh` says the file changed on disk. Colouring a file takes up to a
  // second, so the view does not wait for it where it has other lines to
  // show.
  //
  // A different file starts at its top. What is on screen first depends on
  // `sourceCache`, which keeps the files that were shown last.
  //   - When the cache has the file, its lines are on screen at once. The
  //     file is still read, and the lines are replaced only when the text
  //     on disk is not the text they were made from.
  //   - Otherwise the view is empty until the file is read. Its lines are
  //     then on screen without colours, and with colours as soon as the
  //     colouring is done.
  //
  // A file that is read again keeps its lines on screen until the new ones
  // are coloured, and stays scrolled where it was.
  //
  // One read of a file runs at a time (`reading`). A file that changes on
  // disk several times a second asks for a read each time.
  //   - While a read of the same file is running, no second read is
  //     started. The file is read once more when the running read has
  //     ended.
  //   - A read of another file is stopped, and its answer is ignored.
  //
  // Nothing is read when the lines on screen were made from the bytes the
  // file has on disk now. `pane.fileInfo` holds the hash of those bytes: it
  // is read just before `refresh` changes, and `KeptSource.stamp` is the
  // same hash of the bytes the lines were made from. A file the user has
  // changed is always read, because the answer says whether the file on
  // disk is still the text the changes started from.
  $effect(() => {
    const path = relPath;
    void [refresh, reread];
    const key = cacheKey(path);
    let cancelled = false;
    const running = reading;
    if (running && running.key !== key) running.stopped = true;
    if (path !== shownPath) {
      untrack(leave);
      scrollTop = 0;
      if (untrack(() => edits.of(path)?.changed)) {
        // The text the user changed is in `edits`, so it is on screen at
        // once. The file is still read, to see whether it changed on
        // disk.
        lines = [];
        text = [];
        endings = [];
        truncated = false;
        problem = null;
        shown = null;
        coloured = false;
        widest = { fontSize: 0, width: 0 };
        shownPath = path;
        loading = false;
        // The language server of the file is told the changed text. It
        // is told without this effect watching what the call reads, so
        // that the file is not read again when a server changes its
        // state.
        untrack(() => {
          const made = edits.of(path);
          if (made) lsp.show(path, made.buffer, made.buffer.form.finalNewline);
        });
      } else {
        loading = true;
        problem = null;
        // The lines of the cache are put on screen after this effect, and
        // not inside it. The effect that scrolls the view then runs when
        // the lines are in the page, as it does for a file that was read.
        const kept = sourceCache.get(key);
        if (kept)
          queueMicrotask(() => {
            if (cancelled || kept === shown) return;
            show(path, kept, kept.html ?? plainLines(kept.text));
          });
      }
    }
    const stopMicrotask = () => {
      cancelled = true;
    };
    if (running && !running.stopped) {
      running.again = true;
      return stopMicrotask;
    }
    const upToDate = untrack(() => {
      const info = pane.fileInfo;
      const made = edits.of(path);
      return (
        path === shownPath &&
        shown !== null &&
        coloured &&
        !dropped &&
        (!made || (!made.changed && made.stamp === shown.stamp)) &&
        shown.stamp !== null &&
        info?.relPath === path &&
        info.hash === shown.stamp
      );
    });
    if (upToDate) return stopMicrotask;
    const mine = (reading = { key, stopped: false, again: false });
    // Reads the file. While the file is being changed, a save of it that
    // is running is waited for, because `EditFile.stamp` is the stamp of
    // what it wrote only afterwards. A save can write the file after the
    // core read it and before the answer is here. The answer then has the
    // text from before the save, so the file is read again.
    const read = async () => {
      for (;;) {
        const saves = edits.of(path)?.saves ?? 0;
        const content = await api.fileRead(path);
        await edits.of(path)?.idle();
        if (mine.stopped || (edits.of(path)?.saves ?? 0) === saves)
          return content;
      }
    };
    read()
      .then(async (content) => {
        if (mine.stopped) return;
        // `truncated` means that the file is larger than the core gives as
        // one text. Such a file is shown by LargeSourceView.svelte:
        // App.svelte renders that component in place of this one for every
        // file in `largeFiles`.
        if (content.truncated) return void largeFiles.add(key);
        const made = edits.of(path);
        if (made?.changed) {
          // The file is being changed, and its changed text is on screen.
          //   - The file on disk is the saved text: nothing to do.
          //   - It is another text, and the user has changes that are
          //     not saved: the changes stay on screen and the view says
          //     that the file changed on disk.
          //   - It is another text, and everything was saved: the file
          //     on disk is shown.
          const differs = content.stamp !== made.stamp && made.dirty;
          if (differs && !made.diskChanged) made.noticeHidden = false;
          made.diskChanged = differs;
          if (content.stamp === made.stamp || made.dirty) return;
          wasEditing = false;
          dropped = true;
          typing = false;
          edits.close(path);
        } else if (made && content.stamp !== made.stamp) {
          // Only the caret of the file was kept, for a text that is no
          // longer the text of the file.
          edits.close(path);
        }
        const file = sourceCache.keep(key, content);
        if (file === shown && coloured && !dropped) return;
        if (!file.html) {
          // Nothing of this file as it is on disk is on screen yet, so
          // its lines are shown without colours until the colouring is
          // done.
          if (path !== shownPath || dropped)
            show(path, file, plainLines(file.text));
          await file.colouring;
          if (mine.stopped) return;
        }
        show(path, file, file.html!);
      })
      .catch((error) => {
        if (mine.stopped) return;
        // A file that cannot be read while the user has changes of it in
        // memory keeps those changes on screen. With changes that are not
        // saved, the view says that the file changed on disk.
        const made = edits.of(path);
        if (made?.changed) return void (made.diskChanged = made.dirty);
        sourceCache.delete(key);
        lsp.hide(path, false);
        text = [];
        endings = [];
        lines = [];
        problem = error?.message ?? String(error);
        shown = null;
        shownPath = null;
        loading = false;
      })
      .finally(() => {
        if (reading === mine) reading = null;
        if (mine.again && !mine.stopped) reread++;
      });
    return stopMicrotask;
  });
  // The read that is running is stopped when this component is removed.
  $effect(() => () => {
    if (reading) reading.stopped = true;
  });

  // `readingLong` is true when the file has been read for longer than
  // READING_NOTE_DELAY milliseconds, and only then does the view say
  // "Reading…". A file is usually read within a few milliseconds, and a
  // note that is on screen for so short a time would only flicker.
  const READING_NOTE_DELAY = 300;
  let readingLong = $state(false);
  $effect(() => {
    if (!loading) return;
    const timer = setTimeout(() => (readingLong = true), READING_NOTE_DELAY);
    return () => {
      clearTimeout(timer);
      readingLong = false;
    };
  });

  // Scrolls when a file has been loaded and whenever `reveal` changes.
  //   - With `top` set, that line becomes the first line in view.
  //   - Otherwise, with `line` set, that line sits a third of the way down
  //     the view.
  //   - With neither, the view shows the top of the file.
  // The line cursor of the Vim keys (`cursor`) is put on `line`, or without
  // it on the first line in view. The caret is put on the first character
  // of `span`, or without it at the start of the line.
  // `top` and `line` are read without being watched, so that a change to
  // one of them alone, which happens while the app is on its way to another
  // file, does not move the file that is still on screen.
  $effect(() => {
    void reveal;
    if (loading || !viewport) return;
    const [toTop, toLine, toSpan] = untrack(() => [top, line, span]);
    cursor = toLine ?? toTop ?? 1;
    col = toSpan && toSpan.line === toLine ? toSpan.column : 0;
    viewport.scrollTop =
      toTop != null
        ? (toTop - 1) * lineHeight
        : toLine == null
          ? 0
          : Math.max(0, (toLine - 1) * lineHeight - viewport.clientHeight / 3);
    measure();
    untrack(() => pane.showOrigin(relPath));
  });

  $effect(() => {
    if (!viewport) return;
    const observer = new ResizeObserver(measure);
    observer.observe(viewport);
    return () => observer.disconnect();
  });

  const onMac = $derived(app.info?.platform === 'macos');
  // True when the key that turns a click into "go to definition" is held.
  const followKey = (event: MouseEvent | KeyboardEvent) =>
    onMac ? event.metaKey : event.ctrlKey;

  // The element that holds the text of the line with the given number, or
  // null when that line is not in the page.
  function textOf(lineNumber: number): Element | null {
    const row = rows?.children[lineNumber - 1 - first];
    return row?.querySelector('.source-text') ?? null;
  }

  // The text node that holds the character at index `column` of a line, and
  // the index of that character inside the node. `holder` is the element
  // from `textOf`. For the column directly after the last character, the
  // last text node and its length are returned. Returns null for a column
  // further out.
  function charAt(holder: Element, column: number): [Text, number] | null {
    const walker = document.createTreeWalker(holder, NodeFilter.SHOW_TEXT);
    let before = 0;
    let lastNode: Text | null = null;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const length = (node as Text).data.length;
      if (column < before + length) return [node as Text, column - before];
      before += length;
      lastNode = node as Text;
    }
    return lastNode && column === before
      ? [lastNode, lastNode.data.length]
      : null;
  }

  // The characters of `span` as a range of the page, or null when its line
  // is not in the page.
  function rangeOf(span: NavSpan): Range | null {
    const holder = textOf(span.line);
    if (!holder) return null;
    const start = charAt(holder, span.column);
    const end = charAt(holder, span.endColumn);
    if (!start || !end) return null;
    const range = new Range();
    range.setStart(start[0], start[1]);
    range.setEnd(end[0], end[1]);
    return range;
  }

  // The kinds of coloured code that are never a name to follow. The kind
  // `tk-number` is not among them, because lib/highlight-core.ts also gives
  // it to named constants and to the members of an enum, which are names. A
  // number is not taken for a name either way: `wordAt` returns no word for
  // text that starts with a digit.
  const NOT_A_NAME = '.tk-comment, .tk-string, .tk-operator';

  // The name under the point (x, y) of the window, as its line and columns,
  // or null when the point is not over a name. A word in a comment, text in
  // quotes and a number are not names. The empty space after the end of a
  // line is not part of the line's last word.
  function nameAt(x: number, y: number): NavSpan | null {
    let node: Node | null = null;
    let offset = 0;
    if (document.caretPositionFromPoint) {
      const caret = document.caretPositionFromPoint(x, y);
      node = caret?.offsetNode ?? null;
      offset = caret?.offset ?? 0;
    } else if (document.caretRangeFromPoint) {
      const caret = document.caretRangeFromPoint(x, y);
      node = caret?.startContainer ?? null;
      offset = caret?.startOffset ?? 0;
    }
    const element = node instanceof Element ? node : node?.parentElement;
    const holder = element?.closest('.source-text');
    const row = holder?.parentElement;
    if (!node || !holder || !row || !viewport?.contains(holder)) return null;
    const lineNumber = Number(row.dataset.line);
    // The column is the length of the line's text in front of the caret.
    const before = new Range();
    before.setStart(holder, 0);
    before.setEnd(node, offset);
    const word = wordAt(code()[lineNumber - 1] ?? '', before.toString().length);
    if (!word) return null;
    const found = {
      line: lineNumber,
      column: word.start,
      endColumn: word.end,
    };
    if (charAt(holder, word.start)?.[0].parentElement?.closest(NOT_A_NAME))
      return null;
    const box = rangeOf(found)?.getBoundingClientRect();
    if (!box || x < box.left - 1 || x > box.right + 1) return null;
    return found;
  }

  // The name under the pointer while the key for "go to definition" is held,
  // which is drawn underlined. `pointer` is where the pointer last was over
  // the view, so that pressing or releasing the key without moving the
  // pointer changes the underline too.
  let hover = $state<NavSpan | null>(null);
  let pointer: { x: number; y: number } | null = null;
  function underline(event: MouseEvent | KeyboardEvent) {
    hover =
      pointer && followKey(event) && !app.menu
        ? nameAt(pointer.x, pointer.y)
        : null;
  }

  // Where the pointer went down, to tell a click from a drag that selects
  // text.
  let pressedAt: { x: number; y: number } | null = null;
  const CLICK_SLACK = 3;
  // True from a press of the main button in the code until the pointer is
  // released, wherever that happens.
  let selecting = false;

  // The parts of this file that have a discussion or a visual, by the line
  // each starts on now. Each gets a mark in front of that line.
  const fileScopes = $derived(discuss.scopesIn(relPath));
  const marks = $derived.by(() => {
    const byLine = new Map<number, FileScope[]>();
    for (const one of fileScopes) {
      // The discussions are kept for the saved file. A part whose first
      // line was removed since the save has its mark on the next line
      // that is left.
      const line = edits.shownLineNear(relPath, one.now.startLine);
      byLine.set(line, [...(byLine.get(line) ?? []), one]);
    }
    return byLine;
  });
  // Where the part that is open in the panel is in this file now, or null.
  const openNow = $derived.by(() => {
    if (app.scope?.path !== relPath) return null;
    const saved =
      fileScopes.find((one) => sameScope(one.scope, app.scope))?.now ??
      asMade(app.scope);
    return {
      startLine: edits.shownLineNear(relPath, saved.startLine),
      endLine: edits.shownLineNear(relPath, saved.endLine),
    };
  });

  // What the mark of the parts that start on one line says while the
  // pointer is on it.
  const markTip = (found: FileScope[]) =>
    found
      .map((one) =>
        [
          scopeTitle(one.scope, one.now),
          one.threads.length ? 'discussion' : '',
          ...one.artifacts.map(
            (made) =>
              FILE_KINDS.find((kind) => kind.kind === made.kind)?.label ??
              made.kind,
          ),
        ]
          .filter(Boolean)
          .join(' · '),
      )
      .join('\n');

  // A click on a mark opens its part in the panel. Where several parts
  // start on the same line, a menu lists them.
  function openMark(event: MouseEvent, found: FileScope[]) {
    event.stopPropagation();
    if (found.length === 1) return app.openScope(found[0].scope);
    app.openMenu(
      event,
      found.map((one) => ({
        label: scopeTitle(one.scope, one.now),
        action: () => app.openScope(one.scope),
      })),
    );
  }

  // The first and the last line in the page of which `range` covers at least
  // one character, or null when it covers none.
  //
  // The lines are found by comparing `range` with the text of every line in
  // the page, and not by looking at where `range` starts and ends. A drag
  // that ends below the last line, or outside the code, leaves the end of
  // the selection on an element that is not a line. A selection that ends in
  // front of the first character of a line covers nothing of that line, so
  // the line is not counted.
  function linesIn(range: Range): [number, number] | null {
    let start: number | null = null;
    let end: number | null = null;
    for (const row of rows?.children ?? []) {
      const holder = row.querySelector('.source-text');
      if (!holder) continue;
      const part = new Range();
      part.selectNodeContents(holder);
      if (range.compareBoundaryPoints(Range.START_TO_START, part) > 0)
        part.setStart(range.startContainer, range.startOffset);
      if (range.compareBoundaryPoints(Range.END_TO_END, part) < 0)
        part.setEnd(range.endContainer, range.endOffset);
      if (part.collapsed || !holder.contains(part.startContainer)) continue;
      const number = Number((row as HTMLElement).dataset.line);
      start ??= number;
      end = number;
    }
    return start != null && end != null ? [start, end] : null;
  }

  // Called a moment after the pointer is released after a press in the
  // code (see the `mouseup` handler of the window). If text is selected
  // now, the selected lines become `discuss.selection`, and the bar that
  // offers to discuss or visualise them appears at the right edge of the
  // code (`barPlaceFor`). If no text is selected, the bar is removed.
  //
  // A selection inside one line counts only when it covers at least half of
  // the line's code, so that a word that was selected to copy it does not
  // bring the bar up.
  function onSelected() {
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed || !selection.rangeCount)
      return discuss.clearSelection();
    const found = selectedLines(selection.getRangeAt(0));
    if (!found) return discuss.clearSelection();
    const [start, end] = found;
    if (
      start === end &&
      selection.toString().trim().length <
        (code()[start - 1] ?? '').trim().length / 2
    )
      return discuss.clearSelection();
    // The core finds the definition around the lines in the saved file.
    discuss.select(
      relPath,
      edits.savedLineNear(relPath, start),
      edits.savedLineNear(relPath, end),
      barPlaceFor(start),
    );
  }

  // Where the bar belongs for a selection whose first line is line `first`
  // of the text on screen: at the right edge of the code and level with
  // that line (see $lib/select-bar). The scroll bar of the view is at that
  // edge, and the bar is put to the left of it.
  function barPlaceFor(first: number): BarPlace {
    const code = viewport?.getBoundingClientRect() ?? {
      top: 0,
      right: window.innerWidth,
      bottom: window.innerHeight,
    };
    const row = rows?.querySelector(`.source-line[data-line="${first}"]`);
    const lineTop = row?.getBoundingClientRect().top ?? null;
    return selectBarPlace(code, lineTop, window.innerWidth, barWidth);
  }

  // The selection as the bar shows it: the scope its buttons act on, and
  // where the bar is.
  const picked = $derived.by(() => {
    const now = discuss.selection;
    if (!now || now.path !== relPath) return null;
    const { lines, symbol, exact } = now.candidates;
    return {
      lines,
      symbol: symbol ?? null,
      // With `exact`, the lines are the definition, so there is no choice.
      choice: !!symbol && !exact,
      scope: now.useSymbol && symbol ? symbol : lines,
      place: now.place,
    };
  });

  // Starts a discussion about `scope`: opens it in the panel, with the
  // keyboard focus in the question box.
  function discussScope(scope: Scope) {
    app.openScope(scope, null, true);
    discuss.clearSelection();
    held.forget();
    window.getSelection()?.removeAllRanges();
  }

  // The commands that make a visual of `scope`, one for each kind.
  const visualiseItems = (scope: Scope): MenuItem[] => {
    const made = app.scopeArtifacts(scope);
    const thread = discuss.shown({ path: relPath, scope })?.id;
    return FILE_KINDS.map((kind) => ({
      label: kind.label,
      detail: kind.about,
      mark: made.some((one) => one.kind === kind.kind) ? 'made' : '',
      disabled: !app.activeAgent,
      action: () => {
        app.openScope(scope);
        discuss.clearSelection();
        app.askScoped(scope, kind.kind, thread);
      },
    }));
  };

  // The last change of the line the user clicked last. `found` is null
  // while git is being asked, and when git cannot say anything about the
  // line. `asked` is the time of the click in seconds since the start of
  // 1970, which the age of the commit is counted from.
  let blame = $state<{
    line: number;
    found: Blame | null;
    asked: number;
  } | null>(null);
  // Counts the questions to git, so that a slow answer about an earlier
  // line cannot replace the answer about the line clicked last.
  let blameAsks = 0;
  // Where the card with the whole commit is, in pixels of the window, or
  // null while it is hidden. `above` puts the card's bottom edge at `y` and
  // false puts its top edge there.
  let blameCard = $state<{ x: number; y: number; above: boolean } | null>(null);
  let blameCardTimer: ReturnType<typeof setTimeout> | undefined;
  const BLAME_CARD_WIDTH = 460;
  // How long the pointer rests on the text of the last change before the
  // card opens, in milliseconds.
  const BLAME_CARD_DELAY = 350;
  // Where the pointer was at the click that asked git, in pixels of the
  // window.
  let blameClick = { x: 0, y: 0 };

  // What `blame.found` is for a line that no commit has: every field of a
  // commit is empty.
  const NOT_COMMITTED: Blame = {
    committed: false,
    commit: '',
    author: '',
    byUser: false,
    time: 0,
    summary: '',
    body: '',
  };

  // Asks git about `number`, a line of the file on screen. A second click on
  // the same line asks nothing. `event` is the click.
  //
  // Git knows the saved file. While the file has changes that are not
  // saved, git is asked only about a line that still has its saved text,
  // and about the number that line has in the saved file. A line the user
  // added or changed is shown as not committed, without asking git.
  function askBlame(number: number, event: MouseEvent) {
    if (blame?.line === number) return;
    const mine = ++blameAsks;
    const path = relPath;
    clearTimeout(blameCardTimer);
    blameCard = null;
    blameClick = { x: event.clientX, y: event.clientY };
    const asked = Date.now() / 1000;
    const saved = edits.savedLine(path, number);
    if (saved == null || !edits.untouched(path, number))
      return void (blame = { line: number, found: NOT_COMMITTED, asked });
    blame = { line: number, found: null, asked };
    api
      .gitBlame(path, saved)
      .catch(() => null)
      .then((found) => {
        if (mine !== blameAsks || path !== relPath) return;
        // The line may have moved while git was asked (`onEdited`).
        const line = blame?.line ?? number;
        blame = found ? { line, found, asked: Date.now() / 1000 } : null;
      });
  }

  // Called while the pointer moves over the text of the last change, which
  // is the element `label`. The card opens when the pointer has rested on
  // the text for BLAME_CARD_DELAY milliseconds.
  //
  // The text is written at the end of the line the user clicked, so it can
  // appear under the pointer that made the click. The card does not open for
  // that: the pointer must first have moved more than CLICK_SLACK pixels
  // away from the place of the click.
  //
  // The card opens below the text. It opens above when the text is in the
  // lower half of the window, so that the card stays in the window.
  function overBlame(event: MouseEvent, label: HTMLElement) {
    if (
      Math.abs(event.clientX - blameClick.x) <= CLICK_SLACK &&
      Math.abs(event.clientY - blameClick.y) <= CLICK_SLACK
    )
      return;
    if (blameCard) return clearTimeout(blameCardTimer);
    clearTimeout(blameCardTimer);
    blameCardTimer = setTimeout(() => {
      if (!label.isConnected) return;
      const box = label.getBoundingClientRect();
      const above = box.top > window.innerHeight / 2;
      blameCard = {
        x: Math.max(
          8,
          Math.min(box.left, window.innerWidth - BLAME_CARD_WIDTH - 8),
        ),
        y: above ? window.innerHeight - box.top + 4 : box.bottom + 4,
        above,
      };
    }, BLAME_CARD_DELAY);
  }

  // Hides the card a moment after the pointer left the text or the card, so
  // that the pointer can cross the gap between the two. A card that was
  // about to open does not open.
  function hideBlameCardSoon() {
    clearTimeout(blameCardTimer);
    blameCardTimer = setTimeout(() => (blameCard = null), 200);
  }

  // Another file has no answer yet.
  $effect(() => {
    void relPath;
    blameAsks++;
    blame = null;
    blameCard = null;
  });

  // The bookmarks of the file on screen, and the lines they are on.
  const bookmarks = $derived(app.bookmarksOf(relPath));
  const bookmarked = $derived(new Set(bookmarks.map((mark) => mark.line)));

  // The pinned lines of the file on screen, and the lines they are on.
  const pins = $derived(app.pinsOf(relPath));
  const pinned = $derived(new Set(pins.map((pin) => pin.line)));

  // A double click on a line number adds a bookmark to its line, or removes
  // the one that is there. With the Alt key held it pins the line, or
  // removes the pin that is there.
  function onDoubleClick(event: MouseEvent) {
    const row = (event.target as Element)
      .closest('.source-num')
      ?.closest<HTMLElement>('.source-line');
    if (!row) return;
    const number = Number(row.dataset.line);
    const marked = code()[number - 1] ?? '';
    if (event.altKey) app.togglePin(relPath, number, marked);
    else app.toggleBookmark(relPath, number, marked);
  }

  // Goes to the next bookmark of the file, or with `forward` false to the
  // one before. Where the search for it starts depends on the Vim keys.
  //   - While the Vim keys are on, it starts from the line of the line
  //     cursor (`cursor`).
  //   - Otherwise it starts from the highlighted line (`line`) while that
  //     line is in view.
  //   - Otherwise it starts from the first line in view going forward and
  //     from the last line in view going backward, so that the nearest
  //     bookmark outside the view is found.
  function goToBookmark(forward: boolean) {
    const firstInView = Math.floor(scrollTop / lineHeight) + 1;
    const lastInView = Math.ceil((scrollTop + height) / lineHeight);
    const from = vim
      ? cursor
      : line != null && line >= firstInView && line <= lastInView
        ? line
        : forward
          ? firstInView - 1
          : lastInView + 1;
    const next = nextBookmark(bookmarks, from, forward);
    if (next) app.selectFile(relPath, next.line);
  }

  // How far down the view the tick for line `number` is, in pixels: the
  // same share of the view's height as the line's place in the file.
  const tickTop = (number: number) =>
    Math.round(((number - 0.5) / Math.max(1, lineCount)) * height) - 1;

  // The ticks for the places the search found, at the right edge of the
  // view, so that the user sees where in the file they are. Each has the
  // position in `matches` of the place it goes to, the line of that place,
  // and how far down the view it is. Places whose ticks would be at the
  // same height share one tick, which goes to the first of them. So no two
  // ticks have the same height, and the page keeps one element per height
  // (see the `{#each}` over `findTicks`): a change of the text that adds a
  // place above the others moves no tick and makes no new element.
  const findTicks = $derived.by(() => {
    const ticks: { index: number; line: number; top: number }[] = [];
    let lastTop = -1;
    matches.forEach((match, index) => {
      const top = tickTop(match.line);
      if (top === lastTop) return;
      lastTop = top;
      ticks.push({ index, line: match.line, top });
    });
    return ticks;
  });

  // The conflict markers in the text on screen. They are looked for again
  // when a file was read and when the user changed the text. The file has at
  // most 2 MiB, and looking through that much takes under a millisecond.
  const conflicts = $derived.by(() => {
    void [lines, textRev, edit?.rev];
    return conflictsIn(code());
  });
  const conflictMarks = $derived(
    conflictTicks(conflicts.blocks, lineCount, height),
  );

  // The ticks for the uses of the selected name in this file (`uses`, which
  // includes the selected name itself), one per line. They are drawn in a
  // lane of their own, to the left of the ticks of the search and of the
  // bookmarks, so no tick covers another. Lines whose ticks would be at the
  // same height share one tick, which goes to the first of them. `selected`
  // is true for the tick of the line the name was selected on, which is
  // drawn in the colour of the selected name. The ticks disappear when no
  // name is selected (`app.symbol` is null): after a click elsewhere in the
  // code and after Escape.
  const useTicks = $derived.by(() => {
    const ticks: { line: number; top: number; selected: boolean }[] = [];
    const useLines = [...new Set(uses.map((use) => use.line))].sort(
      (a, b) => a - b,
    );
    for (const number of useLines) {
      const top = tickTop(number);
      const isSelected = selected?.line === number;
      const last = ticks[ticks.length - 1];
      if (last?.top === top) {
        last.selected ||= isSelected;
        continue;
      }
      ticks.push({ line: number, top, selected: isSelected });
    }
    return ticks;
  });

  // Scrolls so that line `number` is in view. A line outside the view is put
  // a third of the way down it. The selected name stays selected.
  function showLine(number: number) {
    if (!viewport) return;
    const top = (number - 1) * lineHeight;
    if (
      top < viewport.scrollTop + 2 * lineHeight ||
      top > viewport.scrollTop + viewport.clientHeight - 2 * lineHeight
    )
      viewport.scrollTop = Math.max(0, top - viewport.clientHeight / 3);
  }

  // Goes to the place at position `index` of `matches`.
  function goToMatch(index: number) {
    if (!matches[index]) return;
    findIndex = index;
    findFrom = matches[index].line;
    showMatch();
  }

  function onClick(event: MouseEvent) {
    const press = pressedAt;
    pressedAt = null;
    if (event.button !== 0 || !press) return;
    if (
      Math.abs(event.clientX - press.x) > CLICK_SLACK ||
      Math.abs(event.clientY - press.y) > CLICK_SLACK
    )
      return;
    // A double click selects a word as text. Its first click has already
    // been handled here.
    if (event.detail > 1 || !window.getSelection()?.isCollapsed) return;
    const clicked = (event.target as Element).closest<HTMLElement>(
      '.source-line',
    );
    if (clicked) {
      cursor = Number(clicked.dataset.line);
      col = columnAt(clicked, event);
      // Without the Vim keys, a click in a file that can be changed is
      // where the user types from then on. With them, a click moves the
      // caret and leaves the mode as it is.
      if (!vim && canChange()) typing = true;
      if (edit) {
        tellEditor(edit.editor);
        edit.editor.moveTyping(edit.editor.pos);
      }
      // The press of the pointer took the keyboard focus from the text
      // field (see `onmousedown` of the view).
      void tick().then(focusField);
      askBlame(cursor, event);
    }
    const name = nameAt(event.clientX, event.clientY);
    const place = name && savedPlace(name);
    if (!place) return app.clearSymbol();
    if (followKey(event))
      app.goToDefinition(relPath, place.line, place.column, event.altKey);
    else app.selectSymbol(relPath, place.line, place.column);
  }

  // The name `name` of the text on screen as a place of the saved file,
  // which is what the core is asked about. Null for a name on a line that
  // was changed since the file was saved: the core does not know that
  // line, so its names can be followed once the file is saved.
  // The name the caret is on, as its line and columns, or null.
  //   - Without a caret there is no such name. The view shows a caret
  //     while the user types into the text (`typing`) and while the Vim
  //     keys are on (`vim`).
  //   - A caret directly after the last character of a name is on that
  //     name.
  //   - A word in a comment, text in quotes and a number are not names.
  //   - Null is returned while the line of the caret is not in the page,
  //     because the colours of the line say what is a comment.
  function nameAtCaret(): NavSpan | null {
    if (!typing && !vim) return null;
    const holder = textOf(cursor);
    if (!holder) return null;
    const word = wordAt(code()[cursor - 1] ?? '', col + marksBefore(cursor));
    if (!word) return null;
    if (charAt(holder, word.start)?.[0].parentElement?.closest(NOT_A_NAME))
      return null;
    return { line: cursor, column: word.start, endColumn: word.end };
  }

  // What F12 and Shift with F12 look up: a place of the saved file, or
  // null when there is nothing to look up.
  //   - While the caret is on a name, it is that name. A name on a line
  //     that was changed since the file was saved gives null (see
  //     `savedPlace`).
  //   - Otherwise it is the selected name (`app.symbol`), if there is one.
  function keyLookup(): { path: string; line: number; column: number } | null {
    const name = nameAtCaret();
    if (name) {
      const place = savedPlace(name);
      return place && { path: relPath, line: place.line, column: place.column };
    }
    const symbol = app.symbol;
    return symbol && { path: symbol.path, ...symbol.lookup };
  }

  function savedPlace(name: NavSpan): NavSpan | null {
    const line = edits.savedLine(relPath, name.line);
    if (line == null || !edits.untouched(relPath, name.line)) return null;
    return { ...name, line };
  }

  // A place the core gave for the saved file as a place of the text on
  // screen. Null when its line was changed or removed since the file was
  // saved, because its columns are then not the columns on screen.
  function shownPlace<Place extends NavSpan>(place: Place): Place | null {
    const line = edits.shownLine(relPath, place.line);
    if (line == null || !edits.untouched(relPath, line)) return null;
    return { ...place, line };
  }

  // The import whose path is under the pointer of `event`, with its line, or
  // null when the pointer is not on the path of an import (see `importAt`). The
  // path is read from the text on screen, so it is also found on a line
  // that was changed since the file was saved.
  function importUnder(event: MouseEvent) {
    const row = (event.target as Element).closest<HTMLElement>('.source-line');
    if (!row) return null;
    const text = lineText(Number(row.dataset.line));
    const imported = importAt(text, columnAt(row, event));
    if (!imported) return null;
    return { ...imported, line: Number(row.dataset.line) };
  }

  // The menu of a right-click in the code. It has commands for what is under
  // the pointer: a name, the path of an import, selected lines or a text
  // that can be read as something else. It ends with Cut, Copy and Paste.
  //   - Copy is there when text is selected.
  //   - Cut is there when text is selected and the file can be changed.
  //   - Paste is there when the file can be changed. It puts the text of the
  //     clipboard where the user right-clicked, or in the place of the
  //     selected text when the right-click was on it (`pasteRangeAt`). It is
  //     disabled while the clipboard holds no text.
  // Where none of these is there, this view has no menu, and
  // ContextMenu.svelte offers Copy for a right-click on selected text.
  // What was selected when the right button was pressed (see
  // `RightClickSelection` in lib/code-selection.ts).
  const rightClick = new RightClickSelection();

  function onMenu(event: MouseEvent) {
    rightClick.undo();
    const name = nameAt(event.clientX, event.clientY);
    const imported = importUnder(event);
    const scope = picked?.scope;
    const selected = window.getSelection()?.toString();
    // The selected code, kept now: the menu takes the keyboard focus, and
    // WebKit then removes the selection of the page.
    const marked = selectedRange();
    const wide = held.reachesOut ? marked : null;
    const editable = canChange();
    // True when the selected text can be read as something else, such as
    // a Unix time as a date (see lib/inspect.ts).
    const readable = !!selected && inspect(selected).length > 0;
    if (!name && !imported && !scope && !readable && !editable) return;
    hover = null;
    const items: MenuItem[] = [];
    if (imported) {
      // The file the import names is opened (see `app.goToImport`).
      const { clientX, clientY } = event;
      const { specifier } = imported;
      const line = edits.savedLineNear(relPath, imported.line);
      items.push({
        label: 'Go to file',
        action: () =>
          void app.goToImport(relPath, line, specifier, clientX, clientY),
      });
    }
    if (name) {
      // `line` is the line on screen, and `place` is the name in the
      // saved file, or null on a line that was changed since the save.
      const { line } = name;
      const place = savedPlace(name);
      items.push({
        label: 'Go to definition',
        disabled: !place,
        action: () =>
          place && app.goToDefinition(relPath, place.line, place.column),
      });
      if (hasPrototypes(relPath))
        items.push({
          label: 'Go to declaration',
          disabled: !place,
          action: () =>
            place &&
            app.goToDefinition(relPath, place.line, place.column, true),
        });
      items.push({
        label: 'Find references',
        disabled: !place,
        action: () =>
          place && app.findReferences(relPath, place.line, place.column),
      });
      items.push({
        label: pinned.has(line)
          ? 'Remove the pin from this line'
          : 'Pin this line',
        action: () => app.togglePin(relPath, line, code()[line - 1] ?? ''),
      });
    }
    if (scope) {
      if (items.length) items.push('separator');
      const what = scopeTitle(scope);
      items.push({
        label: `Discuss ${what}`,
        action: () => discussScope(scope),
      });
      for (const item of visualiseItems(scope))
        if (item !== 'separator')
          items.push({ ...item, label: `${item.label} of ${what}…` });
    }
    if (selected) {
      if (items.length) items.push('separator');
      const { clientX, clientY } = event;
      if (readable)
        items.push({
          label: inspectLabel(selected),
          action: () => app.openInspect(clientX, clientY, selected),
        });
      if (editable && marked) {
        const cut = marked;
        items.push({ label: 'Cut', action: () => void cutPicked(cut) });
      }
      items.push({
        label: 'Copy',
        action: () => void copySelected(selected, wide),
      });
    }
    if (!editable) return app.openMenu(event, items);
    const into = pasteRangeAt(event, marked);
    app.openMenuWithPaste(event, items, () => void pasteOver(into));
  }

  // Where the command Paste of the menu puts the text of the clipboard.
  //   - A right-click on the selected code `marked` replaces it.
  //   - A right-click on a line puts the text at the column under the
  //     pointer, or at the end of the line when the pointer is after it.
  //   - A right-click below the last line puts the text at the end of the
  //     file.
  function pasteRangeAt(event: MouseEvent, marked: CodeRange | null) {
    const target = event.target as Element;
    const row = target.closest<HTMLElement>('.source-line');
    let place: CodePlace;
    if (row) {
      place = { line: Number(row.dataset.line), col: columnAt(row, event) };
    } else {
      const last = Math.max(1, lineCount);
      place = { line: last, col: lineText(last).length };
    }
    if (marked && isWithin(place, marked)) return marked;
    return { from: place, to: place };
  }

  // The search for text in the file. `finding` is true while its bar is
  // open, `findQuery` is the text in its box and `findCase` is true when
  // capital letters are told from small ones.
  let finding = $state(false);
  let findQuery = $state('');
  let findCase = $state(false);
  let findInput: HTMLInputElement | undefined = $state();
  // True when the bar was last opened with the Vim key `/`, and false when
  // it was opened with Command or Control and F. `onFindKey` reads it,
  // because Enter in the box does something else after `/`.
  let findByVim = false;
  // Every place the text stands in the file. `lines` is read so that the
  // places are found again when another file, or the same file after a
  // change, has been loaded: `text` itself is not watched.
  // `textRev` is read too, so that they are found again after the user
  // changed the text.
  const matches = $derived.by(() => {
    void [lines, textRev];
    return finding ? findMatches(code(), findQuery, findCase) : [];
  });
  // The value `textRev` had when the search last showed a place.
  let findShownAt = 0;
  // Which of `matches` the view shows, or -1 when there are none.
  let findIndex = $state(-1);
  // The line the search counts from when the text in the box changes: the
  // first line in view when the bar was opened, and after that the line of
  // the place the user last went to.
  let findFrom = 1;

  // Opens the bar, or goes back to its box when it is open. Text that is
  // selected on one line is put into the box. `byVim` is true when the Vim
  // key `/` opened the bar (see `findByVim`).
  function openFind(byVim = false) {
    findByVim = byVim;
    const picked = window.getSelection()?.toString() ?? '';
    if (picked && !picked.includes('\n')) findQuery = picked;
    if (!finding) findFrom = Math.floor(scrollTop / lineHeight) + 1;
    finding = true;
    tick().then(() => {
      findInput?.focus();
      findInput?.select();
    });
  }

  // Scrolls so that the place the search is at is in view. A line outside
  // the view is put a third of the way down it. Once that line is in the
  // page, the view is also scrolled sideways if the place is beyond its left
  // or right edge. The line cursor of the Vim keys (`cursor`) is put on the
  // line of the place.
  function showMatch() {
    const match = matches[findIndex];
    if (!match || !viewport) return;
    cursor = match.line;
    const top = (match.line - 1) * lineHeight;
    const view = viewport;
    if (
      top < view.scrollTop + 2 * lineHeight ||
      top > view.scrollTop + view.clientHeight - 2 * lineHeight
    )
      view.scrollTop = Math.max(0, top - view.clientHeight / 3);
    tick().then(() => {
      const box = rangeOf(match)?.getBoundingClientRect();
      const frame = view.getBoundingClientRect();
      if (!box) return;
      if (box.left < frame.left + 60 || box.right > frame.right - 40)
        view.scrollLeft += box.left - frame.left - frame.width / 3;
    });
  }

  // Goes to the next place, or with `forward` false to the one before, and
  // from the last place to the first and back.
  function findNext(forward: boolean) {
    if (!matches.length) return;
    findIndex =
      (findIndex + (forward ? 1 : -1) + matches.length) % matches.length;
    findFrom = matches[findIndex].line;
    showMatch();
  }

  // When the places change, because the text in the box, the "Aa" button or
  // the file changed, the search shows the first place on or below
  // `findFrom`.
  //
  // When they change because the user changed the text, the search stays
  // at the place it was at, or goes to the next one, and the view does
  // not scroll: the user is typing somewhere else.
  $effect(() => {
    const found = matches;
    untrack(() => {
      const typed = textRev !== findShownAt;
      findShownAt = textRev;
      const at = found[findIndex] ? findIndex : -1;
      if (typed) return void (findIndex = at >= 0 ? at : found.length - 1);
      findIndex = firstMatchFrom(found, findFrom);
      showMatch();
    });
  });

  // The keys of the box of the search.
  //   - Enter goes to the next place, and Shift with Enter to the one
  //     before.
  //   - After the Vim key `/` opened the bar, Enter works as in Vim
  //     instead. The view stays at the place the search is at, and the
  //     keyboard leaves the box, so that the keys `n` and `N` go on from
  //     there. The bar stays open.
  //   - Escape closes the bar.
  function onFindKey(event: KeyboardEvent) {
    if (event.key === 'Enter' && findByVim && vim) {
      event.preventDefault();
      findInput?.blur();
    } else if (event.key === 'Enter') {
      event.preventDefault();
      findNext(!event.shiftKey);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      finding = false;
    }
  }

  // True while the setting that turns the Vim keys on is on.
  const vim = $derived(!!app.settings?.vimKeys);
  // The line the line cursor of the Vim keys is on, counted from 1. It is
  // kept up to date while the Vim keys are off too, so that it is on a
  // sensible line when they are turned on.
  let cursor = $state(1);
  // The Vim keys typed so far that are not a whole command yet.
  let vimPending = NO_KEYS;

  // ---- Changing the file (see "Changing the file" at the top)

  // The column of the caret in the line of the line cursor, counted from 0
  // in the units of a JavaScript string. It can be greater than the length
  // of that line: the Vim keys `j` and `k` keep the column while they pass
  // shorter lines. `edit.editor` holds the same place once `tellEditor`
  // was called, and `followEditor` copies it back from there.
  let col = $state(0);
  // True while what the user types goes into the text.
  //   - With the Vim keys on, that is the insert mode.
  //   - With them off, it is from a click in the code until a press of the
  //     pointer outside the view.
  let typing = $state(false);
  // The text field that takes what the user types. It is laid over the
  // line of the caret, and its own text is not drawn (see `.source-field`
  // in the style sheet).
  let field: HTMLTextAreaElement | undefined = $state();
  // Where the code of a line starts, in pixels from the left edge of
  // `.source-sizer`. Every line has its code at the same place.
  let codeLeft = $state(0);
  // Where the block that marks the caret in the normal mode of the Vim
  // keys is, in pixels from the left edge of `.source-sizer`, and how wide
  // it is. A width of 0 is drawn one character wide. Null while it is not
  // drawn.
  let block = $state<{ left: number; width: number } | null>(null);
  // Counts the changes of the text, for the search.
  let textRev = $state(0);

  // True when the text of the file on screen can be changed: it was read
  // with a stamp (see `FileContent` in ipc/types.ts).
  const canChange = () => (edit ? edit.stamp != null : !!shown?.stamp);

  // ---- Where the caret is (see lib/caret-place.ts)

  // Works out at which byte of the file a line of the text on screen
  // starts.
  const lineStarts = new LineStarts();
  // Where the caret is in the file, or null while this view draws no
  // caret. CaretPlace.svelte shows it in the bottom right corner of the
  // view.
  //   - With the Vim keys on, the view always draws a caret.
  //   - With them off, it draws one while the user types (`typing`).
  //
  // The byte is how many bytes of the file are in front of the caret.
  //   - For a file without changes, it is counted in the text as it was
  //     read, which has the bytes of the file on disk.
  //   - Once the user has changed the text, it is counted in the text as
  //     a save would write it: every line ends with the line break of
  //     `edit.lineBreak`, and a byte order mark of three bytes is in
  //     front of the first line when the file had one.
  //   - A file that cannot be changed was read with bytes that are not
  //     valid UTF-8. Its text does not say how many bytes it has, so no
  //     byte is given.
  const place = $derived.by(() => {
    void [lines, textRev, edit?.rev, edit?.lineBreak];
    const count = lineCount;
    if (!(vim || typing) || loading || problem || !count) return null;
    const all = code();
    const line = Math.min(Math.max(1, cursor), count);
    const shownText = lineText(line);
    const at = Math.min(col, shownText.length);
    let byte: number | null = null;
    if (canChange()) {
      const made = edit?.changed ? edit : null;
      byte =
        (made?.buffer.form.bom ? 3 : 0) +
        lineStarts.of(all, line - 1, made ? made.lineBreak.length : 1) +
        utf8Bytes(all[line - 1], 0, marksBefore(line) + at);
    }
    return {
      line,
      column: columnOf(shownText, at, tabSizeOf(app.settings?.tabSize)),
      byte,
    };
  });

  // Tells the user why a key that changes the text did nothing.
  function sayLocked() {
    app.notify('This file is not UTF-8 text, so it cannot be changed here.');
  }

  // What the Tab key puts in for the file `made`: one level of the
  // indentation the file itself uses, while the setting `detectIndent` is
  // on and the file has an indented line. Otherwise what the settings
  // `indentWith` and `tabSize` say.
  // How many spaces `<<` removes from a line that is indented with spaces: one
  // level of the indentation that Tab puts in, or a tab stop for a tab.
  function indentWidth(): number {
    const step = edit ? tabStep(edit) : '';
    if (step && step !== '\t') return step.length;
    return tabSizeOf(app.settings?.tabSize);
  }

  function tabStep(made: EditFile): string {
    const settings = app.settings;
    const own = settings?.detectIndent === false ? null : made.ownIndent;
    return (
      own ??
      indentBySetting(
        settings?.indentWith ?? 'spaces',
        tabSizeOf(settings?.tabSize),
      )
    );
  }

  // The file as it is being changed. It is made here when a key first
  // needs it, from the text that is on screen. Null while no text is on
  // screen.
  function startEdit(): EditFile | null {
    if (edit) return edit;
    if (loading || problem || !shown || shownPath !== relPath) return null;
    const made = edits.open(
      relPath,
      {
        text: shown.text,
        stamp: shown.stamp,
        highlighter: shown.highlighter,
        html: shown.html,
      },
      vim,
      { line: cursor - 1, col },
      app.settings?.lineEnding ?? 'git',
    );
    made.onChange = onEdited;
    return made;
  }

  // A SourceView that comes to a file which is being changed takes its
  // changes from then on.
  $effect(() => {
    const made = edit;
    if (!made) return;
    made.onChange = onEdited;
    return () => {
      if (made.onChange === onEdited) made.onChange = null;
    };
  });

  // The setting of the Vim keys can change while a file is being changed.
  $effect(() => {
    const on = vim;
    const made = untrack(() => edit);
    made?.editor.setVim(on);
    typing = false;
  });

  // Puts the caret of `editor` where the line cursor and `col` are. Other
  // parts of this component move the line cursor without the editor, so
  // this is called before the editor is given a key.
  function tellEditor(editor: Editor) {
    const at = editor.pos;
    if (at.line !== cursor - 1 || at.col !== col)
      editor.place({ line: cursor - 1, col });
  }

  // Called after the editor of `made` handled a key or a change: the line
  // cursor and `col` go where its caret is, and the view scrolls so that
  // the caret is in view.
  function followEditor(made: EditFile) {
    const { editor } = made;
    col = editor.pos.col;
    if (vim) typing = editor.mode === 'insert';
    made.sync();
    moveCursor(editor.pos.line + 1);
    void showCaret();
  }

  // Scrolls sideways so that the caret is in view, once the lines in the
  // page have been drawn again.
  async function showCaret() {
    await tick();
    const view = viewport;
    const holder = textOf(cursor);
    if (!view || !holder) return;
    const text = lineText(cursor);
    const at = Math.min(col, text.length);
    if (at === 0) return void (view.scrollLeft = 0);
    // The caret is in front of the character at `at`, or after the last
    // character of the line. `inPage` is where that character is in the
    // code of the line in the page.
    const inPage = at + marksBefore(cursor);
    const box =
      at < text.length
        ? rangeOf({ line: cursor, column: inPage, endColumn: inPage + 1 })
        : rangeOf({ line: cursor, column: inPage - 1, endColumn: inPage });
    const rect = box?.getBoundingClientRect();
    if (!rect) return;
    const x = at < text.length ? rect.left : rect.right;
    const frame = view.getBoundingClientRect();
    if (x < frame.left + 20) view.scrollLeft -= frame.left + 80 - x;
    else if (x > frame.right - barWidth - 40)
      view.scrollLeft += x - (frame.right - barWidth - 100);
  }

  // Called after every change of the lines of `edit`: at position `at` of
  // the lines, counted from 0, `removed` lines were replaced with `added`
  // lines. What this component keeps by line number moves with the lines.
  //   - The text about the last change of a line is removed when its line
  //     changed.
  //   - A bookmark and a pin move with their line. The ones on a removed
  //     line are removed.
  //   - The highlighted line of the last jump moves with its line.
  //   - The bar for selected lines, the underline of a name and the card
  //     of the language server are removed, because the code they belong
  //     to may have changed.
  function onEdited(at: number, removed: number, added: number) {
    const path = relPath;
    const moved = (line: number) => shiftedLine(line, at, removed, added);
    textRev++;
    lineStarts.changed(at);
    if (blame) {
      const inside = blame.line > at && blame.line <= at + removed;
      const to = inside ? null : moved(blame.line);
      if (to == null) {
        blameAsks++;
        blame = null;
        blameCard = null;
      } else if (to !== blame.line) blame = { ...blame, line: to };
    }
    if (removed !== added) {
      for (const [list, set] of [
        [
          app.bookmarksOf(path),
          (next: Bookmark[]) => app.setBookmarks(path, next),
        ],
        [app.pinsOf(path), (next: Bookmark[]) => app.setPins(path, next)],
      ] as const) {
        if (!list.some((mark) => mark.line > at)) continue;
        const next: Bookmark[] = [];
        for (const mark of list) {
          const line = moved(mark.line);
          if (line != null && !next.some((kept) => kept.line === line))
            next.push({ ...mark, line });
        }
        set(next);
      }
      if (pane.sourceLine != null && pane.selected === path) {
        const to = moved(pane.sourceLine);
        pane.sourceLine = to;
        if (pane.sourceSpan)
          pane.sourceSpan =
            to == null ? null : { ...pane.sourceSpan, line: to };
      }
      findFrom = moved(findFrom) ?? findFrom;
    }
    // The selection was one of the text before the change.
    held.forget();
    discuss.clearSelection();
    hover = null;
    hideCard();
  }

  // Runs `work` once Svelte has made every pending change to the page.
  // The effects below use it for work that makes the browser lay the page
  // out: reading where an element is, giving an element the keyboard
  // focus, and setting the selection of a text field.
  //
  // Such work must not run in the middle of an update. After a scroll,
  // Svelte puts the new lines into `.source-rows` first and moves
  // `.source-rows` to its new place afterwards. A browser that lays the
  // page out between the two steps scrolls the view by the height of the
  // new lines, because it keeps the line it has chosen at the same place
  // (scroll anchoring). The view would then be at the wrong line.
  function afterUpdate(work: () => void) {
    void tick().then(work);
  }

  // True while at least one line is in the page.
  const hasRows = $derived(pageRows.length > 0);
  // Where the code of a line starts (`codeLeft`), measured on a line in
  // the page. It is measured when the first lines are in the page, and
  // again when the font size or the width of the line numbers changes.
  // It is not measured when the view scrolls.
  $effect(() => {
    void [hasRows, fontSize, gutter];
    afterUpdate(() => {
      const holder = rows?.querySelector('.source-text');
      const sizer = rows?.parentElement;
      if (!holder || !sizer) return;
      codeLeft =
        holder.getBoundingClientRect().left -
        sizer.getBoundingClientRect().left;
    });
  });

  // Works out `block`, the place of the caret in the normal mode of the
  // Vim keys: the character at `col` of the line of the line cursor, or
  // the last character of a shorter line. An empty line has the block at
  // the start of the line. On a tab, the block is at the start of the tab and
  // one character wide. A block as wide as the tab would look like selected
  // text.
  $effect(() => {
    void [pageRows, fontSize, app.showWhitespace, app.showLineEndings];
    void [cursor, col];
    if (!vim || typing || loading || problem) return void (block = null);
    afterUpdate(placeBlock);
  });
  function placeBlock() {
    if (!vim || typing || loading || problem) return;
    const holder = textOf(cursor);
    const sizer = rows?.parentElement;
    if (!holder || !sizer) return void (block = null);
    const text = lineText(cursor);
    const at = Math.min(col, Math.max(0, text.length - 1));
    const origin = sizer.getBoundingClientRect().left;
    const inPage = at + marksBefore(cursor);
    const box = text.length
      ? rangeOf({
          line: cursor,
          column: inPage,
          endColumn: inPage + widthAt(text, at),
        })?.getBoundingClientRect()
      : null;
    if (!box?.width) {
      block = { left: holder.getBoundingClientRect().left - origin, width: 0 };
      return;
    }
    const onTab = text[at] === '\t';
    block = { left: box.left - origin, width: onTab ? 0 : box.width };
  }

  // Gives the text field the keyboard focus when nothing else should
  // have it: no dialog and no menu is open, no other text field has the
  // focus, and no code is selected. Giving it the focus would remove such
  // a selection.
  function focusField() {
    const input = field;
    const active = document.activeElement;
    if (!input || !typing || active === input) return;
    // The pointer is down in the code. The focus would end the drag that may
    // be selecting code, before anything is selected.
    if (selecting) return;
    if (app.dialog || app.menu) return;
    if (active && active !== document.body && !frame?.contains(active)) return;
    if (active?.closest?.('input, textarea, select')) return;
    // The selected code can be out of view, and the page then has no selection.
    if (held.isHeld || !window.getSelection()?.isCollapsed) return;
    input.focus({ preventScroll: true });
  }

  // Keeps the text field in line with the text and the caret, and gives
  // it the keyboard (`focusField`).
  //   - Its text is the line of the line cursor.
  //   - Its caret is at `col`, unless the user has selected text in it.
  $effect(() => {
    void [edit?.rev, lines, app.dialog, app.menu, finding, cursor, col];
    if (field && typing) afterUpdate(syncField);
  });
  function syncField() {
    const input = field;
    if (!input || !typing) return;
    const text = lineText(cursor);
    if (input.value !== text) input.value = text;
    const at = Math.min(col, text.length);
    const collapsed = input.selectionStart === input.selectionEnd;
    if (collapsed && input.selectionStart !== at)
      input.setSelectionRange(at, at);
    input.scrollLeft = 0;
    focusField();
  }

  // The line and the column of the code at the point of the click `event`
  // on the line `row`. A click in front of the code is column 0, and a
  // click after it is the end of the line.
  function columnAt(row: HTMLElement, event: MouseEvent): number {
    const holder = row.querySelector('.source-text');
    if (!holder) return 0;
    const { clientX: x, clientY: y } = event;
    let node: Node | null = null;
    let offset = 0;
    if (document.caretPositionFromPoint) {
      const caret = document.caretPositionFromPoint(x, y);
      node = caret?.offsetNode ?? null;
      offset = caret?.offset ?? 0;
    } else if (document.caretRangeFromPoint) {
      const caret = document.caretRangeFromPoint(x, y);
      node = caret?.startContainer ?? null;
      offset = caret?.startOffset ?? 0;
    }
    const number = Number(row.dataset.line);
    const length = lineText(number).length;
    if (!node || !holder.contains(node))
      return x < holder.getBoundingClientRect().left ? 0 : length;
    const before = new Range();
    before.setStart(holder, 0);
    before.setEnd(node, offset);
    const column = before.toString().length - marksBefore(number);
    return Math.min(Math.max(0, column), length);
  }

  // The code the user has selected, as places of the text. It stays selected
  // when its lines leave the page or are drawn again.
  const lengthOf = (line: number) => lineText(line).length;
  const codeLines: CodeLines = { lengthOf, hidden: marksBefore };
  const held = new HeldSelection(() => rows, codeLines);
  $effect(() => {
    void pageRows;
    afterUpdate(() => {
      const active = document.activeElement;
      const inField = !!active?.closest('input, textarea, select');
      held.redrawn(selecting, codeActive && !inField);
    });
  });

  // The code that is selected, or null when none is. After Command or Control
  // and A (`allSelected`) it is the whole file.
  function selectedRange(): CodeRange | null {
    if (!allSelected || !held.isHeld) return held.range();
    return {
      from: { line: 1, col: 0 },
      to: { line: lineCount, col: lengthOf(lineCount) },
    };
  }

  // The pointer was pressed in the code, where a selection can begin. The
  // second press of a double click selects a word, whose start the browser
  // knows.
  function startSelection(event: MouseEvent) {
    held.forget();
    const target = event.target as Element;
    const row = target.closest<HTMLElement>('.source-line');
    if (!row || event.detail > 1) return;
    const line = Number(row.dataset.line);
    held.press({ line, col: columnAt(row, event) });
  }

  // The first and the last line of the selected code. `range` is the
  // selection of the page, which is only a part of it when it reaches out of
  // the page. A selection that ends in front of the first character of a line
  // covers nothing of that line, so the line is not counted.
  function selectedLines(range: Range): [number, number] | null {
    const picked = held.reachesOut ? selectedRange() : null;
    if (!picked) return linesIn(range);
    const { from, to } = picked;
    const endsAtStart = to.col === 0 && to.line > from.line;
    return [from.line, endsAtStart ? to.line - 1 : to.line];
  }

  // A key that changes the code that is selected. Returns false for any other
  // key, and when no code is selected.
  //   - Backspace and Delete remove the code.
  //   - Command or Control with X cuts it, and with V puts the text of the
  //     clipboard in its place.
  //   - A character takes its place, and Enter puts a line break there. In
  //     the normal mode of the Vim keys a character is a command and not
  //     text, so this is not done there.
  // The user need not have clicked in the code before, because a drag over it
  // is enough to select it.
  function onSelectionKey(event: KeyboardEvent): boolean {
    const range = selectedRange();
    if (!range) return false;
    const key = event.key;
    const modified = event.metaKey || event.ctrlKey || event.altKey;
    // Command and Control both count, as for the app's other keys.
    const withCommand = event.metaKey || event.ctrlKey;
    const command = withCommand && !event.altKey && !event.shiftKey;
    const letter = key.toLowerCase();
    const removes = !modified && (key === 'Backspace' || key === 'Delete');
    const takesText = vim ? typing : canChange();
    const isText = key.length === 1 || key === 'Enter';
    const types = takesText && !modified && isText;
    const cuts = command && letter === 'x';
    const pastes = command && letter === 'v';
    if (!removes && !types && !cuts && !pastes) return false;
    event.preventDefault();
    event.stopPropagation();
    if (!canChange()) {
      sayLocked();
      return true;
    }
    if (cuts) cutCode(range);
    else if (pastes) void pasteOver(range);
    else if (removes) replaceCode(range, '');
    else replaceCode(range, key === 'Enter' ? '\n' : key, true);
    return true;
  }

  // Puts `text` in the place of the selected code `range`. With `typed` true
  // it is a character the user typed (see `Editor.replaceRange`).
  function replaceCode({ from, to }: CodeRange, text: string, typed = false) {
    allSelected = false;
    window.getSelection()?.removeAllRanges();
    cursor = from.line;
    col = from.col;
    // Without the Vim keys, the user types from here on, as after a click.
    if (!vim) typing = true;
    change((editor) =>
      editor.replaceRange(
        { line: from.line - 1, col: from.col },
        { line: to.line - 1, col: to.col },
        text,
        typed,
      ),
    );
  }

  // The code from one place of the text to another.
  function textIn({ from, to }: CodeRange): string {
    const picked: string[] = [];
    for (let line = from.line; line <= to.line; line++)
      picked.push(lineText(line));
    picked[picked.length - 1] = picked[picked.length - 1].slice(0, to.col);
    picked[0] = picked[0].slice(from.col);
    return picked.join('\n');
  }

  // Copies the selected code, for the command "Copy" of the context menu.
  // `inPage` is the text the browser has selected. It is only a part of the
  // selected code when that reaches out of the page. `range` is then the
  // whole selected code. The menu passes the range it kept when it opened.
  async function copySelected(
    inPage: string,
    range = held.reachesOut ? selectedRange() : null,
  ) {
    const text = range ? textIn(range) : inPage;
    await navigator.clipboard.writeText(text).catch((error) => app.fail(error));
  }

  // Puts the selected code `range` on the clipboard and removes it from the
  // file, for the command Cut of the context menu. The code stays when it
  // could not be copied, and when the file changed meanwhile.
  async function cutPicked(range: CodeRange) {
    const [path, rev] = [relPath, textRev];
    try {
      await navigator.clipboard.writeText(textIn(range));
    } catch (error) {
      return app.fail(error);
    }
    if (relPath === path && textRev === rev) replaceCode(range, '');
  }

  // The text `cutCode` is putting on the clipboard, or null. `onCopy` gives it
  // to the browser.
  let cutText: string | null = null;
  // Puts the selected code `range` on the clipboard and removes it from the
  // file. The code stays when the browser does not copy it.
  function cutCode(range: CodeRange) {
    cutText = textIn(range);
    const copied = document.execCommand('copy');
    cutText = null;
    if (copied) replaceCode(range, '');
    else app.notify('The code could not be copied, so it was not cut.');
  }

  // Puts the text of the clipboard in the place of the selected code `range`.
  // Nothing happens when the clipboard holds no text, and when the file was
  // changed or left while the clipboard was read.
  async function pasteOver(range: CodeRange) {
    const [path, rev] = [relPath, textRev];
    let pasted: string;
    try {
      pasted = await api.clipboardText();
    } catch (error) {
      return app.fail(error);
    }
    if (!pasted || relPath !== path || textRev !== rev) return;
    replaceCode(range, pasted.replace(/\r\n?/g, '\n'));
  }

  // Ends typing: with the Vim keys the editor goes back to the normal
  // mode, and without them the text field is removed.
  function stopTyping() {
    closeCompletion();
    const made = edit;
    if (vim && made?.editor.mode === 'insert') {
      tellEditor(made.editor);
      made.editor.escape();
      followEditor(made);
    }
    typing = false;
  }

  // Runs `change` on the editor of the file, for a key or an event that
  // changes the text, and then follows the caret. Nothing is run for a
  // file that cannot be changed.
  function change(run: (editor: Editor, made: EditFile) => void) {
    const made = startEdit();
    if (!made) return;
    if (made.stamp == null) return sayLocked();
    tellEditor(made.editor);
    tellIndent(made);
    run(made.editor, made);
    followEditor(made);
  }

  // Tells the editor of `made` how the file is indented: one level of its
  // indentation, and whether a line that ends with a colon opens a block, as
  // in Python.
  function tellIndent(made: EditFile) {
    made.editor.indent = { text: tabStep(made), width: indentWidth() };
    made.editor.colonOpensBlock = shown?.highlighter === 'python';
  }

  // A key that changes the text and that the text field does not handle
  // by itself. Returns false for a key it has nothing to do with.
  //   - Enter divides the line, and Tab puts in the indentation of the
  //     file.
  //   - Backspace at the start of a line joins the line to the one above,
  //     and Delete at the end joins the line below to it.
  //   - The arrow keys up and down, and Page Up and Page Down, move the
  //     caret by lines. Home and End go to the start and to the end of
  //     the line, which the text field does not do by itself on macOS.
  //     The arrow key left at the start of a line goes to
  //     the end of the line above, and the arrow key right at the end to
  //     the start of the line below.
  //   - Command or Control with Z takes the last change back, and with
  //     Shift as well makes it again. Outside macOS, Control with Y makes
  //     it again too.
  //   - Command with the arrow keys up and down on macOS, and Control with
  //     Home and End elsewhere, go to the start and to the end of the
  //     file.
  // `at` and `end` are the start and the end of the selection in the text
  // field, which are both the caret when nothing is selected there.
  function editKey(event: KeyboardEvent, at: number, end: number): boolean {
    const line = lineText(cursor);
    // Command and Control both count for undo, as for the app's other
    // keys in App.svelte.
    const command = event.metaKey || event.ctrlKey;
    const key = event.key;
    const page = Math.max(1, Math.floor(height / lineHeight) - 1);
    const to = (number: number, column: number) =>
      change((editor) =>
        editor.moveTyping({
          line: Math.min(Math.max(1, number), lineCount) - 1,
          col: column,
        }),
      );
    if (command && key.toLowerCase() === 'z')
      change((editor) => (event.shiftKey ? editor.redo() : editor.undo()));
    else if (command && !onMac && key.toLowerCase() === 'y')
      change((editor) => editor.redo());
    else if (onMac && event.metaKey && key === 'ArrowUp') to(1, 0);
    else if (onMac && event.metaKey && key === 'ArrowDown')
      to(lineCount, Infinity);
    else if (!onMac && event.ctrlKey && key === 'Home') to(1, 0);
    else if (!onMac && event.ctrlKey && key === 'End') to(lineCount, Infinity);
    else if (event.metaKey || event.ctrlKey || event.altKey) return false;
    else if (key === 'Enter') change((editor) => editor.newline());
    else if (key === 'Tab' && !event.shiftKey)
      change((editor, made) => editor.tab(tabStep(made)));
    else if (key === 'Tab') return true;
    else if (key === 'Backspace' && at === 0 && end === 0)
      change((editor) => editor.joinPrevious());
    else if (key === 'Delete' && at === line.length && end === at)
      change((editor) => editor.joinNext());
    else if (key === 'ArrowUp') to(cursor - 1, col);
    else if (key === 'ArrowDown') to(cursor + 1, col);
    else if (key === 'PageUp') to(cursor - page, col);
    else if (key === 'PageDown') to(cursor + page, col);
    else if (key === 'Home' && !event.shiftKey) to(cursor, 0);
    else if (key === 'End' && !event.shiftKey) to(cursor, Infinity);
    else if (key === 'ArrowLeft' && at === 0 && end === 0 && !event.shiftKey) {
      if (cursor > 1) to(cursor - 1, Infinity);
    } else if (
      key === 'ArrowRight' &&
      at === line.length &&
      end === at &&
      !event.shiftKey
    ) {
      if (cursor < lineCount) to(cursor + 1, 0);
    } else return false;
    return true;
  }

  // The keys of the text field. While the list of what can be typed is
  // open, its keys come first (`completionKey`). Escape leaves the insert
  // mode of the Vim keys. `editKey` handles the keys that do more than
  // change the text of the line, and every other key is left to the text
  // field.
  function onFieldKey(event: KeyboardEvent) {
    if (event.isComposing || !field) return;
    if (completionKey(event)) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (event.key === 'Escape' && vim) {
      event.preventDefault();
      event.stopPropagation();
      return stopTyping();
    }
    // The caret may have been moved in the field with a key the field
    // handles by itself, such as the arrow key to the left.
    col = field.selectionStart;
    if (editKey(event, field.selectionStart, field.selectionEnd)) {
      event.preventDefault();
      event.stopPropagation();
    }
  }

  // The text field changed its text: the line of the caret becomes that
  // text. A text with a line break in it, which the field can get from a
  // text that is dropped on it, becomes several lines.
  //
  // The language server is then asked what can be typed at the caret.
  //   - After a character was typed, it is always asked.
  //   - After any other change, such as Backspace, it is asked only while
  //     the list is open, so that the list shows what fits the text now.
  //   - It is not asked while a character is being composed from several
  //     keys.
  function onFieldInput(event: Event) {
    const input = field;
    if (!input) return;
    const value = input.value;
    const at = input.selectionStart;
    change((editor) => {
      if (!/[\r\n]/.test(value)) return editor.setLine(value, at);
      editor.setLine(value.slice(at).replace(/[\r\n]/g, ''), 0);
      editor.insertText(value.slice(0, at));
    });
    const typed = event as InputEvent;
    if (typed.isComposing) return;
    const character = typed.inputType === 'insertText' ? typed.data : null;
    if (character) wantCompletion(character);
    else if (completion) wantCompletion(null);
  }

  // Before the text field changes its text.
  //   - A file that cannot be changed stays as it is.
  //   - Undo and redo from the menu of the app take back and make again
  //     the changes of the file, and not the ones of the text field.
  function onFieldBefore(event: InputEvent) {
    if (!canChange()) {
      event.preventDefault();
      return sayLocked();
    }
    if (
      event.inputType === 'historyUndo' ||
      event.inputType === 'historyRedo'
    ) {
      event.preventDefault();
      const redo = event.inputType === 'historyRedo';
      change((editor) => (redo ? editor.redo() : editor.undo()));
    }
  }

  // Pasted text is put in at the caret, in place of the text that is
  // selected in the text field. It can have several lines.
  function onFieldPaste(event: ClipboardEvent) {
    event.preventDefault();
    const input = field;
    const pasted = event.clipboardData?.getData('text/plain');
    if (!input || !pasted) return;
    const [at, end] = [input.selectionStart, input.selectionEnd];
    change((editor) => {
      const line = lineText(cursor);
      if (end > at) editor.setLine(line.slice(0, at) + line.slice(end), at);
      else editor.place({ line: cursor - 1, col: at });
      editor.insertText(pasted.replace(/\r\n?/g, '\n'));
    });
  }

  // A key that is typed while `typing` is true and the text field does
  // not have the keyboard focus. That is so after the user selected code
  // with the pointer, and after a dialog was closed.
  //   - The keys that change selected code have been handled before
  //     (`onSelectionKey`). With something else selected, a character,
  //     Backspace and Delete do nothing. The key is stopped, so that the
  //     browser does nothing with it either.
  //   - With nothing selected, the key does what it does in the text
  //     field, which gets the keyboard focus for the keys after it.
  function typeOutside(event: KeyboardEvent) {
    if (!typing || !canChange()) return;
    const key = event.key;
    const used = () => {
      event.preventDefault();
      event.stopPropagation();
    };
    if (key === 'Escape' && vim) {
      used();
      return stopTyping();
    }
    const plain = !event.metaKey && !event.ctrlKey && !event.altKey;
    const selection = window.getSelection();
    if (selection && !selection.isCollapsed) {
      const removes = key === 'Backspace' || key === 'Delete';
      if (plain && (key.length === 1 || removes)) used();
      return;
    }
    const line = lineText(cursor);
    const at = Math.min(col, line.length);
    if (editKey(event, at, at)) return used();
    // A key that is typed with Alt or Control can be a character: Option
    // on macOS and AltGr elsewhere type brackets and braces on many
    // keyboards. The text field gets the keyboard focus here, and the
    // browser then types the character into it.
    if (!plain) return void field?.focus({ preventScroll: true });
    const cut = (from: number, to: number) => {
      used();
      change((editor) =>
        editor.setLine(line.slice(0, from) + line.slice(to), from),
      );
    };
    if (key === 'Backspace' && at > 0) cut(at - 1, at);
    else if (key === 'Delete' && at < line.length) cut(at, at + 1);
    else if (key.length === 1) {
      used();
      change((editor) =>
        editor.setLine(line.slice(0, at) + key + line.slice(at), at + 1),
      );
    }
  }

  // Tells the app which line the user is at (`pane.sourceFocus`), for the
  // outline of the file, which marks the definition that line is in.
  //   - While the line of the line cursor is in view, it is that line. A
  //     click on a line and a jump to a line put the line cursor there.
  //   - Otherwise it is the line a third of the way down the view.
  $effect(() => {
    const firstInView = Math.floor(scrollTop / lineHeight) + 1;
    const lastInView = Math.ceil((scrollTop + height) / lineHeight);
    pane.sourceFocus =
      cursor >= firstInView && cursor <= lastInView
        ? cursor
        : Math.floor((scrollTop + height / 3) / lineHeight) + 1;
  });

  // The first and the last line that are in view with their whole height.
  // Both are a line of the file, also when the view is less than one line
  // tall.
  function wholeLinesInView(view: HTMLDivElement): [number, number] {
    const end = Math.max(1, lineCount);
    const firstWhole = Math.ceil(view.scrollTop / lineHeight) + 1;
    const lastWhole = Math.floor(
      (view.scrollTop + view.clientHeight) / lineHeight,
    );
    return [
      Math.min(firstWhole, end),
      Math.min(Math.max(firstWhole, lastWhole), end),
    ];
  }

  // Moves the line cursor to the nearest line that is in view with its
  // whole height, when the line it is on is not. `measure` calls this
  // after every scroll, so the line cursor follows the view while the user
  // scrolls with the mouse, as the cursor of Vim does.
  function keepCursorInView() {
    if (!vim || !viewport) return;
    const [firstWhole, lastWhole] = wholeLinesInView(viewport);
    const kept = Math.min(Math.max(cursor, firstWhole), lastWhole);
    if (kept !== cursor) cursor = kept;
  }

  // Puts the line cursor on line `to`, or on the first or the last line of
  // the file when `to` is outside the file, and scrolls so that the line is
  // in view.
  //   - A line that is in view is not scrolled to.
  //   - A line less than the height of the view above or below it is
  //     scrolled to by as little as shows it, so it becomes the first or
  //     the last line in view.
  //   - A line further away is put a third of the way down the view.
  function moveCursor(to: number) {
    const view = viewport;
    if (!view) return;
    const target = Math.min(Math.max(1, to), Math.max(1, lineCount));
    cursor = target;
    const top = (target - 1) * lineHeight;
    const above = view.scrollTop - top;
    const below = top + lineHeight - (view.scrollTop + view.clientHeight);
    if (above > view.clientHeight || below > view.clientHeight)
      view.scrollTop = Math.max(0, top - view.clientHeight / 3);
    else if (above > 0) view.scrollTop = top;
    else if (below > 0) view.scrollTop = top + lineHeight - view.clientHeight;
  }

  // Scrolls the view by half its height, down or with `down` false up, and
  // moves the line cursor by as many lines, so that it stays at the same
  // height of the view.
  function moveHalfPage(down: boolean) {
    const view = viewport;
    if (!view) return;
    const half = Math.max(1, Math.floor(view.clientHeight / lineHeight / 2));
    view.scrollTop += (down ? half : -half) * lineHeight;
    moveCursor(cursor + (down ? half : -half));
  }

  // Puts the line cursor on the first line in view, on the one in the middle or
  // on the last one, for the Vim keys `H`, `M` and `L`.
  function moveInView(place: 'top' | 'middle' | 'bottom') {
    if (!viewport) return;
    const [first, last] = wholeLinesInView(viewport);
    if (place === 'top') moveCursor(first);
    else if (place === 'bottom') moveCursor(last);
    else moveCursor(Math.floor((first + last) / 2));
  }

  // Scrolls so that the line of the line cursor is at the top, in the
  // middle or at the bottom of the view. Near the start and the end of the
  // file the view scrolls as far as it can.
  function scrollCursorTo(place: 'top' | 'middle' | 'bottom') {
    const view = viewport;
    if (!view) return;
    const top = (cursor - 1) * lineHeight;
    const room = view.clientHeight - lineHeight;
    view.scrollTop =
      place === 'top' ? top : place === 'middle' ? top - room / 2 : top - room;
  }

  // The Vim keys `n` and `N`: goes to the next place the search found, or
  // with `forward` false to the one before, counted from the line of the
  // line cursor (see `matchFromLine` in lib/find.ts). Nothing happens
  // before the first search.
  //
  // When the bar of the search is closed, it is opened again with the text
  // that was searched for last, and the keyboard stays in the code. The
  // places are then worked out here first, because `matches` is empty
  // while the bar is closed.
  async function findFromCursor(forward: boolean) {
    if (!findQuery) return;
    const open = finding;
    const found = open ? matches : findMatches(code(), findQuery, findCase);
    const index = matchFromLine(found, open ? findIndex : -1, cursor, forward);
    if (!open) {
      // Opening the bar runs the effect that shows the first place on or
      // below `findFrom`. With the line of the wanted place in `findFrom`,
      // that effect scrolls to the right line at once.
      if (index >= 0) findFrom = found[index].line;
      finding = true;
      await tick();
    }
    if (index >= 0) goToMatch(index);
  }

  // Runs a command of the Vim keys. Going to a line by its number, and to
  // the first or the last line, is a jump like "Go to line": the line is
  // highlighted, and Back returns to where the view was.
  function runVim(command: VimCommand) {
    const lastLine = Math.max(1, lineCount);
    switch (command.kind) {
      case 'down':
        return moveCursor(cursor + command.lines);
      case 'up':
        return moveCursor(cursor - command.lines);
      case 'halfPageDown':
        return moveHalfPage(true);
      case 'halfPageUp':
        return moveHalfPage(false);
      case 'firstLine':
        return void app.selectFile(relPath, 1);
      case 'lastLine':
        return void app.selectFile(relPath, lastLine);
      case 'line':
        return void app.selectFile(relPath, Math.min(command.line, lastLine));
      case 'goToLine':
        return app.openGoToLine();
      case 'find':
        return openFind(true);
      case 'findNext':
        return void findFromCursor(command.forward);
      case 'toggleBookmark':
        return app.toggleBookmark(relPath, cursor, code()[cursor - 1] ?? '');
      case 'bookmark':
        return goToBookmark(command.forward);
      case 'scroll':
        return scrollCursorTo(command.to);
      case 'inView':
        return moveInView(command.at);
    }
  }

  // Handles the keys of the code before any other handler of the app:
  // the Vim keys (see lib/vim.ts and lib/edit-keys.ts), and the keys that
  // are typed into the text while its text field does not have the
  // keyboard focus (`typeOutside`).
  //
  // When it does something. The text of a file is on screen, no dialog
  // and no menu is open, and the keyboard is not in another text field.
  // The text field of the code handles its keys itself (`onFieldKey`).
  //
  // The Vim keys work while the setting `vimKeys` is on and neither Alt
  // nor Command is held. So every key of the app that is typed with
  // Command, and Control with a letter other than `d`, `u` and `r`, works
  // as it does without the Vim keys.
  //   - In the insert mode the keys are typed into the text.
  //   - In the normal mode a key is first read as a key that moves
  //     through the file (`vimKey`), and otherwise as a key of the editor
  //     (`Editor.key`), which moves inside the line and changes the text.
  //     The second key of a command of the editor, such as the `w` of
  //     `dw`, goes to the editor at once.
  //
  // Escape in a text field. Escape takes the keyboard out of a text field
  // that is not in a dialog, so that the next keys are Vim keys. The field
  // still gets the key, so the box of the search closes as it always does.
  //
  // Other handlers. The window calls this function before the element
  // that has the keyboard focus gets the key, and before `onKey` and the
  // key handlers of App.svelte and FilmPlayer.svelte get it (the capture
  // phase). A key that is used here is stopped, so none of them gets it.
  // That matters for `m`: a film that plays in the panel beside the code
  // turns its sound on and off with `m`, and with the Vim keys on, `m`
  // starts a bookmark command instead.
  //
  // The line cursor is put on a line in view before a command runs. It can
  // be on a line out of view when the user scrolled while the setting was
  // off and has just turned it on.
  function onCodeKey(event: KeyboardEvent) {
    if (!focused || app.dialog || app.menu || loading || problem) return;
    if (event.isComposing) return;
    const target = event.target as HTMLElement;
    if (target === field) return;
    const elsewhere = !!target.closest(
      'input, textarea, select, [contenteditable]',
    );
    if (!elsewhere && codeActive && onSelectionKey(event)) return;
    if (!vim) {
      if (!elsewhere && codeActive) typeOutside(event);
      return;
    }
    if (elsewhere) {
      if (event.key === 'Escape') target.blur();
      return;
    }
    if (edit?.editor.mode === 'insert') return typeOutside(event);
    if (event.metaKey || event.altKey) return;
    const use = () => {
      event.preventDefault();
      event.stopPropagation();
    };
    // The digits typed in front of a key of the editor, as in `3dd`.
    let typedCount = '';
    if (!edit?.editor.pending) {
      const step = vimKey(vimPending, event.key, event.ctrlKey);
      vimPending = step.pending;
      typedCount = step.count ?? '';
      if (step.used) {
        use();
        if (!step.command) return;
        keepCursorInView();
        return runVim(step.command);
      }
      // A key with a longer name, such as Shift, in the middle of a
      // command of `vimKey`.
      if (vimPending.count || vimPending.prefix) return;
    }
    // Only a key the editor can use makes the file one that is being
    // changed: a character, an arrow key, or Escape in the middle of a
    // command.
    const known =
      event.key.length === 1 ||
      event.key.startsWith('Arrow') ||
      (event.key === 'Escape' && !!edit?.editor.pending);
    const made = known ? startEdit() : null;
    if (!made) return;
    keepCursorInView();
    tellEditor(made.editor);
    const { editor } = made;
    tellIndent(made);
    const result = editor.key(event.key, event.ctrlKey, typedCount);
    if (!result.used) return;
    use();
    if (result.ask === 'locked') return sayLocked();
    followEditor(made);
  }

  // Called when the selection of the page changes. When the user moved the
  // caret inside the text field of the code, the column of the caret is
  // taken from the field.
  function onSelectionChange() {
    held.changed(selecting);
    if (field && document.activeElement === field) col = field.selectionStart;
  }

  // True when the last press of the pointer was inside the code. Command or
  // Control with A then selects the code.
  let codeActive = $state(false);

  // The line a jump led to (`line`) while its highlight is drawn, and
  // otherwise null. The highlight is removed when the user does something
  // in the code: a press of the pointer in the code, or a key that goes to
  // the code (`pane.forgetJump`). A press or a key that itself makes a
  // jump, such as F2 or a click that goes to a definition in this file,
  // makes the line of that jump highlighted.
  const shownLine = $derived(pane.jumpShown ? line : null);
  // The line that is highlighted for a moment because Back returned to it,
  // or null.
  const returnedLine = $derived.by(() => {
    const returned = pane.returned;
    if (returned?.path !== relPath) return null;
    return returned.line;
  });

  // True for a press on a scroll bar of the view. The browser reports such
  // a press with the view itself as its target, at a point outside the
  // area the code is drawn in. A scroll bar that the system draws over the
  // code takes no room, so a press on it is not told from a press in the
  // code.
  function pressOnScrollBar(event: MouseEvent): boolean {
    if (!viewport || event.target !== viewport) return false;
    const pastRight = event.offsetX >= viewport.clientWidth;
    const pastBottom = event.offsetY >= viewport.clientHeight;
    return pastRight || pastBottom;
  }

  // Removes the highlight for a key that goes to the code. A key goes to
  // the code in three cases.
  //   - The keyboard is in the text field of the line the user types in.
  //   - The last press of the pointer was in the code (`codeActive`), and
  //     the keyboard is in no other text field.
  //   - The Vim keys are on, and the keyboard is in no other text field.
  // A key that is only held with another key, such as Shift or Command,
  // does not count. Neither does a key while a dialog or a menu is open.
  function forgetJumpOnKey(event: KeyboardEvent) {
    if (!focused || shownLine == null || app.dialog || app.menu) return;
    if (['Meta', 'Control', 'Shift', 'Alt'].includes(event.key)) return;
    const target = event.target as HTMLElement;
    const inField = target === field;
    const inOtherField =
      !inField &&
      !!target.closest('input, textarea, select, [contenteditable]');
    const goesToCode = inField || (!inOtherField && (codeActive || vim));
    if (goesToCode) pane.forgetJump();
  }
  // True from the moment all the code was selected with that key until the
  // next press of the pointer. Copying then copies the whole file.
  let allSelected = $state(false);

  // Selects the code of every line that is in the page, and nothing else in
  // the window. Only the lines in view and a few around them are in the
  // page. `held` remembers that the whole file is selected, and selects the
  // other lines when the user scrolls to them.
  function selectAllCode() {
    const holders = rows?.querySelectorAll('.source-text');
    const selection = window.getSelection();
    if (!holders?.length || !selection) return;
    const last = holders[holders.length - 1];
    const range = new Range();
    range.setStart(holders[0], 0);
    range.setEnd(last, last.childNodes.length);
    // The text field of the code gives the keyboard up, so that a key
    // that is typed next does not go into the line of the caret.
    field?.blur();
    selection.removeAllRanges();
    selection.addRange(range);
    allSelected = true;
    held.holdAll({ line: lineCount, col: lengthOf(lineCount) });
  }

  // Puts code on the clipboard that the browser cannot copy by itself, because
  // not all of it is in the page.
  //   - The text that is being cut (`cutText`).
  //   - The whole file, when all the code was selected with Command or Control
  //     and A.
  //   - The selected code, when it reaches out of the page.
  // Any other copy is left to the browser.
  function onCopy(event: ClipboardEvent) {
    if (cutText != null) {
      event.preventDefault();
      event.clipboardData?.setData('text/plain', cutText);
      return;
    }
    if (allSelected && held.isHeld) {
      event.preventDefault();
      event.clipboardData?.setData('text/plain', code().join('\n'));
      return;
    }
    const range = held.reachesOut ? held.range() : null;
    if (!range || !focused) return;
    event.preventDefault();
    event.clipboardData?.setData('text/plain', textIn(range));
  }

  // True after Command or Control with K was pressed in the code, until
  // the next key. That next key formats the code when it is Command or
  // Control with F (see `formatSelection`). Any other key does what it
  // always does. A key that is only Command, Control, Shift or Alt is not
  // counted as the next key, so the user can let go of Command between
  // the two keys.
  let formatKeyPending = false;

  // Formats the selected lines with the formatter of the language of the
  // file, or the whole file when nothing is selected (see
  // `AppState.formatFile`). The file is not saved.
  function formatSelection() {
    const made = startEdit();
    if (!made) return;
    if (!made.editor.canEdit) return sayLocked();
    let lines: { first: number; last: number } | null = null;
    const selection = window.getSelection();
    const hasSelection =
      !!selection && !selection.isCollapsed && selection.rangeCount > 0;
    // With all the code selected (`allSelected`), the whole file is
    // formatted, as with nothing selected.
    if (hasSelection && !allSelected) {
      const found = selectedLines(selection.getRangeAt(0));
      if (found) lines = { first: found[0], last: found[1] };
    }
    selection?.removeAllRanges();
    discuss.clearSelection();
    void app.formatFile(made, lines);
  }

  function onKey(event: KeyboardEvent) {
    underline(event);
    if (!focused || app.dialog || app.menu) return;
    // The keys of the search work wherever the keyboard is, also in the box
    // of the search itself. Command and Control both count, as for the
    // app's other keys in App.svelte.
    const command = event.metaKey || event.ctrlKey;
    // The second key of Command with K, then Command with F. It is looked
    // at before the keys of the search, which also use Command with F.
    const onlyModifier = ['Meta', 'Control', 'Shift', 'Alt'].includes(
      event.key,
    );
    if (formatKeyPending && !onlyModifier) {
      formatKeyPending = false;
      const isFormatKey =
        command &&
        !event.altKey &&
        !event.shiftKey &&
        event.key.toLowerCase() === 'f';
      if (isFormatKey) {
        event.preventDefault();
        formatSelection();
        return;
      }
    }
    // With Shift as well, the key finds text in every file. App.svelte
    // handles that.
    if (
      command &&
      !event.altKey &&
      !event.shiftKey &&
      event.key.toLowerCase() === 'f'
    ) {
      event.preventDefault();
      openFind();
      return;
    }
    if (finding && command && event.key.toLowerCase() === 'g') {
      event.preventDefault();
      findNext(!event.shiftKey);
      return;
    }
    // The keys below work in the text field of the code as they do
    // outside every text field.
    const target = event.target as HTMLElement;
    if (target !== field && target.closest('input, textarea, select')) return;
    // Command with S (Control outside macOS) saves the changes. The file
    // is formatted first when the user turned that on for its language
    // (see `AppState.saveFile`).
    if (
      command &&
      !event.altKey &&
      !event.shiftKey &&
      event.key.toLowerCase() === 's'
    ) {
      event.preventDefault();
      void app.saveFile(relPath, true);
      return;
    }
    // Command with K (Control outside macOS) is the first of the two keys
    // that format the code. It counts only while the code is where the
    // keyboard acts (`codeActive`), as for the keys that change the text,
    // so that Command with Z takes the formatting back.
    if (
      codeActive &&
      command &&
      !event.altKey &&
      !event.shiftKey &&
      event.key.toLowerCase() === 'k'
    ) {
      event.preventDefault();
      formatKeyPending = true;
      return;
    }
    if (command && !event.altKey && event.key.toLowerCase() === 'a') {
      event.preventDefault();
      if (codeActive) selectAllCode();
      return;
    }
    if (event.key === 'Escape' && finding) {
      finding = false;
      return;
    }
    if (event.key === 'Escape') discuss.clearSelection();
    if (event.key === 'F2') {
      event.preventDefault();
      goToBookmark(!event.shiftKey);
      return;
    }
    if (event.key === 'Escape' && app.symbol) app.clearSymbol();
    if (event.key !== 'F12') return;
    const from = keyLookup();
    if (!from) return;
    event.preventDefault();
    if (event.shiftKey) app.findReferences(from.path, from.line, from.column);
    else app.goToDefinition(from.path, from.line, from.column);
  }

  // ---- The language server of the file (see lib/state/lsp.svelte.ts)

  // The errors, warnings and notes of the language server that cover a
  // line in the page, as they are in the text on screen. Only the lines
  // in the page are looked at, so this costs the same in a file with ten
  // thousand diagnostics as in a file with ten.
  const diagnostics = $derived.by(() => {
    if (loading || problem) return [];
    return lsp.marksIn(relPath, first + 1, last);
  });

  // The characters of the lines in the page that `diagnostics` cover, as
  // the spans `mark` draws, for each severity. A diagnostic that goes
  // over several lines gives one span for each of its lines in the page.
  // The columns of a diagnostic are columns of `lineText`, and a span has
  // the columns of the line in the page, which has one character more in
  // front of the first line of a file with a byte order mark
  // (`marksBefore`).
  const diagnosticSpans = $derived.by(() => {
    const spans: Record<LspDiagnostic['severity'], NavSpan[]> = {
      error: [],
      warning: [],
      info: [],
      hint: [],
    };
    for (const item of diagnostics) {
      const from = Math.max(item.line, first + 1);
      const to = Math.min(item.endLine, last);
      for (let number = from; number <= to; number++) {
        const columns = columnsIn(item, number, lineText(number).length);
        if (!columns) continue;
        const shift = marksBefore(number);
        spans[item.severity].push({
          line: number,
          column: columns.column + shift,
          endColumn: columns.endColumn + shift,
        });
      }
    }
    return spans;
  });

  // The ticks for the errors and warnings of the language server, at the
  // right edge of the view, in a lane of their own. Lines whose ticks
  // would be at the same height share one tick, which goes to the first
  // of them and is the tick of an error when one of them has an error.
  // Notes and hints have no tick.
  //
  // This goes through every diagnostic of the file, of which the core
  // keeps a bounded number (`DIAGNOSTICS_KEPT` in the module `lsp` of
  // codjiva-core). It runs when a list of diagnostics arrives and when
  // the number of lines or the height of the view changes, and not while
  // the user types within a line.
  const diagnosticTicks = $derived.by(() => {
    if (loading || problem) return [];
    const byTop = new Map<
      number,
      { line: number; top: number; what: 'error' | 'warning' }
    >();
    for (const item of lsp.marks(relPath)) {
      const what = item.severity;
      if (what !== 'error' && what !== 'warning') continue;
      const top = tickTop(item.line);
      const shared = byTop.get(top);
      if (!shared) byTop.set(top, { line: item.line, top, what });
      else if (what === 'error') shared.what = 'error';
    }
    return [...byTop.values()];
  });

  // The card of the language server (LspCard.svelte), which opens when
  // the pointer has rested on code for CARD_DELAY milliseconds. Null
  // while it is closed.
  //   - `marks` are the diagnostics at the place of the pointer.
  //   - `blocks` are what the server says about the name there. They are
  //     empty until the server has answered, and stay empty when it says
  //     nothing. Their code is plain text at first and gets its colours a
  //     moment later (see `runColours`).
  // The card opens only when it has something to show.
  let card = $state.raw<{
    x: number;
    y: number;
    above: boolean;
    marks: LspDiagnostic[];
    blocks: HoverBlock[];
  } | null>(null);
  // The place the card is open for, or is about to open for: the line
  // and the column of the first character of the word under the pointer,
  // or of the character under the pointer when it is not in a word. Null
  // when no card is wanted.
  let cardKey: string | null = null;
  let cardOpening: ReturnType<typeof setTimeout> | undefined;
  let cardClosing: ReturnType<typeof setTimeout> | undefined;
  // The same wait as for the card about the last change of a line
  // (`BLAME_CARD_DELAY`), so that both cards open alike.
  const CARD_DELAY = BLAME_CARD_DELAY;
  const CARD_WIDTH = 560;

  // The character of the code under the point (x, y) of the window: its
  // line, and its column in the text of the line in the page. Null when
  // the point is not over a character of the code, as in the empty space
  // after the end of a line.
  function charUnder(
    x: number,
    y: number,
  ): { line: number; column: number } | null {
    let node: Node | null = null;
    let offset = 0;
    if (document.caretPositionFromPoint) {
      const caret = document.caretPositionFromPoint(x, y);
      node = caret?.offsetNode ?? null;
      offset = caret?.offset ?? 0;
    } else if (document.caretRangeFromPoint) {
      const caret = document.caretRangeFromPoint(x, y);
      node = caret?.startContainer ?? null;
      offset = caret?.startOffset ?? 0;
    }
    const element = node instanceof Element ? node : node?.parentElement;
    const holder = element?.closest('.source-text');
    const row = holder?.parentElement;
    if (!node || !holder || !row || !viewport?.contains(holder)) return null;
    const number = Number(row.dataset.line);
    const before = new Range();
    before.setStart(holder, 0);
    before.setEnd(node, offset);
    // The browser gives the place between two characters that is nearest
    // to the point. The point is over the character in front of that
    // place or over the one after it.
    const between = before.toString().length;
    for (const column of [between - 1, between]) {
      if (column < 0) continue;
      const box = rangeOf({
        line: number,
        column,
        endColumn: column + 1,
      })?.getBoundingClientRect();
      const inside =
        !!box &&
        x >= box.left &&
        x <= box.right &&
        y >= box.top &&
        y <= box.bottom;
      if (inside) return { line: number, column };
    }
    return null;
  }

  // Called while the pointer moves over the code with no button down.
  //   - Over the word the card is open for, or is about to open for,
  //     nothing changes.
  //   - Over another word or character, the card closes, and a card for
  //     that place opens when the pointer has rested there for CARD_DELAY
  //     milliseconds.
  //   - Over no character, a card that is open closes a moment later
  //     (`hideCardSoon`), so that the pointer can go from the code to the
  //     card.
  // No card opens while the key for "go to definition" is held, and none
  // while a menu or a dialog is open.
  function overCode(event: MouseEvent) {
    if (followKey(event) || app.menu || app.dialog) return hideCard();
    const under = charUnder(event.clientX, event.clientY);
    if (!under) {
      clearTimeout(cardOpening);
      if (card) hideCardSoon();
      else cardKey = null;
      return;
    }
    const { line: number, column } = under;
    const word = wordAt(code()[number - 1] ?? '', column);
    // `wordAt` also gives the word that ends in front of the character.
    const inWord = !!word && column >= word.start && column < word.end;
    let start = column;
    let end = column + 1;
    if (word && inWord) [start, end] = [word.start, word.end];
    const key = `${number}:${start}`;
    if (key === cardKey) return void clearTimeout(cardClosing);
    hideCard();
    cardKey = key;
    cardOpening = setTimeout(
      () => openCard(key, number, start, end, inWord),
      CARD_DELAY,
    );
  }

  // Opens the card for the characters from `start` up to `end` of line
  // `number`, which are columns of the line in the page. `isName` is true
  // when the characters are a word.
  //   - With diagnostics at those characters, the card opens with them at
  //     once.
  //   - For a word that is not in a comment or in text in quotes, the
  //     language server is asked what the name is. Its answer is added to
  //     the card, or opens the card, when it is there.
  // The card opens below the characters. It opens above them when they
  // are in the lower half of the window, so that the card stays in the
  // window.
  function openCard(
    key: string,
    number: number,
    start: number,
    end: number,
    isName: boolean,
  ) {
    if (key !== cardKey) return;
    const holder = textOf(number);
    const box = rangeOf({
      line: number,
      column: start,
      endColumn: end,
    })?.getBoundingClientRect();
    if (!holder || !box) return;
    const shift = marksBefore(number);
    const length = lineText(number).length;
    const marks = diagnostics.filter((item) => {
      const columns = columnsIn(item, number, length);
      return (
        !!columns &&
        columns.column < end - shift &&
        columns.endColumn > start - shift
      );
    });
    const above = box.top > window.innerHeight / 2;
    const at = {
      x: Math.max(8, Math.min(box.left, window.innerWidth - CARD_WIDTH - 8)),
      y: above ? window.innerHeight - box.top : box.bottom,
      above,
    };
    if (marks.length) card = { ...at, marks, blocks: [] };
    const inCode = !charAt(holder, start)?.[0].parentElement?.closest(
      NOT_A_NAME,
    );
    if (!isName || !inCode || !lsp.canHover(relPath)) return;
    hoverWant = {
      key,
      path: relPath,
      line: number,
      column: start - shift,
      at,
      marks,
    };
    void runHover();
  }

  // What the language server is asked about a name next, or null. One
  // question is with the server at a time (`hoverBusy`). A question that
  // is asked meanwhile takes the place of the one that waits here, and
  // is sent when the answer to the running one is there.
  let hoverWant: {
    key: string;
    path: string;
    line: number;
    column: number;
    at: { x: number; y: number; above: boolean };
    marks: LspDiagnostic[];
  } | null = null;
  let hoverBusy = false;
  async function runHover() {
    if (hoverBusy) return;
    hoverBusy = true;
    try {
      while (hoverWant) {
        const want = hoverWant;
        const answer = await lsp
          .hover(want.path, want.line, want.column)
          .catch(() => null);
        // Another place was asked for meanwhile, or the card was closed.
        if (hoverWant !== want) continue;
        hoverWant = null;
        if (!answer || cardKey !== want.key || relPath !== want.path) continue;
        const blocks = hoverBlocks(
          answer.text,
          answer.markdown,
          shown?.highlighter ?? '',
        );
        if (!blocks.length) continue;
        card = { ...want.at, marks: want.marks, blocks };
        colourWant = blocks;
        void runColours();
      }
    } finally {
      hoverBusy = false;
    }
  }

  // The blocks of the card whose code is coloured next, or null. The card
  // opens with its code as plain text, and the colours are added when
  // they are there, so the card does not wait for them.
  //
  // One list of blocks is being coloured at a time (`colourBusy`). Blocks
  // that arrive meanwhile take the place of the blocks that wait here,
  // and are coloured when the running ones are done.
  //
  // The colouring is done off the main thread (`highlightLines` in
  // lib/highlight.ts). The text of a card is short: the core cuts what a
  // server says to a fixed number of characters (`HOVER_CHARS` in the
  // module `lsp` of codjiva-core).
  let colourWant: HoverBlock[] | null = null;
  let colourBusy = false;
  async function runColours() {
    if (colourBusy) return;
    colourBusy = true;
    try {
      while (colourWant) {
        const blocks = colourWant;
        colourWant = null;
        const coloured = await colouredBlocks(blocks);
        // The card was closed meanwhile, or shows other blocks.
        if (!coloured || card?.blocks !== blocks) continue;
        card = { ...card, blocks: coloured };
      }
    } finally {
      colourBusy = false;
    }
  }

  // The blocks `blocks` of the card, with the coloured lines of every
  // block of code that has a language. Null when no block has a language,
  // and when the card stopped showing `blocks` before all of them were
  // coloured.
  async function colouredBlocks(
    blocks: HoverBlock[],
  ): Promise<HoverBlock[] | null> {
    const coloured: HoverBlock[] = [];
    let changed = false;
    for (const block of blocks) {
      if (block.kind !== 'code' || !block.language) {
        coloured.push(block);
        continue;
      }
      const html = await highlightLines(block.text, block.language);
      if (card?.blocks !== blocks) return null;
      coloured.push({ ...block, html });
      changed = true;
    }
    if (!changed) return null;
    return coloured;
  }

  // Closes the card, and lets none open that was about to.
  function hideCard() {
    clearTimeout(cardOpening);
    clearTimeout(cardClosing);
    cardKey = null;
    hoverWant = null;
    colourWant = null;
    card = null;
  }

  // Closes the card a moment after the pointer left the code or the
  // card, so that the pointer can cross from one to the other.
  function hideCardSoon() {
    clearTimeout(cardClosing);
    cardClosing = setTimeout(hideCard, 200);
  }

  // The list of what can be typed at the caret (CompletionList.svelte),
  // as the language server last answered. Null while there is none.
  //   - `line` is the line of the caret, and `start` the column where the
  //     name the user is typing starts.
  //   - `asked` is the column the caret was at when the server was asked,
  //     and `prefix` what was typed of the name then.
  //   - `items` are the entries of the server, and `index` is the
  //     position, in `completionItems`, of the entry that is marked.
  let completion = $state.raw<{
    line: number;
    start: number;
    asked: number;
    prefix: string;
    items: LspCompletion[];
    index: number;
  } | null>(null);
  // Where the list is drawn (see the props of CompletionList.svelte), or
  // null while it is not drawn.
  let completionAt = $state.raw<{
    x: number;
    y: number;
    above: boolean;
  } | null>(null);
  // How tall the list is at most, in pixels (`.completion-list` in the
  // style sheet). A list that has less room than this below the line of
  // the caret is drawn above it.
  const COMPLETION_HEIGHT = 200;

  // The entries of `completion` that fit what is typed now. The list is
  // empty, and so not drawn, when the caret has left the name: it is on
  // another line, in front of the start of the name, or a character that
  // is not part of a name is between the start and the caret.
  //
  // The user can type on while the server is asked again. Until its next
  // answer is there, the entries of the last answer that start with what
  // is typed now are shown, so that the list never shows an entry that no
  // longer fits.
  const completionItems = $derived.by(() => {
    const now = completion;
    void [textRev, edit?.rev];
    if (!now || !typing || cursor !== now.line || col < now.start) return [];
    const typed = lineText(cursor).slice(now.start, col);
    if (/[^\w$]/.test(typed)) return [];
    if (typed === now.prefix) return now.items;
    const start = typed.toLowerCase();
    return now.items.filter((item) =>
      item.label.toLowerCase().startsWith(start),
    );
  });

  // What the language server is asked next about what can be typed, or
  // null. One question is with the server at a time (`completionBusy`).
  // A question that is asked meanwhile takes the place of the one that
  // waits here, and is sent when the answer to the running one is there.
  // So the server is never asked twice at once, however fast the user
  // types.
  let completionWant: {
    path: string;
    line: number;
    column: number;
    prefix: string;
    trigger: string | null;
  } | null = null;
  let completionBusy = false;

  // Asks the language server what can be typed at the caret. `typed` is
  // the character the user typed last, or null after another change.
  //   - The server is asked while the caret is after the letters of a
  //     name, and directly after a character the server names for this
  //     (`lsp.triggers`), such as the dot in `x.`.
  //   - Anywhere else the list is closed. That is so after a space, and
  //     while a number is typed.
  function wantCompletion(typed: string | null) {
    const path = relPath;
    if (!typing || !lsp.canComplete(path)) return closeCompletion();
    const text = lineText(cursor);
    const at = Math.min(col, text.length);
    const prefix = prefixAt(text, at);
    let trigger: string | null = null;
    if (typed && lsp.triggers(path).includes(typed)) trigger = typed;
    const inName = prefix !== '' && !/^\d/.test(prefix);
    if (!inName && !trigger) return closeCompletion();
    completionWant = { path, line: cursor, column: at, prefix, trigger };
    void runCompletion();
  }

  async function runCompletion() {
    if (completionBusy) return;
    completionBusy = true;
    try {
      while (completionWant) {
        const want = completionWant;
        const answer = await lsp
          .completion(
            want.path,
            want.line,
            want.column,
            want.prefix,
            want.trigger,
          )
          .catch(() => null);
        // The text changed meanwhile, or the list was closed.
        if (completionWant !== want) continue;
        completionWant = null;
        if (!answer?.items.length || relPath !== want.path) {
          completion = null;
          continue;
        }
        completion = {
          line: want.line,
          start: want.column - want.prefix.length,
          asked: want.column,
          prefix: want.prefix,
          items: answer.items,
          index: 0,
        };
      }
    } finally {
      completionBusy = false;
    }
  }

  // Closes the list, and drops a question that waits to be asked.
  function closeCompletion() {
    completionWant = null;
    completion = null;
  }

  // The keys of the list of what can be typed, while it is drawn.
  // Returns false for a key the list has nothing to do with.
  //   - The arrow keys up and down mark the entry above and below. From
  //     the last entry the mark goes to the first, and the other way
  //     round.
  //   - Enter and Tab choose the marked entry. When the marked entry is
  //     what the user has typed already, choosing it would change
  //     nothing. The list is then closed and false is returned, so that
  //     Enter starts a new line and Tab puts in the indentation.
  //   - Escape closes the list. With the Vim keys on it returns false, so
  //     that the same press also leaves the insert mode.
  function completionKey(event: KeyboardEvent): boolean {
    const now = completion;
    const items = completionItems;
    if (!now || !items.length) return false;
    if (event.metaKey || event.ctrlKey || event.altKey) return false;
    const index = Math.min(now.index, items.length - 1);
    const key = event.key;
    if (key === 'ArrowDown')
      completion = { ...now, index: (index + 1) % items.length };
    else if (key === 'ArrowUp')
      completion = { ...now, index: (index + items.length - 1) % items.length };
    else if (key === 'Enter' || (key === 'Tab' && !event.shiftKey)) {
      const item = items[index];
      const typed = lineText(cursor).slice(item.column, replacedEnd(item, now));
      const changesNothing = typed === item.insert && !item.extra.length;
      if (changesNothing) {
        closeCompletion();
        return false;
      }
      chooseCompletion(item);
    } else if (key === 'Escape') {
      closeCompletion();
      return !vim;
    } else return false;
    return true;
  }

  // The column after the last character the entry `item` replaces in the
  // line of the caret. The entry names that column as it was when the
  // server was asked, with the caret at column `asked.asked`. What the
  // user has typed or removed at the caret since then is part of the
  // name, so the column moves with the caret.
  function replacedEnd(item: LspCompletion, asked: { asked: number }): number {
    return Math.max(item.column, item.endColumn + col - asked.asked);
  }

  // Puts the entry `item` of the list into the text and closes the list.
  function chooseCompletion(item: LspCompletion) {
    const now = completion;
    if (!now) return;
    closeCompletion();
    const end = replacedEnd(item, now);
    change((editor) =>
      editor.complete(item.column, end, item.insert, item.extra),
    );
  }

  // Works out where the list is drawn: under the first character of the
  // name the user is typing, or above it when there is no room below.
  // With nothing typed of the name yet, as after a dot, the list is
  // under the character in front of the caret. It is worked out again
  // when the text, the caret or the scroll position changes.
  $effect(() => {
    void [scrollTop, textRev, edit?.rev, col, pageRows];
    const now = completion;
    if (!now || !completionItems.length) return void (completionAt = null);
    afterUpdate(() => {
      const column = now.start + marksBefore(now.line);
      const span = { line: now.line, column, endColumn: column + 1 };
      let box = rangeOf(span)?.getBoundingClientRect();
      let x = box?.left;
      if (!box && column > 0) {
        box = rangeOf({
          line: now.line,
          column: column - 1,
          endColumn: column,
        })?.getBoundingClientRect();
        x = box?.right;
      }
      if (!box || x === undefined) return void (completionAt = null);
      const above = box.bottom + COMPLETION_HEIGHT > window.innerHeight;
      completionAt = {
        x,
        y: above ? window.innerHeight - box.top : box.bottom,
        above,
      };
    });
  });

  // Another file has no card and no list.
  $effect(() => {
    void relPath;
    untrack(() => {
      hideCard();
      closeCompletion();
    });
  });
  $effect(() => () => {
    clearTimeout(cardOpening);
    clearTimeout(cardClosing);
  });

  // The marks drawn over the code. Each is a named highlight of the page
  // (the CSS Custom Highlight API), which colours ranges of text without
  // changing the elements of the lines. The style sheet gives each name its
  // look. A webview without that API draws no marks, and the highlighted
  // line still shows where a jump led.
  //   - `nav-use`: the uses of the selected name in this file.
  //   - `nav-selected`: the selected name itself.
  //   - `nav-target`: the name that a jump led to.
  //   - `nav-link`: the name under the pointer while the key is held.
  const canMark =
    typeof CSS !== 'undefined' &&
    'highlights' in CSS &&
    typeof Highlight !== 'undefined';
  //   - `find-match`: every place the text of the search stands.
  //   - `find-current`: the one of those places the search is at.
  // Where two marks cover the same text, the one with the greater number in
  // MARK_ORDER is drawn, so the place the search is at stands out from the
  // other places.
  //   - `lsp-error`, `lsp-warning`, `lsp-info` and `lsp-hint`: what the
  //     language server of the file found (`diagnosticSpans`). The more
  //     severe one has the greater number, so its line is drawn over the
  //     line of a less severe one at the same place.
  const MARKS = [
    'nav-use',
    'nav-selected',
    'nav-target',
    'nav-link',
    'find-match',
    'find-current',
    'lsp-hint',
    'lsp-info',
    'lsp-warning',
    'lsp-error',
  ];
  const MARK_ORDER: Record<string, number> = {
    'find-match': 1,
    'find-current': 2,
    'lsp-hint': 3,
    'lsp-info': 4,
    'lsp-warning': 5,
    'lsp-error': 6,
  };

  // The uses of the selected name in this file: the places the lookup found
  // if the name was selected in this file, and the references the search
  // has found in this file so far.
  // A place that both found is listed once.
  const uses = $derived.by(() => {
    const symbol = app.symbol;
    if (!symbol) return [];
    const places = new Map<string, NavSpan>();
    const add = (saved: NavSpan) => {
      const span = shownPlace(saved);
      if (span) places.set(`${span.line}:${span.column}`, span);
    };
    if (symbol.path === relPath) symbol.lookup.occurrences.forEach(add);
    for (const reference of symbol.references)
      if (reference.path === relPath) add(reference);
    return Array.from(places.values());
  });
  const selected = $derived(
    app.symbol?.path === relPath ? shownPlace(app.symbol.lookup) : null,
  );

  // Repaints the lines whose marks changed. Some versions of WebKit leave
  // parts of a removed mark on the screen without it (see the TODO in
  // lib/mark-repaint.ts).
  const markRepaint = new MarkRepaint();

  // Names this view for the highlights, which it can share with the view on
  // the other side of a split editor area (see lib/page-marks.ts).
  const marksOwner = {};

  function mark(name: string, spans: NavSpan[]) {
    const ranges: Range[] = [];
    for (const one of spans) {
      if (one.line <= first || one.line > last) continue;
      const range = rangeOf(one);
      const row = textOf(one.line)?.closest<HTMLElement>('.source-line');
      if (!range || !row) continue;
      ranges.push(range);
      markRepaint.add(row, name, one);
    }
    setPageMark(marksOwner, name, ranges, MARK_ORDER[name] ?? 0);
  }

  // Draws the marks again whenever the lines in the page change, because a
  // range belongs to the elements of the lines it was made for.
  $effect(() => {
    if (!canMark || !rows || loading) return;
    void [pageRows, first, last];
    mark('nav-use', uses);
    mark('nav-selected', selected ? [selected] : []);
    mark('nav-target', span && span.line === shownLine ? [span] : []);
    mark('nav-link', hover ? [hover] : []);
    mark('find-match', matches);
    mark('find-current', matches[findIndex] ? [matches[findIndex]] : []);
    mark('lsp-hint', diagnosticSpans.hint);
    mark('lsp-info', diagnosticSpans.info);
    mark('lsp-warning', diagnosticSpans.warning);
    mark('lsp-error', diagnosticSpans.error);
    markRepaint.repaint();
  });
  $effect(() => () => {
    if (canMark) for (const name of MARKS) setPageMark(marksOwner, name, [], 0);
  });
</script>

<!-- A drag that selects text can end outside the code, so the release of the
     pointer is listened for on the window. It counts only after a press in
     the code (`selecting`). -->
<svelte:document onselectionchange={onSelectionChange} />
<svelte:window
  onkeydown={onKey}
  onkeydowncapture={(event) => {
    forgetJumpOnKey(event);
    onCodeKey(event);
  }}
  onkeyup={underline}
  oncopy={onCopy}
  onmousedowncapture={(event) => {
    codeActive = !!frame?.contains(event.target as Node);
    allSelected = false;
    if (!codeActive) stopTyping();
  }}
  onmouseup={(event) => {
    if (!selecting) return;
    selecting = false;
    // `onSelected` reads the selection a moment after the release. A click
    // on selected code removes that selection, but the browser does so
    // only after this event, and the bar must not come back for a
    // selection that is about to go.
    if (event.button === 0) setTimeout(onSelected);
  }}
/>

<!-- The keyboard has its own way to every command a click gives here: F12,
     Shift with F12 and Escape act on the selected name, see `onKey`. -->
<div class="source-frame" bind:this={frame}>
  <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
  <div
    class="source"
    class:linking={!!hover}
    style:--source-font-size="{fontSize}px"
    style:--source-line-height="{lineHeight}px"
    bind:this={viewport}
    onscroll={() => {
      measure();
      hideCard();
    }}
    onmousedown={(event) => {
      if (!pressOnScrollBar(event)) pane.forgetJump();
      pressedAt = { x: event.clientX, y: event.clientY };
      selecting = event.button === 0;
      // With Shift, the press moves the end of the selection there is.
      if (event.button === 0 && !event.shiftKey) startSelection(event);
      hideCard();
      closeCompletion();
      // The text field gives the keyboard up while the pointer is down,
      // so that a key typed over code that was selected with the pointer
      // does not go into the line of the caret. A click gives it back
      // (`onClick`).
      if (event.button === 0) field?.blur();
      // A right-click on the selection keeps it, for the menu.
      if (event.button === 0) discuss.clearSelection();
      if (event.button === 2) rightClick.pressed();
    }}
    onclick={onClick}
    ondblclick={onDoubleClick}
    oncontextmenu={onMenu}
    onmousemove={(event) => {
      pointer = { x: event.clientX, y: event.clientY };
      if (event.buttons) {
        hover = null;
        hideCard();
        return;
      }
      underline(event);
      overCode(event);
    }}
    onmouseleave={() => {
      pointer = null;
      hover = null;
      clearTimeout(cardOpening);
      if (card) hideCardSoon();
      else cardKey = null;
    }}
  >
    {#if edit?.diskChanged && !edit.noticeHidden}
      {@const made = edit}
      <!-- The bar stays at the top of the view while the code scrolls
         under it. A press in the bar is not a press in the code. -->
      <div class="source-find-holder">
        <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
        <div
          class="source-changed"
          role="status"
          onmousedown={(event) => event.stopPropagation()}
          onclick={(event) => event.stopPropagation()}
          ondblclick={(event) => event.stopPropagation()}
        >
          <span
            >This file changed on disk. Your changes are kept here and cannot be
            saved.</span
          >
          <button class="btn small" onclick={() => loadFromDisk(made)}
            >Load from disk</button
          >
          <button
            class="tb-btn"
            aria-label="Hide this notice"
            onclick={() => (made.noticeHidden = true)}
            ><Icon name="close" /></button
          >
        </div>
      </div>
    {/if}
    {#if finding}
      <!-- The bar stays in the top right corner of the view while the code
         scrolls under it. -->
      <div class="source-find-holder">
        <FindBar
          bind:query={findQuery}
          bind:matchCase={findCase}
          bind:input={findInput}
          label="Find in this file"
          count={findCount(findIndex, matches.length)}
          canStep={matches.length > 0}
          onnext={findNext}
          onkey={onFindKey}
          onclose={() => (finding = false)}
        />
      </div>
    {/if}
    {#if problem}
      <div class="source-note">{problem}</div>
    {:else if loading}
      {#if readingLong}
        <div class="source-note">Reading…</div>
      {/if}
    {:else}
      <div
        class="source-sizer"
        style:--text-start="calc(16px + {gutter + 2}ch)"
        style:height="{lineCount * lineHeight + (truncated ? 40 : 0)}px"
        style:min-width="{leastWidth}px"
      >
        <div
          class="source-rows"
          style:top="{first * lineHeight}px"
          bind:this={rows}
        >
          {#each pageRows as html, i (first + i)}
            {@const number = first + i + 1}
            {@const found = marks.get(number)}
            <div
              class="source-line"
              class:ref={number === shownLine}
              class:came-back={number === returnedLine}
              class:vim-cursor={vim && number === cursor}
              class:bookmarked={bookmarked.has(number)}
              class:pinned={pinned.has(number)}
              class:conflict={conflicts.markers.has(number)}
              class:found={!canMark && matches[findIndex]?.line === number}
              class:in-scope={!!openNow &&
                number >= openNow.startLine &&
                number <= openNow.endLine}
              data-line={number}
            >
              <span class="source-mark"
                >{#if found}<button
                    class="scope-mark tip-start"
                    class:talk={found.some((one) => one.threads.length > 0)}
                    class:visual={found.some((one) => one.artifacts.length > 0)}
                    class:lost={found.every((one) => one.now.state === 'lost')}
                    class:on={found.some((one) =>
                      sameScope(one.scope, app.scope),
                    )}
                    data-tip={markTip(found)}
                    aria-label="Open the discussion and visuals of {scopeTitle(
                      found[0].scope,
                      found[0].now,
                    )}"
                    onmousedown={(event) => event.stopPropagation()}
                    onclick={(event) => openMark(event, found)}
                  ></button>{:else if pinned.has(number)}<span
                    class="bookmark-mark pin"
                    class:both={bookmarked.has(number)}
                  ></span>{:else if bookmarked.has(number)}<span
                    class="bookmark-mark"
                  ></span>{/if}</span
              ><span class="source-num" style:width="{gutter + 2}ch"
                >{number}</span
              ><span class="source-text"
                >{@html markLine(
                  html,
                  app.showWhitespace,
                  app.showLineEndings ? endingOf(number) : null,
                )}</span
              >{#if blame?.line === number && blame.found}
                {@const found = blame.found}
                <!-- The text is not part of the code: a press on it selects
                   nothing and follows no name. -->
                <!-- svelte-ignore a11y_no_static_element_interactions -->
                <span
                  class="source-blame"
                  class:committed={found.committed}
                  onmousedown={(event) => event.stopPropagation()}
                  onclick={(event) => event.stopPropagation()}
                  onmousemove={(event) => {
                    if (found.committed) overBlame(event, event.currentTarget);
                  }}
                  onmouseleave={hideBlameCardSoon}
                  >{blameLabel(found, blame.asked)}</span
                >
              {/if}
            </div>
          {/each}
        </div>
        {#if vim && !typing && block}
          <!-- The caret in the normal mode of the Vim keys. -->
          <div
            class="vim-block"
            style:top="{(cursor - 1) * lineHeight}px"
            style:left="{block.left}px"
            style:width={block.width ? `${block.width}px` : null}
          ></div>
        {/if}
        {#if typing}
          <!-- The text field over the line of the caret. It takes the keys
             and draws the caret. The pointer goes through it to the line
             under it. -->
          <textarea
            class="source-field"
            bind:this={field}
            rows="1"
            wrap="off"
            spellcheck="false"
            autocomplete="off"
            autocapitalize="off"
            {...{ autocorrect: 'off' }}
            aria-label="Line {cursor} of the file"
            style:top="{(cursor - 1) * lineHeight}px"
            style:left="{codeLeft}px"
            onkeydown={onFieldKey}
            oninput={onFieldInput}
            onbeforeinput={onFieldBefore}
            onpaste={onFieldPaste}
            ondrop={(event) => event.preventDefault()}></textarea>
        {/if}
        {#if truncated}
          <div class="source-cut" style:top="{lineCount * lineHeight}px">
            This file is longer than the viewer shows. Open it in your editor to
            see the rest.
          </div>
        {/if}
      </div>
    {/if}
  </div>
  {#if place}
    <CaretPlace {place} right={barWidth} bottom={barHeight} />
  {/if}
  {#if !problem && !loading && (bookmarks.length || pins.length || findTicks.length || useTicks.length || diagnosticTicks.length || conflictMarks.length)}
    <!-- The ticks are at the right edge of `frame`, outside the element
           that scrolls, so nothing in the code moves them. A press on a
           tick is not a press in the code. The wheel over a tick scrolls
           the code (`onTickWheel`). The ticks of the search are drawn
           first, so that the tick of a bookmark at the same height is on
           top. The ticks of the uses of the selected name are in their own
           lane and cover neither, and so are the ticks of the errors and
           warnings of the language server and the ticks of the
           conflicts. -->
    <div class="source-ticks" style:right="{barWidth}px" onwheel={onTickWheel}>
      {#each conflictMarks as tick (tick.top)}
        <button
          class="source-tick conflict"
          style:top="{tick.top}px"
          style:height="{tick.height}px"
          title="Conflict on line {tick.line}"
          aria-label="Go to the conflict on line {tick.line}"
          onmousedown={(event) => {
            // A press here is not a press in the code, so the caret
            // stays where it is.
            event.stopPropagation();
            event.preventDefault();
          }}
          onclick={(event) => {
            event.stopPropagation();
            showLine(tick.line);
          }}
        ></button>
      {/each}
      {#each diagnosticTicks as tick (tick.top)}
        <button
          class="source-tick level"
          class:error={tick.what === 'error'}
          style:top="{tick.top}px"
          aria-label="Go to the {tick.what} on line {tick.line}"
          onmousedown={(event) => {
            // A press here is not a press in the code, so the caret
            // stays where it is.
            event.stopPropagation();
            event.preventDefault();
          }}
          onclick={(event) => {
            event.stopPropagation();
            showLine(tick.line);
          }}
        ></button>
      {/each}
      {#each useTicks as tick (tick.line)}
        <button
          class="source-tick use"
          class:selected={tick.selected}
          style:top="{tick.top}px"
          aria-label="Go to the use on line {tick.line}"
          onmousedown={(event) => {
            // A press here is not a press in the code, so the selected
            // name stays selected.
            event.stopPropagation();
            event.preventDefault();
          }}
          onclick={(event) => {
            event.stopPropagation();
            showLine(tick.line);
          }}
        ></button>
      {/each}
      {#each findTicks as tick (tick.top)}
        <button
          class="source-tick found"
          style:top="{tick.top}px"
          aria-label="Go to the match on line {tick.line}"
          onmousedown={(event) => {
            // The press does not move the keyboard focus, so that Enter
            // in the box of the search still goes to the next place.
            event.stopPropagation();
            event.preventDefault();
          }}
          onclick={(event) => {
            event.stopPropagation();
            goToMatch(tick.index);
          }}
        ></button>
      {/each}
      {#each bookmarks as mark (mark.line)}
        <button
          class="source-tick"
          style:top="{tickTop(mark.line)}px"
          title="Bookmark on line {mark.line}"
          aria-label="Go to the bookmark on line {mark.line}"
          onmousedown={(event) => event.stopPropagation()}
          onclick={(event) => {
            event.stopPropagation();
            app.selectFile(relPath, mark.line);
          }}
        ></button>
      {/each}
      {#each pins as pin (pin.line)}
        <button
          class="source-tick pin"
          class:both={bookmarked.has(pin.line)}
          style:top="{tickTop(pin.line)}px"
          title="Pinned line {pin.line}"
          aria-label="Go to the pinned line {pin.line}"
          onmousedown={(event) => event.stopPropagation()}
          onclick={(event) => {
            event.stopPropagation();
            app.selectFile(relPath, pin.line);
          }}
        ></button>
      {/each}
    </div>
  {/if}
</div>
{#if card}
  <LspCard
    x={card.x}
    y={card.y}
    above={card.above}
    marks={card.marks}
    blocks={card.blocks}
    onlink={(address) =>
      api.openWebAddress(address).catch((error) => app.fail(error))}
    onenter={() => clearTimeout(cardClosing)}
    onleave={hideCardSoon}
  />
{/if}
{#if completion && completionAt && completionItems.length}
  <CompletionList
    items={completionItems}
    index={Math.min(completion.index, completionItems.length - 1)}
    x={completionAt.x}
    y={completionAt.y}
    above={completionAt.above}
    onpick={(index) => chooseCompletion(completionItems[index])}
  />
{/if}
{#if blameCard && blame?.found?.committed}
  {@const found = blame.found}
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div
    class="blame-card"
    style:left="{blameCard.x}px"
    style:top={blameCard.above ? null : `${blameCard.y}px`}
    style:bottom={blameCard.above ? `${blameCard.y}px` : null}
    style:width="{BLAME_CARD_WIDTH}px"
    onmouseenter={() => clearTimeout(blameCardTimer)}
    onmouseleave={hideBlameCardSoon}
  >
    <div class="blame-head">
      <b>{whoOf(found)}</b>
      <span class="muted"
        >{agoOf(found.time, blame.asked)} · {dateOf(found.time)}</span
      >
    </div>
    <div class="blame-summary">{found.summary}</div>
    {#if found.body}<div class="blame-body">{found.body}</div>{/if}
    <div class="blame-foot">
      <button
        class="blame-commit"
        title="List every file of this commit"
        onclick={() => {
          blameCard = null;
          app.showCommit(found.commit);
        }}>{found.commit.slice(0, 7)}</button
      >
      <button
        class="blame-change"
        onclick={() => {
          blameCard = null;
          void app.openDiff(relPath, found.commit);
        }}>Show this change</button
      >
      <button
        class="tb-btn tip-end"
        aria-label="Copy the hash of the commit"
        data-tip="Copy the hash"
        onclick={() =>
          navigator.clipboard
            .writeText(found.commit)
            .then(() => app.notify('Copied the hash of the commit'))
            .catch((error) => app.fail(error))}><Icon name="copy" /></button
      >
    </div>
  </div>
{/if}
{#if picked}
  {@const scope = picked.scope}
  <div
    class="select-bar"
    role="toolbar"
    aria-label="Selected code"
    style:right="{picked.place.right}px"
    style:top="{picked.place.top}px"
  >
    {#if picked.choice && picked.symbol && discuss.selection}
      {@const selection = discuss.selection}
      <span class="seg" role="group" aria-label="What to use">
        <button
          class:on={!selection.useSymbol}
          aria-pressed={!selection.useSymbol}
          onclick={() => (selection.useSymbol = false)}
          >{scopeTitle(picked.lines)}</button
        ><button
          class:on={selection.useSymbol}
          aria-pressed={selection.useSymbol}
          title="The whole definition around the selected lines"
          onclick={() => (selection.useSymbol = true)}
          >{scopeTitle(picked.symbol)}</button
        >
      </span>
    {:else}
      <span class="what">{scopeTitle(scope)}</span>
    {/if}
    <button class="btn small primary" onclick={() => discussScope(scope)}
      >Discuss</button
    >
    <button
      class="btn small"
      aria-haspopup="menu"
      onclick={(event) =>
        app.openMenuBelow(event.currentTarget, visualiseItems(scope))}
      >Visualise ▾</button
    >
  </div>
{/if}
