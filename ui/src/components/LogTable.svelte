<script lang="ts">
  import {
    api,
    type ColumnStats,
    type SyntaxInfo,
    type TableFilter,
    type TableInfo,
    type TableOp,
    type TableRecord,
    type TableRow,
    type TableView,
  } from '$lib/ipc';
  import { nextSearchTicket } from '$lib/source-file';
  import { app } from '$lib/state/app.svelte';
  import { tick, untrack } from 'svelte';

  // The table of the log view: the entries of a log as rows, and their
  // fields as columns. LargeSourceView.svelte shows this component in
  // place of the lines of the file while the Table button of the log bar
  // is on.
  //
  // The `record` part of the syntax of the file says how a line is
  // divided into fields. The core does that work (see `TableInfo` in
  // ipc/types.ts), and this component asks for the rows in the page.
  //
  // A picture of the file. The table covers the lines the file had when
  // the table was opened. While the file grows, the bar above the table
  // says how many lines were added since, and the Refresh button takes
  // them in. The rows do not move by themselves, so a sorted or filtered
  // table stays as the user reads it.
  //
  // What the user can do.
  //   - A click on the name of a column sorts by it: first rising, then
  //     falling, then in the order of the file again.
  //   - The Σ button of a column shows what the column holds: how many
  //     different values, the most frequent ones, and for numbers the
  //     least, the greatest, the mean and three percentiles. A click on a
  //     value there adds a filter for it.
  //   - "Add a filter" adds a filter by hand, and the box searches the
  //     first line of every entry.
  //   - A click on a row shows all fields of the entry and all its lines
  //     under the table.
  //   - A click on the number of a row shows its line in the file.
  //   - Dragging the line at the right edge of the name of a column
  //     makes the column wider or narrower. While that line has the
  //     keyboard focus, the left and the right arrow key do the same, one
  //     character at a time, and five with Shift. The widths belong to
  //     this view of the table, as the order of the columns does.
  //   - Dragging the name of a column to another place moves the column
  //     there. Alt with the left or the right arrow key does the same,
  //     one place at a time, for the column whose name has the keyboard
  //     focus. The order belongs to this view of the table. The syntax is
  //     not changed, and a table that is opened anew has the order of
  //     the syntax.
  //
  // Props.
  //   - `relPath` and `stamp` name the file as the core knows it.
  //   - `syntax` is the syntax of the file. It has a `record` part.
  //   - `lines` is how many lines the file has now.
  //   - `lineHeight` and `fontSize` are those of the lines of the file,
  //     in pixels.
  //   - `paused` is true while the lines of the file are on screen in
  //     place of the table. The table then takes no room, and keeps its
  //     filters, its sort and its place for when it is shown again.
  //   - `ask` asks for a filter: only the rows whose column named
  //     `ask.column` has the value `ask.value`. The info panel of the log
  //     view sets it when the user clicks a value there. `ask.n` is
  //     another number for every such click.
  //   - `onOpen` is called with the number of a line when the user clicks
  //     the number of a row.
  let {
    relPath,
    stamp,
    syntax,
    lines,
    lineHeight,
    fontSize,
    paused = false,
    ask = null,
    onOpen,
  }: {
    relPath: string;
    stamp: string;
    syntax: SyntaxInfo;
    lines: number;
    lineHeight: number;
    fontSize: number;
    paused?: boolean;
    ask?: { n: number; column: string; value: string } | null;
    onOpen: (line: number) => void;
  } = $props();

  // How many rows are asked of the core at once, and how many blocks of
  // rows are kept.
  const BLOCK = 100;
  const KEPT_BLOCKS = 30;
  const OVERSCAN = 10;
  // The tallest page of rows, as in LogFilterView.svelte.
  const PAGE_LIMIT = 8_000_000;

  const OPS: [TableOp, string][] = [
    ['is', 'is'],
    ['isNot', 'is not'],
    ['contains', 'contains'],
    ['excludes', 'does not contain'],
    ['greater', 'is greater than'],
    ['less', 'is less than'],
  ];
  const opName = (op: TableOp) => OPS.find(([id]) => id === op)![1];

  // What the core said when the table was opened, and why it could not
  // be opened.
  let info = $state.raw<TableInfo | null>(null);
  let problem = $state('');
  // Goes up when the user asks for the lines that were added.
  let refreshed = $state(0);

  // Which rows are shown, and in which order.
  let sort = $state<TableView['sort']>(null);
  let filters = $state<TableFilter[]>([]);
  let search = $state('');
  const view = $derived<TableView>({ sort, filters, search });

  // Opens the table for another file, another syntax, and on Refresh.
  $effect(() => {
    const id = syntax.id;
    void [relPath, stamp, syntax.version, refreshed];
    let cancelled = false;
    api
      .tableOpen(relPath, stamp, id)
      .then((opened) => {
        if (cancelled) return;
        // Filters and a sort for columns the table no longer has would
        // name other columns now.
        const before = untrack(() => info);
        const same =
          before &&
          before.columns.map((one) => one.name).join('\n') ===
            opened.columns.map((one) => one.name).join('\n');
        if (!same) {
          sort = null;
          filters = [];
          widths = [];
          order = [];
        }
        info = opened;
        problem = '';
        opens++;
      })
      .catch((error) => {
        if (cancelled) return;
        info = null;
        problem = [error?.message, error?.detail].filter(Boolean).join(' ');
      });
    return () => {
      cancelled = true;
    };
  });
  // Goes up whenever the table was opened, so that its rows are read
  // again.
  let opens = $state(0);

  // The rows that were read, in blocks of BLOCK rows. `viewTicket` is
  // the ticket of the reading that worked out the rows of the view.
  let blocks = new Map<number, TableRow[]>();
  let asking = new Set<number>();
  let shownView = '';
  let total = $state(0);
  let working = $state(true);
  let drawn = $state(0);
  // The width of each column in characters. It is worked out from the
  // first rows (`measureColumns`), and the user can change it by dragging
  // the right edge of the name of a column (`startSize`).
  let widths = $state<number[]>([]);

  // Works out the rows of the view whenever the view changes or the table
  // was opened. A change of the search box waits a moment.
  $effect(() => {
    const wanted = JSON.stringify([opens, view]);
    const asked = $state.snapshot(view) as TableView;
    if (!info) return;
    let cancelled = false;
    working = true;
    const timer = setTimeout(() => {
      api
        .tableRows(relPath, asked, 0, BLOCK, nextSearchTicket())
        .then((page) => {
          if (cancelled || !page.done) return;
          blocks = new Map([[0, page.rows]]);
          asking = new Set();
          shownView = wanted;
          total = page.total;
          working = false;
          top = 0;
          if (viewport) viewport.scrollTop = 0;
          if (untrack(() => widths.length) === 0) measureColumns(page.rows);
          drawn++;
        })
        .catch((error) => {
          if (cancelled) return;
          working = false;
          app.fail(error);
        });
    }, 150);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  });

  // Gives each column the width it starts with: one that fits its name
  // with its two buttons and the values of `rows`, between 8 and 60
  // characters. Three characters of each width are the room around the
  // text of a cell.
  function measureColumns(rows: TableRow[]) {
    const columns = untrack(() => info)?.columns ?? [];
    widths = columns.map((column, at) => {
      let most = column.name.length + 5;
      for (const row of rows) most = Math.max(most, row.cells[at]?.length ?? 0);
      return Math.min(60, Math.max(8, most + 3));
    });
  }

  let viewport = $state<HTMLDivElement>();
  let height = $state(0);
  let top = $state(0);
  const rowHeight = $derived(lineHeight + 2);
  const fullHeight = $derived(total * rowHeight);
  const pageHeight = $derived(Math.min(fullHeight, PAGE_LIMIT));
  const bodyHeight = $derived(Math.max(0, height - rowHeight - 6));
  const ratio = $derived(
    pageHeight > bodyHeight && fullHeight > pageHeight
      ? (fullHeight - bodyHeight) / (pageHeight - bodyHeight)
      : 1,
  );
  const mostTop = $derived(Math.max(0, fullHeight - bodyHeight));
  const first = $derived(Math.max(0, Math.floor(top / rowHeight) - OVERSCAN));
  const last = $derived(
    Math.min(total, Math.ceil((top + bodyHeight) / rowHeight) + OVERSCAN),
  );
  const shown = $derived.by(() => {
    void drawn;
    const rows: { index: number; row: TableRow | undefined }[] = [];
    for (let index = first; index < last; index++)
      rows.push({
        index,
        row: blocks.get(Math.floor(index / BLOCK))?.[index % BLOCK],
      });
    return rows;
  });

  // Reads the blocks of the rows in the page that are not there.
  $effect(() => {
    void drawn;
    if (working || last <= first) return;
    const wanted = shownView;
    const asked = untrack(() => $state.snapshot(view)) as TableView;
    const [from, to] = [
      Math.floor(first / BLOCK),
      Math.floor((last - 1) / BLOCK),
    ];
    for (let block = from; block <= to; block++) {
      if (blocks.has(block) || asking.has(block)) continue;
      asking.add(block);
      // The rows of this view are kept in the core, so nothing is read
      // again and the ticket stops no other reading.
      api
        .tableRows(relPath, asked, block * BLOCK, BLOCK, 0)
        .then((page) => {
          if (wanted !== shownView || !page.done) return;
          asking.delete(block);
          blocks.set(block, page.rows);
          for (const oldest of blocks.keys()) {
            if (blocks.size <= KEPT_BLOCKS) break;
            blocks.delete(oldest);
          }
          drawn++;
        })
        .catch(() => {
          if (wanted === shownView) asking.delete(block);
        });
    }
  });

  let ownTop = -1;
  function measure() {
    if (!viewport) return;
    height = viewport.clientHeight;
    const native = viewport.scrollTop;
    if (native !== ownTop) {
      top = Math.min(mostTop, native * ratio);
      ownTop = -1;
    }
  }
  function onWheel(event: WheelEvent) {
    if (ratio === 1 || Math.abs(event.deltaX) > Math.abs(event.deltaY)) return;
    event.preventDefault();
    top = Math.max(0, Math.min(top + event.deltaY, mostTop));
    ownTop = Math.round(top / ratio);
    if (viewport) viewport.scrollTop = ownTop;
  }
  $effect(() => {
    if (!viewport) return;
    const observer = new ResizeObserver(measure);
    observer.observe(viewport);
    return () => observer.disconnect();
  });

  // Adds the filter the info panel asked for (`ask`), once the table is
  // open, unless the table has that filter already.
  let asked = 0;
  $effect(() => {
    if (!ask || !info || ask.n === asked) return;
    asked = ask.n;
    const { value } = ask;
    const column = info.columns.findIndex((one) => one.name === ask.column);
    if (column < 0) return;
    untrack(() => {
      const has = filters.some(
        (one) =>
          one.column === column && one.op === 'is' && one.value === value,
      );
      if (!has) filters = [...filters, { column, op: 'is', value }];
    });
  });

  // The order in which the columns are shown: the index of each column
  // in `info.columns`, from left to right. It is empty until the user
  // moves a column, and the columns are then in the order of the syntax.
  let order = $state<number[]>([]);
  const places = $derived(
    info && order.length === info.columns.length
      ? order
      : (info?.columns ?? []).map((_, at) => at),
  );
  // Puts column `column` in front of the column that is at place `to`
  // now, or after the last column when `to` is the number of columns.
  function moveColumn(column: number, to: number) {
    const from = places.indexOf(column);
    if (from < 0 || to === from || to === from + 1) return;
    const rest = places.filter((one) => one !== column);
    rest.splice(to > from ? to - 1 : to, 0, column);
    order = rest;
  }

  // The column the user is dragging by its name.
  //   - `column` is its index in `info.columns`.
  //   - `startX` is where the pointer was pressed. The drag begins when
  //     the pointer is 6 pixels from there, so a click still sorts.
  //   - `to` is the place the column would be put at if it were let go
  //     now (see `moveColumn`), or null before the drag began.
  let drag = $state.raw<{
    column: number;
    startX: number;
    to: number | null;
  } | null>(null);
  // True after a drag, until the click that ends it has been ignored or
  // the pointer is pressed on a name again.
  let dragged = false;
  let head = $state<HTMLDivElement>();
  function startDrag(event: PointerEvent, column: number) {
    if (event.button !== 0) return;
    dragged = false;
    drag = { column, startX: event.clientX, to: null };
    (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
  }
  function moveDrag(event: PointerEvent) {
    if (!drag || !head) return;
    if (drag.to == null && Math.abs(event.clientX - drag.startX) < 6) return;
    // The place is that of the first column whose middle is right of the
    // pointer.
    const cells = [...head.querySelectorAll<HTMLElement>('.tbl-th[data-col]')];
    let to = cells.findIndex((cell) => {
      const box = cell.getBoundingClientRect();
      return event.clientX < box.left + box.width / 2;
    });
    if (to < 0) to = cells.length;
    drag = { ...drag, to };
  }
  function endDrag() {
    if (drag?.to != null) {
      moveColumn(drag.column, drag.to);
      dragged = true;
    }
    drag = null;
  }
  // Changing the width of a column.
  //
  // The least width of a column in characters. A column that is narrower
  // has no room for the handle that makes it wider again.
  const LEAST_WIDTH = 4;
  // How many pixels one character of the table is wide. The column of
  // line numbers is `gutter` characters wide, so its width on screen
  // gives the answer for the font and the size the table is drawn in.
  function pixelsPerCharacter(): number {
    const numbers = head?.querySelector('.tbl-th.num');
    const width = numbers?.getBoundingClientRect().width ?? 0;
    return width > 0 ? width / gutter : 8;
  }
  // Gives column `column` the width `width` in characters, but not less
  // than `LEAST_WIDTH`. Nothing happens before the first rows are there,
  // because the columns have no widths until then.
  function setWidth(column: number, width: number) {
    if (!widths.length) return;
    const next = [...widths];
    next[column] = Math.max(LEAST_WIDTH, Math.round(width * 10) / 10);
    widths = next;
  }
  // The width column `column` has on screen, in characters. For the last
  // column this can be more than `widths` says, because the last column
  // also takes the room the other columns leave.
  function widthOnScreen(handle: HTMLElement): number {
    const cell = handle.parentElement;
    if (!cell) return LEAST_WIDTH;
    return cell.getBoundingClientRect().width / pixelsPerCharacter();
  }
  // The column whose handle the user is dragging: its index in
  // `info.columns`, where the pointer was pressed, the width the column
  // had then in characters, and how many pixels a character is wide.
  let sizing = $state.raw<{
    column: number;
    startX: number;
    start: number;
    perCharacter: number;
  } | null>(null);
  function startSize(event: PointerEvent, column: number) {
    if (event.button !== 0) return;
    event.preventDefault();
    const handle = event.currentTarget as HTMLElement;
    sizing = {
      column,
      startX: event.clientX,
      start: widthOnScreen(handle),
      perCharacter: pixelsPerCharacter(),
    };
    handle.setPointerCapture(event.pointerId);
  }
  function moveSize(event: PointerEvent) {
    if (!sizing) return;
    const moved = (event.clientX - sizing.startX) / sizing.perCharacter;
    setWidth(sizing.column, sizing.start + moved);
  }
  // The left and the right arrow key on a handle that has the keyboard
  // focus.
  function onSizeKey(event: KeyboardEvent, column: number) {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    event.stopPropagation();
    const step =
      (event.shiftKey ? 5 : 1) * (event.key === 'ArrowLeft' ? -1 : 1);
    const now = widthOnScreen(event.currentTarget as HTMLElement);
    setWidth(column, Math.round(now) + step);
  }

  // Alt with an arrow key moves the column one place. The browser takes
  // the keyboard focus from a button whose column is moved, so the button
  // is given the focus again.
  async function onHeadKey(event: KeyboardEvent, column: number) {
    if (!event.altKey) return;
    const from = places.indexOf(column);
    const button = event.currentTarget as HTMLElement;
    if (event.key === 'ArrowLeft' && from > 0) moveColumn(column, from - 1);
    else if (event.key === 'ArrowRight' && from < places.length - 1)
      moveColumn(column, from + 2);
    else return;
    event.preventDefault();
    await tick();
    button.focus();
  }

  // A click on the name of a column: rising, then falling, then the
  // order of the file. The click that ends a drag does nothing.
  function clickHead(column: number) {
    if (dragged) return void (dragged = false);
    sortBy(column);
  }

  function sortBy(column: number) {
    if (sort?.column !== column) sort = { column, descending: false };
    else if (!sort.descending) sort = { column, descending: true };
    else sort = null;
  }

  // The filter the user is writing, or null while the form is closed.
  let adding = $state<TableFilter | null>(null);
  function addFilter() {
    if (!adding) return;
    filters = [...filters, adding];
    adding = null;
  }

  // What a column holds, while its panel is open: the index of the
  // column, and the answer of the core once it has arrived.
  let stats = $state.raw<{ column: number; data: ColumnStats | null } | null>(
    null,
  );
  function openStats(column: number) {
    if (stats?.column === column) return void (stats = null);
    stats = { column, data: null };
    const asked = $state.snapshot(view) as TableView;
    api
      .tableStats(relPath, asked, column, nextSearchTicket())
      .then((data) => {
        if (stats?.column === column && data.done) stats = { column, data };
      })
      .catch((error) => {
        stats = null;
        app.fail(error);
      });
  }
  // The panel is for the rows of one view.
  $effect(() => {
    void [view, opens];
    stats = null;
  });

  // A number of a column as text: a point in time for a column of the
  // type 'time', and at most three decimals otherwise.
  function shownNumber(column: number, value: number): string {
    if (info?.columns[column]?.type === 'time')
      return new Date(value).toISOString().replace('T', ' ').replace('Z', '');
    return value.toLocaleString('en-US', { maximumFractionDigits: 3 });
  }

  // The row whose entry is shown under the table, and that entry.
  let picked = $state.raw<TableRow | null>(null);
  let record = $state.raw<TableRecord | null>(null);
  function pick(row: TableRow) {
    if (picked?.row === row.row) return void (picked = null);
    picked = row;
    record = null;
    api
      .tableRecord(relPath, row.row)
      .then((answer) => {
        if (picked?.row === row.row) record = answer;
      })
      .catch(() => {});
  }
  $effect(() => {
    void opens;
    picked = null;
  });

  // The width of the column of line numbers in characters: the digits of
  // the greatest number, one character in front and two behind.
  const gutter = $derived(String(info?.lines ?? 1).length + 3);
  // The widths of the grid, in the order the columns are shown. The last
  // column that is shown takes the room that is left.
  const template = $derived(
    `${gutter}ch ` +
      places
        .map((column, at) => {
          const width = widths[column] ?? 8;
          return at === places.length - 1
            ? `minmax(${width}ch, 1fr)`
            : `${width}ch`;
        })
        .join(' '),
  );
  const added = $derived(info ? Math.max(0, lines - info.lines) : 0);
  // How many rows the view shows, and of how many when a filter or the
  // search leaves rows out.
  const countText = $derived.by(() => {
    if (working || !info) return 'Reading…';
    const rows = `${total.toLocaleString('en-US')} ${total === 1 ? 'row' : 'rows'}`;
    return total === info.rows
      ? rows
      : `${rows} of ${info.rows.toLocaleString('en-US')}`;
  });
</script>

<div
  class="log-table"
  class:paused
  style:--source-font-size="{fontSize}px"
  style:--tbl-row="{rowHeight}px"
  style:--tbl-cols={template}
>
  <div class="tbl-bar">
    <input
      class="tbl-search"
      aria-label="Search the rows"
      placeholder="Search the rows"
      spellcheck="false"
      autocomplete="off"
      bind:value={search}
      onkeydown={(event) => event.stopPropagation()}
    />
    {#each filters as filter, at (at)}
      <span class="tbl-chip"
        >{info?.columns[filter.column]?.name}
        {opName(filter.op)} “{filter.value}”<button
          class="tbl-chip-x"
          aria-label="Remove the filter {info?.columns[filter.column]
            ?.name} {opName(filter.op)} {filter.value}"
          onclick={() => (filters = filters.filter((_, other) => other !== at))}
          >×</button
        ></span
      >
    {/each}
    <button
      class="tbl-button"
      disabled={!info}
      onclick={() =>
        (adding = adding ? null : { column: 0, op: 'is', value: '' })}
      >Add a filter</button
    >
    <span class="spacer"></span>
    {#if info}
      <span class="tbl-count">{countText}</span>
    {/if}
    {#if added}
      <span class="tbl-added"
        >{added.toLocaleString('en-US')} new {added === 1
          ? 'line'
          : 'lines'}</span
      >
    {/if}
    <button
      class="tbl-button"
      data-tip="Take in the lines that were added to the file"
      onclick={() => refreshed++}>Refresh</button
    >
  </div>
  {#if adding}
    {@const form = adding}
    <div class="tbl-form">
      <select
        class="tbl-select"
        aria-label="The column of the filter"
        bind:value={form.column}
      >
        {#each info?.columns ?? [] as column, at (column.name)}
          <option value={at}>{column.name}</option>
        {/each}
      </select>
      <select
        class="tbl-select"
        aria-label="How the filter compares"
        bind:value={form.op}
      >
        {#each OPS as [id, name] (id)}
          <option value={id}>{name}</option>
        {/each}
      </select>
      <input
        class="tbl-search"
        aria-label="The value of the filter"
        spellcheck="false"
        bind:value={form.value}
        onkeydown={(event) => {
          event.stopPropagation();
          if (event.key === 'Enter') addFilter();
          if (event.key === 'Escape') adding = null;
        }}
      />
      <button class="tbl-button" onclick={addFilter}>Add</button>
      <button class="tbl-button" onclick={() => (adding = null)}>Cancel</button>
    </div>
  {/if}
  {#if problem}
    <div class="source-note" role="alert">{problem}</div>
  {:else if info}
    {#each info.problems as one (one)}
      <div class="tbl-problem">{one}</div>
    {/each}
    <div
      class="tbl-scroll"
      bind:this={viewport}
      onscroll={measure}
      onwheel={onWheel}
    >
      <div class="tbl-head" bind:this={head}>
        <span class="tbl-th num">#</span>
        {#each places as at, place (at)}
          {@const column = info.columns[at]}
          <span
            class="tbl-th"
            class:dragging={drag?.to != null && drag.column === at}
            class:drop-before={drag?.to === place}
            class:drop-after={place === places.length - 1 &&
              drag?.to === places.length}
            data-col={at}
          >
            <button
              class="tbl-sort"
              aria-label="Sort by {column.name}"
              onpointerdown={(event) => startDrag(event, at)}
              onpointermove={moveDrag}
              onpointerup={endDrag}
              onpointercancel={() => (drag = null)}
              onkeydown={(event) => onHeadKey(event, at)}
              onclick={() => clickHead(at)}
              >{column.name}{#if sort?.column === at}<span class="tbl-arrow"
                  >{sort.descending ? '▼' : '▲'}</span
                >{/if}</button
            ><button
              class="tbl-sigma"
              class:on={stats?.column === at}
              class:tip-end={place > 0}
              aria-label="What the column {column.name} holds"
              data-tip="What this column holds"
              onclick={() => openStats(at)}>Σ</button
            >
            <!-- The handle that changes the width of the column. -->
            <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
            <span
              class="tbl-resize"
              class:on={sizing?.column === at}
              class:last={place === places.length - 1}
              role="separator"
              aria-orientation="vertical"
              aria-label="Change the width of the column {column.name}"
              aria-valuenow={Math.round(widths[at] ?? 0)}
              tabindex="0"
              onpointerdown={(event) => startSize(event, at)}
              onpointermove={moveSize}
              onpointerup={() => (sizing = null)}
              onpointercancel={() => (sizing = null)}
              onkeydown={(event) => onSizeKey(event, at)}
            ></span>
          </span>
        {/each}
      </div>
      <div class="tbl-sizer" style:height="{pageHeight}px">
        <div
          class="tbl-rows"
          style:top="{first * rowHeight - top + top / ratio}px"
        >
          {#each shown as { index, row } (index)}
            <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
            <div
              class="tbl-row"
              class:picked={!!row && picked?.row === row.row}
              data-row={index}
              onclick={() => row && pick(row)}
            >
              {#if row}
                <button
                  class="tbl-td num"
                  aria-label="Show line {row.line} in the file"
                  data-tip="Show this line in the file"
                  onclick={(event) => {
                    event.stopPropagation();
                    onOpen(row.line);
                  }}>{row.line}</button
                >
                {#each places as at, place (at)}
                  <span class="tbl-td"
                    >{row.cells[
                      at
                    ]}{#if place === places.length - 1 && row.more}<span
                        class="tbl-more">+{row.more}</span
                      >{/if}</span
                  >
                {/each}
              {/if}
            </div>
          {/each}
        </div>
      </div>
    </div>
    {#if stats}
      {@const column = stats.column}
      {@const data = stats.data}
      <div class="tbl-panel" aria-label="What the column holds">
        <div class="tbl-panel-head">
          <span class="tbl-panel-name">{info.columns[column]?.name}</span>
          <button
            class="tbl-chip-x"
            aria-label="Close"
            onclick={() => (stats = null)}>×</button
          >
        </div>
        {#if !data}
          <div class="tbl-panel-line">Reading the file…</div>
        {:else}
          <div class="tbl-panel-line">
            {data.count.toLocaleString('en-US')} rows with a value ·
            {data.distinct.toLocaleString('en-US')} different ·
            {data.missing.toLocaleString('en-US')} without
          </div>
          {#if data.numbers}
            {@const numbers = data.numbers}
            <dl class="tbl-numbers">
              {#each [['least', numbers.min], ['mean', numbers.mean], ['50%', numbers.p50], ['95%', numbers.p95], ['99%', numbers.p99], ['greatest', numbers.max]] as [name, value] (name)}
                <dt>{name}</dt>
                <dd>{shownNumber(column, value as number)}</dd>
              {/each}
            </dl>
          {/if}
          <div class="tbl-top">
            {#each data.top as [value, count] (value)}
              <button
                class="tbl-top-row"
                data-tip="Show only the rows with this value"
                onclick={() =>
                  (filters = [...filters, { column, op: 'is', value }])}
                ><span class="tbl-top-value">{value || '(empty)'}</span><span
                  class="tbl-top-count">{count.toLocaleString('en-US')}</span
                ><span
                  class="tbl-top-bar"
                  style:width="{(100 * count) / Math.max(1, data.count)}%"
                ></span></button
              >
            {/each}
          </div>
        {/if}
      </div>
    {/if}
    {#if picked}
      {@const row = picked}
      <div class="tbl-detail" aria-label="The entry of the log">
        <div class="tbl-panel-head">
          <span class="tbl-panel-name">Line {row.line}</span>
          <button
            class="tbl-chip-x"
            aria-label="Close the entry"
            onclick={() => (picked = null)}>×</button
          >
        </div>
        <dl class="tbl-fields">
          {#each places as at (at)}
            <dt>{info.columns[at].name}</dt>
            <dd>{row.cells[at]}</dd>
          {/each}
        </dl>
        <pre class="tbl-text">{record?.text ?? ''}</pre>
      </div>
    {/if}
  {/if}
</div>
