<script lang="ts">
  import {
    api,
    type Blame,
    type Bookmark,
    type CommandStatus,
    type FilterSpec,
    type FilterSummary,
    type LogMarks,
    type NavSpan,
    type Scope,
    type SyntaxOf,
  } from '$lib/ipc';
  import { agoOf, blameLabel, dateOf, whoOf } from '$lib/blame';
  import { nextBookmark, sameMarks } from '$lib/bookmarks';
  import { ChangedFind, type PieceCounts } from '$lib/changed-find';
  import { FileFind } from '$lib/file-find';
  import { FILE_KINDS } from '$lib/artifacts';
  import { asMade, sameScope, scopeTitle, type FileScope } from '$lib/discuss';
  import {
    closeColours,
    colourBlocks,
    colourText,
    openColours,
  } from '$lib/highlight-blocks';
  import {
    fileKey,
    LARGE_FROM_BYTES,
    largeFiles,
  } from '$lib/large-files.svelte';
  import {
    nextSearchTicket,
    SourceFile,
    sourceFiles,
    type SourceDeps,
  } from '$lib/source-file';
  import { markLine, tabSizeOf } from '$lib/whitespace';
  import { columnOf, utf8Bytes } from '$lib/caret-place';
  import {
    HeldSelection,
    isWithin,
    RightClickSelection,
    type CodeLines,
    type CodePlace,
    type CodeRange,
  } from '$lib/code-selection';
  import type { Editor } from '$lib/edit-keys';
  import { shiftedLine } from '$lib/edit-origin';
  import { indentBySetting, widthAt } from '$lib/edit-text';
  import type { WindowBuffer } from '$lib/window-buffer';
  import {
    escapeHtml,
    LinePaint,
    MARK_PARTS,
    paintLook,
  } from '$lib/line-paint';
  import { MarkRepaint } from '$lib/mark-repaint';
  import { setPageMark } from '$lib/page-marks';
  import { hasPrototypes, wordAt } from '$lib/nav';
  import { formatBytes } from '$lib/tree';
  import { inspect, inspectLabel } from '$lib/inspect';
  import { NO_KEYS, vimKey, type VimCommand } from '$lib/vim';
  import {
    app,
    CODE_FONT_DEFAULT,
    codeFontSize,
    type MenuItem,
  } from '$lib/state/app.svelte';
  import { selectBarPlace, type BarPlace } from '$lib/select-bar';
  import { discuss } from '$lib/state/discuss.svelte';
  import type { Pane } from '$lib/state/pane.svelte';
  import { edits } from '$lib/state/edits.svelte';
  import type { LargeEdit } from '$lib/state/large-edit.svelte';
  import { logView } from '$lib/state/log-view.svelte';
  import { watches } from '$lib/state/watches.svelte';
  import { tick, untrack } from 'svelte';
  import CaretPlace from './CaretPlace.svelte';
  import FindBar from './FindBar.svelte';
  import Icon from './Icon.svelte';
  import LogFilterView from './LogFilterView.svelte';
  import WrapProbe from './WrapProbe.svelte';
  import LogSyntaxAgent from './LogSyntaxAgent.svelte';
  import LogTable from './LogTable.svelte';

  // The source viewer for large files: those of more than 2 MiB, which
  // SourceView.svelte does not show. App.svelte renders this component in
  // place of SourceView.svelte for every file in `largeFiles` (see
  // lib/large-files.svelte.ts). It offers what SourceView.svelte offers,
  // and the two have the same props, the same look and the same keys. What
  // differs is where the lines come from, and everything that follows from
  // that. SourceView.svelte holds the whole file in memory. This component
  // holds a few chunks of it.
  //
  // Lines are `lineHeight` pixels tall and only the lines in view are in
  // the page, so a file of many thousand lines scrolls smoothly. At least
  // OVERSCAN more lines are kept in the page above and below the view, so
  // that a fast scroll does not show an empty area (see `first` and
  // `last`).
  //
  // Chunks. The core divides the file into chunks of whole lines, each at
  // most 2 MiB long. The view asks the core how many lines the file has and
  // where its chunks start (`api.fileOpen`), and reads the chunks that hold
  // the lines near the ones in view (`SourceFile` in lib/source-file.ts). A
  // line whose chunk has not arrived yet is drawn as an empty row with its
  // number. Everything that needs lines outside the page asks the core:
  // the search (`api.fileFind`) and the bookmarks after a change
  // (`api.fileAnchor`).
  //
  // `scrollTop` says how far the view is scrolled into the file, in pixels,
  // as if every line of the file were in the page. `height` is a copy of the
  // view's height. `measure` works both out from the view. It runs when the
  // view scrolls, when its size changes and when a file has been loaded, so
  // the lines in the page always follow what the view shows. "A file of
  // more lines than a page can hold" below says why `scrollTop` is not
  // always the scroll position of the element.
  //
  // Code navigation. The names in the code can be followed.
  //   - A click on a name selects it. Its other uses in the file are marked,
  //     and the panel on the right of the window lists where it is defined
  //     and where it is used. A click anywhere else selects nothing.
  //   - A click with Command held (Control outside macOS) goes to the
  //     definition of the name. While that key is held, the name under the
  //     pointer is underlined.
  //   - A right-click on a name opens a menu with the same commands.
  //   - F12 goes to the definition of the selected name, Shift with F12 lists
  //     its references, and Escape selects nothing.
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
  // searched, by the core (`api.fileFind`), which answers with how many
  // places each chunk holds. The places of a chunk are read when the view
  // goes to one of them or shows its lines (`FileFind` in
  // lib/file-find.ts). At most 5000 places are counted for one chunk. When
  // a chunk holds more, the count in the bar ends with a plus sign.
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
  // that move through a file work in this view (lib/vim.ts lists them).
  // One line of the file then has the line cursor (`cursor`), which is
  // drawn as a thin frame around the line.
  //   - `j`, `k` and the other keys that move, move the line cursor, and
  //     the view scrolls to keep its line in view.
  //   - A click on a line puts the line cursor on that line. A jump to a
  //     line, such as "Go to line" or going to a definition, puts it on the
  //     line the jump led to.
  //   - When the user scrolls the line of the cursor out of view, the line
  //     cursor moves to the nearest line that is in view.
  // `onCodeKey` says when the keys work and which other keys they replace.
  //
  // Changing the file. The user changes the text of the file in this view
  // as in SourceView.svelte, with the same keys, and saves it with Command
  // and S (Control and S outside macOS), with the Save button of the
  // toolbar, or with the Vim command `:w`. A file the user treats as a log
  // (`log`) cannot be changed.
  //
  // Where the changed text is kept. `edits` (lib/state/edits.svelte.ts)
  // holds the changed text of the file as a `LargeEdit`
  // (lib/state/large-edit.svelte.ts). `edit` is the one of the file on
  // screen. It is made by the first key that needs it (`startEdit`). The
  // changed text is a list of pieces: runs of lines of the saved file,
  // which are read from the chunks as before, and the lines the user
  // changed, which are held in memory. From the first change on, this view
  // reads its lines from `edit` (`reader`).
  //
  // What differs from SourceView.svelte.
  //   - The keys that change text need the lines around the caret in
  //     memory. A key that is typed while their chunk is still being read
  //     does nothing.
  //   - A line that is longer than a chunk, and a line with bytes that are
  //     not valid UTF-8, cannot be changed, because their text is not all
  //     in memory.
  //   - Nothing can be changed while the file is being saved. After a
  //     save, the steps before it cannot be taken back.
  //   - A changed line has no colours until the file is saved.
  //   - A file that changed on disk while it has changes that are not
  //     saved keeps those changes on screen, and a bar says so. The lines
  //     of the old file that were not read before cannot be shown any
  //     more. A file that was only added to counts as changed too.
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
  //   - `log` is true when the user treats the file as a log (see "The log
  //     view" below).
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
  // DiffView.svelte uses (`ROW_STEP` there). Measured on a file of 30,000 lines
  // with the whitespace marks on, the browser's work for a frame while
  // scrolling was 4.0 ms with 1 and 1.0 ms with 20.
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
    log = false,
  }: {
    relPath: string;
    line?: number | null;
    span?: NavSpan | null;
    top?: number | null;
    reveal?: number;
    refresh?: number;
    pane: Pane;
    focused: boolean;
    log?: boolean;
  } = $props();

  let viewport: HTMLDivElement | undefined = $state();
  // The element around `viewport`. It also holds the strip of the ticks,
  // which is at its right edge, beside `viewport` and not inside it, so
  // the strip does not move or change when the lines scroll.
  let frame: HTMLDivElement | undefined = $state();
  // The element that holds the lines in the page.
  let rows: HTMLDivElement | undefined = $state();
  // How wide the scroll bar is that `viewport` draws beside the lines, and
  // how tall the one is that it draws below them, in pixels. Both are 0
  // where the scroll bars are drawn over the lines, as on macOS.
  let barWidth = $state(0);
  let barHeight = $state(0);
  // The file on screen with the chunks of it that are in memory, or
  // null while no file is on screen.
  let file = $state.raw<SourceFile | null>(null);
  // A number that goes up whenever a chunk of `file` was read or got its
  // colours, and when `file` has grown, so that everything drawn from
  // `file` is drawn again.
  let drawn = $state(0);
  // How many lines the file on screen has. A file that is added to on disk
  // gets more (`SourceFile.grow`).
  const count = $derived.by(() => {
    void drawn;
    return reader?.count ?? 0;
  });
  // How many bytes the file on screen has, as the core said last. The
  // search looks at the file again when this changes.
  let size = $state(0);
  let problem = $state<string | null>(null);
  let loading = $state(true);
  let scrollTop = $state(0);
  let height = $state(600);
  // How wide the view is, in pixels, as `measure` saw it last. Wrapped
  // lines are measured again when it changes.
  let viewWidth = $state(0);
  // The path of the file that is on screen, or null while none is.
  let shownPath: string | null = null;
  // A number that goes up when `file` turned out to be an older state of
  // the file than the one on disk. The file is then opened again.
  let reread = $state(0);

  // The file as the user is changing it, or null (see "Changing the file"
  // at the top). A file in the log view has none.
  const edit = $derived(log ? null : edits.large(relPath));
  // What the lines on screen are read from: `edit` once the user has
  // changed a line, and `file` until then. Both have the functions this
  // view reads lines with. `onEdited` counts `drawn` up after every change
  // of the lines of `edit`, so what is drawn from `reader` is drawn again.
  const reader = $derived(edit?.changed ? edit : file);

  // A file of more lines than a page can hold. The lines are placed in an
  // element that is as tall as all of them together (`.source-sizer`), and
  // the view scrolls over it. A browser lays out no element taller than
  // about 33.5 million pixels, which 1.6 million lines of 20 pixels reach.
  //
  // A file within that height is scrolled as any page is, and `scrollTop`
  // is the scroll position of the element.
  //
  // For a taller file the element is PAGE_LIMIT pixels tall and stands for
  // the whole file: every pixel the scroll bar moves is `ratio()` pixels of
  // the file. `scrollTop` is then worked out from the scroll position, and
  // the lines in the page are moved so that the right ones are in view.
  //   - Dragging the scroll bar goes to the same share of the file as the
  //     share of the bar.
  //   - The wheel, the trackpad and the keys that scroll would move by
  //     `ratio()` times too much. `onWheel` and `onScrollKey` take them and
  //     scroll by the lines they mean instead.
  const PAGE_LIMIT = 30_000_000;
  // The height all lines of the file have together, and the height of the
  // element they are placed in.
  const fullHeight = $derived(count * lineHeight);

  // Wrapped lines. With the Wrap button of the log bar on (`wrap`), a line
  // that is wider than the view is drawn on as many rows as it needs, and
  // the view does not scroll sideways. A wrapped line is still one line:
  // it has one number, and the scroll position counts it as one line.
  //
  // The scroll position stays `(index + part) * lineHeight` pixels, as
  // without wrapping. It then means that the line with that index is the
  // first one in view (`topLine`), and that `part` of its height, a number
  // from 0 to 1, is above the top edge of the view. So a line of five rows
  // scrolls past in the distance a line of one row does. Only the lines in
  // the page are laid out, and nothing more of the file is read than
  // without wrapping.
  //
  // The height of a wrapped line is known only once it is laid out.
  //   - The lines in the page are placed by the effect below `anchor`,
  //     which measures the first line in view after each change.
  //   - Where the view has to be scrolled to so that a certain line ends
  //     at a certain height of the view is worked out by WrapProbe.svelte.
  //     One of them works out `endTop`, the position at which the last
  //     line of the file ends at the bottom edge of the view. The view
  //     scrolls no further than that. Another one is drawn while `ask` is
  //     set, and the view is scrolled to the position it gives.
  const wrap = $derived(log && app.wrapLogLines);
  let endTop = $state(0);
  // How far the view can scroll, as a height in pixels of the file: that
  // height less the height of the view is the last scroll position. With
  // wrapping it is taken from `endTop`. `endTop` is never less than the
  // last scroll position without wrapping, which is used until the last
  // lines of the file are measured.
  const rangeHeight = $derived(
    wrap ? Math.max(endTop, fullHeight - height, 0) + height : fullHeight,
  );
  const sizerHeight = $derived(Math.min(rangeHeight, PAGE_LIMIT));
  const scaled = $derived(rangeHeight > PAGE_LIMIT);
  // How many pixels of the file one pixel of the scroll position stands
  // for. It is 1 unless the file is taller than PAGE_LIMIT.
  function ratio() {
    const room = sizerHeight - height;
    return scaled && room > 0 ? (rangeHeight - height) / room : 1;
  }
  // The scroll position of the element, as `measure` saw it last.
  let nativeTop = $state(0);
  // Plain copies of `scrollTop` and of the scroll position of the element.
  // `measure` and `scrollTo` read these, so that an effect which calls one
  // of them does not run again on every scroll.
  let realTop = 0;
  let ownNative = 0;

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
      Math.max(0, count - 1),
    ),
  );
  const last = $derived(
    Math.min(
      count,
      Math.ceil(Math.ceil((scrollTop + height) / lineHeight) / ROW_STEP) *
        ROW_STEP +
        OVERSCAN,
    ),
  );
  const gutter = $derived(String(count).length);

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
    void shownLines;
    const [view, holder, size] = [viewport, rows, fontSize];
    if (!view || !holder) return;
    if (blame?.found && blame.line > first && blame.line <= last) return;
    const least = untrack(() => leastWidth);
    const drawn = holder.offsetWidth;
    if (drawn > Math.max(least, view.clientWidth))
      widest = { fontSize: size, width: drawn };
  });
  // The lines in the page.
  //   - `index` is the index of the line, counted from 0.
  //   - `html` is the line as HTML. It is undefined while the chunk of the
  //     line has not arrived.
  //   - `look` is set when a rule of the line syntax gives the whole line
  //     its style (see "Line syntax" below).
  //
  // A line in which the line syntax paints places is drawn from its text
  // with those places. Every other line is drawn as the SourceFile gives
  // it. When the syntax replaces the colours of a language the app colours
  // by itself (`replacesColours`), those lines are drawn without colours.
  type Row = {
    index: number;
    html: string | undefined;
    look: { classes: string; style: string } | null;
  };
  const shownLines = $derived.by(() => {
    void drawn;
    const from = reader;
    const paints = painter;
    const lines: Row[] = [];
    if (!from) return lines;
    for (let index = first; index < last; index++) {
      const text = paints ? from.textOf(index + 1) : undefined;
      const painted =
        paints && text != null ? paints.htmlOf(index, text) : undefined;
      const plain =
        replacesColours && text != null ? escapeHtml(text) : undefined;
      const row = paints?.rowOf(index);
      lines.push({
        index,
        html: painted ?? plain ?? from.htmlOf(index),
        look: row ? paintLook(row, 'row') : null,
      });
    }
    return lines;
  });

  // The line that is the first one in view, counted from 0, and how much
  // of its height is above the top edge of the view, as a number from 0
  // to 1 (see "Wrapped lines").
  const topLine = $derived(
    Math.min(
      Math.max(0, Math.floor(scrollTop / lineHeight)),
      Math.max(0, count - 1),
    ),
  );
  const topPart = $derived(
    Math.min(1, Math.max(0, scrollTop / lineHeight - topLine)),
  );
  // What the effect below measured of the line `topLine` when the lines
  // are wrapped: which line it was (`line`), how far its top edge is from
  // the top edge of `.source-rows` (`top`), and how tall it is (`height`),
  // both in pixels.
  let anchor = $state({ line: -1, top: 0, height: 0 });
  // The first and the last line that are in view with their whole height
  // when the lines are wrapped, as the effect below saw them last. They
  // are numbers of lines, counted from 1.
  let wrapWhole: [number, number] = [1, 1];
  // How far the top edge of `.source-rows` is from the top edge of
  // `.source-sizer`, in pixels.
  //   - Without wrapping, the lines in the page are at their distance
  //     from the top of the file. In a file taller than PAGE_LIMIT they
  //     are moved by the difference between the scroll position of the
  //     element and the place in the file it stands for.
  //   - With wrapping, the line `topLine` is at the top edge of the view,
  //     moved up by the part of its height that `topPart` says.
  const rowsTop = $derived(
    wrap
      ? nativeTop - anchor.top - topPart * anchor.height
      : first * lineHeight + nativeTop - scrollTop,
  );
  // Measures the line `topLine` whenever the lines in the page, the scroll
  // position or the width of the view changed, while the lines are
  // wrapped. It also works out `wrapWhole` from the heights of the lines
  // below it, and then moves the line cursor of the Vim keys into the
  // view (`keepCursorInView`).
  $effect(() => {
    if (!wrap) return;
    void shownLines;
    void viewWidth;
    const [holder, line, part, tall] = [rows, topLine, topPart, height];
    const from = line - first;
    const top = holder?.children[from] as HTMLElement | undefined;
    if (!holder || !top) return;
    const now = { line, top: top.offsetTop, height: top.offsetHeight };
    const edge = now.top + part * now.height;
    let [firstWhole, lastWhole] = [0, 0];
    for (let at = from; at < holder.children.length; at++) {
      const row = holder.children[at] as HTMLElement;
      const above = row.offsetTop - edge;
      if (above > tall) break;
      if (above < -0.5 || above + row.offsetHeight > tall + 0.5) continue;
      if (!firstWhole) firstWhole = first + at + 1;
      lastWhole = first + at + 1;
    }
    wrapWhole = firstWhole ? [firstWhole, lastWhole] : [line + 1, line + 1];
    untrack(() => {
      if (
        anchor.line !== now.line ||
        anchor.top !== now.top ||
        anchor.height !== now.height
      )
        anchor = now;
      keepCursorInView();
    });
  });

  // A scroll position the view was asked to find while the lines are
  // wrapped, or null: the position at which line `end`, counted from 1,
  // ends `room` pixels below the top edge of the view. WrapProbe.svelte
  // works it out, and the view is scrolled there (`onAskTop`). It is
  // worked out again when the text of the lines arrives or the width of
  // the view changes, so that the line stays where it was asked to be. It
  // is set to null when the user scrolls and when the view is scrolled to
  // another place (`measure`, `scrollTo`).
  let ask = $state<{ end: number; room: number } | null>(null);
  const onAskTop = (top: number) => scrollTo(top, true);
  // How many lines WrapProbe.svelte is given: as many as fill the view
  // when each is one row tall, which is the least a line can be.
  const probeLines = $derived(Math.ceil(height / lineHeight) + 1);
  // The lines that end with line `end`, counted from 1, for
  // WrapProbe.svelte: their text with the marks for spaces and line
  // endings, without colours, which do not change where a line wraps.
  // `cut` is true for a line that has the note that its end is not shown.
  type ProbeRow = {
    index: number;
    number: number;
    html: string;
    cut: boolean;
  };
  function probeRows(end: number): ProbeRow[] {
    const from = file;
    const lines: ProbeRow[] = [];
    if (!from) return lines;
    for (let index = Math.max(0, end - probeLines); index < end; index++)
      lines.push({
        index,
        number: index + 1,
        html: markLine(
          escapeHtml(from.textOf(index + 1) ?? ''),
          app.showWhitespace,
          app.showLineEndings ? from.endingOf(index) : null,
        ),
        cut: from.isCut(index + 1),
      });
    return lines;
  }
  const endRows = $derived.by(() => {
    void drawn;
    return wrap ? probeRows(count) : [];
  });
  const askRows = $derived.by(() => {
    void drawn;
    return wrap && ask ? probeRows(ask.end) : [];
  });
  // What WrapProbe.svelte measures again for, besides its lines.
  const probeLayout = $derived(`${viewWidth} ${fontSize} ${gutter}`);
  // The view keeps to the end of the file while `following` is true. With
  // wrapped lines the end is known once the last lines are measured.
  $effect(() => {
    void endTop;
    if (wrap && following) untrack(toEnd);
  });
  // Asks for the scroll position at which line `end`, counted from 1, ends
  // `room` pixels below the top edge of the view, and scrolls there.
  function askFor(end: number, room: number) {
    ask = { end: Math.min(Math.max(1, end), Math.max(1, count)), room };
  }
  // Scrolls so that line `number` starts a third of the way down the view.
  // With wrapped lines that is the position at which the line before it
  // ends there.
  function scrollLineToThird(number: number) {
    const view = viewport;
    if (!view) return;
    const top = (number - 1) * lineHeight;
    if (!wrap) scrollTo(top - view.clientHeight / 3);
    else if (number <= 1) scrollTo(0);
    else askFor(number - 1, view.clientHeight / 3);
  }
  // True when line `number` is in view, and with wrapped lines in view
  // with its whole height. Without wrapping, the first two and the last
  // two lines of the view do not count.
  function lineInView(number: number): boolean {
    if (wrap) return number >= wrapWhole[0] && number <= wrapWhole[1];
    const top = (number - 1) * lineHeight;
    return (
      top >= realTop + 2 * lineHeight &&
      top <= realTop + (viewport?.clientHeight ?? height) - 2 * lineHeight
    );
  }

  // Reads the chunks of the lines WrapProbe.svelte measures. The chunks of
  // the lines in the page are asked for last, so that they count as the
  // ones used last and are kept.
  $effect(() => {
    const from = file;
    if (!from || loading || !wrap) return;
    const [start, end, lines, total, asked] = [
      first,
      last,
      probeLines,
      count,
      ask,
    ];
    untrack(() => {
      void from.want(Math.max(0, total - lines), total);
      if (asked) void from.want(Math.max(0, asked.end - lines), asked.end);
      void from.want(start, end);
    });
  });

  // Reads the chunks of the lines in the page whenever those lines change.
  // A change of the text can bring other lines of the saved file into the
  // page, so the chunks are asked for again after each change (`edit.rev`).
  $effect(() => {
    const from = reader;
    void edit?.rev;
    if (!from || loading) return;
    const [start, end] = [first, last];
    untrack(() => void from.want(start, end));
  });

  // Asks for the colours of the changed lines in the page
  // (`LargeEdit.colour`): after a change of the text, when the page moves,
  // and when a chunk was read or coloured (`drawn`). `LargeEdit.colour`
  // asks the highlighter only when the page holds a changed line whose
  // colours are not there yet.
  $effect(() => {
    const made = edit;
    void [made?.rev, drawn];
    if (!made?.changed || loading) return;
    const [start, end] = [first, last];
    untrack(() => made.colour(start, end));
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
  // `lastScrolled` is the value of `scrollTop` that `measure` saw last.
  let lastScrolled = 0;
  function measure() {
    if (!viewport) return;
    const native = viewport.scrollTop;
    // In a file taller than PAGE_LIMIT, a scroll position that this
    // component set itself keeps the place in the file it was set for. Any
    // other one comes from the scroll bar and is turned into its share of
    // the file.
    //
    // With wrapped lines the place is kept in the same way, also in a file
    // that is not taller than PAGE_LIMIT. The browser rounds the scroll
    // position to whole pixels, and one pixel of it can be many pixels of
    // a tall line. For the same reason a position within a pixel of the
    // last one counts as the last one, so that the last line of the file
    // ends exactly at the bottom edge of the view.
    const scrolled = untrack(() => {
      const own = Math.abs(native - ownNative) < 1;
      const place =
        own && (scaled || wrap) ? realTop : scaled ? native * ratio() : native;
      return wrap && place >= mostTop() - 1 ? mostTop() : place;
    });
    // The user scrolled: a position the view was asked to find for wrapped
    // lines must not move the view any more.
    if (Math.abs(native - ownNative) >= 1) ask = null;
    // The bar for the selected lines is placed in the window, so it would
    // stay behind when the code scrolls away under it. `lastScrolled` is a
    // plain variable, so that reading it here makes no effect run again.
    // The bar belongs to the side that has the focus.
    if (scrolled !== lastScrolled) {
      if (untrack(() => focused)) discuss.clearSelection();
      blameCard = null;
      // In the log view, scrolling to the end of the file starts to
      // follow the file, and scrolling away from the end stops it.
      if (log) following = scrolled >= untrack(mostTop) - 1;
      // A log that is followed scrolls with every new line, for as long as
      // it is written to. Its position is not saved each time. It is kept
      // when the user goes to another file.
      if (!untrack(() => following)) app.saveScrollSoon();
    }
    lastScrolled = scrolled;
    realTop = scrolled;
    ownNative = native;
    scrollTop = scrolled;
    nativeTop = native;
    height = viewport.clientHeight;
    viewWidth = viewport.clientWidth;
    barWidth = viewport.offsetWidth - viewport.clientWidth;
    barHeight = viewport.offsetHeight - viewport.clientHeight;
    noteTop(scrolled);
    // With wrapped lines, which lines are in view is known only after the
    // lines are laid out. The effect below `anchor` moves the line cursor
    // then.
    if (!untrack(() => wrap)) untrack(keepCursorInView);
  }

  // How far into the file the view can scroll at most, in pixels of the
  // file: the view then shows the end of the file.
  const mostTop = () =>
    Math.max(0, rangeHeight - (viewport?.clientHeight ?? height));

  // Scrolls the view so that it is `to` pixels into the file, or as near to
  // that as the file allows. `ask` is set to null, so that a position the
  // view was asked to find for wrapped lines does not move the view
  // afterwards. With `forAsk` true, `ask` is kept: the call is the answer
  // to it.
  function scrollTo(to: number, forAsk = false) {
    const view = viewport;
    if (!view) return;
    if (!forAsk) ask = null;
    untrack(() => {
      const most = Math.max(0, rangeHeight - view.clientHeight);
      const real = Math.min(Math.max(0, to), most);
      view.scrollTop = real / ratio();
      ownNative = view.scrollTop;
      realTop = scaled || wrap ? real : ownNative;
    });
    measure();
  }

  // A file taller than PAGE_LIMIT that has grown: every pixel of the scroll
  // position stands for more of the file than before. The scroll position
  // is set again for the place in the file the view is at, so that the
  // view stays on its lines.
  $effect(() => {
    void rangeHeight;
    untrack(() => {
      const view = viewport;
      if (!view || !scaled) return;
      const native = realTop / ratio();
      if (Math.abs(view.scrollTop - native) < 1) return;
      view.scrollTop = native;
      ownNative = view.scrollTop;
    });
  });

  // The wheel and the trackpad in a file taller than PAGE_LIMIT: scrolls by
  // the distance the wheel reports, and not by `ratio()` times as much. The
  // listener is added only for such a file (see the effect below).
  function onWheel(event: WheelEvent) {
    if (event.ctrlKey || !viewport) return;
    event.preventDefault();
    onTickWheel(event);
  }
  // Scrolls the view by the distance the wheel reports. It is also the
  // handler of the wheel and the trackpad while the pointer is over the
  // tick strip or a tick. Those are not inside `viewport`, so the browser
  // does not scroll the lines by itself there, in a file of any height.
  function onTickWheel(event: WheelEvent) {
    if (event.ctrlKey || !viewport) return;
    const unit =
      event.deltaMode === 1 ? lineHeight : event.deltaMode === 2 ? height : 1;
    viewport.scrollLeft += event.deltaX * unit;
    scrollTo(realTop + event.deltaY * unit);
  }
  // A wheel listener may stop the page from scrolling only when it is added
  // as not passive, which an `onwheel` attribute is not.
  $effect(() => {
    const view = viewport;
    if (!view || !scaled) return;
    view.addEventListener('wheel', onWheel, { passive: false });
    return () => view.removeEventListener('wheel', onWheel);
  });

  // Page Down, Page Up and the space bar while the lines are wrapped. The
  // browser would scroll by the height of the view, which is more lines
  // than the view shows when lines are wrapped. Page Down makes the last
  // line that is in view with its whole height the first one, and Page Up
  // makes the first such line the last one. Returns true when `event` was
  // such a key.
  function onWrapPageKey(event: KeyboardEvent): boolean {
    const space = event.key === ' ';
    const down = event.key === 'PageDown' || (space && !event.shiftKey);
    const up = event.key === 'PageUp' || (space && event.shiftKey);
    if (!down && !up) return false;
    event.preventDefault();
    const [firstWhole, lastWhole] = wrapWhole;
    if (down) scrollTo(Math.max(lastWhole - 1, topLine + 1) * lineHeight);
    else askFor(firstWhole, height);
    return true;
  }

  // The keys that scroll, in a file taller than PAGE_LIMIT. Returns true
  // when `event` was such a key and the view has scrolled.
  function onScrollKey(event: KeyboardEvent): boolean {
    if (!codeActive || event.altKey) return false;
    if (wrap && onWrapPageKey(event)) return true;
    if (!scaled) return false;
    const page = Math.max(lineHeight, height - 2 * lineHeight);
    const command = event.metaKey || event.ctrlKey;
    const by: Record<string, number> = {
      ArrowDown: command ? fullHeight : 2 * lineHeight,
      ArrowUp: command ? -fullHeight : -2 * lineHeight,
      PageDown: page,
      PageUp: -page,
      ' ': event.shiftKey ? -page : page,
      Home: -fullHeight,
      End: fullHeight,
    };
    if (!(event.key in by)) return false;
    event.preventDefault();
    scrollTo(realTop + by[event.key]);
    return true;
  }

  // The key of a file in `sourceFiles` and in `largeFiles`.
  const cacheKey = (path: string) =>
    untrack(() => fileKey(app.workspace?.root ?? '', path));

  // What a SourceFile reads chunks and colours them with.
  const DEPS: SourceDeps = {
    chunk: (path, chunk, stamp, from) =>
      api.fileChunk(path, chunk, stamp, from),
    open: openColours,
    colour: colourBlocks,
    close: closeColours,
    colourText,
  };
  // How many lines above and below the line a file is opened at are read
  // before the file is put on screen.
  const OPEN_AROUND = 200;
  // How long a file that changed on disk waits for the colours of its new
  // lines before they are put on screen without them, in milliseconds.
  const COLOUR_WAIT = 400;

  // Puts `next` on screen as the file at `path`.
  //
  // What happens to the changed text of the file (`edits.large`), if the
  // user is changing it.
  //   - `next` is the file the changes started from. The changed text
  //     reads the lines of the saved file from `next` from now on.
  //   - A save wrote the changed text, and `next` is the saved file. The
  //     changed text is forgotten. `savedAs` remembers `next`, so that the
  //     search stays where it is.
  //   - `next` is another file, and every change was taken back or saved.
  //     The changed text is forgotten.
  //   - `next` is another file, and there are changes that are not saved.
  //     The changed text is kept.
  function show(path: string, next: SourceFile) {
    const before = untrack(() => file);
    const made = untrack(() => edits.large(path));
    const mine = !!made && !made.written && made.stamp === next.info.stamp;
    if (made && mine) made.attach(next);
    else if (made && !made.dirty) {
      if (made.written) savedAs = next;
      edits.close(path);
    }
    next.onChange = () => {
      if (untrack(() => file) !== next) return;
      drawn++;
      size = next.info.bytes;
      if (next.stale) reread++;
    };
    sourceFiles.keep(cacheKey(path), next);
    file = next;
    size = next.info.bytes;
    seenLines = next.count;
    // A log whose end is in view when it is put on screen, as that of a
    // file is that fits in the view, is followed from the start.
    if (untrack(() => log) && next !== before)
      following = realTop >= untrack(mostTop) - 1;
    drawn++;
    problem = null;
    if (path !== shownPath) widest = { fontSize: 0, width: 0 };
    shownPath = path;
    loading = false;
    // The file may have changed since its bookmarks and its pinned lines
    // were made. While the user has changed lines of the file, they are
    // on the lines of the changed text, which the core does not know.
    if (next !== before && !(mine && made.changed)) void anchorMarks(path);
  }

  // Called when the file on screen is about to be replaced by another
  // one, and when this component is removed.
  //   - Typing ends.
  //   - A file with changes that are not saved stays in `edits`, so the
  //     changes are on screen again when the user comes back. So does a
  //     file whose save is still running.
  //   - Any other file is forgotten there.
  function leave() {
    held.forget();
    const path = shownPath;
    typing = false;
    col = 0;
    vimPending = NO_KEYS;
    const made = path ? edits.large(path) : null;
    if (!path || !made) return;
    made.endTyping();
    if (made.dirty || made.saving) return;
    edits.close(path);
  }
  $effect(() => () => leave());

  // Drops the changes of the file `made`, which is the file on screen, so
  // that the view shows the file as it is on disk. The user is asked
  // first, because the changes cannot be brought back.
  async function loadFromDisk(made: LargeEdit) {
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
    if (answer !== 'load' || edits.large(path) !== made) return;
    typing = false;
    edits.close(path);
  }

  // The file is opened again in two cases.
  //   - The changed text of the user is dropped while its file is on
  //     screen (`loadFromDisk`). The view then shows the file as it is on
  //     disk.
  //   - A save wrote the file (`LargeEdit.written`). The view then reads
  //     the saved file, and `show` forgets the changed text once the lines
  //     of the saved file are on screen.
  let wasChanged = false;
  $effect(() => {
    const [now, path] = [!!edit?.changed, relPath];
    untrack(() => {
      if (wasChanged && !now && path === shownPath) reread++;
      wasChanged = now;
    });
  });
  $effect(() => {
    if (edit?.written) untrack(() => reread++);
  });

  // True when the file on disk is not the file the changes of `made`
  // started from: `info` is what the core says of the file now.
  const otherOnDisk = (
    made: LargeEdit,
    info: { stamp: string; bytes: number },
  ) => info.stamp !== made.stamp || info.bytes !== made.bytes;

  // Puts the bookmarks and the pinned lines of the file at `path` on the
  // lines that have their text now. The core works that out, because the
  // text may have moved to a line that is not in memory here. A list the
  // user changed while the core was asked is left as the user made it.
  async function anchorMarks(path: string) {
    const lists = [
      [app.bookmarksOf(path), app.setBookmarks.bind(app), 'bookmarksOf'],
      [app.pinsOf(path), app.setPins.bind(app), 'pinsOf'],
    ] as const;
    for (const [marks, set, read] of lists) {
      if (!marks.length) continue;
      const now = await api.fileAnchor(path, marks).catch(() => null);
      if (!now || sameMarks(marks, now) || app[read](path) !== marks) continue;
      set(path, now);
    }
  }

  // Opens the file whenever a different file is shown, and again when
  // `refresh` says the file changed on disk or `reread` says the lines in
  // memory are from an older state of the file.
  //
  // A different file starts at its top. What is on screen first depends on
  // `sourceFiles`, which keeps the files that were shown last.
  //   - When `sourceFiles` has the file, its lines are on screen at once.
  //     The core is still asked for the file's stamp, and the lines are
  //     replaced only when the stamp says that the file changed.
  //   - Otherwise the view is empty until the lines around the line the
  //     file is opened at are read. They are then on screen without
  //     colours, and with colours as soon as they are coloured.
  //
  // A file that changed on disk. The core says how (`LinesInfo.stamp`).
  //   - A file that was only added to at its end, as a log file is, has
  //     the stamp it had. The file on screen takes over its new length
  //     (`SourceFile.grow`). Its chunks stay in memory, its colours and
  //     its bookmarks stay as they are, and the view stays where it is.
  //   - A file that changed in any other way has another stamp and is read
  //     again. It keeps its old lines on screen until the new ones are
  //     read and coloured, and stays scrolled where it was. Colours that
  //     take longer than COLOUR_WAIT are not waited for.
  $effect(() => {
    const path = relPath;
    // A file in the log view is not read again for `refresh`. The view
    // follows it instead (`followNow`), which never reads again a file
    // that was written over.
    void [log ? 0 : refresh, reread];
    const key = cacheKey(path);
    let cancelled = false;
    const other = path !== shownPath;
    if (other) {
      untrack(leave);
      loading = true;
      problem = null;
      scrollTop = 0;
      nativeTop = 0;
      realTop = 0;
      ownNative = 0;
      // The kept file is put on screen after this effect, and not inside
      // it. The effect that scrolls the view then runs when the lines are
      // in the page, as it does for a file that was read.
      const kept = sourceFiles.get(key);
      if (kept && !kept.stale)
        queueMicrotask(() => {
          if (cancelled || kept === untrack(() => file)) return;
          show(path, kept);
        });
    }
    // The index of the line the view will have near its top.
    const at = untrack(() =>
      other ? (top ?? line ?? 1) - 1 : Math.floor(realTop / lineHeight),
    );
    api
      .fileOpen(path)
      .then(async (info) => {
        if (cancelled) return;
        // The file is being changed.
        //   - With changes that are not saved, and another file on disk
        //     than the one they started from: the changes stay on screen
        //     and the view says that the file changed on disk. The lines
        //     of the old file are read from what is in memory of it.
        //   - Without such changes, and another file on disk: the changed
        //     text is forgotten, unless a save wrote the file. `show`
        //     forgets that one when the saved file is on screen.
        const made = untrack(() => (log ? null : edits.large(path)));
        if (made?.dirty) {
          const differs = otherOnDisk(made, info);
          if (differs && !made.diskChanged) made.noticeHidden = false;
          made.diskChanged = differs;
          if (differs) {
            if (made.source !== untrack(() => file)) show(path, made.source);
            return;
          }
        } else if (made && !made.written && otherOnDisk(made, info)) {
          edits.close(path);
        }
        // The file has become small enough for SourceView.svelte, which
        // App.svelte renders in place of this component from now on.
        if (info.bytes <= LARGE_FROM_BYTES && !untrack(() => log)) {
          if (made && !made.dirty) edits.close(path);
          sourceFiles.delete(key);
          return void largeFiles.delete(key);
        }
        const kept = sourceFiles.get(key);
        if (kept && !kept.stale && kept.info.stamp === info.stamp) {
          kept.grow(info);
          if (kept !== untrack(() => file)) show(path, kept);
          return;
        }
        const next = new SourceFile(info, DEPS);
        const [from, to] = [Math.max(0, at - OPEN_AROUND), at + OPEN_AROUND];
        await next.want(from, to);
        if (!other)
          await Promise.race([
            next.settled(from, to),
            new Promise((done) => setTimeout(done, COLOUR_WAIT)),
          ]);
        if (cancelled || next.stale) {
          next.close();
          // The file changed again while it was read.
          if (!cancelled) reread++;
          return;
        }
        show(path, next);
      })
      .catch((error) => {
        if (cancelled) return;
        // A file that cannot be read while the user has changes of it that
        // are not saved keeps those changes on screen, and the view says
        // that the file changed on disk.
        const made = untrack(() => (log ? null : edits.large(path)));
        if (made?.dirty) {
          made.diskChanged = true;
          if (made.source !== untrack(() => file)) show(path, made.source);
          return;
        }
        sourceFiles.delete(key);
        file = null;
        problem = error?.message ?? String(error);
        shownPath = null;
        loading = false;
      });
    return () => {
      cancelled = true;
    };
  });

  // The log view. The user turns it on for a file with the log button of
  // the toolbar (`app.toggleLog`), and `log` is then true.
  //
  // Following the file. While the file is on screen, the core looks at it
  // four times a second (`api.fileWatch`) and tells this view when it
  // changed. `followNow` then asks the core what happened to it.
  //   - The file was only added to at its end: the lines that are new are
  //     read and shown (`SourceFile.grow`). Nothing else is read again.
  //   - The file changed in any other way: nothing is read. `rewritten`
  //     is true, the view keeps the lines it has, and a bar asks the user
  //     to read the file again or to turn the log view off. Until the
  //     user chooses, later changes of the file are not looked at.
  //
  // Keeping to the end. While `following` is true, the view scrolls to the
  // end of the file whenever the file has grown. The Follow button turns
  // it on and off. Scrolling to the end turns it on as well, and scrolling
  // away from the end turns it off (see `measure`). While it is off, the
  // bar says how many lines were added since the view was at the end.
  let following = $state(false);
  let rewritten = $state(false);
  // How many lines the file had when the view last kept to its end, or
  // when the file was put on screen.
  let seenLines = $state(0);
  const newLines = $derived(following ? 0 : Math.max(0, count - seenLines));
  $effect(() => {
    if (following) seenLines = count;
  });
  // True while the core is asked what happened to the file, and true in
  // `followAgain` when the file changed once more meanwhile.
  let followBusy = false;
  let followAgain = false;

  // Scrolls to the end of the file.
  const toEnd = () => scrollTo(fullHeight);

  // Asks the core what happened to the file on screen since the view was
  // told of it last, and takes that over (see "Following the file").
  async function followNow() {
    const shown = file;
    if (!log || !shown || shown.stale || rewritten) return;
    if (followBusy) return void (followAgain = true);
    followBusy = true;
    try {
      const { relPath: path, stamp } = shown.info;
      const answer = await api.fileFollow(path, stamp);
      if (file !== shown) return;
      if (answer.state === 'grew' && answer.info) {
        const keep = following;
        shown.grow(answer.info);
        painter?.grew();
        // The lines take their place in the page first.
        if (keep) void tick().then(toEnd);
      } else if (answer.state === 'rewritten') rewritten = true;
      else if (answer.state === 'unknown') reread++;
    } catch {
      // The next change of the file asks again.
    } finally {
      followBusy = false;
      if (followAgain) {
        followAgain = false;
        void followNow();
      }
    }
  }

  // Follows the file while it is in the log view. The core is also asked
  // once when the file is put on screen, because the file may have changed
  // between the moment it was read and the moment the core started to
  // look at it.
  $effect(() => {
    if (!log) {
      following = false;
      rewritten = false;
      return;
    }
    const path = relPath;
    let stop: (() => void) | undefined;
    let ended = false;
    void api.fileWatch(path, true).catch(() => {});
    void api
      .onFileChanged((changed) => {
        if (changed.relPath === path && !changed.gone) void followNow();
      })
      .then((off) => (ended ? off() : (stop = off)));
    return () => {
      ended = true;
      stop?.();
      void api.fileWatch(path, false).catch(() => {});
    };
  });
  $effect(() => {
    if (log && file) untrack(() => void followNow());
  });
  // A file that was opened to be followed, such as the output of a
  // command, keeps to its end from the moment it is shown.
  $effect(() => {
    if (!log || !file || app.followOnOpen !== relPath) return;
    app.followOnOpen = null;
    untrack(() => {
      following = true;
      toEnd();
    });
  });

  // The command whose output this file is, when the app started that
  // command since the folder was opened (see `logCommandStart` in
  // ipc/types.ts). Null for every other file. It is read again when a
  // command has ended. The log bar shows a Stop button while the command
  // runs, and afterwards how it ended.
  let command = $state<CommandStatus | null>(null);
  $effect(() => {
    const path = relPath;
    void app.commandsEnded;
    if (!log) {
      command = null;
      return;
    }
    api
      .logCommandStatus(path)
      .then((status) => {
        if (path === relPath) command = status;
      })
      .catch(() => {});
  });

  // The Follow button: keeps to the end of the file from now on, or stops
  // doing so.
  function toggleFollow() {
    following = !following;
    if (following) toEnd();
  }

  // The Wrap button: wraps lines that are wider than the view from now on,
  // in every log, or stops doing so (see "Wrapped lines").
  function toggleWrap() {
    app.wrapLogLines = !app.wrapLogLines;
    void app.saveLayout();
  }

  // Reads the file again from its start, after it changed in another way
  // than by being added to.
  function readAgain() {
    rewritten = false;
    reread++;
  }

  // Line syntax. A file in the log view can have a line syntax: a list of
  // rules that give lines, and places in lines, a colour (see `SyntaxInfo`
  // in ipc/types.ts). The user chooses it with the syntax button of the
  // log bar, or in Settings for every file with a certain name.
  //
  // `choice` is what the core says about the syntax of this file: the
  // full path of the file, and the line of the list of associations that
  // applies to it. It is asked for again whenever a syntax file or that
  // list changed (`app.syntaxTick`).
  let choice = $state.raw<SyntaxOf | null>(null);
  // True when the app colours the language of the file by itself.
  const coloured = $derived.by(() => {
    void drawn;
    return !!file?.info.highlighter;
  });
  $effect(() => {
    void app.syntaxTick;
    const shown = file;
    if (!log || !shown) return void (choice = null);
    let cancelled = false;
    api
      .syntaxOf(shown.info.relPath, !!shown.info.highlighter)
      .then((answer) => {
        if (!cancelled) choice = answer;
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  });
  // The syntax of this file, or null when it has none.
  const syntax = $derived(
    (choice?.association &&
      app.syntaxes.find((one) => one.id === choice!.association!.syntax)) ||
      null,
  );
  // The id and the version of `syntax` as one text. It is another text
  // only when the file gets another syntax or the syntax file changed.
  const syntaxKey = $derived(syntax ? `${syntax.id} ${syntax.version}` : '');
  // True when the syntax replaces the colours the app gives the language
  // of the file. The user agreed to that when they chose the syntax.
  const replacesColours = $derived(!!syntax && coloured);

  // What the syntax matches in the chunks on screen (see line-paint.ts).
  // A new one is made for another file and for another version of the
  // syntax.
  let painter = $state.raw<LinePaint | null>(null);
  $effect(() => {
    const from = file;
    void syntaxKey;
    const using = untrack(() => syntax);
    if (!log || !from || !using) return void (painter = null);
    const made = new LinePaint(from, using, {
      paint: (path, chunk, stamp, id, start, carried) =>
        api.filePaint(path, chunk, stamp, id, start, carried),
    });
    made.onChange = () => {
      // The syntax file changed since the list of syntaxes was read.
      if (made.stale) void app.loadSyntaxes();
      drawn++;
    };
    painter = made;
    return () => made.close();
  });
  // Paints the lines in the page whenever those lines change.
  $effect(() => {
    const paints = painter;
    if (!paints || loading) return;
    const [start, end] = [first, last];
    untrack(() => paints.want(start, end));
  });

  // The syntax the user chose for a file whose language the app colours
  // by itself, while the bar that warns about it is on screen.
  let replacing = $state<string | null>(null);

  // Makes the syntax with the id `id` the syntax of this file alone, or
  // takes its syntax away with `id` null. `force` is true when the user
  // agreed that the syntax replaces the colours of the file's language.
  async function setSyntax(id: string | null, force = false) {
    const of = choice;
    if (!of) return;
    replacing = null;
    try {
      const list = (await api.syntaxAssociations()).filter(
        (one) => one.pattern !== of.path,
      );
      if (id) list.push({ pattern: of.path, syntax: id, force });
      await api.syntaxAssociationsSet(list);
      if (id) return;
      // A line for files with this name may still apply. A line for this
      // file alone that names no syntax comes before it.
      const still = await api.syntaxOf(relPath, coloured);
      if (still.association?.syntax)
        await api.syntaxAssociationsSet([
          ...list,
          { pattern: of.path, syntax: '', force: coloured },
        ]);
    } catch (error) {
      app.fail(error);
    }
  }

  // The user chose the syntax `id` in the menu of the syntax button. For
  // a file whose language the app colours by itself, the bar that warns
  // is shown first, and the syntax is used when the user agrees there.
  function chooseSyntax(id: string | null) {
    if (id && coloured) replacing = id;
    else void setSyntax(id);
  }

  // The pattern for every file with the extension of this file, such as
  // "*.log", or the name of the file when it has no extension.
  const namePattern = $derived.by(() => {
    const name = relPath.split('/').pop() ?? relPath;
    const dot = name.lastIndexOf('.');
    return dot > 0 ? `*${name.slice(dot)}` : name;
  });

  // Uses the syntax of this file for every file that `namePattern` names,
  // or stops doing so when it is used for them now.
  async function toggleForName() {
    const using = syntax;
    if (!using) return;
    try {
      const list = await api.syntaxAssociations();
      const has = list.some(
        (one) => one.pattern === namePattern && one.syntax === using.id,
      );
      const others = list.filter((one) => one.pattern !== namePattern);
      await api.syntaxAssociationsSet(
        has
          ? others
          : [
              ...others,
              { pattern: namePattern, syntax: using.id, force: false },
            ],
      );
    } catch (error) {
      app.fail(error);
    }
  }

  // Opens the menu of the syntax button under it.
  async function openSyntaxMenu(event: MouseEvent) {
    const button = event.currentTarget as HTMLElement;
    const list = await api.syntaxAssociations().catch(() => []);
    const using = syntax;
    const forName =
      !!using &&
      list.some(
        (one) => one.pattern === namePattern && one.syntax === using.id,
      );
    const items: MenuItem[] = [
      { label: 'No syntax', checked: !using, action: () => chooseSyntax(null) },
      ...app.syntaxes.map((one) => ({
        label: one.name,
        checked: one.id === using?.id,
        action: () => chooseSyntax(one.id),
      })),
      'separator',
      {
        label: `Use for every file named ${namePattern}`,
        checked: forName,
        disabled: !using,
        action: () => void toggleForName(),
      },
      {
        label: 'New syntax (AI assist)…',
        action: () => (syntaxAgent = { syntaxId: null }),
      },
      {
        label: 'Refine syntax (AI assist)…',
        disabled: !using,
        action: () => {
          if (using) syntaxAgent = { syntaxId: using.id };
        },
      },
      { label: 'Edit syntaxes…', action: () => app.openSettings('logs') },
    ];
    app.openMenuBelow(button, items);
  }

  // Set while LogSyntaxAgent.svelte is shown: the dialog in which the
  // agent writes a syntax for this file, or changes the syntax of this
  // file.
  //   - With `syntaxId` null, the agent writes a new syntax. The syntax
  //     the user saves there becomes the syntax of this file, as when it
  //     is chosen in the menu.
  //   - With an id in `syntaxId`, the agent changes that syntax, which is
  //     the syntax of this file. What the user saves there is saved as
  //     that syntax, and the file keeps it.
  let syntaxAgent = $state<{ syntaxId: string | null } | null>(null);

  // The filter of the log view. While the box of the filter in the log bar
  // holds a text, LogFilterView.svelte shows the lines that match it in
  // place of the lines of the file. The three buttons beside the box say
  // how the text is read (see `FilterSpec` in ipc/types.ts).
  //
  // A click on the number of a line in the filtered view shows that line
  // in the file. The filter is then paused (`filterPaused`): the box keeps
  // its text, and the lines of the file are on screen. The button that
  // counts the matching lines turns the filter on again, and so does
  // typing in the box.
  let filterQuery = $state('');
  let filterRegex = $state(false);
  let filterCase = $state(false);
  let filterInvert = $state(false);
  let filterPaused = $state(false);
  // The kinds of lines the filter shows alone: the lines the syntax
  // paints as errors, as warnings, as either, or with an empty list every
  // line. The two numbers of errors and warnings in the log bar are
  // buttons that put their kind on this list and take it off again
  // (`toggleLevel`). The filter is on while this list or the box holds
  // something, and the text of the box is then looked for in the lines of
  // these kinds only.
  let filterLevels = $state<FilterSpec['levels']>([]);
  function toggleLevel(kind: 'error' | 'warn') {
    filterLevels = filterLevels.includes(kind)
      ? filterLevels.filter((one) => one !== kind)
      : [...filterLevels, kind];
    filterPaused = false;
    if (tableOn) tablePaused = true;
  }
  // What the core says of the filter, and why its pattern cannot be read.
  let filterInfo = $state.raw<FilterSummary | null>(null);
  let filterProblem = $state('');
  const filterSpec = $derived<FilterSpec | null>(
    log && (filterQuery !== '' || filterLevels.length > 0)
      ? {
          query: filterQuery,
          regex: filterRegex,
          matchCase: filterCase,
          invert: filterInvert,
          levels: filterLevels,
        }
      : null,
  );
  // The table of the log view (LogTable.svelte). The Table button of the
  // log bar turns it on, for a file whose syntax says how its lines are
  // divided into fields (`SyntaxInfo.hasRecord`). The table is then on
  // screen in place of the lines of the file.
  //
  // A click on the number of a row shows that line in the file. The table
  // is then paused (`tablePaused`): it keeps its filters and its sort, and
  // the Table button shows it again.
  let tableOn = $state(false);
  let tablePaused = $state(false);
  const tabling = $derived(
    tableOn && !tablePaused && !!syntax?.hasRecord && !!file,
  );
  function toggleTable() {
    if (tableOn && tablePaused) tablePaused = false;
    else {
      tableOn = !tableOn;
      tablePaused = false;
    }
  }
  // Shows line `number` in the file, from the table.
  async function showRowInFile(number: number) {
    tablePaused = true;
    await tick();
    requestAnimationFrame(() => void app.selectFile(relPath, number));
  }

  // True while the filtered view is on screen in place of the lines of
  // the file.
  const filtering = $derived(
    !!filterSpec && !filterPaused && !!file && !tabling,
  );
  // Another file starts without a filter and without the table.
  $effect(() => {
    void relPath;
    filterQuery = '';
    filterLevels = [];
    filterPaused = false;
    filterInfo = null;
    filterProblem = '';
    tableOn = false;
    tablePaused = false;
  });
  $effect(() => {
    if (filterSpec) return;
    filterInfo = null;
    filterProblem = '';
  });

  // Only a syntax says which lines are errors and warnings, so a file
  // without one has no filter for them.
  $effect(() => {
    if (!syntax) filterLevels = [];
  });

  // What the info panel beside the log view asks of this view (see
  // lib/state/log-view.svelte.ts).
  //   - `filter` puts a text or a pattern in the box of the filter, and
  //     shows the lines that match in place of the table and of the
  //     lines of the file.
  //   - `tableFilter` shows the table with only the rows whose column
  //     `column` has the value `value` (`tableAsk`, which LogTable.svelte
  //     reads).
  //   - `showLine` shows a line of the file in place of the filtered
  //     view and of the table.
  let tableAsk = $state.raw<{
    n: number;
    column: string;
    value: string;
  } | null>(null);
  // A table that is turned off forgets its filters, so the request for
  // one is dropped with it. Otherwise the table would add that filter
  // again each time it is turned on.
  $effect(() => {
    if (!tableOn) tableAsk = null;
  });
  $effect(() => {
    if (!log || !focused) return;
    logView.actions = {
      toggleLevel,
      filter: ({ query, regex, matchCase }) => {
        filterQuery = query;
        filterRegex = regex;
        filterCase = matchCase;
        filterInvert = false;
        filterLevels = [];
        filterPaused = false;
        if (tableOn) tablePaused = true;
      },
      tableFilter: (column, value) => {
        if (!syntax?.hasRecord) return;
        tableAsk = { n: (tableAsk?.n ?? 0) + 1, column, value };
        tableOn = true;
        tablePaused = false;
      },
      showLine: (line) => {
        if (tableOn) tablePaused = true;
        void showInFile(line);
      },
    };
    const mine = logView.actions;
    return () => {
      if (logView.actions === mine) logView.actions = null;
    };
  });
  // Tells the info panel which file this view shows, while the side of this
  // view has the focus.
  $effect(() => {
    if (!log || !focused || !file) return;
    logView.shown = {
      relPath,
      stamp: file.info.stamp,
      lines: count,
      bytes: size,
      syntax,
      marks: levelMarks,
      levels: filterLevels,
    };
  });
  // When this view leaves the screen or its side loses the focus, the info
  // panel has no file, unless the log view of another file has told the
  // panel of its file since.
  $effect(() => {
    if (!log || !focused) return;
    const path = relPath;
    return () => {
      if (logView.shown?.relPath === path) logView.shown = null;
    };
  });

  // Shows line `number` in the file, from the filtered view. The lines of
  // the file take their place in the page before the view scrolls.
  async function showInFile(number: number) {
    filterPaused = true;
    await tick();
    requestAnimationFrame(() => void app.selectFile(relPath, number));
  }

  // The marks for the lines the syntax paints as errors and as warnings,
  // at the right edge of the view (`LogMarks` in ipc/types.ts). The core
  // finds those lines. It is asked again when the file has grown, and
  // then reads only the lines that were added.
  let levelMarks = $state.raw<LogMarks | null>(null);
  $effect(() => {
    const shown = file;
    void [syntaxKey, size];
    const using = untrack(() => syntax);
    if (!log || !shown || !using) return void (levelMarks = null);
    let cancelled = false;
    api
      .fileMarks(
        shown.info.relPath,
        shown.info.stamp,
        using.id,
        nextSearchTicket(),
      )
      .then((marks) => {
        if (!cancelled && marks.done) levelMarks = marks;
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  });
  // One tick for each part of the file that holds such a line: how far
  // down the view it is, its kind, and the line it goes to. Parts whose
  // ticks would be at the same height share one tick, and an error comes
  // before a warning there.
  const levelTicks = $derived.by(() => {
    const ticks: { top: number; kind: 'error' | 'warn'; line: number }[] = [];
    for (const [part, kind] of levelMarks?.parts ?? []) {
      const top = Math.round(((part + 0.5) / MARK_PARTS) * height) - 1;
      const before = ticks[ticks.length - 1];
      if (before?.top === top) {
        if (kind === 'error') before.kind = kind;
        continue;
      }
      const line = Math.ceil((part * count) / MARK_PARTS) + 1;
      ticks.push({ top, kind, line });
    }
    return ticks;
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
    col = 0;
    if (toSpan && toSpan.line === toLine) col = toSpan.column;
    placed = toLine != null;
    if (toTop != null) scrollTo((toTop - 1) * lineHeight);
    else if (toLine == null) scrollTo(0);
    else untrack(() => scrollLineToThird(toLine));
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
    const word = wordAt(
      reader?.textOf(lineNumber) ?? '',
      before.toString().length,
    );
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
        (reader?.textOf(start) ?? '').trim().length / 2
    )
      return discuss.clearSelection();
    discuss.select(relPath, start, end, barPlaceFor(start));
  }

  // Where the bar belongs for a selection whose first line is line `first`:
  // at the right edge of the code and level with that line (see
  // $lib/select-bar). The scroll bar of the view is at that edge, and the
  // bar is put to the left of it.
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
    const code = reader?.textOf(number) ?? '';
    if (event.altKey) app.togglePin(relPath, number, code);
    else app.toggleBookmark(relPath, number, code);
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
    const [firstInView, lastInView] = wrap
      ? wrapWhole
      : [
          Math.floor(scrollTop / lineHeight) + 1,
          Math.ceil((scrollTop + height) / lineHeight),
        ];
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
    Math.round(((number - 0.5) / Math.max(1, count)) * height) - 1;

  // The ticks for the places the search found, at the right edge of the
  // view, so that the user sees where in the file they are. Each has the
  // index of the place it goes to, the line of that place, and how far
  // down the view it is. The core gives at most 2000 of them, one for each
  // part of the file that holds a place (`FindSummary.ticks`). Places whose
  // ticks would be at the same height share one tick, which goes to the
  // first of them.
  const findTicks = $derived.by(() => {
    const ticks: { index: number; line: number; top: number }[] = [];
    let lastTop: number | null = null;
    for (const { line, index } of found?.ticks ?? []) {
      const top = tickTop(line);
      if (top === lastTop) continue;
      lastTop = top;
      ticks.push({ index, line, top });
    }
    return ticks;
  });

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

  // How wide the strip the ticks are drawn on is, in pixels, or 0 for a
  // file without a tick. The ticks are in three lanes, whose places are
  // set in app-extra.css
  // (`.source-ticks[data-reader='chunks'] .source-tick`). Counted from the
  // right edge of `frame`, the lane of the errors and
  // warnings ends after 16 pixels, the lane of the bookmarks, the pinned
  // lines and the search after 24, and the lane of the uses of the
  // selected name after 30. The strip reaches 3 pixels past the lane
  // furthest from the edge that has a tick, so a file with ticks for
  // errors and warnings only has a strip of 19 pixels.
  const tickStrip = $derived.by(() => {
    if (useTicks.length) return 33;
    if (bookmarks.length || pins.length || findTicks.length) return 27;
    return levelTicks.length ? 19 : 0;
  });

  // How much room the strip of the ticks takes at the right edge of
  // `frame`, in pixels. `viewport` ends that far from the edge. It is 0
  // while the strip is not drawn: while the file is read, and when it
  // could not be read.
  const stripRoom = $derived(problem || loading ? 0 : tickStrip);

  // Scrolls so that line `number` is in view. A line outside the view is put
  // a third of the way down it. The selected name stays selected.
  function showLine(number: number) {
    if (!viewport) return;
    if (!lineInView(number)) scrollLineToThird(number);
  }

  // Goes to the place with the index `index`.
  function goToMatch(index: number) {
    if (index < 0 || index >= findTotal) return;
    findIndex = index;
    void showMatch(true);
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
      placed = true;
      if (canChange()) {
        col = columnAt(clicked, event);
        // Without the Vim keys, a click in a file that can be changed is
        // where the user types from then on. With them, a click moves the
        // caret and leaves the mode as it is.
        if (!vim) typing = true;
        // What was typed before the click is one step of undo.
        edit?.buffer.finish(edit.editor.pos);
        edit?.sync();
        // The press of the pointer took the keyboard focus from the text
        // field (see `onmousedown` of the view).
        void tick().then(focusField);
      }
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
    // A text selected inside one line of a log can be made a watch.
    const watchable =
      log && !!selected && selected.trim() !== '' && !selected.includes('\n');
    if (!name && !scope && !readable && !watchable && !editable) return;
    hover = null;
    const items: MenuItem[] = [];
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
        action: () => app.togglePin(relPath, line, reader?.textOf(line) ?? ''),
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
      if (watchable)
        items.push({
          label: 'Watch for this text',
          action: () =>
            void watches
              .add(relPath, {
                name: '',
                query: selected,
                regex: false,
                matchCase: true,
              })
              .catch((error) => app.fail(error)),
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
      const last = Math.max(1, count);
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
  // What the search found in the text on screen, or null while the bar is
  // closed and until the first answer is there.
  //   - For a file without changes it is `coreFound`, the answer of the
  //     core.
  //   - For a file with changes that are not saved it is a `ChangedFind`
  //     (lib/changed-find.ts), which is made from `coreFound` and from the
  //     changed lines in memory.
  let found = $state.raw<FileFind | ChangedFind | null>(null);
  // What the core found in the saved file, as it answered last.
  let coreFound = $state.raw<FileFind | null>(null);
  // What the search knows of the pieces of the changed text, kept for one
  // answer of the core (`base`), so that a change of the text counts only
  // the pieces that are new (see `PieceCounts`).
  let pieceCounts: { base: FileFind; counts: PieceCounts } | null = null;
  // True while the file on screen has changes that are not saved and has
  // changed on disk. The core cannot search the file those changes started
  // from, so nothing is searched then.
  const searchLost = $derived(!!edit?.diskChanged);
  // The file `show` put on screen after a save of the changed text wrote
  // it, until the core has answered a search of it. Null otherwise. That
  // file has the text the search showed before the save, so the search
  // stays at the place it is at when the answer arrives.
  let savedAs: SourceFile | null = null;
  // The direction of the Vim key `n` or `N` that opened the bar of the
  // search for a file with changes that are not saved: true for `n`. The
  // first answer for the changed text then shows the place beside the
  // line cursor in that direction. Null otherwise.
  let pendingForward: boolean | null = null;
  const findTotal = $derived(found?.total ?? 0);
  // The index of the place the view shows, or -1 when there is none.
  let findIndex = $state(-1);
  // The place the view shows, once the places of its chunk were read.
  let currentMatch = $state.raw<NavSpan | null>(null);
  // The places on the lines that are in the page, which are marked.
  let pageMatches = $state.raw<NavSpan[]>([]);
  // The line the search counts from when the text in the box changes: the
  // first line in view when the bar was opened, and after that the line of
  // the place the user last went to.
  let findFrom = 1;
  // The index of the place the next answer of the core is shown at, in
  // place of the first place on or below `findFrom`. `findFromCursor` sets
  // it. Null otherwise.
  let pendingIndex: number | null = null;
  // A search starts when the user has typed nothing for this many
  // milliseconds, because the core reads the whole file for a new search.
  const FIND_PAUSE = 150;

  // Asks the core to search `from` for `query`. Null when a later search
  // was started before this one was done, and when the file changed on
  // disk since `from` was made. The view then opens the file again, and
  // the search runs again for it.
  async function searchFile(
    from: SourceFile,
    query: string,
    matchCase: boolean,
  ): Promise<FileFind | null> {
    const { relPath: path, stamp } = from.info;
    const ticket = nextSearchTicket();
    const summary = await api.fileFind(path, query, matchCase, ticket, stamp);
    if (summary.superseded) return null;
    if (summary.stamp !== stamp) {
      reread++;
      return null;
    }
    return new FileFind(
      summary,
      (index) => from.chunkOf(index),
      (chunk) =>
        api
          .fileFindChunk(path, query, matchCase, chunk, stamp)
          .then((answer) => answer.matches),
    );
  }

  // What `found` is the answer for: the file, the text and the "Aa"
  // button. Null while `found` is null.
  let searched: {
    from: SourceFile;
    query: string;
    matchCase: boolean;
  } | null = null;
  // True when `found` was replaced by the answer of the same search of
  // the same file, because the file has grown. The search then stays at
  // the place it is at, and the view is not scrolled.
  let keepPlace = false;

  // Searches the file whenever the text in the box, the "Aa" button or the
  // file changes, and when the file has grown (`size`). What was found
  // before stays on screen until the new answer arrives.
  //
  // For a file that has grown, the core reads only what was added to it
  // and adds the places it finds there to the answer it kept.
  //
  // While the file has changes that are not saved, the answer of the core
  // is kept in `coreFound` only, and the effect below makes `found` from
  // it.
  $effect(() => {
    const from = file;
    void size;
    const [query, matchCase] = [findQuery, findCase];
    if (!finding || !query || !from || searchLost) {
      found = null;
      coreFound = null;
      searched = null;
      return;
    }
    let dropped = false;
    const timer = setTimeout(
      () =>
        searchFile(from, query, matchCase)
          .then((next) => {
            if (dropped || !next) return;
            const sameFile = searched?.from === from || savedAs === from;
            const sameSearch =
              sameFile &&
              searched?.query === query &&
              searched.matchCase === matchCase;
            savedAs = null;
            searched = { from, query, matchCase };
            coreFound = next;
            if (edit?.changed) return;
            keepPlace = sameSearch;
            found = next;
          })
          .catch(() => {
            if (dropped) return;
            found = null;
            coreFound = null;
          }),
      FIND_PAUSE,
    );
    return () => {
      dropped = true;
      clearTimeout(timer);
    };
  });

  // Makes `found` for a file with changes that are not saved, whenever the
  // answer of the core or the text changes (`edit.rev`). It waits until
  // the user has typed nothing for FIND_PAUSE milliseconds, as a search of
  // the file does, because it looks at every piece of the changed text.
  //
  // When only the text changed, the search stays at the place it is at
  // and the view is not scrolled (`keepPlace`), so that typing in the code
  // does not move the view. When the text has fewer places than before,
  // the search is at most at the last of them.
  //
  // When the last change was taken back, the text has no changes, and
  // `found` is the answer of the core again.
  $effect(() => {
    const base = coreFound;
    const made = edit;
    void made?.rev;
    if (!base || !made?.changed) {
      untrack(() => {
        if (!(found instanceof ChangedFind)) return;
        // After a save, what was found stays on screen until the core
        // has answered for the saved file.
        if (savedAs && savedAs === file) return;
        keepPlace = found.base === base;
        found = base;
      });
      return;
    }
    let dropped = false;
    const timer = setTimeout(() => {
      const search = searched;
      if (!search) return;
      if (pieceCounts?.base !== base)
        pieceCounts = { base, counts: new WeakMap() };
      void ChangedFind.make(
        base,
        made.pieces.over(0, made.pieces.count),
        search.query,
        search.matchCase,
        pieceCounts.counts,
        () => dropped,
      ).then(async (next) => {
        if (dropped || !next) return;
        const forward = pendingForward;
        pendingForward = null;
        if (forward != null) {
          const index = await next.indexBeside(cursor, -1, forward);
          if (dropped) return;
          if (index >= 0) pendingIndex = index;
        }
        const before = found;
        const sameBase =
          before === base ||
          (before instanceof ChangedFind && before.base === base);
        keepPlace = sameBase;
        if (sameBase) findIndex = Math.min(findIndex, next.total - 1);
        found = next;
      });
    }, FIND_PAUSE);
    return () => {
      dropped = true;
      clearTimeout(timer);
    };
  });

  // Reads the places on the lines in the page whenever those lines or the
  // answer of the core change.
  $effect(() => {
    const now = found;
    const [start, end] = [first, last];
    if (!now?.total) {
      pageMatches = [];
      return;
    }
    let dropped = false;
    void now.inLines(start + 1, end).then((places) => {
      if (!dropped) pageMatches = places;
    });
    return () => {
      dropped = true;
    };
  });

  // The words beside the box of the search: which place is shown and how
  // many there are, such as "2 of 14". The number ends with a plus sign
  // when the file holds more places than were counted.
  // While the file has changes that are not saved and has changed on disk,
  // the words say that it is not searched (`searchLost`).
  const findCountText = $derived.by(() => {
    if (searchLost && findQuery) return 'Not searched: changed on disk';
    if (!found) return '';
    if (!found.total) return 'No results';
    const more = found.capped ? '+' : '';
    return `${findIndex + 1} of ${found.total}${more}`;
  });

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
  // line of the place. With `from` true, a later change of the text in the
  // box searches from the line of the place (`findFrom`).
  //
  // The places of the chunk that holds the place may have to be read from
  // the core first. Nothing happens when the search or the place it is at
  // has changed by the time they are there.
  async function showMatch(from = false) {
    const [now, index] = [found, findIndex];
    const match = now ? await now.at(index) : null;
    if (found !== now || findIndex !== index) return;
    currentMatch = match;
    if (!match || !viewport) return;
    if (from) findFrom = match.line;
    cursor = match.line;
    placed = true;
    const view = viewport;
    if (!lineInView(match.line)) scrollLineToThird(match.line);
    // The line may be in a chunk that is still being read.
    const shown = reader;
    (shown ? shown.want(match.line - 1, match.line) : Promise.resolve())
      .then(tick)
      .then(() => {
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
    if (!findTotal) return;
    findIndex = (findIndex + (forward ? 1 : -1) + findTotal) % findTotal;
    void showMatch(true);
  }

  // When the answer of the core changes, because the text in the box, the
  // "Aa" button or the file changed, the search shows the first place on
  // or below `findFrom`, or the place `pendingIndex` names.
  //
  // When the answer changed only because the file has grown (`keepPlace`),
  // the search stays at the place it is at and the view is not scrolled.
  // The places of a file that is added to keep their positions, and the
  // new places come after them.
  $effect(() => {
    const now = found;
    untrack(() => {
      const wanted = pendingIndex;
      pendingIndex = null;
      const keep = keepPlace;
      keepPlace = false;
      if (!now) {
        findIndex = -1;
        currentMatch = null;
        return;
      }
      if (keep && wanted == null) {
        const index = findIndex;
        if (index >= 0)
          void now.at(index).then((match) => {
            if (found === now && findIndex === index) currentMatch = match;
          });
        return;
      }
      void (
        wanted != null ? Promise.resolve(wanted) : now.indexFrom(findFrom)
      ).then((index) => {
        if (found !== now) return;
        findIndex = index;
        void showMatch(wanted != null);
      });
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
  // True when the line of `cursor` is one the user chose: a click on a
  // line, a jump to a line, or a place the search went to put `cursor`
  // there. False when `cursor` was put on the first line in view because a
  // file was put on screen without a line to go to.
  let placed = $state(false);
  // ---- Changing the file (see "Changing the file" at the top)

  // The column of the caret in the line of the line cursor, counted from 0
  // in the units of a JavaScript string. It can be greater than the length
  // of that line: the Vim keys `j` and `k` keep the column while they pass
  // shorter lines.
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

  // True when the text of the file on screen can be changed: a file is on
  // screen, and the user does not treat it as a log.
  const canChange = () => !log && !!file && !loading && !problem;

  // The text of line `number`, counted from 1, as the user changes it:
  // without the carriage return of its line break. The caret and the text
  // field count their columns in it. An empty text while the line is not
  // in memory.
  function lineText(number: number): string {
    void drawn;
    const made = edit;
    if (made?.changed) return made.lineText(number);
    const text = file?.textOf(number) ?? '';
    if (file?.endingOf(number - 1) === 'crlf') return text.slice(0, -1);
    return text;
  }

  // Where the caret is in the file, or null while there is nothing to say.
  // CaretPlace.svelte shows it in the bottom right corner of the view.
  //   - A file that can be changed has a caret while the Vim keys are on
  //     and while the user types. Its line and its column are given.
  //   - Otherwise only a line is given: the line of the line cursor while
  //     the Vim keys are on, and without them the line the user chose
  //     (`placed`). Nothing is given before the user chose one.
  //
  // The byte is the byte of the file at which the line starts
  // (`SourceFile.startOf`), and for a caret the bytes of the line in front
  // of it as well. It is null while it is not known, and once the user has
  // changed the text, because the bytes of the changed text are not
  // counted.
  const place = $derived.by(() => {
    void drawn;
    if (!file || loading || problem || !count) return null;
    const caret = canChange() && (vim || typing);
    if (!caret && !vim && !placed) return null;
    const line = Math.min(Math.max(1, cursor), count);
    const start = edit?.changed ? null : file.startOf(line);
    if (!caret) return { line, column: null, byte: start };
    const text = lineText(line);
    const at = Math.min(col, text.length);
    let byte: number | null = null;
    if (start != null) byte = start + utf8Bytes(text, 0, at);
    return {
      line,
      column: columnOf(text, at, tabSizeOf(app.settings?.tabSize)),
      byte,
    };
  });

  // Tells the user why a key that changes the text did nothing.
  function sayLocked() {
    app.notify(
      'This line is longer than 2 MB or holds bytes that are not UTF-8 ' +
        'text, so it cannot be changed here.',
    );
  }

  // What the Tab key puts in: what the settings `indentWith` and `tabSize`
  // say. The indentation the file itself uses is not looked for, because
  // that would read every line of the file.
  function tabStep(): string {
    const settings = app.settings;
    return indentBySetting(
      settings?.indentWith ?? 'spaces',
      tabSizeOf(settings?.tabSize),
    );
  }

  // The file as it is being changed. It is made here when a key first
  // needs it, from the file that is on screen. Null while no file that can
  // be changed is on screen.
  function startEdit(): LargeEdit | null {
    if (edit) return edit;
    const from = file;
    if (!canChange() || !from || from.stale || shownPath !== relPath)
      return null;
    const made = edits.openLarge(relPath, from, vim);
    made.onChange = onEdited;
    return made;
  }

  // A view that comes to a file which is being changed takes its changes
  // from then on.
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

  // Called after the editor of `made` handled a key or a change: the line
  // cursor and `col` go where its caret is, and the view scrolls so that
  // the caret is in view.
  //
  // The line cursor is set at once, so that the next key is handled on
  // that line. The view is scrolled once the page has been drawn again. A
  // change can add a line at the end of the file, and the browser does
  // not scroll further down than the page is tall at that moment. Scrolling
  // too early would stop one line short, and with the Vim keys on,
  // `keepCursorInView` would then put the line cursor back on a line in
  // view.
  function followEditor(made: LargeEdit) {
    const at = made.caret();
    col = at.col;
    if (vim) typing = made.editor.mode === 'insert';
    made.sync();
    if (made.buffer.refused) {
      made.buffer.refused = false;
      sayLocked();
    }
    const line = Math.min(Math.max(1, at.line + 1), Math.max(1, made.count));
    cursor = line;
    void tick().then(() => {
      if (cursor === line) moveCursor(line);
      void showCaret();
    });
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
    // The caret is in front of the character at `at`. At the end of the
    // line it is after the last character.
    const atEnd = at === text.length;
    const character = atEnd ? at - 1 : at;
    const box = rangeOf({
      line: cursor,
      column: character,
      endColumn: character + 1,
    });
    const rect = box?.getBoundingClientRect();
    if (!rect) return;
    const x = atEnd ? rect.right : rect.left;
    const frame = view.getBoundingClientRect();
    if (x < frame.left + 20) view.scrollLeft -= frame.left + 80 - x;
    else if (x > frame.right - barWidth - 40)
      view.scrollLeft += x - (frame.right - barWidth - 100);
  }

  // Called after every change of the lines of `edit`: at the index `at` of
  // the lines, counted from 0, `removed` lines were replaced with `added`
  // lines. The lines are drawn again, and what this component keeps by
  // line number moves with the lines.
  //   - The text about the last change of a line is removed when its line
  //     changed.
  //   - A bookmark and a pin move with their line. The ones on a removed
  //     line are removed.
  //   - The highlighted line of the last jump moves with its line.
  //   - The bar for selected lines and the underline of a name are
  //     removed, because the code they belong to may have changed.
  function onEdited(at: number, removed: number, added: number) {
    const path = relPath;
    const moved = (line: number) => shiftedLine(line, at, removed, added);
    drawn++;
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
  }

  // Runs `work` once Svelte has made every pending change to the page.
  // The effects below use it for work that makes the browser lay the page
  // out: reading where an element is, giving an element the keyboard
  // focus, and setting the selection of a text field. Such work must not
  // run in the middle of an update, in which the lines of the page are
  // replaced first and moved to their place afterwards.
  function afterUpdate(work: () => void) {
    void tick().then(work);
  }

  // True while at least one line is in the page.
  const hasRows = $derived(shownLines.length > 0);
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

  // How far the line of the line cursor is from the top edge of
  // `.source-sizer`, in pixels. The block of the caret and the text field
  // are placed there. `fieldTop` is the same, kept inside `.source-sizer`
  // for a line that is far out of view, so that the text field does not
  // make the view scroll further than its lines reach.
  const caretTop = $derived(rowsTop + (cursor - 1 - first) * lineHeight);
  const fieldTop = $derived(
    Math.min(Math.max(0, caretTop), Math.max(0, sizerHeight - lineHeight)),
  );

  // Works out `block`, the place of the caret in the normal mode of the
  // Vim keys: the character at `col` of the line of the line cursor, or
  // the last character of a shorter line. An empty line has the block at
  // the start of the line. On a tab, the block is at the start of the tab and
  // one character wide. A block as wide as the tab would look like selected
  // text. The block is drawn only while its line is in the page.
  $effect(() => {
    void [shownLines, fontSize, app.showWhitespace, app.showLineEndings];
    void [cursor, col];
    if (!vim || typing || !canChange()) return void (block = null);
    afterUpdate(placeBlock);
  });
  function placeBlock() {
    if (!vim || typing || !canChange()) return;
    const holder = textOf(cursor);
    const sizer = rows?.parentElement;
    if (!holder || !sizer) return void (block = null);
    const text = lineText(cursor);
    const at = Math.min(col, Math.max(0, text.length - 1));
    const origin = sizer.getBoundingClientRect().left;
    // An empty line has no character to measure.
    let box: DOMRect | undefined;
    if (text.length)
      box = rangeOf({
        line: cursor,
        column: at,
        endColumn: at + widthAt(text, at),
      })?.getBoundingClientRect();
    if (box?.width) {
      const onTab = text[at] === '\t';
      block = { left: box.left - origin, width: onTab ? 0 : box.width };
      return;
    }
    block = { left: holder.getBoundingClientRect().left - origin, width: 0 };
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
    void [drawn, app.dialog, app.menu, finding, cursor, col];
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

  // The column of the code at the point of the click `event` on the line
  // `row`. A click in front of the code is column 0, and a click after it
  // is the end of the line.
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
    const length = lineText(Number(row.dataset.line)).length;
    if (!node || !holder.contains(node))
      return x < holder.getBoundingClientRect().left ? 0 : length;
    const before = new Range();
    before.setStart(holder, 0);
    before.setEnd(node, offset);
    return Math.min(Math.max(0, before.toString().length), length);
  }

  // The code the user has selected, as places of the text. It stays selected
  // when its lines leave the page or are drawn again.
  const lengthOf = (line: number) => lineText(line).length;
  const codeLines: CodeLines = { lengthOf };
  const held = new HeldSelection(() => rows, codeLines);
  $effect(() => {
    void shownLines;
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
      // The end of the last line, which may not be in memory.
      to: { line: count, col: Infinity },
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
    // A file in the log view cannot be changed.
    if (!canChange()) return false;
    event.preventDefault();
    event.stopPropagation();
    if (cuts) void cutCode(range);
    else if (pastes) void pasteOver(range);
    else if (removes) replaceCode(range, '');
    else replaceCode(range, key === 'Enter' ? '\n' : key, true);
    return true;
  }

  // Puts `text` in the place of the selected code `range`. With `typed` true
  // it is a character the user typed (see `WindowBuffer.replaceText`). The
  // selection can reach over lines that are not in memory. Nothing happens
  // while the file is being saved.
  function replaceCode({ from, to }: CodeRange, text: string, typed = false) {
    const made = startEdit();
    if (!made) return;
    const done = made.replaceText(
      { line: from.line - 1, col: from.col },
      { line: to.line - 1, col: to.col },
      text,
      typed,
    );
    if (done) {
      allSelected = false;
      window.getSelection()?.removeAllRanges();
      // Without the Vim keys, the user types from here on, as after a click.
      if (!vim) typing = true;
      followEditor(made);
    } else if (made.buffer.refused) {
      made.buffer.refused = false;
      sayLocked();
    }
  }

  // How many lines `readText` reads at a time. Only a few chunks of the file
  // are in memory together, so a long stretch is read in parts.
  const READ_LINES = 2000;

  // The code from one place of the text to another, put together from the text
  // `picked` of its lines.
  function joined(picked: string[], { from, to }: CodeRange): string {
    picked[picked.length - 1] = picked[picked.length - 1].slice(0, to.col);
    picked[0] = picked[0].slice(from.col);
    return picked.join('\n');
  }

  // The code of `range` when all its lines are in memory, and null otherwise.
  function textInMemory(range: CodeRange): string | null {
    const source = edit?.changed ? edit : file;
    if (!source?.has(range.from.line - 1, range.to.line)) return null;
    const picked: string[] = [];
    for (let line = range.from.line; line <= range.to.line; line++)
      picked.push(lineText(line));
    return joined(picked, range);
  }

  // The code of `range`, after its lines were read from the file. Null when
  // they cannot be read because the file changed meanwhile.
  async function readText(range: CodeRange): Promise<string | null> {
    const source = edit?.changed ? edit : file;
    if (!source) return null;
    const picked: string[] = [];
    const last = range.to.line;
    for (let first = range.from.line - 1; first < last; first += READ_LINES) {
      const end = Math.min(last, first + READ_LINES);
      await source.want(first, end);
      if (!source.has(first, end)) return null;
      for (let line = first + 1; line <= end; line++)
        picked.push(lineText(line));
    }
    return joined(picked, range);
  }

  // The text `copyRange` is putting on the clipboard, or null. `onCopy` gives
  // it to the browser.
  let copyText: string | null = null;

  // Puts the selected code `range` on the clipboard. Returns true when it was
  // copied, and otherwise tells the user why it was not.
  //   - The core copies the whole file (`copyFile`).
  //   - Code whose lines are in memory is copied by the browser at once.
  //   - Any other code is read first. The browser copies by itself only while
  //     it handles a key or a click, so the text is then written to the
  //     clipboard in another way.
  async function copyRange(range: CodeRange): Promise<boolean> {
    if (allSelected) return copyFile();
    copyText = textInMemory(range);
    if (copyText != null) {
      const isCopied = document.execCommand('copy');
      copyText = null;
      if (!isCopied) app.notify('The code could not be copied.');
      return isCopied;
    }
    const text = await readText(range);
    if (text == null) {
      app.notify('The file changed while its code was read. Copy it again.');
      return false;
    }
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch (error) {
      app.fail(error);
      return false;
    }
  }

  // Copies the selected code, for the command "Copy" of the context menu.
  // `inPage` is the text the browser has selected. It is only a part of the
  // selected code when that reaches out of the page. `range` is then the
  // whole selected code. The menu passes the range it kept when it opened.
  async function copySelected(
    inPage: string,
    range = held.reachesOut ? selectedRange() : null,
  ) {
    if (!range) {
      await navigator.clipboard
        .writeText(inPage)
        .catch((error) => app.fail(error));
      return;
    }
    await copyFromMenu(range);
  }

  // Puts the code `range` on the clipboard for a command of the context
  // menu, and returns true when it was copied. The menu has the keyboard
  // focus and WebKit has removed the selection of the page by then, so the
  // browser's own copy (`copyRange`) would copy nothing. The text is written
  // to the clipboard instead. The whole file is copied by the core
  // (`copyFile`).
  async function copyFromMenu(range: CodeRange): Promise<boolean> {
    if (allSelected) return copyFile();
    const text = textInMemory(range) ?? (await readText(range));
    if (text == null) {
      app.notify('The file changed while its code was read. Copy it again.');
      return false;
    }
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch (error) {
      app.fail(error);
      return false;
    }
  }

  // Puts the selected code `range` on the clipboard and removes it from the
  // file, for the command Cut of the context menu. The code stays when it
  // could not be copied, and when the file changed meanwhile.
  async function cutPicked(range: CodeRange) {
    const [path, rev] = [relPath, edit?.rev];
    const isCopied = await copyFromMenu(range);
    if (isCopied && relPath === path && edit?.rev === rev)
      replaceCode(range, '');
  }

  // Puts the selected code `range` on the clipboard and removes it from the
  // file. The code stays when it could not be copied.
  async function cutCode(range: CodeRange) {
    const [path, rev] = [relPath, edit?.rev];
    const isCopied = await copyRange(range);
    if (isCopied && relPath === path && edit?.rev === rev)
      replaceCode(range, '');
  }

  // Puts the text of the clipboard in the place of the selected code `range`.
  // Nothing happens when the clipboard holds no text, and when the file was
  // changed or left while the clipboard was read.
  async function pasteOver(range: CodeRange) {
    const [path, rev] = [relPath, edit?.rev];
    let pasted: string;
    try {
      pasted = await api.clipboardText();
    } catch (error) {
      return app.fail(error);
    }
    if (!pasted || relPath !== path || edit?.rev !== rev) return;
    replaceCode(range, pasted.replace(/\r\n?/g, '\n'));
  }

  // Ends typing: with the Vim keys the editor goes back to the normal
  // mode, and without them the text field is removed.
  function stopTyping() {
    const made = edit;
    if (vim && made?.editor.mode === 'insert') {
      const editor = made.editorAt(cursor - 1, col);
      if (editor) {
        editor.escape();
        followEditor(made);
      } else made.endTyping();
    }
    typing = false;
  }

  // Runs `run` on the editor of the file, for a key or an event that
  // changes the text, and then follows the caret. Returns false when
  // nothing was run: no file that can be changed is on screen, the file is
  // being saved, or the lines around the caret are not in memory yet (see
  // `LargeEdit.editorAt`).
  function change(run: (editor: Editor<WindowBuffer>) => void): boolean {
    const made = startEdit();
    const editor = made?.editorAt(cursor - 1, col);
    if (!made || !editor) return false;
    tellIndent(editor);
    run(editor);
    followEditor(made);
    return true;
  }

  // Tells `editor` how the file is indented: one level of indentation, and
  // whether a line that ends with a colon opens a block, as in Python.
  function tellIndent(editor: Editor<WindowBuffer>) {
    const width = tabSizeOf(app.settings?.tabSize);
    editor.indent = { text: tabStep(), width };
    editor.colonOpensBlock = file?.info.highlighter === 'python';
  }

  // Puts the caret on line `number` at column `column`, for a key that
  // moves the caret while the user types. The line can be any line of the
  // file, also one that is not in memory. What was typed before is one
  // step of undo.
  function moveTyping(number: number, column: number) {
    edit?.buffer.finish(edit.editor.pos);
    edit?.sync();
    col = column;
    moveCursor(number);
    void showCaret();
  }

  // Takes the last change back, or with `redo` true makes the change again
  // that was taken back last. The lines of that change need not be in
  // memory: the caret goes to them, and the view reads them.
  function undoOrRedo(redo: boolean) {
    const made = edit;
    if (!made?.open) return;
    if (redo) made.editor.redo();
    else made.editor.undo();
    followEditor(made);
  }

  // A key that changes the text and that the text field does not handle
  // by itself. Returns false for a key it has nothing to do with.
  //   - Enter divides the line, and Tab puts in one level of indentation.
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
    const to = moveTyping;
    if (command && key.toLowerCase() === 'z') undoOrRedo(event.shiftKey);
    else if (command && !onMac && key.toLowerCase() === 'y') undoOrRedo(true);
    else if (onMac && event.metaKey && key === 'ArrowUp') to(1, 0);
    else if (onMac && event.metaKey && key === 'ArrowDown') to(count, Infinity);
    else if (!onMac && event.ctrlKey && key === 'Home') to(1, 0);
    else if (!onMac && event.ctrlKey && key === 'End') to(count, Infinity);
    else if (event.metaKey || event.ctrlKey || event.altKey) return false;
    else if (key === 'Enter') change((editor) => editor.newline());
    else if (key === 'Tab' && !event.shiftKey)
      change((editor) => editor.tab(tabStep()));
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
      if (cursor < count) to(cursor + 1, 0);
    } else return false;
    return true;
  }

  // The keys of the text field. Escape leaves the insert mode of the Vim
  // keys. `editKey` handles the keys that do more than change the text of
  // the line, and every other key is left to the text field.
  function onFieldKey(event: KeyboardEvent) {
    if (event.isComposing || !field) return;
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
  // text that is dropped on it, becomes several lines. When the line
  // cannot be changed now, the field gets the text of the line back.
  function onFieldInput() {
    const input = field;
    if (!input) return;
    const value = input.value;
    const at = input.selectionStart;
    const done = change((editor) => {
      if (!/[\r\n]/.test(value)) return editor.setLine(value, at);
      editor.setLine(value.slice(at).replace(/[\r\n]/g, ''), 0);
      editor.insertText(value.slice(0, at));
    });
    if (!done) syncField();
  }

  // Before the text field changes its text. Undo and redo from the menu of
  // the app take back and make again the changes of the file, and not the
  // ones of the text field.
  function onFieldBefore(event: InputEvent) {
    if (
      event.inputType === 'historyUndo' ||
      event.inputType === 'historyRedo'
    ) {
      event.preventDefault();
      undoOrRedo(event.inputType === 'historyRedo');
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
      else editor.place({ line: editor.pos.line, col: at });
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

  // `savingLong` is true when a save of the file has run for longer than
  // READING_NOTE_DELAY milliseconds, and only then does the view say
  // "Saving…", as it does for the note "Reading…".
  let savingLong = $state(false);
  $effect(() => {
    if (!edit?.saving) return;
    const timer = setTimeout(() => (savingLong = true), READING_NOTE_DELAY);
    return () => {
      clearTimeout(timer);
      savingLong = false;
    };
  });

  // The Vim keys typed so far that are not a whole command yet.
  let vimPending = NO_KEYS;

  // The first and the last line that are in view with their whole height.
  // Both are a line of the file, also when the view is less than one line
  // tall.
  function wholeLinesInView(view: HTMLDivElement): [number, number] {
    if (wrap) return wrapWhole;
    const end = Math.max(1, count);
    const firstWhole = Math.ceil(realTop / lineHeight) + 1;
    const lastWhole = Math.floor((realTop + view.clientHeight) / lineHeight);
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
    // While `ask` is set, the view is on its way to the line the cursor
    // was put on.
    if (!vim || !viewport || ask) return;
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
    const target = Math.min(Math.max(1, to), Math.max(1, count));
    cursor = target;
    if (wrap) return showCursorWrapped(view);
    const top = (target - 1) * lineHeight;
    const above = realTop - top;
    const below = top + lineHeight - (realTop + view.clientHeight);
    if (above > view.clientHeight || below > view.clientHeight)
      scrollTo(top - view.clientHeight / 3);
    else if (above > 0) scrollTo(top);
    else if (below > 0) scrollTo(top + lineHeight - view.clientHeight);
  }

  // Scrolls so that the line of the line cursor is in view, while the lines
  // are wrapped.
  //   - A line that is in view with its whole height is not scrolled to.
  //   - A line further away than the view holds lines of one row is put a
  //     third of the way down the view.
  //   - A nearer line above the view becomes the first line in view.
  //   - A nearer line below the view becomes the last line in view.
  function showCursorWrapped(view: HTMLDivElement) {
    const [firstWhole, lastWhole] = wrapWhole;
    if (cursor >= firstWhole && cursor <= lastWhole) return;
    const far = Math.ceil(view.clientHeight / lineHeight);
    if (cursor < firstWhole - far || cursor > lastWhole + far)
      scrollLineToThird(cursor);
    else if (cursor < firstWhole) scrollTo((cursor - 1) * lineHeight);
    else askFor(cursor, view.clientHeight);
  }

  // Scrolls the view by half its height, down or with `down` false up, and
  // moves the line cursor by as many lines, so that it stays at the same
  // height of the view.
  function moveHalfPage(down: boolean) {
    const view = viewport;
    if (!view) return;
    const half = Math.max(1, Math.floor(view.clientHeight / lineHeight / 2));
    // The line to go to is worked out before the view scrolls, because
    // scrolling moves the line cursor into the view (`keepCursorInView`).
    const to = cursor + (down ? half : -half);
    scrollTo(realTop + (down ? half : -half) * lineHeight);
    // With wrapped lines the cursor is put on the line, and moved into the
    // view once the lines are laid out (`keepCursorInView`).
    if (wrap) cursor = Math.min(Math.max(1, to), Math.max(1, count));
    else moveCursor(to);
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
    if (wrap && place !== 'top')
      return askFor(
        cursor,
        place === 'middle'
          ? (view.clientHeight + lineHeight) / 2
          : view.clientHeight,
      );
    scrollTo(
      place === 'top' ? top : place === 'middle' ? top - room / 2 : top - room,
    );
  }

  // The Vim keys `n` and `N`: goes to the next place the search found, or
  // with `forward` false to the one before, counted from the line of the
  // line cursor (see `FileFind.indexBeside` in lib/file-find.ts). Nothing
  // happens before the first search.
  //
  // When the bar of the search is closed, it is opened again with the text
  // that was searched for last, and the keyboard stays in the code. The
  // core is asked here first which place to go to, because `found` is null
  // while the bar is closed. Opening the bar then runs the same search
  // again, which the core answers from the result it kept, and
  // `pendingIndex` makes the bar show that place.
  async function findFromCursor(forward: boolean) {
    const from = file;
    if (!findQuery || !from) return;
    if (finding) {
      if (found) goToMatch(await found.indexBeside(cursor, findIndex, forward));
      return;
    }
    // With changes that are not saved, the place to go to is not known
    // before the changed text was searched. The bar is opened, and the
    // first answer for the changed text shows the place beside the line
    // cursor (`pendingForward`).
    if (edit?.changed) {
      pendingForward = forward;
      finding = true;
      return;
    }
    const next = await searchFile(from, findQuery, findCase).catch(() => null);
    if (!next || finding) return;
    const index = await next.indexBeside(cursor, -1, forward);
    if (index >= 0) pendingIndex = index;
    finding = true;
  }

  // Runs a command of the Vim keys. Going to a line by its number, and to
  // the first or the last line, is a jump like "Go to line": the line is
  // highlighted, and Back returns to where the view was.
  function runVim(command: VimCommand) {
    const lastLine = Math.max(1, count);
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
        return app.toggleBookmark(
          relPath,
          cursor,
          reader?.textOf(cursor) ?? '',
        );
      case 'bookmark':
        return goToBookmark(command.forward);
      case 'scroll':
        return scrollCursorTo(command.to);
      case 'inView':
        return moveInView(command.at);
    }
  }

  // The most lines above and below the caret that a command of the Vim keys
  // with a count can reach, as `500dd` does. They have to be in memory, and
  // this many lines are in a few chunks of the file.
  const REACH_MOST = 2000;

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
  //     `dw`, goes to the editor at once. A file in the log view has no
  //     keys of the editor.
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
    const reach = Math.min(REACH_MOST, made.editor.reach(typedCount));
    const editor = made.editorAt(cursor - 1, col, reach);
    // The file is being saved, or the lines around the caret are not in
    // memory yet: the key does nothing, and no other handler gets it.
    if (!editor) return use();
    tellIndent(editor);
    const result = editor.key(event.key, event.ctrlKey, typedCount);
    if (!result.used) return;
    use();
    if (result.ask === 'far')
      app.notify(
        'This file is large, and that command needs lines that are too far ' +
          'from the caret.',
      );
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

  // True while the core copies the whole file to the clipboard, once that
  // has taken longer than COPY_NOTE_DELAY milliseconds. The view then says
  // "Copying…". A copy that is done sooner shows no such note.
  let copying = $state(false);
  const COPY_NOTE_DELAY = 300;
  // True from the moment the core was asked to copy the file until it has
  // answered, so that a second copy is not started beside the first.
  let copyRunning = false;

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
    held.holdAll({ line: count, col: Infinity });
  }

  // Puts code on the clipboard that the browser cannot copy by itself, because
  // not all of it is in the page: the text of `copyText`, the whole file, and
  // selected code that reaches out of the page (`copyRange`). Any other copy
  // is left to the browser.
  function onCopy(event: ClipboardEvent) {
    if (copyText != null) {
      event.preventDefault();
      event.clipboardData?.setData('text/plain', copyText);
      return;
    }
    const isPartial = held.reachesOut || allSelected;
    const range = isPartial && focused ? selectedRange() : null;
    if (!range) return;
    event.preventDefault();
    const text = allSelected ? null : textInMemory(range);
    if (text == null) void copyRange(range);
    else event.clipboardData?.setData('text/plain', text);
  }

  // Puts the text of the whole file on the clipboard. Returns true when it was
  // copied.
  //
  // The core does the copying (`api.fileCopy`): it reads the file from disk
  // and gives the text to the system clipboard, so the text does not pass
  // through this window. The app sets no limit on the size of the file.
  //   - When the copy is done, a note says how much was copied.
  //   - When the file cannot be read, or the operating system does not
  //     take the text, a note says what the operating system reported.
  //   - A file with changes that are not saved is not copied, because the
  //     core would copy the file as it is on disk. A note says so.
  //   - While a copy is running, no second one is started beside it.
  async function copyFile(): Promise<boolean> {
    if (edit?.dirty) {
      app.notify(
        'This file has changes that are not saved. Save it to copy the ' +
          'whole file.',
      );
      return false;
    }
    if (copyRunning) return false;
    copyRunning = true;
    const note = setTimeout(() => (copying = true), COPY_NOTE_DELAY);
    try {
      const bytes = await api.fileCopy(relPath);
      app.notify(`Copied the whole file (${formatBytes(bytes)})`);
      return true;
    } catch (error) {
      app.fail(error);
      return false;
    } finally {
      clearTimeout(note);
      copying = false;
      copyRunning = false;
    }
  }

  function onKey(event: KeyboardEvent) {
    underline(event);
    if (!focused || app.dialog || app.menu) return;
    // The keys of the search work wherever the keyboard is, also in the box
    // of the search itself. Command and Control both count, as for the
    // app's other keys in App.svelte.
    const command = event.metaKey || event.ctrlKey;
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
    // Command with S (Control outside macOS) saves the changes.
    if (
      command &&
      !event.altKey &&
      !event.shiftKey &&
      event.key.toLowerCase() === 's'
    ) {
      event.preventDefault();
      void app.saveFile(relPath);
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
    if (onScrollKey(event)) return;
    if (event.key === 'F2') {
      event.preventDefault();
      goToBookmark(!event.shiftKey);
      return;
    }
    const symbol = app.symbol;
    if (!symbol) return;
    if (event.key === 'Escape') {
      app.clearSymbol();
    } else if (event.key === 'F12') {
      event.preventDefault();
      const { line, column } = symbol.lookup;
      if (event.shiftKey) app.findReferences(symbol.path, line, column);
      else app.goToDefinition(symbol.path, line, column);
    }
  }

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
  const MARKS = [
    'nav-use',
    'nav-selected',
    'nav-target',
    'nav-link',
    'find-match',
    'find-current',
  ];
  const MARK_ORDER: Record<string, number> = {
    'find-match': 1,
    'find-current': 2,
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
    void [drawn, first, last];
    mark('nav-use', uses);
    mark('nav-selected', selected ? [selected] : []);
    mark('nav-target', span && span.line === shownLine ? [span] : []);
    mark('nav-link', hover ? [hover] : []);
    mark('find-match', pageMatches);
    mark('find-current', currentMatch ? [currentMatch] : []);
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

{#if log}
  <!-- The bar of the log view. It is above the code and does not scroll. -->
  <div class="log-bar">
    <span class="log-bar-name">Log</span>
    <span class="log-bar-lines"
      >{count.toLocaleString('en-US')} {count === 1 ? 'line' : 'lines'}</span
    >
    <button
      class="log-syntax"
      data-tip="The syntax that colours the lines of this log"
      onclick={openSyntaxMenu}
      ><span class="log-syntax-name">{syntax?.name ?? 'No syntax'}</span><span
        class="caret">▾</span
      ></button
    >
    <button
      class="log-table-toggle"
      class:on={tabling}
      aria-pressed={tabling}
      disabled={!syntax?.hasRecord}
      data-tip={syntax?.hasRecord
        ? 'Show the entries of the log as a table'
        : 'A table needs a syntax that says how a line is divided into fields'}
      onclick={toggleTable}>Table</button
    >
    <div class="log-filter-box" class:bad={!!filterProblem}>
      <input
        class="log-filter-input"
        aria-label="Filter the lines"
        placeholder="Filter lines"
        spellcheck="false"
        autocomplete="off"
        disabled={tabling}
        bind:value={filterQuery}
        oninput={() => (filterPaused = false)}
        onkeydown={(event) => {
          event.stopPropagation();
          if (event.key !== 'Escape') return;
          filterQuery = '';
          filterLevels = [];
        }}
      />
      <button
        class="log-filter-toggle"
        class:on={filterCase}
        aria-pressed={filterCase}
        aria-label="Match capital and small letters"
        data-tip="Match capital and small letters"
        onclick={() => (filterCase = !filterCase)}>Aa</button
      >
      <button
        class="log-filter-toggle"
        class:on={filterRegex}
        aria-pressed={filterRegex}
        aria-label="Read the text as a pattern"
        data-tip="Read the text as a pattern (regular expression)"
        onclick={() => (filterRegex = !filterRegex)}>.*</button
      >
      <button
        class="log-filter-toggle"
        class:on={filterInvert}
        aria-pressed={filterInvert}
        aria-label="Show the lines that do not match"
        data-tip="Show the lines that do not match"
        onclick={() => (filterInvert = !filterInvert)}>!</button
      >
    </div>
    {#if filterProblem}
      <span class="log-filter-problem" role="alert" data-tip={filterProblem}
        >{filterProblem}</span
      >
    {:else if filterSpec && filterInfo}
      <button
        class="log-filter-count"
        class:paused={filterPaused}
        aria-pressed={!filterPaused}
        data-tip={filterPaused
          ? 'Show only the matching lines again'
          : 'Show every line of the file'}
        onclick={() => (filterPaused = !filterPaused)}
        >{filterInfo.total.toLocaleString('en-US')} of {filterInfo.lines.toLocaleString(
          'en-US',
        )} lines</button
      >
    {/if}
    {#if levelMarks && levelMarks.errors + levelMarks.warnings > 0}
      <!-- Each number is a button that shows only the lines of its kind,
           and every line again at the second click. -->
      <span class="log-bar-levels">
        {#each [['error', levelMarks.errors, 'error', 'errors'], ['warn', levelMarks.warnings, 'warning', 'warnings']] as const as [kind, number, one, many] (kind)}
          {@const on = filterLevels.includes(kind)}
          <button
            class="log-level lp lp-{kind}"
            class:on
            aria-pressed={on}
            aria-label="Show only the {many}"
            data-tip={on ? 'Show every line again' : `Show only the ${many}`}
            disabled={number === 0 && !on}
            onclick={() => toggleLevel(kind)}
            >{number.toLocaleString('en-US')}
            {number === 1 ? one : many}</button
          >
        {/each}
      </span>
    {/if}
    {#if command}
      {#if command.running}
        <button
          class="log-command"
          data-tip={`Stop the command: ${command.command}`}
          onclick={() =>
            void api.logCommandStop(relPath).catch((error) => app.fail(error))}
          >Stop</button
        >
      {:else}
        <span class="log-command ended" data-tip={command.command}
          >{command.code == null ? 'Stopped' : `Exit ${command.code}`}</span
        >
      {/if}
    {/if}
    <span class="spacer"></span>
    {#if newLines}
      <button class="log-new" onclick={toggleFollow}
        >{newLines.toLocaleString('en-US')} new {newLines === 1
          ? 'line'
          : 'lines'}</button
      >
    {/if}
    <button
      class="log-wrap tip-end"
      class:on={app.wrapLogLines}
      aria-pressed={app.wrapLogLines}
      disabled={tabling}
      data-tip="Wrap lines that are wider than the view"
      onclick={toggleWrap}>Wrap</button
    >
    <button
      class="log-follow"
      class:on={following}
      aria-pressed={following}
      data-tip="Keep to the end of the file as it grows"
      onclick={toggleFollow}><span class="log-follow-dot"></span>Follow</button
    >
  </div>
  {#if replacing}
    {@const wanted = app.syntaxes.find((one) => one.id === replacing)}
    <div class="log-changed" role="alert">
      <span class="log-changed-text"
        >The app colours this file by its language. With the syntax "{wanted?.name ??
          replacing}", the lines of this file get the colours of that syntax in
        place of the colours of its language.</span
      >
      <button
        class="log-changed-button"
        onclick={() => replacing && void setSyntax(replacing, true)}
        >Use the syntax</button
      >
      <button class="log-changed-button" onclick={() => (replacing = null)}
        >Keep the colours</button
      >
    </div>
  {/if}
  {#if rewritten}
    <div class="log-changed" role="alert">
      <span class="log-changed-text"
        >This file was changed in a way that is not an addition to its end, so
        the log view stopped following it. If it is a ring buffer, read it
        again. If it is not a log, turn the log view off.</span
      >
      <button class="log-changed-button" onclick={readAgain}>Read again</button>
      <button class="log-changed-button" onclick={() => app.toggleLog(relPath)}
        >Turn the log view off</button
      >
    </div>
  {/if}
{/if}
{#if syntaxAgent}
  <LogSyntaxAgent
    {relPath}
    syntaxId={syntaxAgent.syntaxId}
    onclose={() => (syntaxAgent = null)}
    onsaved={(id) => {
      const changed = syntaxAgent?.syntaxId != null;
      syntaxAgent = null;
      if (!changed) chooseSyntax(id);
    }}
  />
{/if}
{#if tableOn && syntax?.hasRecord && file}
  <LogTable
    {relPath}
    stamp={file.info.stamp}
    {syntax}
    lines={count}
    {lineHeight}
    {fontSize}
    paused={tablePaused}
    ask={tableAsk}
    onOpen={showRowInFile}
  />
{/if}
{#if filtering && filterSpec && file}
  <LogFilterView
    {relPath}
    stamp={file.info.stamp}
    bytes={size}
    spec={filterSpec}
    {syntax}
    {lineHeight}
    {fontSize}
    {wrap}
    bind:following
    onOpen={showInFile}
    onSummary={(summary, problem) => {
      filterInfo = summary;
      filterProblem = problem;
    }}
  />
{/if}
<!-- The keyboard has its own way to every command a click gives here: F12,
     Shift with F12 and Escape act on the selected name, see `onKey`. -->
<div
  class="source-frame"
  class:filtered={filtering || tabling}
  bind:this={frame}
>
  <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
  <div
    class="source"
    data-reader="chunks"
    data-caret={log ? null : 'block'}
    class:linking={!!hover}
    style:margin-right="{stripRoom}px"
    style:--source-font-size="{fontSize}px"
    style:--source-line-height="{lineHeight}px"
    bind:this={viewport}
    onscroll={measure}
    onmousedown={(event) => {
      if (!pressOnScrollBar(event)) pane.forgetJump();
      pressedAt = { x: event.clientX, y: event.clientY };
      selecting = event.button === 0;
      // With Shift, the press moves the end of the selection there is.
      if (event.button === 0 && !event.shiftKey) startSelection(event);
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
      if (event.buttons) hover = null;
      else underline(event);
    }}
    onmouseleave={() => {
      pointer = null;
      hover = null;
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
          <!-- The bar is one line, so the second fact is in the tip that
             the pointer shows over the text. -->
          <span
            title="Lines of the old file that were not read before the change cannot be shown."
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
    {#if savingLong}
      <!-- The note stays in the top left corner of the view while the code
         scrolls under it. -->
      <div class="source-find-holder">
        <div class="source-busy" role="status">Saving…</div>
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
          count={findCountText}
          canStep={findTotal > 0}
          onnext={findNext}
          onkey={onFindKey}
          onclose={() => (finding = false)}
        />
      </div>
    {/if}
    {#if copying}
      <!-- The note stays in the top left corner of the view while the code
         scrolls under it. -->
      <div class="source-find-holder">
        <div class="source-busy" role="status">Copying the whole file…</div>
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
        class:wrap
        style:--text-start="calc(16px + {gutter + 2}ch)"
        style:height="{sizerHeight}px"
        style:min-width="{wrap ? 0 : leastWidth}px"
      >
        <div
          class="source-rows"
          class:wrap
          style:top="{rowsTop}px"
          bind:this={rows}
        >
          {#each shownLines as row (row.index)}
            {@const number = row.index + 1}
            {@const found = marks.get(number)}
            <div
              class="source-line {row.look?.classes ?? ''}"
              style={row.look?.style || undefined}
              class:ref={number === shownLine}
              class:came-back={number === returnedLine}
              class:vim-cursor={vim && number === cursor}
              class:bookmarked={bookmarked.has(number)}
              class:pinned={pinned.has(number)}
              class:found={!canMark && currentMatch?.line === number}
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
                  row.html ?? '',
                  app.showWhitespace,
                  app.showLineEndings
                    ? (reader?.endingOf(row.index) ?? null)
                    : null,
                )}</span
              >{#if reader?.isCut(number)}<span class="source-long"
                  >… this line is longer than 2 MB, and the rest of it is not
                  shown</span
                >{/if}{#if blame?.line === number && blame.found}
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
            style:top="{caretTop}px"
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
            style:top="{fieldTop}px"
            style:left="{codeLeft}px"
            onkeydown={onFieldKey}
            oninput={onFieldInput}
            onbeforeinput={onFieldBefore}
            onpaste={onFieldPaste}
            ondrop={(event) => event.preventDefault()}></textarea>
        {/if}
        {#if wrap}
          <!-- The lines WrapProbe.svelte measures (see "Wrapped lines").
               They have the number and the text of a line of the page,
               so they wrap where that line wraps. -->
          {#snippet probeRow(row: ProbeRow)}
            <div class="source-line">
              <span class="source-mark"></span><span
                class="source-num"
                style:width="{gutter + 2}ch">{row.number}</span
              ><span class="source-text">{@html row.html}</span
              >{#if row.cut}<span class="source-long"
                  >… this line is longer than 2 MB, and the rest of it is not
                  shown</span
                >{/if}
            </div>
          {/snippet}
          <WrapProbe
            rows={endRows}
            room={height}
            {lineHeight}
            layout={probeLayout}
            row={probeRow}
            onTop={(top) => (endTop = top)}
          />
          {#if ask}
            <WrapProbe
              rows={askRows}
              room={ask.room}
              {lineHeight}
              layout={probeLayout}
              row={probeRow}
              onTop={onAskTop}
            />
          {/if}
        {/if}
      </div>
    {/if}
  </div>
  {#if place}
    <CaretPlace {place} right={stripRoom + barWidth} bottom={barHeight} />
  {/if}
  {#if !problem && !loading}
    <!-- The ticks are drawn on `.source-tick-margin`, a strip at the
         right edge of `frame` that is as tall as `frame` and `tickStrip`
         pixels wide. The element that scrolls ends where the strip
         starts (`stripRoom`), so no text is under a tick, the scroll bar
         is left of the strip, and nothing in the lines moves the strip.
         A file without a tick has no strip. The wheel over the strip or
         a tick scrolls the lines (`onTickWheel`). The ticks of the search
         are drawn before the ticks of the bookmarks, so that the tick of
         a bookmark at the same height is on top. -->
    <div class="source-ticks" data-reader="chunks" onwheel={onTickWheel}>
      {#if tickStrip}
        <div class="source-tick-margin" style:width="{tickStrip}px"></div>
      {/if}
      {#each levelTicks as tick (tick.top)}
        <button
          class="source-tick level {tick.kind}"
          style:top="{tick.top}px"
          aria-label="Go to the {tick.kind === 'error'
            ? 'error'
            : 'warning'} near line {tick.line}"
          onmousedown={(event) => {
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
      {#each findTicks as tick (tick.index)}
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
