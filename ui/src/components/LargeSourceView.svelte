<script lang="ts">
  import {
    api,
    type Blame,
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
  import { FileFind } from '$lib/file-find';
  import { FILE_KINDS } from '$lib/artifacts';
  import { asMade, sameScope, scopeTitle, type FileScope } from '$lib/discuss';
  import {
    closeColours,
    colourBlocks,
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
  import { markLine } from '$lib/whitespace';
  import {
    escapeHtml,
    LinePaint,
    MARK_PARTS,
    paintLook,
  } from '$lib/line-paint';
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
  import { discuss } from '$lib/state/discuss.svelte';
  import { logView } from '$lib/state/log-view.svelte';
  import { watches } from '$lib/state/watches.svelte';
  import { tick, untrack } from 'svelte';
  import CaretPlace from './CaretPlace.svelte';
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
  // The source viewer is read-only. Lines are `lineHeight` pixels tall and only
  // the lines in view are in the page, so a file of many thousand lines scrolls
  // smoothly. At least OVERSCAN more lines are kept in the page above and
  // below the view, so that a fast scroll does not show an empty area (see
  // `first` and `last`).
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
  // `onVimKey` says when the keys work and which other keys they replace.
  //
  // The props:
  //   - `relPath` is the file to show.
  //   - `line` is the line to scroll to and highlight, or null for none.
  //   - `span` names characters of that line to mark, when what led here
  //     was a name and not only a line.
  //   - `top`, when it is not null, is the first line to have in view. It
  //     is used in place of `line` for scrolling when the user comes back
  //     to a file with Back or Forward.
  //   - `reveal` is a number that changes each time the view is asked to
  //     show `line` again. The view scrolls whenever it changes.
  //   - `refresh` is a number that changes when the file changed on disk.
  //     The file is then read again and the view stays where it is.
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
    log = false,
  }: {
    relPath: string;
    line?: number | null;
    span?: NavSpan | null;
    top?: number | null;
    reveal?: number;
    refresh?: number;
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
    return file?.count ?? 0;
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
    const from = file;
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
  $effect(() => {
    const from = file;
    if (!from || loading) return;
    const [start, end] = [first, last];
    untrack(() => void from.want(start, end));
  });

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
    if (scrolled !== lastScrolled) {
      discuss.clearSelection();
      blameCard = null;
      // In the log view, scrolling to the end of the file starts to
      // follow the file, and scrolling away from the end stops it.
      if (log) following = scrolled >= untrack(mostTop) - 1;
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
    app.sourceTop = Math.floor(scrolled / lineHeight) + 1;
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
  };
  // How many lines above and below the line a file is opened at are read
  // before the file is put on screen.
  const OPEN_AROUND = 200;
  // How long a file that changed on disk waits for the colours of its new
  // lines before they are put on screen without them, in milliseconds.
  const COLOUR_WAIT = 400;

  // Puts `next` on screen as the file at `path`.
  function show(path: string, next: SourceFile) {
    const before = untrack(() => file);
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
    // were made.
    if (next !== before) void anchorMarks(path);
  }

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
        // The file has become small enough for SourceView.svelte, which
        // App.svelte renders in place of this component from now on.
        if (info.bytes <= LARGE_FROM_BYTES && !untrack(() => log)) {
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
    if (!log) return;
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
  // Tells the info panel which file this view shows.
  $effect(() => {
    if (!log || !file) return;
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
  // When this view leaves the screen, the info panel has no file, unless
  // the log view of another file has told the panel of its file since.
  $effect(() => {
    if (!log) return;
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
  // it on the first line in view.
  // `top` and `line` are read without being watched, so that a change to
  // one of them alone, which happens while the app is on its way to another
  // file, does not move the file that is still on screen.
  $effect(() => {
    void reveal;
    if (loading || !viewport) return;
    const [toTop, toLine] = untrack(() => [top, line]);
    cursor = toLine ?? toTop ?? 1;
    placed = toLine != null;
    if (toTop != null) scrollTo((toTop - 1) * lineHeight);
    else if (toLine == null) scrollTo(0);
    else untrack(() => scrollLineToThird(toLine));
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
      file?.textOf(lineNumber) ?? '',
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
    for (const one of fileScopes)
      byLine.set(one.now.startLine, [
        ...(byLine.get(one.now.startLine) ?? []),
        one,
      ]);
    return byLine;
  });
  // Where the part that is open in the panel is in this file now, or null.
  const openNow = $derived(
    app.scope?.path === relPath
      ? (fileScopes.find((one) => sameScope(one.scope, app.scope))?.now ??
          asMade(app.scope))
      : null,
  );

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

  // Called when the pointer is released after a press in the code. If text
  // is selected now, the selected lines become `discuss.selection`, and the
  // bar that offers to discuss or visualise them appears at the pointer.
  //
  // A selection inside one line counts only when it covers at least half of
  // the line's code, so that a word that was selected to copy it does not
  // bring the bar up.
  function onSelected(event: MouseEvent) {
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed || !selection.rangeCount)
      return discuss.clearSelection();
    const found = linesIn(selection.getRangeAt(0));
    if (!found) return discuss.clearSelection();
    const [start, end] = found;
    if (
      start === end &&
      selection.toString().trim().length <
        (file?.textOf(start) ?? '').trim().length / 2
    )
      return discuss.clearSelection();
    // The bar is placed at the pointer, but inside the code, for a drag
    // that ended outside it.
    const box = viewport?.getBoundingClientRect();
    const x = box
      ? Math.min(Math.max(event.clientX, box.left), box.right - 40)
      : event.clientX;
    const y = box
      ? Math.min(Math.max(event.clientY, box.top), box.bottom - 20)
      : event.clientY;
    discuss.select(relPath, start, end, x, y);
  }

  // The selection as the bar shows it: the scope its buttons act on, and
  // where the bar is. The bar is kept inside the window.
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
      left: Math.max(8, Math.min(now.x, window.innerWidth - 380)),
      top: Math.min(now.y + 14, window.innerHeight - 48),
    };
  });

  // Starts a discussion about `scope`: opens it in the panel, with the
  // keyboard focus in the question box.
  function discussScope(scope: Scope) {
    app.openScope(scope, null, true);
    discuss.clearSelection();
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

  // Asks git about `number`, a line of the file on screen. A second click on
  // the same line asks nothing. `event` is the click.
  function askBlame(number: number, event: MouseEvent) {
    if (blame?.line === number) return;
    const mine = ++blameAsks;
    const path = relPath;
    clearTimeout(blameCardTimer);
    blameCard = null;
    blameClick = { x: event.clientX, y: event.clientY };
    blame = { line: number, found: null, asked: Date.now() / 1000 };
    api
      .gitBlame(path, number)
      .catch(() => null)
      .then((found) => {
        if (mine !== blameAsks || path !== relPath) return;
        blame = found
          ? { line: number, found, asked: Date.now() / 1000 }
          : null;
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
    const code = file?.textOf(number) ?? '';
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
      askBlame(cursor, event);
    }
    const name = nameAt(event.clientX, event.clientY);
    if (!name) return app.clearSymbol();
    if (followKey(event))
      app.goToDefinition(relPath, name.line, name.column, event.altKey);
    else app.selectSymbol(relPath, name.line, name.column);
  }

  function onMenu(event: MouseEvent) {
    const name = nameAt(event.clientX, event.clientY);
    const scope = picked?.scope;
    const selected = window.getSelection()?.toString();
    // True when the selected text can be read as something else, such as
    // a Unix time as a date (see lib/inspect.ts).
    const readable = !!selected && inspect(selected).length > 0;
    // A text selected inside one line of a log can be made a watch.
    const watchable =
      log && !!selected && selected.trim() !== '' && !selected.includes('\n');
    // Anywhere but on a name, on selected lines or on such a text, the
    // webview's own menu is left to open.
    if (!name && !scope && !readable && !watchable) return;
    hover = null;
    const items: MenuItem[] = [];
    if (name) {
      const { line, column } = name;
      items.push({
        label: 'Go to definition',
        action: () => app.goToDefinition(relPath, line, column),
      });
      if (hasPrototypes(relPath))
        items.push({
          label: 'Go to declaration',
          action: () => app.goToDefinition(relPath, line, column, true),
        });
      items.push({
        label: 'Find references',
        action: () => app.findReferences(relPath, line, column),
      });
      items.push({
        label: pinned.has(line)
          ? 'Remove the pin from this line'
          : 'Pin this line',
        action: () => app.togglePin(relPath, line, file?.textOf(line) ?? ''),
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
      items.push({
        label: 'Copy',
        action: () => navigator.clipboard.writeText(selected),
      });
    }
    app.openMenu(event, items);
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
  // What the search found in the file, as the core answered last, or null
  // while the bar is closed and until the first answer is there.
  let found = $state.raw<FileFind | null>(null);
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
  $effect(() => {
    const from = file;
    void size;
    const [query, matchCase] = [findQuery, findCase];
    if (!finding || !query || !from) {
      found = null;
      searched = null;
      return;
    }
    let dropped = false;
    const timer = setTimeout(
      () =>
        searchFile(from, query, matchCase)
          .then((next) => {
            if (dropped || !next) return;
            keepPlace =
              searched?.from === from &&
              searched.query === query &&
              searched.matchCase === matchCase;
            searched = { from, query, matchCase };
            found = next;
          })
          .catch(() => {
            if (!dropped) found = null;
          }),
      FIND_PAUSE,
    );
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
  const findCountText = $derived(
    !found
      ? ''
      : !found.total
        ? 'No results'
        : `${findIndex + 1} of ${found.total}${found.capped ? '+' : ''}`,
  );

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
    const shown = file;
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
  // Where the line cursor is in the file: its line, and the byte of the
  // file at which that line starts (`SourceFile.startOf`). The byte is null
  // while it is not known. CaretPlace.svelte shows the place in the bottom
  // right corner of the view.
  //   - With the Vim keys on, the line cursor is drawn, and its place is
  //     always given.
  //   - With the Vim keys off, no line cursor is drawn. The place is given
  //     once the user has chosen a line (`placed`), and is null before.
  const place = $derived.by(() => {
    void drawn;
    if (!file || loading || problem || !count) return null;
    if (!vim && !placed) return null;
    const line = Math.min(Math.max(1, cursor), count);
    return { line, column: null, byte: file.startOf(line) };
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
        return app.toggleBookmark(relPath, cursor, file?.textOf(cursor) ?? '');
      case 'bookmark':
        return goToBookmark(command.forward);
      case 'scroll':
        return scrollCursorTo(command.to);
    }
  }

  // Handles the Vim keys (see lib/vim.ts).
  //
  // When they work. The setting `vimKeys` is on, the text of a file is on
  // screen, no dialog and no menu is open, the keyboard is not in a text
  // field, and neither Alt nor Command is held. So every key of the app
  // that is typed with Command, and Control with a letter other than `d`
  // and `u`, works as it does without the Vim keys.
  //
  // Escape in a text field. Escape takes the keyboard out of a text field
  // that is not in a dialog, so that the next keys are Vim keys. The field
  // still gets the key, so the box of the search closes as it always does.
  //
  // Other handlers. The window calls this function before the element
  // that has the keyboard focus gets the key, and before `onKey` and the
  // key handlers of App.svelte and FilmPlayer.svelte get it (the capture
  // phase). A key that is a Vim key is stopped here, so none of them gets
  // it. That matters for `m`: a film that plays in the panel beside the
  // code turns its sound on and off with `m`, and with the Vim keys on,
  // `m` starts a bookmark command instead.
  //
  // The line cursor is put on a line in view before a command runs. It can
  // be on a line out of view when the user scrolled while the setting was
  // off and has just turned it on.
  function onVimKey(event: KeyboardEvent) {
    if (!vim || app.dialog || app.menu || loading || problem) return;
    if (event.metaKey || event.altKey || event.isComposing) return;
    const target = event.target as HTMLElement;
    if (target.closest('input, textarea, select, [contenteditable]')) {
      if (event.key === 'Escape') target.blur();
      return;
    }
    const step = vimKey(vimPending, event.key, event.ctrlKey);
    vimPending = step.pending;
    if (!step.used) return;
    event.preventDefault();
    event.stopPropagation();
    if (!step.command) return;
    keepCursorInView();
    runVim(step.command);
  }

  // WebKit, the engine of the app's window on macOS and Linux, draws a
  // selection of several lines up to the right edge of each line. The text
  // about the last change of a line (`.source-blame`) cannot be selected,
  // so WebKit leaves it and everything to its right without the colour of
  // the selection, in the middle of lines that have it. While
  // `blameInSelection` is true, the stylesheet gives that text the colour
  // of the selection up to the right edge. Other engines colour only the
  // characters of a selection, so there the text is left as it is.
  const fillsLineEnds = navigator.vendor.startsWith('Apple');
  let blameInSelection = $state(false);
  // Works out `blameInSelection`: true when the selection covers the end of
  // the code of the line that has the text, and goes on below that line.
  function onSelectionChange() {
    const note = fillsLineEnds ? rows?.querySelector('.source-blame') : null;
    const line = note?.parentElement;
    const selection = window.getSelection();
    if (!note || !line || !selection?.rangeCount || selection.isCollapsed)
      return void (blameInSelection = false);
    const range = selection.getRangeAt(0);
    // The place in the line in front of the text, and the place after it.
    const at = Array.prototype.indexOf.call(line.childNodes, note);
    blameInSelection =
      range.comparePoint(line, at) === 0 &&
      range.comparePoint(line, at + 1) === 0;
  }

  // True when the last press of the pointer was inside the code. Command or
  // Control with A then selects the code.
  let codeActive = $state(false);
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
  // page, so the selection does not reach the whole file. `onCopy` makes up
  // for that.
  function selectAllCode() {
    const holders = rows?.querySelectorAll('.source-text');
    const selection = window.getSelection();
    if (!holders?.length || !selection) return;
    const last = holders[holders.length - 1];
    const range = new Range();
    range.setStart(holders[0], 0);
    range.setEnd(last, last.childNodes.length);
    selection.removeAllRanges();
    selection.addRange(range);
    allSelected = true;
  }

  // Copies the text of the whole file when all the code was selected with
  // Command or Control and A. Any other copy is left to the browser.
  //
  // The core does the copying (`api.fileCopy`): it reads the file from disk
  // and gives the text to the system clipboard, so the text does not pass
  // through this window. The app sets no limit on the size of the file.
  //   - When the copy is done, a note says how much was copied.
  //   - When the file cannot be read, or the operating system does not
  //     take the text, a note says what the operating system reported.
  function onCopy(event: ClipboardEvent) {
    if (!allSelected || window.getSelection()?.isCollapsed) return;
    event.preventDefault();
    if (copyRunning) return;
    copyRunning = true;
    const note = setTimeout(() => (copying = true), COPY_NOTE_DELAY);
    api
      .fileCopy(relPath)
      .then((bytes) =>
        app.notify(`Copied the whole file (${formatBytes(bytes)})`),
      )
      .catch((error) => app.fail(error))
      .finally(() => {
        clearTimeout(note);
        copying = false;
        copyRunning = false;
      });
  }

  function onKey(event: KeyboardEvent) {
    underline(event);
    if (app.dialog || app.menu) return;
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
    if ((event.target as HTMLElement).closest('input, textarea, select'))
      return;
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
    const add = (span: NavSpan) =>
      places.set(`${span.line}:${span.column}`, span);
    if (symbol.path === relPath) symbol.lookup.occurrences.forEach(add);
    for (const reference of symbol.references)
      if (reference.path === relPath) add(reference);
    return Array.from(places.values());
  });
  const selected = $derived(
    app.symbol?.path === relPath ? app.symbol.lookup : null,
  );

  function mark(name: string, spans: NavSpan[]) {
    const ranges = spans
      .filter((one) => one.line > first && one.line <= last)
      .map(rangeOf)
      .filter((range) => range !== null);
    if (!ranges.length) return void CSS.highlights.delete(name);
    const highlight = new Highlight(...ranges);
    highlight.priority = MARK_ORDER[name] ?? 0;
    CSS.highlights.set(name, highlight);
  }

  // Draws the marks again whenever the lines in the page change, because a
  // range belongs to the elements of the lines it was made for.
  $effect(() => {
    if (!canMark || !rows || loading) return;
    void [drawn, first, last];
    mark('nav-use', uses);
    mark('nav-selected', selected ? [selected] : []);
    mark('nav-target', span && span.line === line ? [span] : []);
    mark('nav-link', hover ? [hover] : []);
    mark('find-match', pageMatches);
    mark('find-current', currentMatch ? [currentMatch] : []);
  });
  $effect(() => () => {
    if (canMark) for (const name of MARKS) CSS.highlights.delete(name);
  });
</script>

<!-- A drag that selects text can end outside the code, so the release of the
     pointer is listened for on the window. It counts only after a press in
     the code (`selecting`). -->
<svelte:document onselectionchange={onSelectionChange} />
<svelte:window
  onkeydown={onKey}
  onkeydowncapture={onVimKey}
  onkeyup={underline}
  oncopy={onCopy}
  onmousedowncapture={(event) => {
    codeActive = !!frame?.contains(event.target as Node);
    allSelected = false;
  }}
  onmouseup={(event) => {
    if (!selecting) return;
    selecting = false;
    if (event.button === 0) onSelected(event);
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
    class:linking={!!hover}
    style:margin-right="{stripRoom}px"
    style:--source-font-size="{fontSize}px"
    style:--source-line-height="{lineHeight}px"
    bind:this={viewport}
    onscroll={measure}
    onmousedown={(event) => {
      pressedAt = { x: event.clientX, y: event.clientY };
      selecting = event.button === 0;
      // A right-click on the selection keeps it, for the menu.
      if (event.button === 0) discuss.clearSelection();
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
    {#if finding}
      <!-- The bar stays in the top right corner of the view while the code
         scrolls under it. A press in the bar is not a press in the code. -->
      <div class="source-find-holder">
        <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
        <div
          class="source-find"
          role="search"
          onmousedown={(event) => event.stopPropagation()}
          onclick={(event) => event.stopPropagation()}
          ondblclick={(event) => event.stopPropagation()}
          oncontextmenu={(event) => event.stopPropagation()}
        >
          <input
            class="input"
            placeholder="Find in this file"
            aria-label="Find in this file"
            spellcheck="false"
            autocomplete="off"
            bind:this={findInput}
            bind:value={findQuery}
            onkeydown={onFindKey}
          />
          <span class="find-count" aria-live="polite"
            >{findQuery ? findCountText : ''}</span
          >
          <button
            class="tb-btn find-case tip-end"
            class:on={findCase}
            aria-pressed={findCase}
            aria-label="Match case"
            data-tip="Match case"
            onclick={() => (findCase = !findCase)}>Aa</button
          >
          <button
            class="tb-btn tip-end"
            aria-label="Previous match"
            data-tip="Previous (Shift+Enter)"
            disabled={!findTotal}
            onclick={() => findNext(false)}><Icon name="up" /></button
          >
          <button
            class="tb-btn tip-end"
            aria-label="Next match"
            data-tip="Next (Enter)"
            disabled={!findTotal}
            onclick={() => findNext(true)}><Icon name="down" /></button
          >
          <button
            class="tb-btn tip-end"
            aria-label="Close the search"
            data-tip="Close (Esc)"
            onclick={() => (finding = false)}><Icon name="close" /></button
          >
        </div>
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
              class:ref={number === line}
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
                    ? (file?.endingOf(row.index) ?? null)
                    : null,
                )}</span
              >{#if file?.isCut(number)}<span class="source-long"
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
                  class:in-selection={blameInSelection}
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
    style:left="{picked.left}px"
    style:top="{picked.top}px"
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
