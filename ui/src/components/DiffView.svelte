<script lang="ts">
  import { tick, untrack } from 'svelte';
  import { api, type GitFileDiff } from '$lib/ipc';
  import {
    blocksOf,
    changeDetail,
    changeStarts,
    changeTicks,
    changeTitle,
    compareDetail,
    countsOf,
    linesOfRows,
    rowsOf,
    type DiffRow,
  } from '$lib/diff';
  import { changeLinesLabel } from '$lib/discuss';
  import type { ChangeLines } from '$lib/ipc';
  import { discuss } from '$lib/state/discuss.svelte';
  import { agoOf } from '$lib/blame';
  import { changeNote, shortHash, type ChangeTab } from '$lib/changes';
  import { highlightLines, linesOf, plainLines } from '$lib/highlight';
  import { endingsOf, markLine, tabSizeOf } from '$lib/whitespace';
  import { app, CODE_FONT_DEFAULT, codeFontSize } from '$lib/state/app.svelte';
  import { diffs } from '$lib/state/diffs.svelte';
  import Icon from './Icon.svelte';

  // Shows two versions of a file as the lines that were removed and the
  // lines that were added. The editor area shows it in two cases.
  //
  // The changes of a file. While the Changes button of the toolbar is on,
  // this view takes the place of the text of the file at `relPath`, and
  // `entry` is null. `diffs` (lib/state/diffs.svelte.ts) holds the changes
  // of the file, newest first: the changes that are not committed, when
  // there are any, and then the commits that changed the file. One of them
  // is on screen. The toolbar has the list and the buttons that step
  // through it. This component reads the list from git, and reads the two
  // versions that `diffs.sides` gives.
  //   - Usually they are the two versions of the change on screen: the file
  //     before that change and the file after it.
  //   - The user can also compare the change on screen with an older change
  //     of the list, `diffs.baseChange`. The two versions are then the file
  //     after the older change and the file after the change on screen.
  //
  // A change tab. `entry` is what the tab shows (see `ChangeTab` in
  // $lib/changes): one file of a commit, or one file with changes that are
  // not committed. The two versions are `entry.file.old` and
  // `entry.file.new`. One of them is null for a file the change created or
  // deleted. The file need not be in the workspace, so `diffs` and
  // `relPath` are not used.
  //
  // The bar at the top. Its left part says what is compared, in three
  // pieces that are laid out so that a long first piece never hides the
  // second.
  //   - The title: the first line of the commit message, or "Uncommitted
  //     changes". It is cut short with dots when the bar is too narrow.
  //   - The link: the start of the hash of the commit. A click lists every
  //     file of that commit in the sidebar. A comparison of two versions
  //     has no title and two links, one for each version. For changes that
  //     are not committed the link is "all files", which lists every file
  //     that has such changes. The link always has its full width.
  //   - The rest: the author, the age and what else is known, such as an
  //     earlier name of the file. It is cut short after the title is.
  // While the pointer is over a title or a rest that is cut short, a box
  // below the bar shows all of it. For a change tab the box also has the
  // rest of the commit message.
  //
  // On the right the bar has:
  //   - a button that asks the agent to explain the whole change: the
  //     commit, or everything that is not committed. The answer is shown in
  //     the panel on the right (ChangeTalk.svelte). A comparison of two
  //     versions the user chose has no such button;
  //   - how many lines the change added and removed;
  //   - two buttons that scroll to the previous and to the next place where
  //     lines changed. F7 and Shift+F7 do the same;
  //   - a switch between "Changes only", which folds away the lines that
  //     did not change, except `CONTEXT` lines around each change, and
  //     "Whole file", which shows every line. A click on a row of folded
  //     lines shows those lines;
  //   - a switch between one column, with the removed lines above the
  //     added lines, and two columns, with the old version on the left and
  //     the new version on the right;
  //   - a button that turns "Ignore whitespace" on and off. While it is on,
  //     git compares the two versions with `-w`, so a line whose only
  //     changes are in its spaces, tabs or line ending counts as unchanged.
  // The switches and the button are kept in the settings with the layout of
  // the panels.
  //
  // Whitespace marks. While `app.showWhitespace` is on, each space and tab
  // in the code has a mark. While `app.showLineEndings` is on, each line has
  // a mark for its ending. The toolbar's whitespace menu turns them on and
  // off. See $lib/whitespace for how the marks are drawn.
  //
  // In one column, each row has the number of the line in the old version
  // and its number in the new version. A click on a number of the new
  // version shows that line in the text of the file. This works only while
  // the new version is the file on disk, because a line of an earlier
  // version can be at another place in the file now.
  //
  // Selected lines. When the user has selected text in the code, a small
  // bar at the pointer offers to discuss the selected lines. Its button
  // opens the question box of the panel on the right, and the lines are
  // sent with the question.
  //
  // Ticks. A strip at the right edge of the view has a tick for each place
  // where lines changed. The whole list of rows is fitted into the height of
  // the view, so a tick is as far down the strip as its change is down the
  // list. A change that only adds lines has a green tick. A change that only
  // removes lines has a red tick. A change that does both has a tick that is
  // half red and half green. A click on a tick goes to its change, as the
  // buttons for the next and the previous change do. In two columns the
  // strip is at the right edge of the right column.
  //
  // Rows are `lineHeight` pixels tall, and only the rows in view, plus at
  // least `OVERSCAN` above and below, are in the page (see `first` and
  // `last`). In two columns each column
  // scrolls sideways by itself, and the two scroll up and down together.
  // The setting `diffScrollAsOne` chooses how they do that (see `asOne`).
  //
  // `refresh` is a number that changes when the file changed on disk.
  let {
    relPath,
    refresh = 0,
    entry = null,
  }: { relPath: string; refresh?: number; entry?: ChangeTab | null } = $props();

  const OVERSCAN = 60;
  // The rows that are in the page change only when the view has scrolled
  // past a multiple of this many rows (see `first` and `last`). While the
  // rows in the page stay the same, a scroll step changes nothing in the
  // page, and the browser has no row to draw again. When they change, the
  // browser draws every row in the page again, so a smaller number means
  // more of that work. A larger number means more rows are made at once
  // and more rows are kept in the page. Measured on a diff of 1,000 lines
  // with the whitespace marks on, the browser's work for a frame while
  // scrolling was 7.5 ms with 1, 3.2 ms with 10, 2.0 ms with 20 and 2.6 ms
  // with 40.
  const ROW_STEP = 20;

  const fontSize = $derived(codeFontSize(app.settings?.codeFontSize));
  const lineHeight = $derived(Math.round((fontSize * 20) / CODE_FONT_DEFAULT));

  // The list of changes is read again when another file is shown, when the
  // file changes on disk, and when git reports other changed files, because
  // each of these can add or remove the entry for what is not committed.
  $effect(() => {
    if (entry) return;
    void [refresh, app.gitEntries];
    void diffs.load(relPath);
  });

  const change = $derived(
    !entry && diffs.path === relPath ? diffs.change : null,
  );
  // The older change whose version `change` is compared with, or null when
  // `change` is compared with the version before it.
  const base = $derived(change ? diffs.baseChange : null);
  // A text that is the same for as long as the same two versions are on
  // screen. The versions are read again only when it changes.
  const pair = $derived(
    entry
      ? { old: entry.file.old, new: entry.file.new }
      : change
        ? diffs.sides
        : null,
  );
  const sides = $derived(pair ? JSON.stringify([pair.old, pair.new]) : null);
  // The path inside the workspace of the new version, when the new version
  // is the file on disk. Otherwise null.
  const diskPath = $derived(
    pair?.new && pair.new.commit == null ? pair.new.path : null,
  );
  const onDisk = $derived(diskPath != null);

  // The two versions that were read, and the text `sides` had then.
  // `problem` is the reason when reading failed.
  let diff = $state.raw<GitFileDiff | null>(null);
  let diffOf = $state<string | null>(null);
  let problem = $state<string | null>(null);

  $effect(() => {
    const wanted = sides;
    // The file on disk is read again when it changes. A version in a commit
    // never changes.
    if (onDisk) void refresh;
    if (!wanted) {
      diff = null;
      diffOf = null;
      problem = null;
      return;
    }
    const [old, next] = JSON.parse(wanted);
    // Turning "Ignore whitespace" on or off reads the same two versions
    // again, so the view stays where it is.
    const ignore = app.diffIgnoreWhitespace;
    let cancelled = false;
    api
      .gitFileDiff(old, next, ignore)
      .then((found) => {
        if (cancelled) return;
        const other = diffOf !== wanted;
        diff = found;
        diffOf = wanted;
        problem = null;
        if (other) startAtFirstChange();
      })
      .catch((error) => {
        if (cancelled) return;
        diff = null;
        diffOf = wanted;
        problem = error?.message ?? String(error);
      });
    return () => {
      cancelled = true;
    };
  });

  // True while the versions on screen are not the ones of `change`, because
  // the new ones are still being read.
  const reading = $derived(sides != null && diffOf !== sides);

  // The lines of both versions as HTML. Working out the colours of a large
  // file takes seconds, so the lines are shown before the colours are known.
  //   - When two other versions are shown, the lines are their text without
  //     colours at once, and are replaced by the coloured lines when those
  //     are worked out.
  //   - When the same two versions were read again, because the file on
  //     disk changed or "Ignore whitespace" was turned on or off, the lines
  //     that are on screen stay until the new coloured lines are worked
  //     out. So the colours do not go away and come back.
  // `linesFor` is the text `diffOf` had for the versions the lines belong
  // to.
  let oldHtml = $state.raw<string[]>([]);
  let newHtml = $state.raw<string[]>([]);
  let linesFor: string | null = null;
  const language = $derived(
    entry
      ? entry.file.highlighter
      : app.fileInfo?.relPath === relPath
        ? app.fileInfo.highlighter
        : '',
  );
  $effect(() => {
    const shown = diff;
    const name = language;
    if (!shown) {
      oldHtml = [];
      newHtml = [];
      linesFor = null;
      return;
    }
    const versions = untrack(() => diffOf);
    if (versions !== linesFor) {
      oldHtml = plainLines(shown.oldText);
      newHtml = plainLines(shown.newText);
      linesFor = versions;
    }
    let cancelled = false;
    Promise.all([
      highlightLines(shown.oldText, name),
      highlightLines(shown.newText, name),
    ]).then(([old, next]) => {
      if (cancelled) return;
      oldHtml = old;
      newHtml = next;
    });
    return () => {
      cancelled = true;
    };
  });

  // How each line of the two versions ends, while the line-ending marks
  // are on. Empty while they are off.
  const oldEnds = $derived(
    diff && app.showLineEndings ? endingsOf(diff.oldText) : [],
  );
  const newEnds = $derived(
    diff && app.showLineEndings ? endingsOf(diff.newText) : [],
  );

  // How many lines a text has. An empty text has none.
  const countOf = (text: string) => (text === '' ? 0 : linesOf(text).length);
  const blocks = $derived(
    diff
      ? blocksOf(diff.hunks, countOf(diff.oldText), countOf(diff.newText))
      : [],
  );
  // The positions in `blocks` of the folded stretches the user opened. It
  // is emptied when other versions are shown.
  let opened = $state.raw<ReadonlySet<number>>(new Set());
  const rows = $derived(
    rowsOf(blocks, {
      split: app.diffSplit,
      whole: app.diffWholeFile,
      opened,
    }),
  );
  const starts = $derived(changeStarts(rows));
  const counts = $derived(countsOf(diff?.hunks ?? []));
  // The width of a column of line numbers, in characters.
  const gutter = $derived(
    String(Math.max(oldHtml.length, newHtml.length, 1)).length,
  );

  // The columns on screen: one that shows both versions, or one for each.
  type Column = 'both' | 'old' | 'new';
  const columns = $derived<Column[]>(app.diffSplit ? ['old', 'new'] : ['both']);

  // How many character cells the longest line of `text` takes. A tab moves
  // the line on to the next tab stop, counted from the start of the code,
  // as the page draws it. The tab stops are `tabSize` cells apart. Each
  // other character counts as one cell.
  const tabSize = $derived(tabSizeOf(app.settings?.tabSize));
  function widestOf(text: string): number {
    let widest = 0;
    for (const line of linesOf(text)) {
      let cells = line.length;
      if (line.includes('\t')) {
        cells = 0;
        for (let at = 0; at < line.length; at++)
          cells =
            line[at] === '\t'
              ? (Math.floor(cells / tabSize) + 1) * tabSize
              : cells + 1;
      }
      widest = Math.max(widest, cells);
    }
    return widest;
  }
  const widest = $derived(
    diff
      ? { old: widestOf(diff.oldText), new: widestOf(diff.newText) }
      : { old: 0, new: 0 },
  );
  // The width of the rows of `column`, worked out from the text instead of
  // measured by the browser. If the browser measured the rows in the page,
  // the width could change on every scroll as other rows come into the page.
  // A row has one column of line numbers per version it shows, each
  // `gutter + 2` characters wide, then the sign, 2 characters wide, then the
  // code, then the mark for the line ending when those marks are on (at most
  // 2 characters), then the 24 pixels of room that `.source-text` has after
  // the code.
  // A character that is wider than the others, such as an emoji or a Chinese
  // character, is counted as one, so a line full of them can be wider than
  // its row.
  function widthOf(column: Column): string {
    const code =
      column === 'old'
        ? widest.old
        : column === 'new'
          ? widest.new
          : Math.max(widest.old, widest.new);
    const numbers = column === 'both' ? 2 : 1;
    const ending = app.showLineEndings ? 2 : 0;
    return `calc(${numbers * (gutter + 2) + 2 + code + ending}ch + 24px)`;
  }
  // The element of each column, in the order of `columns`. A column always
  // scrolls sideways by itself.
  let panes = $state<(HTMLDivElement | undefined)[]>([]);
  // The element around the columns (`.diff-scroll`).
  let holder = $state<HTMLDivElement>();
  // How the view scrolls up and down.
  //   - With one column, the column itself scrolls. `asOne` is false.
  //   - With two columns and the setting `diffScrollAsOne` on, `asOne` is
  //     true. `holder` is the one element that scrolls up and down, and
  //     both columns are inside it and as tall as all rows. The browser
  //     moves them together, so neither is ahead of the other.
  //   - With two columns and the setting off, `asOne` is false. Each
  //     column scrolls up and down itself, and `onScroll` moves the other
  //     column when one was scrolled. The other column can be seen to
  //     follow a moment late.
  const asOne = $derived(
    app.diffSplit && (app.settings?.diffScrollAsOne ?? true),
  );
  // The element that scrolls up and down.
  const mover = $derived(asOne ? holder : panes[0]);
  let scrollTop = $state(0);
  let height = $state(600);
  const ticks = $derived(changeTicks(rows, height));
  // The rows of `rows` that are in the page are those from position `first`
  // up to, and without, position `last`.
  //   - `first` is the first row in view, rounded down to a multiple of
  //     ROW_STEP, less OVERSCAN rows.
  //   - `last` is the row after the last row in view, rounded up to a
  //     multiple of ROW_STEP, plus OVERSCAN rows.
  // So at least OVERSCAN rows, and fewer than OVERSCAN + ROW_STEP rows, are
  // in the page above the view and below it, and both numbers stay the
  // same while the view scrolls between two multiples of ROW_STEP rows.
  const first = $derived(
    Math.max(
      0,
      Math.floor(Math.floor(scrollTop / lineHeight) / ROW_STEP) * ROW_STEP -
        OVERSCAN,
    ),
  );
  const last = $derived(
    Math.min(
      rows.length,
      Math.ceil(Math.ceil((scrollTop + height) / lineHeight) / ROW_STEP) *
        ROW_STEP +
        OVERSCAN,
    ),
  );

  $effect(() => {
    const element = mover;
    if (!element) return;
    const observer = new ResizeObserver(() => {
      height = element.clientHeight;
    });
    observer.observe(element);
    return () => observer.disconnect();
  });

  // The scroll position this component gave a column when it moved that
  // column to follow the other one. The browser reports every change of a
  // scroll position with a scroll event, also a change that this component
  // made, and that event arrives about one frame later.
  const given = new WeakMap<HTMLDivElement, number>();

  // Handles the scroll event of a column.
  //   - While `asOne` is true, a column scrolls only sideways, and nothing
  //     is done.
  //   - If the column is where this component put it, the event reports
  //     this component's own change. Nothing is done. If the position were
  //     copied to the other column here, it would undo what the user
  //     scrolled in the other column since.
  //   - Otherwise the user scrolled the column, and the other column is
  //     scrolled to the same distance from the top.
  function onScroll(event: Event) {
    if (asOne) return;
    const from = event.currentTarget as HTMLDivElement;
    const own = given.get(from) === from.scrollTop;
    given.delete(from);
    if (own) return;
    scrollTop = from.scrollTop;
    for (const pane of panes) {
      if (!pane || pane === from || pane.scrollTop === from.scrollTop) continue;
      pane.scrollTop = from.scrollTop;
      // The browser may round the position, so the position it reports is
      // remembered, not the one that was asked for.
      given.set(pane, pane.scrollTop);
    }
  }
  // Handles the scroll event of `holder`, which scrolls only while `asOne`
  // is true.
  function onHolderScroll() {
    if (asOne && holder) scrollTop = holder.scrollTop;
  }
  function scrollTo(top: number) {
    if (asOne) {
      if (holder) holder.scrollTop = top;
      return;
    }
    for (const pane of panes) if (pane) pane.scrollTop = top;
  }
  // Where the view scrolls to for the row at `index`: the row is a third of
  // the way down the view.
  const topFor = (index: number) =>
    Math.max(0, index * lineHeight - Math.round(height / 3));

  // New versions start at their first change, with the folds closed.
  async function startAtFirstChange() {
    opened = new Set();
    await tick();
    scrollTo(starts.length ? topFor(starts[0]) : 0);
  }
  // The columns are made again when the layout changes between one column
  // and two, and another element scrolls up and down when `asOne` changes.
  // The view then starts at the top, so it is scrolled back to where it
  // was.
  $effect(() => {
    void [app.diffSplit, asOne];
    const top = untrack(() => scrollTop);
    tick().then(() => scrollTo(top));
  });

  // How long the rows of a change stay highlighted after the view went to
  // that change, in milliseconds. It is the length of the `diff-flash`
  // animations in the stylesheet.
  const FLASH_MS = 900;
  // The rows that are highlighted, from position `first` to position `last`
  // in `rows`, or null when no row is highlighted. `turn` is 'a' or 'b' and
  // changes with every highlight. Each letter has its own animation in the
  // stylesheet, so a highlight starts from the beginning when the view goes
  // to a change whose rows are still highlighted.
  let flash = $state<{ first: number; last: number; turn: 'a' | 'b' } | null>(
    null,
  );
  let flashTimer: ReturnType<typeof setTimeout> | undefined;
  // Highlights the run of changed rows that starts at position `at` in
  // `rows`. The highlight fades out and is removed after `FLASH_MS`.
  function flashChange(at: number) {
    const changed = (row: DiffRow | undefined) =>
      row?.kind === 'line' && row.change;
    let end = at;
    while (changed(rows[end + 1])) end++;
    clearTimeout(flashTimer);
    flash = { first: at, last: end, turn: flash?.turn === 'a' ? 'b' : 'a' };
    flashTimer = setTimeout(() => (flash = null), FLASH_MS);
  }
  // The positions in `flash` belong to one list of rows, so the highlight is
  // removed when `rows` becomes another list.
  $effect(() => {
    void rows;
    clearTimeout(flashTimer);
    flash = null;
  });
  // The class that highlights the row at position `index` in `rows`, or an
  // empty text for a row that is not highlighted.
  const flashOf = (index: number) =>
    flash && index >= flash.first && index <= flash.last
      ? `flash-${flash.turn}`
      : '';

  // Scrolls to the change whose first row is at position `at` in `rows`, and
  // highlights its rows for a moment.
  function goToRow(at: number) {
    scrollTo(topFor(at));
    flashChange(at);
  }

  // The words a screen reader says for a tick: the first line of the change
  // the tick goes to.
  function tickLabel(at: number) {
    const row = rows[at];
    if (row?.kind !== 'line') return 'Go to the change';
    return row.next != null
      ? `Go to the change at line ${row.next}`
      : `Go to the change at removed line ${row.old}`;
  }

  // Scrolls to the next place where lines changed, or with `forward` false
  // to the previous one, counted from where the view is now. The rows of
  // that change are highlighted for a moment, so that the user can tell it
  // from the changes around it.
  function goToChange(forward: boolean) {
    // The distance is read from the element that scrolls. `scrollTop` is
    // set by the scroll event, which arrives a moment after it moved.
    const from = mover?.scrollTop ?? scrollTop;
    const at = forward
      ? starts.find((start) => topFor(start) > from + 1)
      : starts.filter((start) => topFor(start) < from - 1).pop();
    if (at == null) return;
    goToRow(at);
  }

  function onKey(event: KeyboardEvent) {
    if (event.key === 'Escape') picked = null;
    if (event.key !== 'F7' || app.dialog) return;
    event.preventDefault();
    goToChange(!event.shiftKey);
  }

  function setLayout(split: boolean) {
    app.diffSplit = split;
    void app.saveLayout();
  }
  function setIgnoreWhitespace(ignore: boolean) {
    app.diffIgnoreWhitespace = ignore;
    void app.saveLayout();
  }
  function setWhole(whole: boolean) {
    app.diffWholeFile = whole;
    void app.saveLayout();
  }

  // The class of a row of code in a column: `removed` and `added` for a
  // changed line the column shows, and `blank` for a row of a two-column
  // view whose line is only in the other column.
  function classOf(row: DiffRow & { kind: 'line' }, column: Column) {
    if (!row.change) return '';
    if (column === 'old') return row.old != null ? 'removed' : 'blank';
    if (column === 'new') return row.next != null ? 'added' : 'blank';
    return row.next != null ? 'added' : 'removed';
  }
  // The HTML of the code a row has in a column, with the whitespace marks
  // that are turned on. A row with no code in the column, and a row whose
  // line is empty, has a single space, so that it keeps its height and is
  // part of copied text.
  function htmlOf(row: DiffRow & { kind: 'line' }, column: Column) {
    const fromNew = column === 'new' || (column === 'both' && row.next != null);
    const line = fromNew ? row.next : row.old;
    if (line == null) return ' ';
    const html = (fromNew ? newHtml : oldHtml)[line - 1] ?? '';
    const ending = app.showLineEndings
      ? ((fromNew ? newEnds : oldEnds)[line - 1] ?? null)
      : null;
    return markLine(html, app.showWhitespace, ending);
  }
  const now = () => Math.floor(Date.now() / 1000);

  // The lines the user selected in the code, and where the bar that offers
  // to discuss them is on screen, in pixels of the window. Null while no
  // line is selected.
  let picked = $state<{ lines: ChangeLines; left: number; top: number } | null>(
    null,
  );
  // True from a press of the main button in the code until its release.
  let selecting = false;

  // The position in `rows` of the row that holds `node`, or null when
  // `node` is not inside a row of code.
  function rowOf(node: Node | null): number | null {
    const element = node instanceof Element ? node : node?.parentElement;
    const line = element?.closest<HTMLElement>('.diff-line');
    return line?.dataset.row != null ? Number(line.dataset.row) : null;
  }

  // Called when the pointer is released after a press in the code. If text
  // is selected now, the bar that offers to discuss its lines appears at
  // the pointer. A selection that ends in front of the first character of a
  // row covers nothing of that row, so the row is not counted.
  function onSelected(event: MouseEvent) {
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed || !selection.rangeCount || !diff)
      return void (picked = null);
    const range = selection.getRangeAt(0);
    const start = rowOf(range.startContainer);
    let end = rowOf(range.endContainer);
    if (start == null || end == null) return void (picked = null);
    if (end > start && range.endOffset === 0) end--;
    const lines = linesOfRows(
      rows,
      start,
      end,
      linesOf(diff.oldText),
      linesOf(diff.newText),
    );
    if (!lines) return void (picked = null);
    picked = {
      lines,
      left: Math.max(8, Math.min(event.clientX, window.innerWidth - 260)),
      top: Math.min(event.clientY + 14, window.innerHeight - 48),
    };
  }

  // Opens the question box of the panel on the right for the selected
  // lines.
  function discussPicked() {
    if (!picked) return;
    app.discussChange(false, picked.lines);
    picked = null;
    window.getSelection()?.removeAllRanges();
  }

  // The selected lines belong to the rows on screen, so the bar goes away
  // when the rows change, and the lines that wait to be sent with a
  // question are dropped when other versions are shown.
  $effect(() => {
    void rows;
    picked = null;
  });
  $effect(() => {
    void sides;
    app.changeLines = null;
  });

  // What the left part of the bar says, or null while there is nothing to
  // compare.
  //   - `title` is the text that is cut short first. It is empty for a
  //     comparison of two versions.
  //   - `commits` are the full hashes of the commits that have a link: one
  //     for a commit, two for a comparison of two versions, none for
  //     changes that are not committed. A null among them is the file on
  //     disk, which is shown as the word "Uncommitted" and is not a link.
  //   - `pending` is true for changes that are not committed. The bar then
  //     has the link "all files".
  //   - `rest` is the text after the links.
  //   - `more` is the rest of the commit message, or an empty text.
  const what = $derived.by(() => {
    if (entry) {
      const note = changeNote(entry.file);
      return {
        title: entry.commit
          ? entry.summary || shortHash(entry.commit)
          : 'Uncommitted changes',
        commits: entry.commit ? [entry.commit] : [],
        pending: !entry.commit,
        rest: [
          entry.commit ? `${entry.author} · ${agoOf(entry.time, now())}` : '',
          note,
        ]
          .filter(Boolean)
          .join(' · '),
        more: entry.body,
      };
    }
    if (!change) return null;
    if (base)
      return {
        title: '',
        commits: [base.commit, change.commit],
        pending: false,
        rest:
          `${compareDetail(diffs.changes, diffs.index, diffs.baseIndex)} · ` +
          `from “${changeTitle(base)}” to “${changeTitle(change)}”` +
          (base.new.path !== change.new.path
            ? ` · renamed from ${base.new.path}`
            : ''),
        more: '',
      };
    const renamed =
      change.old && change.old.path !== change.new.path
        ? ` · renamed from ${change.old.path}`
        : '';
    return {
      title: changeTitle(change),
      commits: change.commit ? [change.commit] : [],
      pending: !change.commit,
      rest: change.commit
        ? `${change.author} · ${agoOf(change.time, now())}` +
          (change.old ? renamed : ' · created the file')
        : changeDetail(change, now()),
      more: '',
    };
  });

  // True while the box with the whole text of the left part of the bar is
  // on screen. It is shown while the pointer is over the title or the rest,
  // when that piece is cut short or when there is more of the commit
  // message to show.
  let whole = $state(false);
  function onOver(event: MouseEvent) {
    const piece = event.currentTarget as HTMLElement;
    whole = piece.scrollWidth > piece.clientWidth || !!what?.more;
  }
