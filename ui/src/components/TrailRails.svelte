<script lang="ts">
  import type { TrailRow } from '$lib/trail';

  // What a list of the code trail draws in front of the name of a stop that
  // is under a file: a small square for the stop, and the lines that join
  // the square to the stops around it, as in a tree view.
  // TrailPanel.svelte and TrailDialog.svelte use it for every row except
  // the rows of the files the user opened. `trailRows` in lib/trail.ts
  // gives each row its `level`, `start`, `more` and `lines`, and the style
  // sheet says under `.trail-rails` what each class draws.
  //
  // `row` is the row the lines are drawn for. `below` is the row the list
  // shows directly below it, or undefined when `row` is the last row.
  let { row, below }: { row: TrailRow; below: TrailRow | undefined } = $props();

  // The square of a stop is set in by this many steps at most, so that the
  // text of the row still has room in a narrow list. A row with a greater
  // level is drawn at this level, and the lines of the levels that are not
  // drawn are left out.
  const MAX_LEVEL = 10;

  // Whether a line goes from the square of this row down to the row below
  // it. A row at MAX_LEVEL or deeper leaves the line out when the row below
  // starts a branch, because that branch is drawn in the same column as
  // this row and has no line of its own to meet it.
  const lineDown = $derived(
    row.more && !(row.level >= MAX_LEVEL && below?.start),
  );
</script>

<span class="trail-rails" aria-hidden="true">
  {#each { length: Math.min(row.level, MAX_LEVEL) }, at (at)}
    <span
      class="trail-rail"
      class:branch={row.start && at === row.level - 1}
      class:through={row.lines[at]}
    ></span>
  {/each}
  <span class="trail-rail stop" class:from={!row.start} class:more={lineDown}
  ></span>
</span>
