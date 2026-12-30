<script lang="ts">
  import { tick, untrack } from 'svelte';
  import { api, type GitFileDiff, type GitSide } from '$lib/ipc';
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
    useTicks,
    type DiffRow,
  } from '$lib/diff';
  import { findInDiff, partsFound, type DiffMatch } from '$lib/diff-find';
  import { changeLinesLabel } from '$lib/discuss';
  import { findCount, findPattern } from '$lib/find';
  import type { ChangeLines } from '$lib/ipc';
  import { selectBarPlace, type BarPlace } from '$lib/select-bar';
  import { discuss } from '$lib/state/discuss.svelte';
  import { agoOf } from '$lib/blame';
  import {
    changeNote,
    comparedLabel,
    shortHash,
    type ChangeTab,
  } from '$lib/changes';
  import { highlightLines, linesOf, plainLines } from '$lib/highlight';
  import { markColumns, partsOfLine, type Columns } from '$lib/mark-html';
  import { hasPrototypes, importAt, wordAt } from '$lib/nav';
  import { endingsOf, markLine, tabSizeOf } from '$lib/whitespace';
  import {
    app,
    CODE_FONT_DEFAULT,
    codeFontSize,
    type DiffPlace,
    type MenuItem,
  } from '$lib/state/app.svelte';
  import { diffs } from '$lib/state/diffs.svelte';
  import FindBar from './FindBar.svelte';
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
  // $lib/changes): one file of a commit, one file with changes that are
  // not committed, or one file that differs between two branches
  // (`entry.compare`). The two versions are `entry.file.old` and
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
  //     For a file that differs between two branches, the title is the
  //     names of the two branches in the order of a pull request (see
  //     `comparedLabel` in $lib/changes), and the link is "all files",
  //     which lists every file that differs between them in the Branches
  //     tab of the sidebar. When only the changes since the two branches
  //     parted are shown, the rest says so.
  //   - The rest: the author, the age and what else is known, such as an
  //     earlier name of the file. It is cut short after the title is.
  // While the pointer is over a title or a rest that is cut short, a box
  // below the bar shows all of it. For a change tab the box also has the
  // rest of the commit message.
  //
  // On the right the bar has:
  //   - a button that asks the agent to explain the whole change: the
  //     commit, or everything that is not committed. The answer is shown in
  //     the panel on the right (SourcePanel.svelte). A comparison of two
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
  //     changes are in its spaces, tabs or line ending counts as unchanged;
  //   - a button that turns "Highlight changed words" on and off (see
  //     "Changed words" below).
  // The switches and the two buttons are kept in the settings with the
  // layout of the panels.
  //
  // The two colours. A removed line is red and an added line is green. With
  // the setting "Blue and orange" a removed line is orange and an added line
  // is blue (`--diff-removed` and `--diff-added` in app-extra.css).
  //
  // Changed words. A changed line is drawn on a background of its colour
  // from its first character to its last. While `app.diffWords` is on, the
  // parts of the line that differ between the two versions have a stronger
  // shade of that colour, so that a reader sees what was changed in a line
  // that is mostly the same. The core works the parts out when it compares
  // the two versions (`GitFileDiff.words`). A run of changed lines that has
  // lines in one version only has no such parts, and neither has a run
  // whose two versions are very different.
  //
  // Names. A click on a name in the code selects it, as in the text of a
  // file: its uses in the same version are marked, and the panel on the
  // right lists where it is defined and where it is used
  // (SourcePanel.svelte). A click with Command held on macOS, or Control
  // elsewhere, goes to its definition. A right click offers both, and
  // "Go to file" on the path of an import. F12 goes to the definition of
  // the selected name and Shift with F12 lists its references.
  //
  // The name is looked up in the version it was clicked in, which is the
  // old version for a click in the left column or on a removed line, and
  // the new version otherwise (`app.selectSymbolIn`). A version in a
  // commit can differ from the file on disk. The uses of a parameter or a
  // local variable are found in that version. Every other definition and
  // use is found in the files of the workspace as they are on disk now. A
  // language server is not asked.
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
  // list. A change that only adds lines has a tick in the colour of added
  // lines. A change that only removes lines has a tick in the colour of
  // removed lines. A change that does both has a tick that is half one
  // colour and half the other. A click on a tick goes to its change, as the
  // buttons for the next and the previous change do. In two columns the
  // strip is at the right edge of the right column.
  //
  // While a name is selected, each line that uses it in the version it was
  // selected in has a tick too. A click on such a tick goes to its line. If
  // the line is folded away, its fold is opened first.
  //   - In two columns, these ticks are at the right edge of the column the
  //     name was selected in. The other column has none.
  //   - In one column, they are in a lane left of the ticks of the changes
  //     and of the ticks of the search (see "Finding text").
  //
  // Finding text. Command with F (Control with F outside macOS) opens a bar
  // in the top right corner of the code (FindBar.svelte). While the Vim keys
  // are on, the key `/` opens it too. Both versions are searched, also the
  // lines that are folded away (`findInDiff` in $lib/diff-find). Every place
  // the text stands is marked, and one of them is marked more strongly. Each
  // place has a tick in a lane left of the ticks of the changes.
  //   - Enter and the down button go to the next place, and Shift with Enter
  //     and the up button to the one before. Command with G does the same
  //     from the code. A place on a line that is folded away opens its fold.
  //   - After `/`, Enter leaves the box. The keys `n` and `N` then go to the
  //     next place and to the one before.
  //   - Escape closes the bar and removes the marks.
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
    // Turning "Ignore whitespace" or "Highlight changed words" on or off
    // reads the same two versions again, so the view stays where it is.
    const ignore = app.diffIgnoreWhitespace;
    const withWords = app.diffWords;
    let cancelled = false;
    api
      .gitFileDiff(old, next, ignore, withWords)
      .then((found) => {
        if (cancelled) return;
        const other = diffOf !== wanted;
        diff = found;
        diffOf = wanted;
        problem = null;
        if (!other) return;
        const resume = app.resumeDiffAt;
        app.resumeDiffAt = null;
        // The tab was opened to show one of its lines. The effect that
        // handles `app.diffReveal` scrolls to it.
        const ask = app.diffReveal;
        if (ask && ask.n !== revealed && isForThisTab(ask.tab)) {
          opened = new Set();
          return;
        }
        if (resume?.sides === wanted) void startAt(resume);
        else void startAtFirstChange();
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

  // The two versions whose text is on screen, or null while there is
  // none: before the first versions were read, and while other versions
  // are being read.
  const shownSides = $derived.by(() => {
    if (!pair || !diff || reading) return null;
    return { old: pair.old, new: pair.new };
  });
  // The app is told which versions are on screen, so that it can show a
  // place of one of them here (see `app.diffReveal`), and is told when
  // this view leaves the screen.
  $effect(() => {
    const shown = shownSides;
    untrack(() => app.setDiffSides(shown));
  });
  $effect(() => () => app.setDiffSides(null));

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
  // The element that holds the code of both versions and the ticks
  // (`.diff-panes`). It is as large as the part of the window the code is
  // drawn in. `holder` cannot be asked for that size: without `asOne` it
  // has no box of its own.
  let codeArea = $state<HTMLDivElement>();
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
  // Scrolls to where the user was in these two versions before (see
  // `DiffPlace` in lib/state/app.svelte.ts). The folds the user had opened
  // are opened first. If the line is folded away in the layout the view has
  // now, the view starts at the first change.
  async function startAt(place: DiffPlace) {
    opened = new Set(place.opened);
    await tick();
    const at = rowOfLine(place.fromNew, place.line);
    if (at < 0) return startAtFirstChange();
    scrollTo(Math.max(0, at * lineHeight + place.offset));
    showOrigin();
    if (place.lefts.length !== panes.length) return;
    panes.forEach((pane, index) => {
      if (pane) pane.scrollLeft = place.lefts[index];
    });
  }
  // Highlights the line Back returned to for a moment, when it is a line of
  // one of the two versions on screen and is not folded away.
  function showOrigin() {
    const origin = app.pane.takeOrigin(entry?.key ?? relPath);
    if (!origin?.version || !shownSides) return;
    const inNew = sameSide(shownSides.new, origin.version);
    if (!inNew && !sameSide(shownSides.old, origin.version)) return;
    const at = rowOfLine(inNew, origin.line);
    if (at >= 0) flashRow(at);
  }
  // Where the user is now, for the Back button, or null while the versions
  // are being read and when no line of code is in the list of rows.
  function placeNow(): DiffPlace | null {
    if (!sides || !shownSides || !mover) return null;
    const top = mover.scrollTop;
    let at = Math.floor(top / lineHeight);
    while (rows[at]?.kind === 'fold') at++;
    const row = rows[at];
    if (row?.kind !== 'line') return null;
    const line = row.next ?? row.old;
    if (line == null) return null;
    return {
      sides,
      line,
      fromNew: row.next != null,
      offset: top - at * lineHeight,
      lefts: panes.map((pane) => pane?.scrollLeft ?? 0),
      opened: [...opened],
    };
  }
  $effect(() => {
    app.readDiffPlace = placeNow;
    return () => {
      if (app.readDiffPlace === placeNow) app.readDiffPlace = null;
    };
  });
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
  // Highlights the row at position `at` in `rows` for a moment.
  function flashRow(at: number) {
    clearTimeout(flashTimer);
    flash = { first: at, last: at, turn: flash?.turn === 'a' ? 'b' : 'a' };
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

  // ---- Finding text

  // `finding` is true while the bar is open, `findQuery` is the text in its
  // box and `findCase` is true when capital letters are told from small ones.
  let finding = $state(false);
  let findQuery = $state('');
  let findCase = $state(false);
  let findInput: HTMLInputElement | undefined = $state();
  // True when the bar was last opened with the Vim key `/`. Enter in the box
  // then leaves the box.
  let findByVim = false;
  // True while there is text on screen that can be searched.
  const searchable = $derived(
    !!shownSides && !!diff && !diff.binary && !diff.tooLarge,
  );
  // The lines of the two versions. Both lists are empty while the bar is
  // closed.
  const oldLines = $derived(finding && diff ? linesOf(diff.oldText) : []);
  const newLines = $derived(finding && diff ? linesOf(diff.newText) : []);
  // Every place the text stands in the two versions. The core gives at most
  // 2 MB of text for each version, so this reads a bounded amount.
  const matches = $derived.by(() => {
    if (!finding || !findQuery || !searchable) return [];
    return findInDiff(
      blocks,
      oldLines,
      newLines,
      findQuery,
      findCase,
      app.diffSplit,
    );
  });
  // Which of `matches` is shown, or -1 when there are none.
  let findIndex = $state(-1);
  const currentMatch = $derived(matches[findIndex] ?? null);
  // The pattern the lines in the page are marked with, or null while nothing
  // is searched for.
  const findMarks = $derived.by(() => {
    if (!finding || !findQuery) return null;
    return findPattern(findQuery, findCase);
  });

  // True while `rowsByLine` is needed: while the bar is open, and while a
  // name of one of the two versions is selected.
  const needsRowsByLine = $derived.by(() => finding || symbolSide !== null);
  // For each line of the two versions, the position in `rows` of the row that
  // shows it. The index in each list is the number of the line. A line that is
  // folded away has the position of the row of its fold. Both lists are empty
  // while `needsRowsByLine` is false. They are worked out again when `rows`
  // changes, and not when another name of these versions is selected.
  const rowsByLine = $derived.by(() => {
    const old: number[] = [];
    const next: number[] = [];
    if (!needsRowsByLine) return { old, next };
    rows.forEach((row, at) => {
      if (row.kind === 'line') {
        if (row.old != null) old[row.old] = at;
        if (row.next != null) next[row.next] = at;
        return;
      }
      const block = blocks[row.block];
      if (block?.kind !== 'same') return;
      for (let i = 0; i < block.lines; i++) {
        old[block.old + i] ??= at;
        next[block.next + i] ??= at;
      }
    });
    return { old, next };
  });
  const rowOfMatch = (match: DiffMatch) =>
    (match.fromNew ? rowsByLine.next : rowsByLine.old)[match.line] ?? 0;
  // The ticks of the places that were found. Places whose ticks would be at
  // the same height share one tick, which goes to the first of them.
  const findTicks = $derived.by(() => {
    const byTop = new Map<number, { index: number; top: number }>();
    const scale = height / Math.max(1, rows.length);
    matches.forEach((match, index) => {
      const middle = (rowOfMatch(match) + 0.5) * scale;
      const top = Math.max(0, Math.round(middle) - 1);
      if (!byTop.has(top)) byTop.set(top, { index, top });
    });
    return [...byTop.values()];
  });

  // Opens the bar, or goes back to its box when it is open. Text that is
  // selected on one line is put into the box. `byVim` is true when the Vim
  // key `/` opened the bar.
  function openFind(byVim: boolean) {
    findByVim = byVim;
    const selected = window.getSelection()?.toString() ?? '';
    if (selected && !selected.includes('\n')) findQuery = selected;
    finding = true;
    void tick().then(() => {
      findInput?.focus();
      findInput?.select();
    });
  }

  // The position in `matches` of the place to show when a search starts.
  //   - It is the first place from the first row in view on that is not
  //     folded away.
  //   - If there is none, it is the first place of the list that is not
  //     folded away.
  //   - If every place is folded away, it is the first place of the list.
  // It is -1 when there are no places.
  function firstToShow(found: DiffMatch[]): number {
    const top = Math.floor((mover?.scrollTop ?? 0) / lineHeight);
    let firstShown = -1;
    for (let index = 0; index < found.length; index++) {
      const at = rowOfMatch(found[index]);
      if (rows[at]?.kind !== 'line') continue;
      if (at >= top) return index;
      if (firstShown < 0) firstShown = index;
    }
    if (firstShown >= 0) return firstShown;
    return found.length ? 0 : -1;
  }

  // Scrolls to the place at position `index` of `matches`. A place that is
  // folded away is shown first, with the other lines of its fold. A row that
  // is in view already stays where it is. The column is scrolled sideways
  // when the place is beyond its left or right edge.
  async function showMatch(index: number) {
    findIndex = index;
    const match = matches[index];
    if (!match) return;
    const at = await unfoldedRow(match.fromNew, match.line);
    if (at < 0 || !mover) return;
    const top = at * lineHeight;
    const firstWhole = mover.scrollTop + 2 * lineHeight;
    const lastWhole = mover.scrollTop + mover.clientHeight - 2 * lineHeight;
    if (top < firstWhole || top > lastWhole) scrollTo(topFor(at));
    await tick();
    scrollToMark();
  }

  // Scrolls a column sideways when the place that is marked most strongly is
  // beyond its left or right edge.
  function scrollToMark() {
    const mark = codeArea?.querySelector('.diff-find.current');
    const pane = mark?.closest('.diff-pane');
    if (!mark || !pane) return;
    const box = mark.getBoundingClientRect();
    const frame = pane.getBoundingClientRect();
    if (box.left < frame.left + 60 || box.right > frame.right - 40)
      pane.scrollLeft += box.left - frame.left - frame.width / 3;
  }

  // Goes to the next place, or with `forward` false to the one before. After
  // the last place comes the first, and before the first the last.
  function findNext(forward: boolean) {
    const total = matches.length;
    if (!total) return;
    const step = forward ? 1 : -1;
    void showMatch((findIndex + step + total) % total);
  }

  // The text and the "Aa" button `findIndex` was last worked out for, or null
  // while the bar is closed, and the place that was shown then.
  let findShown: string | null = null;
  let matchShown: DiffMatch | null = null;
  // Works out which place is shown when the places change.
  //   - After the text in the box or the "Aa" button changed, the view goes to
  //     the place `firstToShow` gives.
  //   - Otherwise the versions or the layout changed. The place that was shown
  //     stays the current one when it is still there, and the view does not
  //     scroll.
  $effect(() => {
    const found = matches;
    const asked = finding ? JSON.stringify([findQuery, findCase]) : null;
    untrack(() => {
      const newSearch = asked !== findShown;
      findShown = asked;
      if (newSearch) {
        void showMatch(firstToShow(found));
        return;
      }
      const before = matchShown;
      const same = found.findIndex(
        (match) =>
          match.fromNew === before?.fromNew &&
          match.line === before.line &&
          match.start === before.start,
      );
      findIndex = same >= 0 ? same : firstToShow(found);
    });
  });
  $effect(() => {
    if (currentMatch) matchShown = currentMatch;
  });

  // The keys of the box of the search.
  function onFindKey(event: KeyboardEvent) {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      finding = false;
      return;
    }
    if (event.key !== 'Enter') return;
    event.preventDefault();
    if (findByVim && app.settings?.vimKeys) findInput?.blur();
    else findNext(!event.shiftKey);
  }

  // Handles the keys that open the search and go through its places. Returns
  // true when `event` was one of them. `typing` is true when the key was
  // pressed in a text field.
  function handledFindKey(event: KeyboardEvent, typing: boolean): boolean {
    if (!searchable || event.altKey) return false;
    const key = event.key.toLowerCase();
    // Command and Control both count, as for the search of the source view.
    if (event.metaKey || event.ctrlKey) {
      if (key === 'f' && !event.shiftKey) {
        openFind(false);
        return true;
      }
      if (key !== 'g' || !finding) return false;
      findNext(!event.shiftKey);
      return true;
    }
    if (typing || !app.settings?.vimKeys) return false;
    if (event.key === '/') {
      openFind(true);
      return true;
    }
    if (key !== 'n' || !findQuery) return false;
    // With the bar closed, the key opens it again, and the effect above goes
    // to the first place from the view on.
    if (finding) findNext(event.key === 'n');
    else finding = true;
    return true;
  }

  // The keys of the view.
  //   - The keys of the search are handled first (`handledFindKey`), and
  //     Escape closes the search when it is open.
  //   - Escape removes the bar of the selected lines, and leaves no name
  //     selected when the name was selected in this view.
  //   - F7 goes to the next change, and Shift with F7 to the previous one.
  //   - F12 goes to the definition of the name that was selected in this
  //     view, and Shift with F12 opens the list of its references.
  function onKey(event: KeyboardEvent) {
    const symbol = app.symbol;
    const version = symbol?.version ?? null;
    const typing = (event.target as Element | null)?.closest(
      'input, textarea, [contenteditable]',
    );
    if (event.key === 'Escape') {
      if (finding && !typing && !app.menu && !app.dialog) {
        finding = false;
        return;
      }
      picked = null;
      pointed = null;
      if (version && !typing && !app.menu && !app.dialog) app.clearSymbol();
      return;
    }
    if (app.dialog) return;
    if (handledFindKey(event, !!typing)) {
      event.preventDefault();
      return;
    }
    if (event.key === 'F7') {
      event.preventDefault();
      goToChange(!event.shiftKey);
      return;
    }
    if (event.key !== 'F12' || !symbol || !version || typing) return;
    event.preventDefault();
    const { line, column } = symbol.lookup;
    if (event.shiftKey) app.findReferencesIn(version, line, column);
    else app.goToDefinitionIn(version, line, column);
  }

  function setLayout(split: boolean) {
    app.diffSplit = split;
    void app.saveLayout();
  }
  function setIgnoreWhitespace(ignore: boolean) {
    app.diffIgnoreWhitespace = ignore;
    void app.saveLayout();
  }
  function setWords(marked: boolean) {
    app.diffWords = marked;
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
  //
  // Three kinds of parts of the code are wrapped in a <span> first.
  //   - On a changed row, the parts that differ between the two versions
  //     have the class `diff-word`, while `app.diffWords` is on.
  //   - The uses of the selected name have the class `diff-use`.
  //   - The places the search found have the class `diff-find`, and the one
  //     the search is at has the class `current` as well.
  function htmlOf(row: DiffRow & { kind: 'line' }, column: Column) {
    const fromNew = showsNew(row, column);
    const line = fromNew ? row.next : row.old;
    if (line == null) return ' ';
    let html = (fromNew ? newHtml : oldHtml)[line - 1] ?? '';
    if (row.change && words) {
      const flat = fromNew ? words.new : words.old;
      html = markColumns(html, partsOfLine(flat, line), 'diff-word');
    }
    const uses = usesOn(fromNew, line);
    if (uses) html = markColumns(html, uses, 'diff-use');
    if (findMarks) html = withFound(html, fromNew, line, findMarks);
    else if (pointed?.fromNew === fromNew && pointed.line === line)
      html = markColumns(html, [pointed], 'diff-find current');
    const ending = app.showLineEndings
      ? ((fromNew ? newEnds : oldEnds)[line - 1] ?? null)
      : null;
    return markLine(html, app.showWhitespace, ending);
  }

  // The HTML `html` of line `line` of the new version (`fromNew` true) or of
  // the old version, with the places that `pattern` matches wrapped.
  function withFound(
    html: string,
    fromNew: boolean,
    line: number,
    pattern: RegExp,
  ): string {
    const text = (fromNew ? newLines : oldLines)[line - 1] ?? '';
    const found = partsFound(text, pattern);
    if (!found.length) return html;
    const current = currentMatch;
    const holdsCurrent = current?.fromNew === fromNew && current.line === line;
    if (!holdsCurrent) return markColumns(html, found, 'diff-find');
    const others = found.filter((part) => part.start !== current.start);
    const marked = markColumns(html, others, 'diff-find');
    return markColumns(marked, [current], 'diff-find current');
  }

  // True when the code a row has in a column is a line of the new
  // version, and false when it is a line of the old version.
  //   - The left column of two holds the old version and the right column
  //     the new version.
  //   - In one column, a row holds its line of the new version when it
  //     has one. Only a removed line has none.
  function showsNew(row: DiffRow & { kind: 'line' }, column: Column) {
    if (column === 'new') return true;
    if (column === 'old') return false;
    return row.next != null;
  }

  // The parts of the changed lines that differ, or null while they are
  // not drawn: "Highlight changed words" is off, or the versions were
  // read without them.
  const words = $derived.by(() => {
    if (!app.diffWords) return null;
    return diff?.words ?? null;
  });

  // True when `a` and `b` name the same version of the same file.
  const sameSide = (a: GitSide | null | undefined, b: GitSide | null) =>
    !!a && !!b && a.commit === b.commit && a.path === b.path;

  // Which of the two versions on screen the selected name was selected
  // in: 'old', 'new', or null when no name is selected or it was selected
  // somewhere else.
  const symbolSide = $derived.by((): 'old' | 'new' | null => {
    const version = app.symbol?.version ?? null;
    if (!version || !shownSides) return null;
    if (sameSide(shownSides.new, version)) return 'new';
    if (sameSide(shownSides.old, version)) return 'old';
    return null;
  });
  // The uses of the selected name in the version it was selected in, by
  // line. The uses of one line are in the order of the line. Empty while
  // `symbolSide` is null.
  const usesByLine = $derived.by(() => {
    const byLine = new Map<number, Columns[]>();
    const symbol = app.symbol;
    if (!symbol || !symbolSide) return byLine;
    for (const use of symbol.lookup.occurrences) {
      const part = { start: use.column, end: use.endColumn };
      const onLine = byLine.get(use.line);
      if (onLine) onLine.push(part);
      else byLine.set(use.line, [part]);
    }
    for (const onLine of byLine.values())
      onLine.sort((a, b) => a.start - b.start);
    return byLine;
  });
  // The uses of the selected name on a line of the new version (`fromNew`
  // true) or of the old version, or undefined when there is none.
  function usesOn(fromNew: boolean, line: number): Columns[] | undefined {
    const side = fromNew ? 'new' : 'old';
    if (symbolSide !== side) return undefined;
    return usesByLine.get(line);
  }
  // The position in `rows` of the row for the tick of line `line`, a line
  // of the version the name was selected in. For a line that is folded away
  // it is the row of its fold. It is null for a line that has no tick.
  function rowOfUse(line: number): number | null {
    const inNew = symbolSide === 'new';
    const at = (inNew ? rowsByLine.next : rowsByLine.old)[line];
    if (at === undefined) return null;
    if (inNew || app.diffSplit) return at;
    // The name was selected in the old version, and one column shows both
    // versions. That column shows an unchanged line as a line of the new
    // version, where the uses are not marked (see `showsNew`). So only a
    // removed line has a tick.
    const row = rows[at];
    const isRemoved = row?.kind === 'line' && row.next == null;
    return isRemoved ? at : null;
  }
  // The ticks for the lines that use the selected name. There are none
  // while no name of the two versions is selected.
  const ticksOfUses = $derived.by(() => {
    const symbol = app.symbol;
    if (!symbol || !symbolSide) return [];
    return useTicks(
      usesByLine.keys(),
      rowOfUse,
      rows.length,
      height,
      symbol.lookup.line,
    );
  });

  // ---- Names in the code

  const onMac = $derived(app.info?.platform === 'macos');
  // True when the key that turns a click into "go to definition" is held.
  const followKey = (event: MouseEvent | KeyboardEvent) =>
    onMac ? event.metaKey : event.ctrlKey;

  // The kinds of coloured code that are never a name to follow (see the
  // same list in SourceView.svelte).
  const NOT_A_NAME = '.tk-comment, .tk-string, .tk-operator';

  // A press and a release of the pointer count as a click when the
  // pointer moved at most this many pixels between them.
  const CLICK_SLACK = 3;
  // Where the main button of the pointer was pressed in the code, or null.
  let pressedAt: { x: number; y: number } | null = null;

  // The text node of `holder` that holds the character at `column` of the
  // holder's text, and where in that node the character is. Null when the
  // text is shorter.
  function charAt(holder: Element, column: number): [Text, number] | null {
    const walker = document.createTreeWalker(holder, NodeFilter.SHOW_TEXT);
    let before = 0;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const length = (node as Text).data.length;
      if (column < before + length) return [node as Text, column - before];
      before += length;
    }
    return null;
  }

  // What is under the point (x, y) of the window, when that point is over
  // the code of a row, or null.
  //   - `side` is the version the row's code belongs to in its column, and
  //     `line` the number of the line in that version.
  //   - `text` is the text of the line and `column` the column under the
  //     point.
  //   - `holder` is the element that holds the code.
  function codeAt(x: number, y: number) {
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
    const rowElement = holder?.closest<HTMLElement>('.diff-line');
    const pane = rowElement?.closest<HTMLElement>('.diff-pane');
    if (!node || !holder || !rowElement || !pane || !shownSides) return null;
    const row = rows[Number(rowElement.dataset.row)];
    if (row?.kind !== 'line') return null;
    const fromNew = showsNew(row, pane.dataset.column as Column);
    const side = fromNew ? shownSides.new : shownSides.old;
    const line = fromNew ? row.next : row.old;
    if (!side || line == null) return null;
    // The column is the length of the line's text in front of the point.
    const before = new Range();
    before.setStart(holder, 0);
    before.setEnd(node, offset);
    return {
      side,
      line,
      text: holder.textContent ?? '',
      column: before.toString().length,
      holder,
    };
  }

  // The name under the point (x, y) of the window, or null when the point
  // is not over a name. A word in a comment, text in quotes and a number
  // are not names. The empty space after the end of a line is not part of
  // the line's last word.
  function nameAt(x: number, y: number) {
    const code = codeAt(x, y);
    if (!code) return null;
    const word = wordAt(code.text, code.column);
    if (!word) return null;
    const first = charAt(code.holder, word.start);
    const last = charAt(code.holder, word.end - 1);
    if (!first || !last) return null;
    if (first[0].parentElement?.closest(NOT_A_NAME)) return null;
    const range = new Range();
    range.setStart(first[0], first[1]);
    range.setEnd(last[0], last[1] + 1);
    const box = range.getBoundingClientRect();
    if (x < box.left - 1 || x > box.right + 1) return null;
    return { side: code.side, line: code.line, column: word.start };
  }

  // Handles a click in the code: a press and a release of the main button
  // at one place, with no text selected.
  //   - On a name, the name becomes the selected name. With the key for
  //     "go to definition" held, the view goes to its definition, and
  //     with Alt held too, to its declaration.
  //   - Anywhere else in the code, no name stays selected.
  function onCodeClick(event: MouseEvent) {
    const press = pressedAt;
    pressedAt = null;
    if (!press) return;
    const moved =
      Math.abs(event.clientX - press.x) > CLICK_SLACK ||
      Math.abs(event.clientY - press.y) > CLICK_SLACK;
    const inCode = !!(event.target as Element | null)?.closest('.diff-line');
    if (moved || !inCode) return;
    const name = nameAt(event.clientX, event.clientY);
    if (!name) return app.clearSymbol();
    if (followKey(event))
      app.goToDefinitionIn(name.side, name.line, name.column, event.altKey);
    else app.selectSymbolIn(name.side, name.line, name.column);
  }

  // Opens the menu of a right click in the code. On a name it has "Go to
  // definition", "Go to declaration" for C and C++, and "Find
  // references". On the path of an import it has "Go to file". Anywhere
  // else this view has no menu. ContextMenu.svelte then offers Copy for a
  // right-click on selected text.
  function onMenu(event: MouseEvent) {
    const { clientX: x, clientY: y } = event;
    const items: MenuItem[] = [];
    const code = codeAt(x, y);
    const imported = code ? importAt(code.text, code.column) : null;
    if (code && imported) {
      const { side, line } = code;
      items.push({
        label: 'Go to file',
        action: () =>
          void app.goToImport(side.path, line, imported.specifier, x, y, side),
      });
    }
    const name = imported ? null : nameAt(x, y);
    if (name) {
      const { side, line, column } = name;
      items.push({
        label: 'Go to definition',
        action: () => void app.goToDefinitionIn(side, line, column),
      });
      if (hasPrototypes(side.path))
        items.push({
          label: 'Go to declaration',
          action: () => void app.goToDefinitionIn(side, line, column, true),
        });
      items.push({
        label: 'Find references',
        action: () => void app.findReferencesIn(side, line, column),
      });
    }
    if (!items.length) return;
    const selected = window.getSelection()?.toString();
    if (selected) {
      items.push('separator');
      items.push({
        label: 'Copy',
        action: () => navigator.clipboard.writeText(selected),
      });
    }
    app.openMenu(event, items);
  }

  // Scrolls to a line of one of the two versions when the app asks for it
  // (`app.diffReveal`), and highlights its row for a moment. The app asks
  // when the user opens a place of the selected name that is in a version
  // on screen here. `revealed` is the number of the last request that was
  // handled. It starts at the number of the request that was there before
  // this view came on screen, which is not for this view.
  //
  // A request can be for one change tab only (`tab` of `app.diffReveal`): the
  // user chose a line in the results of the search in the changed lines, and
  // the tab is opened to show it. The request is then there before this view
  // is, so `revealed` starts one below its number.
  const isForThisTab = (tab: string | null) =>
    tab != null && tab === entry?.key;
  let revealed = untrack(() => {
    const ask = app.diffReveal;
    if (!ask) return 0;
    return isForThisTab(ask.tab) ? ask.n - 1 : ask.n;
  });
  // The characters that are marked since such a request, or null. The mark
  // goes away with a press in the code, with Escape, and when other versions
  // are shown.
  let pointed = $state<DiffMatch | null>(null);
  async function reveal(fromNew: boolean, line: number) {
    await showLine(fromNew, line);
    await tick();
    if (pointed) scrollToMark();
  }
  $effect(() => {
    const ask = app.diffReveal;
    const shown = shownSides;
    if (!ask || ask.n === revealed || !shown) return;
    if (ask.tab != null && !isForThisTab(ask.tab)) return;
    const inNew = sameSide(shown.new, ask.version);
    const inOld = sameSide(shown.old, ask.version);
    if (!inNew && !inOld) return;
    revealed = ask.n;
    untrack(() => {
      pointed = null;
      if (ask.mark)
        pointed = {
          fromNew: inNew,
          line: ask.line,
          start: ask.column,
          end: ask.endColumn,
        };
      if (ask.tab != null) app.diffReveal = { ...ask, tab: null };
      void reveal(inNew, ask.line);
    });
  });

  // The position in `rows` of the row that shows line `line` of the new
  // version (`fromNew` true) or of the old version, or -1 when no row
  // shows it, which is so while the line is folded away.
  function rowOfLine(fromNew: boolean, line: number): number {
    return rows.findIndex((row) => {
      if (row.kind !== 'line') return false;
      return (fromNew ? row.next : row.old) === line;
    });
  }

  // The position in `rows` of the row that shows line `line` of the new
  // version (`fromNew` true) or of the old version. If the line is folded
  // away, its fold is opened first. The answer is -1 when neither version
  // has the line.
  async function unfoldedRow(fromNew: boolean, line: number): Promise<number> {
    const at = rowOfLine(fromNew, line);
    if (at >= 0) return at;
    const block = blocks.findIndex((one) => {
      if (one.kind !== 'same') return false;
      const from = fromNew ? one.next : one.old;
      return line >= from && line < from + one.lines;
    });
    if (block < 0) return -1;
    opened = new Set([...opened, block]);
    await tick();
    return rowOfLine(fromNew, line);
  }

  // Scrolls to line `line` of the new version (`fromNew` true) or of the
  // old version, and highlights its row for a moment. A line that is
  // folded away is shown first, with the other lines of its fold.
  async function showLine(fromNew: boolean, line: number) {
    const at = await unfoldedRow(fromNew, line);
    if (at < 0) return;
    scrollTo(topFor(at));
    flashRow(at);
  }
  const now = () => Math.floor(Date.now() / 1000);

  // The lines the user selected in the code, and where the bar that offers
  // to discuss them is in the window. Null while no line is selected.
  let picked = $state<{ lines: ChangeLines; place: BarPlace } | null>(null);
  // True from a press of the main button in the code until its release.
  let selecting = false;

  // The position in `rows` of the row that holds `node`, or null when
  // `node` is not inside a row of code.
  function rowOf(node: Node | null): number | null {
    const element = node instanceof Element ? node : node?.parentElement;
    const line = element?.closest<HTMLElement>('.diff-line');
    return line?.dataset.row != null ? Number(line.dataset.row) : null;
  }

  // Called a moment after the pointer is released after a press in the
  // code (see the `mouseup` handler of the window). If text is selected
  // now, the bar that offers to discuss its lines appears at the right
  // edge of the code, level with the first selected row (see
  // $lib/select-bar). A selection that ends in front of the first character
  // of a row covers nothing of that row, so the row is not counted.
  //
  // If no text is selected, the press and the release were a click, which
  // `onCodeClick` handles.
  function onSelected(event: MouseEvent) {
    const selection = window.getSelection();
    const nothingSelected = !selection || selection.isCollapsed;
    if (nothingSelected) {
      picked = null;
      return onCodeClick(event);
    }
    pressedAt = null;
    if (!selection.rangeCount || !diff) return void (picked = null);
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
    const code = codeArea?.getBoundingClientRect() ?? {
      top: 0,
      right: window.innerWidth,
      bottom: window.innerHeight,
    };
    const row = codeArea?.querySelector(`.diff-line[data-row="${start}"]`);
    const rowTop = row?.getBoundingClientRect().top ?? null;
    picked = {
      lines,
      place: selectBarPlace(code, rowTop, window.innerWidth),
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
    pointed = null;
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
  //   - `compared` is the two branches, for a file that differs between
  //     two branches, and otherwise null. The bar then has the link "all
  //     files" as well, which lists the files that differ between them.
  //   - `rest` is the text after the links.
  //   - `more` is the rest of the commit message, or an empty text.
  const what = $derived.by(() => {
    if (entry?.compare) {
      const { base, head, sinceSplit } = entry.compare;
      const notes = [changeNote(entry.file)];
      if (sinceSplit) notes.unshift('changes since the branches parted');
      return {
        title: comparedLabel(head.name, base.name),
        commits: [],
        pending: false,
        compared: entry.compare,
        rest: notes.filter(Boolean).join(' · '),
        more: '',
      };
    }
    if (entry) {
      const note = changeNote(entry.file);
      return {
        title: entry.commit
          ? entry.summary || shortHash(entry.commit)
          : 'Uncommitted changes',
        commits: entry.commit ? [entry.commit] : [],
        pending: !entry.commit,
        compared: null,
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
        compared: null,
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
      compared: null,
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
    // `onSelected` reads the selection a moment after the release. A click
    // on selected code removes that selection, but the browser does so
    // only after this event, and the bar must not come back for a
    // selection that is about to go.
    if (event.button === 0) setTimeout(() => onSelected(event));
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
        {#if what.compared}
          {@const { base, head, sinceSplit } = what.compared}
          <button
            class="diff-hash words tip-start"
            data-tip="List every file that differs between these branches"
            onclick={() =>
              app.showComparison(base.refname, head.refname, sinceSplit)}
            >all files</button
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
      <div class="diff-switch" role="group" aria-label="Changed words">
        <button
          class="tip-end"
          class:on={app.diffWords}
          aria-pressed={app.diffWords}
          aria-label="Highlight changed words"
          data-tip="Highlight changed words"
          onclick={() => setWords(!app.diffWords)}
          ><Icon name="changed-words" /></button
        >
      </div>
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
        bind:this={codeArea}
        onmousedown={(event) => {
          selecting = event.button === 0;
          if (event.button !== 0) return;
          picked = null;
          pointed = null;
          pressedAt = { x: event.clientX, y: event.clientY };
        }}
        oncontextmenu={onMenu}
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
        {#if finding}
          <div class="diff-find-holder">
            <FindBar
              bind:query={findQuery}
              bind:matchCase={findCase}
              bind:input={findInput}
              label="Find in this diff"
              count={findCount(findIndex, matches.length)}
              canStep={matches.length > 0}
              onnext={findNext}
              onkey={onFindKey}
              onclose={() => (finding = false)}
            />
          </div>
        {/if}
        {#if findTicks.length}
          <!-- The ticks of the places the search found. A press on one does
               not move the keyboard focus, so that Enter in the box of the
               search still goes to the next place. -->
          <div class="diff-ticks">
            {#each findTicks as tick (tick.top)}
              <button
                class="diff-tick found"
                style:top="{tick.top}px"
                aria-label="Go to match {tick.index + 1}"
                onmousedown={(event) => {
                  event.stopPropagation();
                  event.preventDefault();
                }}
                onclick={() => showMatch(tick.index)}
              ></button>
            {/each}
          </div>
        {/if}
        {#if ticksOfUses.length}
          <!-- The ticks of the lines that use the selected name. With the
               class `left`, the strip ends at the right edge of the left
               column. -->
          <div
            class="diff-ticks"
            class:left={app.diffSplit && symbolSide === 'old'}
          >
            {#each ticksOfUses as tick (tick.line)}
              <button
                class="diff-tick use"
                class:selected={tick.selected}
                style:top="{tick.top}px"
                aria-label="Go to the use on line {tick.line}"
                onmousedown={(event) => event.stopPropagation()}
                onclick={() => showLine(symbolSide === 'new', tick.line)}
              ></button>
            {/each}
          </div>
        {/if}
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
    style:right="{picked.place.right}px"
    style:top="{picked.place.top}px"
  >
    <span class="what">{changeLinesLabel(picked.lines)}</span>
    <button class="btn small primary" onclick={discussPicked}>Discuss</button>
  </div>
{/if}