</script>

<svelte:window
  onkeydown={onKey}
  onmouseup={(event) => {
    if (!selecting) return;
    selecting = false;
    if (event.button === 0) onSelected(event);
  }}
/>

<div
  class="diff"
  style:--source-font-size="{fontSize}px"
  style:--source-line-height="{lineHeight}px"
>
  {#if !entry && diffs.problem}
    <div class="source-note">{diffs.problem}</div>
  {:else if !entry && (!diffs.loaded || diffs.path !== relPath)}
    <div class="source-note">Reading…</div>
  {:else if !what}
    <div class="source-note">Git has no history for this file.</div>
  {:else}
    <div class="diff-bar">
      <div class="diff-what">
        {#if what.title}
          <!-- svelte-ignore a11y_no_static_element_interactions -->
          <b
            class="diff-title"
            onmouseenter={onOver}
            onmouseleave={() => (whole = false)}>{what.title}</b
          >
        {/if}
        {#each what.commits as commit, at (at)}
          {#if at > 0}<span class="diff-arrow">→</span>{/if}
          {#if commit}
            <button
              class="diff-hash tip-start"
              data-tip="List every file of this commit"
              onclick={() => app.showCommit(commit)}>{shortHash(commit)}</button
            >
          {:else}
            <span class="diff-hash plain">Uncommitted</span>
          {/if}
        {/each}
        {#if what.pending}
          <button
            class="diff-hash words tip-start"
            data-tip="List every file with uncommitted changes"
            onclick={() => app.showUncommitted()}>all files</button
          >
        {/if}
        {#if what.rest}
          <!-- svelte-ignore a11y_no_static_element_interactions -->
          <span
            class="diff-rest"
            onmouseenter={onOver}
            onmouseleave={() => (whole = false)}>· {what.rest}</span
          >
        {/if}
        {#if whole}
          <div class="diff-whole" role="tooltip">
            {#if what.title}<b>{what.title}</b>{/if}
            {#if what.more}<p class="body">{what.more}</p>{/if}
            {#if what.rest}<p class="muted">{what.rest}</p>{/if}
          </div>
        {/if}
      </div>
      {#if app.shownChange?.whole}
        {@const whole = app.shownChange.whole}
        <button
          class="tb-btn tip-end"
          data-tip={whole.commit
            ? 'Explain this commit'
            : 'Explain all uncommitted changes'}
          aria-label={whole.commit
            ? 'Explain this commit'
            : 'Explain all uncommitted changes'}
          disabled={!app.activeAgent}
          onclick={() => discuss.explain(whole)}><Icon name="chat" /></button
        >
      {/if}
      {#if diff && !diff.binary && !diff.tooLarge}
        <span class="diff-counts" aria-label="Lines added and removed"
          ><span class="plus">+{counts.added}</span>
          <span class="minus">−{counts.removed}</span></span
        >
        <button
          class="tb-btn tip-end"
          data-tip="Previous change (Shift+F7)"
          aria-label="Previous change"
          disabled={!starts.length}
          onclick={() => goToChange(false)}><Icon name="up" /></button
        >
        <button
          class="tb-btn tip-end"
          data-tip="Next change (F7)"
          aria-label="Next change"
          disabled={!starts.length}
          onclick={() => goToChange(true)}><Icon name="down" /></button
        >
      {/if}
      <div class="diff-switch" role="group" aria-label="Whitespace">
        <button
          class="tip-end"
          class:on={app.diffIgnoreWhitespace}
          aria-pressed={app.diffIgnoreWhitespace}
          aria-label="Ignore whitespace"
          data-tip="Ignore whitespace"
          onclick={() => setIgnoreWhitespace(!app.diffIgnoreWhitespace)}
          ><Icon name="ignore-space" /></button
        >
      </div>
      <div class="diff-switch" role="group" aria-label="Lines shown">
        <button
          class="tip-end"
          class:on={!app.diffWholeFile}
          aria-pressed={!app.diffWholeFile}
          aria-label="Changes only"
          data-tip="Changes only"
          onclick={() => setWhole(false)}><Icon name="collapse" /></button
        ><button
          class="tip-end"
          class:on={app.diffWholeFile}
          aria-pressed={app.diffWholeFile}
          aria-label="Whole file"
          data-tip="Whole file"
          onclick={() => setWhole(true)}><Icon name="expand" /></button
        >
      </div>
      <div class="diff-switch" role="group" aria-label="Columns">
        <button
          class="tip-end"
          class:on={!app.diffSplit}
          aria-pressed={!app.diffSplit}
          aria-label="Single"
          data-tip="One column"
          onclick={() => setLayout(false)}><Icon name="one-column" /></button
        ><button
          class="tip-end"
          class:on={app.diffSplit}
          aria-pressed={app.diffSplit}
          aria-label="Split"
          data-tip="Two columns"
          onclick={() => setLayout(true)}><Icon name="two-columns" /></button
        >
      </div>
    </div>
    {#if problem}
      <div class="source-note">{problem}</div>
    {:else if !diff}
      <div class="source-note">Reading…</div>
    {:else if diff.binary}
      <div class="source-note">
        This file is not text, so its versions are not compared.
      </div>
    {:else if diff.tooLarge}
      <div class="source-note">This file is too large to compare.</div>
    {:else if app.diffIgnoreWhitespace && !diff.hunks.length && diff.oldText !== diff.newText}
      <div class="source-note">
        These two versions differ only in whitespace. Turn off “Ignore
        whitespace” to see those changes.
      </div>
    {:else if (base || entry) && !diff.hunks.length && !reading}
      <div class="source-note">
        These two versions of the file have the same text.
      </div>
    {:else}
      <!-- svelte-ignore a11y_no_static_element_interactions -->
      <div
        class="diff-panes"
        class:split={app.diffSplit}
        class:reading
        onmousedown={(event) => {
          selecting = event.button === 0;
          if (event.button === 0) picked = null;
        }}
      >
        <div
          class="diff-scroll"
          class:as-one={asOne}
          bind:this={holder}
          onscroll={onHolderScroll}
        >
          {#each columns as column, at (column)}
            <div
              class="diff-pane"
              data-column={column}
              bind:this={panes[at]}
              onscroll={onScroll}
            >
              <div
                class="diff-sizer"
                style:--text-start="{(column === 'both' ? 2 : 1) *
                  (gutter + 2) +
                  2}ch"
                style:height="{rows.length * lineHeight}px"
                style:width={widthOf(column)}
              >
                <div class="diff-rows" style:top="{first * lineHeight}px">
                  {#each rows.slice(first, last) as row, i (first + i)}
                    {#if row.kind === 'fold'}
                      <button
                        class="diff-fold"
                        data-block={row.block}
                        onclick={() =>
                          (opened = new Set([...opened, row.block]))}
                        ><span
                          >⋯ {row.lines} unchanged {row.lines === 1
                            ? 'line'
                            : 'lines'}</span
                        ></button
                      >
                    {:else}
                      <div
                        class="diff-line {classOf(row, column)} {flashOf(
                          first + i,
                        )}"
                        data-row={first + i}
                      >
                        {#if column !== 'new'}<span
                            class="diff-num"
                            style:width="{gutter + 2}ch">{row.old ?? ''}</span
                          >{/if}{#if column !== 'old'}{#if onDisk && row.next != null}<button
                              class="diff-num to-line"
                              style:width="{gutter + 2}ch"
                              title="Show this line in the file"
                              onclick={() => app.openLine(diskPath!, row.next!)}
                              >{row.next}</button
                            >{:else}<span
                              class="diff-num"
                              style:width="{gutter + 2}ch"
                              >{row.next ?? ''}</span
                            >{/if}{/if}<span class="diff-sign"
                          >{classOf(row, column) === 'added'
                            ? '+'
                            : classOf(row, column) === 'removed'
                              ? '−'
                              : ' '}</span
                        ><span class="source-text"
                          >{@html htmlOf(row, column)}</span
                        >
                      </div>
                    {/if}
                  {/each}
                </div>
              </div>
            </div>
          {/each}
        </div>
        {#if ticks.length}
          <!-- The strip lies over the right edge of the columns and does not
               scroll with them. A press on a tick does not start a text
               selection in the code. -->
          <div class="diff-ticks">
            {#each ticks as tick (tick.at)}
              <button
                class="diff-tick"
                class:added={tick.added}
                class:removed={tick.removed}
                style:top="{tick.top}px"
                style:height="{tick.height}px"
                aria-label={tickLabel(tick.at)}
                onmousedown={(event) => event.stopPropagation()}
                onclick={() => goToRow(tick.at)}
              ></button>
            {/each}
          </div>
        {/if}
      </div>
    {/if}
  {/if}
</div>
{#if picked}
  <div
    class="select-bar"
    role="toolbar"
    aria-label="Selected lines"
    style:left="{picked.left}px"
    style:top="{picked.top}px"
  >
    <span class="what">{changeLinesLabel(picked.lines)}</span>
    <button class="btn small primary" onclick={discussPicked}>Discuss</button>
  </div>
{/if}
