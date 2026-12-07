<script lang="ts" generics="Row extends { index: number }">
  import { untrack, type Snippet } from 'svelte';

  // Works out a scroll position for a view that wraps its lines
  // (LargeSourceView.svelte and LogFilterView.svelte with "Wrap" on).
  //
  // Such a view counts its scroll position in lines: a position of
  // `(index + part) * lineHeight` pixels means that the line with that
  // index is the first one in view, and that `part` of its height, a
  // number from 0 to 1, is above the top edge of the view. A wrapped line
  // can be several rows tall, and the view knows the height of a line only
  // once the line is laid out. So the view cannot work out by itself which
  // position shows a certain line at a certain height.
  //
  // This component answers that question for the last line of `rows`: at
  // which position does that line end `room` pixels below the top edge of
  // the view? It lays out `rows` in an element that is not visible and has
  // the width of the view, adds up their heights from the last row upward
  // until they fill `room` pixels, and calls `onTop` with the position.
  // When all rows together are less than `room` pixels tall, the position
  // is that of the first row.
  //
  //   - `rows` are the lines to lay out, in the order of the file, and
  //     `row` draws one of them as the view draws it. The parent passes
  //     enough rows to fill `room` pixels: a row is at least `lineHeight`
  //     pixels tall.
  //   - `layout` is any value that changes when the rows would be laid out
  //     differently although `rows` is the same, such as the width of the
  //     view. The heights are measured again when it changes.
  let {
    rows,
    room,
    lineHeight,
    layout,
    row,
    onTop,
  }: {
    rows: Row[];
    room: number;
    lineHeight: number;
    layout: unknown;
    row: Snippet<[Row]>;
    onTop: (top: number) => void;
  } = $props();

  let holder: HTMLDivElement | undefined = $state();

  $effect(() => {
    void layout;
    const [lines, wanted, unit] = [rows, room, lineHeight];
    if (!holder || !lines.length) return;
    const drawn = holder.children;
    let filled = 0;
    let top = lines[0].index * unit;
    for (let at = drawn.length - 1; at >= 0; at--) {
      const tall = (drawn[at] as HTMLElement).offsetHeight;
      filled += tall;
      if (filled < wanted) continue;
      top = (lines[at].index + (filled - wanted) / tall) * unit;
      break;
    }
    untrack(() => onTop(top));
  });
</script>

<div class="wrap-probe" aria-hidden="true" bind:this={holder}>
  {#each rows as one (one.index)}{@render row(one)}{/each}
</div>
