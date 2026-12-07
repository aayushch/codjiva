<script lang="ts">
  import {
    api,
    type FilterRow,
    type FilterSpec,
    type FilterSummary,
    type SyntaxInfo,
  } from '$lib/ipc';
  import { layeredHtml, paintLook } from '$lib/line-paint';
  import { nextSearchTicket } from '$lib/source-file';
  import { tick, untrack } from 'svelte';
  import WrapProbe from './WrapProbe.svelte';

  // The lines of a log that match the filter of the log view.
  // LargeSourceView.svelte shows this component in place of the lines of
  // the file while a filter is on.
  //
  // The core finds the lines (`api.fileFilter`) and keeps them. This
  // component asks for the rows in the page (`api.fileFilterRows`), some
  // hundred at a time, and keeps the rows it was given last.
  //
  // A file that grows. LargeSourceView.svelte follows the file and gives
  // its size as `bytes`. When `bytes` changes, the filter is asked for
  // again, and the core reads only the lines that were added. The rows
  // this component holds stay, because lines are only added after them.
  //
  // Props.
  //   - `relPath` and `stamp` name the file as the core knows it.
  //   - `spec` is what the filter looks for.
  //   - `syntax` is the line syntax of the file, or null. Its rules give
  //     the rows their colours.
  //   - `lineHeight` and `fontSize` are those of the lines of the file,
  //     in pixels.
  //   - `following` is true while the view keeps to its end as the file
  //     grows. Scrolling to the end sets it, and scrolling away clears it.
  //   - With `wrap` true, a row that is wider than the view is drawn on as
  //     many rows of text as it needs, and the view does not scroll
  //     sideways (see "Wrapped rows" below).
  //   - `onOpen` is called with the number of a line when the user clicks
  //     that number.
  //   - `onSummary` is called with what the core says of the filter, or
  //     with the reason a pattern cannot be read.
  let {
    relPath,
    stamp,
    bytes,
    spec,
    syntax,
    lineHeight,
    fontSize,
    following = $bindable(false),
    wrap,
    onOpen,
    onSummary,
  }: {
    relPath: string;
    stamp: string;
    bytes: number;
    spec: FilterSpec;
    syntax: SyntaxInfo | null;
    lineHeight: number;
    fontSize: number;
    following?: boolean;
    wrap: boolean;
    onOpen: (line: number) => void;
    onSummary: (summary: FilterSummary | null, problem: string) => void;
  } = $props();

  // How many rows are asked of the core at once.
  const BLOCK = 200;
  // The most blocks of rows that are kept.
  const KEPT_BLOCKS = 24;
  // How many rows above and below the view are drawn.
  const OVERSCAN = 20;
  // A page cannot be taller than some tens of millions of pixels. A view
  // with more rows than fit in PAGE_LIMIT pixels is drawn in a page of
  // that height, and its scroll position is scaled (see `ratio`).
  const PAGE_LIMIT = 8_000_000;

  // The filter and the file as one text. Rows that were read for another
  // text are not used.
  const key = $derived(
    JSON.stringify([relPath, stamp, spec, syntax?.id, syntax?.version]),
  );

  let viewport = $state<HTMLDivElement>();
  // The element that holds the rows in the page.
  let rowsElement = $state<HTMLDivElement>();
  let height = $state(0);
  // How many rows the filter shows, and how many lines the file has.
  let total = $state(0);
  let width = $state(1);
  // True until the core has answered for the filter that is on now.
  let searching = $state(true);
  // The rows that were read, in blocks of BLOCK rows, by the number of
  // the block. `drawn` goes up whenever a block arrived.
  let blocks = new Map<number, FilterRow[]>();
  let asking = new Set<number>();
  let blocksKey = '';
  let drawn = $state(0);
  // How far the view is scrolled, in pixels of all rows together.
  let top = $state(0);

  const fullHeight = $derived(total * lineHeight);

  // Wrapped rows. With `wrap` true the scroll position `top` stays
  // `(index + part) * lineHeight` pixels, as without wrapping. It then
  // means that the row with that index is the first one in view
  // (`topRow`), and that `part` of its height, a number from 0 to 1, is
  // above the top edge of the view. The height of a wrapped row is known
  // only once it is laid out.
  //   - The rows in the page are placed by the effect below `anchor`,
  //     which measures the first row in view after each change.
  //   - WrapProbe.svelte works out `endTop`, the position at which the
  //     last row ends at the bottom edge of the view. The view scrolls no
  //     further than that.
  let endTop = $state(0);
  // How far the view can scroll, as a height in pixels of all rows: that
  // height less the height of the view is the last scroll position
  // (`mostTop`). With wrapping it is taken from `endTop`. `endTop` is
  // never less than the last scroll position without wrapping, which is
  // used until the last rows are measured.
  const rangeHeight = $derived(
    wrap ? Math.max(endTop, fullHeight - height, 0) + height : fullHeight,
  );
  const pageHeight = $derived(Math.min(rangeHeight, PAGE_LIMIT));
  // How many pixels of all rows one pixel of the scroll bar stands for.
  // It is 1 unless the rows are taller than PAGE_LIMIT.
  const ratio = $derived(
    pageHeight > height && rangeHeight > pageHeight
      ? (rangeHeight - height) / (pageHeight - height)
      : 1,
  );
  const mostTop = $derived(Math.max(0, rangeHeight - height));
  const first = $derived(Math.max(0, Math.floor(top / lineHeight) - OVERSCAN));
  const last = $derived(
    Math.min(total, Math.ceil((top + height) / lineHeight) + OVERSCAN),
  );

  const topRow = $derived(
    Math.min(Math.max(0, Math.floor(top / lineHeight)), Math.max(0, total - 1)),
  );
  const topPart = $derived(Math.min(1, Math.max(0, top / lineHeight - topRow)));
  // What the effect below measured of the row `topRow` when the rows are
  // wrapped: which row it was (`row`), how far its top edge is from the
  // top edge of `.log-filter-rows` (`top`), and how tall it is (`height`),
  // both in pixels.
  let anchor = $state({ row: -1, top: 0, height: 0 });
  // How wide the view is, in pixels, as `measure` saw it last. Wrapped
  // rows are measured again when it changes.
  let viewWidth = $state(0);
  // How far the top edge of `.log-filter-rows` is from the top edge of
  // `.log-filter-sizer`, in pixels. `top / ratio` is the scroll position
  // of the element.
  //   - Without wrapping, the rows in the page are at their distance from
  //     the first row, moved by the difference between the scroll
  //     position of the element and `top`.
  //   - With wrapping, the row `topRow` is at the top edge of the view,
  //     moved up by the part of its height that `topPart` says.
  const rowsTop = $derived(
    wrap
      ? top / ratio - anchor.top - topPart * anchor.height
      : first * lineHeight - top + top / ratio,
  );
  // Measures the row `topRow` whenever the rows in the page, the scroll
  // position or the width of the view changed, while the rows are wrapped.
  $effect(() => {
    if (!wrap) return;
    void shown;
    void viewWidth;
    void topPart;
    const row = topRow;
    const drawnRow = rowsElement?.children[row - first] as
      HTMLElement | undefined;
    if (!drawnRow) return;
    const now = {
      row,
      top: drawnRow.offsetTop,
      height: drawnRow.offsetHeight,
    };
    untrack(() => {
      if (
        anchor.row !== now.row ||
        anchor.top !== now.top ||
        anchor.height !== now.height
      )
        anchor = now;
    });
  });
  // The last rows of the filter, for WrapProbe.svelte: as many as fill the
  // view when each is one row of text tall, which is the least a row can
  // be. A row that has not arrived has no `row`.
  const endRows = $derived.by(() => {
    void drawn;
    const rows: { index: number; row: FilterRow | undefined }[] = [];
    if (!wrap) return rows;
    const lines = Math.ceil(height / lineHeight) + 1;
    for (let index = Math.max(0, total - lines); index < total; index++)
      rows.push({
        index,
        row: blocks.get(Math.floor(index / BLOCK))?.[index % BLOCK],
      });
    return rows;
  });
  // The view keeps to its end while `following` is true. With wrapped rows
  // the end is known once the last rows are measured.
  $effect(() => {
    void endTop;
    if (wrap && following) untrack(toEnd);
  });

  // The width of the longest row that has been in the page, in pixels,
  // and the file, the filter, the syntax and the font size it was measured
  // for (`for`, which holds the value of `widestFor`). The width is 0
  // while no row has been wider than the view. The size of the file is
  // not part of `for`, so the width is kept while a log grows.
  // `.log-filter-sizer` is at least `leastWidth` pixels wide, so the view
  // can scroll as far sideways as that row needs after the row has left
  // the page. Without it the room to scroll sideways would shrink when a
  // long row leaves the page, and the rows in view would move sideways.
  let widest = $state({ for: '', width: 0 });
  const widestFor = $derived(
    JSON.stringify([relPath, spec, syntax?.id, fontSize]),
  );
  // A width that was measured for another value of `widestFor` is not
  // used.
  const leastWidth = $derived(widest.for === widestFor ? widest.width : 0);
  // Measures the rows in the page whenever they change.
  // `.log-filter-rows` is as wide as its longest row, and never narrower
  // than `.log-filter-sizer`, which is as wide as the view or
  // `leastWidth`. So a width greater than both of those is the width of a
  // row.
  $effect(() => {
    void shown;
    const [view, holder, now] = [viewport, rowsElement, widestFor];
    if (!view || !holder) return;
    const least = untrack(() => leastWidth);
    const drawn = holder.offsetWidth;
    if (drawn > Math.max(least, view.clientWidth))
      widest = { for: now, width: drawn };
  });

  // Asks the core for the filter whenever the filter, the syntax or the
  // size of the file changes. A change of the filter waits a moment, so
  // that the file is not read for every letter the user types.
  let askedKey = '';
  $effect(() => {
    const wanted = key;
    void bytes;
    const other = wanted !== askedKey;
    let cancelled = false;
    if (other) searching = true;
    const timer = setTimeout(
      () => {
        const ticket = nextSearchTicket();
        api
          .fileFilter(relPath, stamp, spec, ticket, syntax?.id)
          .then((summary) => {
            if (cancelled || !summary.done) return;
            const before = untrack(() => total);
            if (wanted !== blocksKey) {
              blocks = new Map();
              asking = new Set();
              blocksKey = wanted;
              top = 0;
              if (viewport) viewport.scrollTop = 0;
            } else {
              // The block that held the last rows can have more rows now.
              for (const block of [...blocks.keys()])
                if (block >= Math.floor(before / BLOCK)) blocks.delete(block);
            }
            askedKey = wanted;
            total = summary.total;
            width = String(summary.lines).length;
            searching = false;
            drawn++;
            onSummary(summary, '');
            if (untrack(() => following)) void tick().then(toEnd);
          })
          .catch((error) => {
            if (cancelled) return;
            searching = false;
            total = 0;
            onSummary(
              null,
              [error?.message, error?.detail].filter(Boolean).join(' '),
            );
          });
      },
      other ? 150 : 0,
    );
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  });

  // The rows in the page. A row that has not arrived has no `row`.
  const shown = $derived.by(() => {
    void drawn;
    const rows: { index: number; row: FilterRow | undefined }[] = [];
    for (let index = first; index < last; index++)
      rows.push({
        index,
        row: blocks.get(Math.floor(index / BLOCK))?.[index % BLOCK],
      });
    return rows;
  });

  // Reads the blocks of the rows in the page that are not there, and with
  // wrapped rows also the blocks of the last rows, which WrapProbe.svelte
  // measures (`endRows`).
  $effect(() => {
    void drawn;
    if (searching || last <= first) return;
    const wanted = blocksKey;
    const [from, to] = [
      Math.floor(first / BLOCK),
      Math.floor((last - 1) / BLOCK),
    ];
    const needed = new Set<number>();
    for (let block = from; block <= to; block++) needed.add(block);
    for (const { index } of endRows) needed.add(Math.floor(index / BLOCK));
    for (const block of needed) {
      if (blocks.has(block) || asking.has(block)) continue;
      asking.add(block);
      api
        .fileFilterRows(relPath, stamp, spec, block * BLOCK, BLOCK, syntax?.id)
        .then((rows) => {
          if (wanted !== blocksKey) return;
          asking.delete(block);
          blocks.delete(block);
          blocks.set(block, rows);
          // The block that was read longest ago is dropped.
          for (const oldest of blocks.keys()) {
            if (blocks.size <= KEPT_BLOCKS) break;
            blocks.delete(oldest);
          }
          drawn++;
        })
        .catch(() => {
          if (wanted === blocksKey) asking.delete(block);
        });
    }
  });

  // Takes over where the element is scrolled to. `ownTop` is the scroll
  // position this component set itself, which is not read back, because
  // it stands for a place that the scaled position cannot name exactly.
  let ownTop = -1;
  function measure() {
    if (!viewport) return;
    height = viewport.clientHeight;
    viewWidth = viewport.clientWidth;
    const native = viewport.scrollTop;
    if (native !== ownTop) {
      top = Math.min(mostTop, native * ratio);
      ownTop = -1;
    }
    // The browser rounds the scroll position to whole pixels, and with
    // wrapped rows one pixel of it can be many pixels of a tall row. A
    // position within a pixel of the last one counts as the last one, so
    // that the last row ends exactly at the bottom edge of the view.
    if (wrap && top >= mostTop - 1) top = mostTop;
    following = top >= mostTop - 1;
  }

  // Scrolls so that the view is `to` pixels into all rows.
  function scrollTo(to: number) {
    if (!viewport) return;
    top = Math.max(0, Math.min(to, mostTop));
    ownTop = Math.round(top / ratio);
    viewport.scrollTop = ownTop;
  }
  const toEnd = () => scrollTo(fullHeight);

  // In a view that is scaled, one notch of the wheel would move many
  // screens. The wheel therefore moves the view by its own distance.
  function onWheel(event: WheelEvent) {
    if (ratio === 1) return;
    event.preventDefault();
    scrollTo(top + event.deltaY);
    following = top >= mostTop - 1;
  }

  $effect(() => {
    if (!viewport) return;
    const observer = new ResizeObserver(measure);
    observer.observe(viewport);
    return () => observer.disconnect();
  });
  // The parent turned Follow on.
  $effect(() => {
    if (following) untrack(() => void tick().then(toEnd));
  });

  // The HTML of a row: its text with the places of the syntax and the
  // places that match the filter.
  const htmlOf = (row: FilterRow) =>
    layeredHtml(row.text, row.paint, syntax?.paints ?? [], row.spans) || ' ';
  const lookOf = (row: FilterRow) => {
    const paint = syntax?.paints[row.rule - 1];
    return paint ? paintLook(paint, 'row') : null;
  };
</script>

<div
  class="log-filter"
  style:--source-font-size="{fontSize}px"
  style:--source-line-height="{lineHeight}px"
  bind:this={viewport}
  onscroll={measure}
  onwheel={onWheel}
>
  {#if !searching && total === 0}
    <div class="source-note">No line matches.</div>
  {:else}
    <div
      class="log-filter-sizer"
      class:wrap
      style:height="{pageHeight}px"
      style:min-width="{wrap ? 0 : leastWidth}px"
    >
      <div
        class="log-filter-rows"
        class:wrap
        style:top="{rowsTop}px"
        bind:this={rowsElement}
      >
        {#each shown as { index, row } (index)}
          {@const look = row ? lookOf(row) : null}
          <div
            class="flt-row {look?.classes ?? ''}"
            style={look?.style || undefined}
            data-row={index}
          >
            {#if row}<button
                class="flt-num"
                style:width="{width + 2}ch"
                aria-label="Show line {row.line} in the file"
                data-tip="Show this line in the file"
                onclick={() => onOpen(row.line)}>{row.line}</button
              ><span class="flt-text">{@html htmlOf(row)}</span>{/if}
          </div>
        {/each}
      </div>
      {#if wrap}
        <!-- The rows WrapProbe.svelte measures (see "Wrapped rows"). They
             have the number and the text of a row of the page, so they
             wrap where that row wraps. -->
        {#snippet probeRow(one: { index: number; row: FilterRow | undefined })}
          <div class="flt-row">
            {#if one.row}<span class="flt-num" style:width="{width + 2}ch"
                >{one.row.line}</span
              ><span class="flt-text">{@html htmlOf(one.row)}</span>{/if}
          </div>
        {/snippet}
        <WrapProbe
          rows={endRows}
          room={height}
          {lineHeight}
          layout="{viewWidth} {fontSize} {width}"
          row={probeRow}
          onTop={(top) => (endTop = top)}
        />
      {/if}
    </div>
  {/if}
</div>
