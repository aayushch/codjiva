<script lang="ts">
  import { placeText, type CaretPlace } from '$lib/caret-place';

  // Shows where the caret of a view of a file is, in small numbers in the
  // bottom right corner of that view. SourceView.svelte and
  // LargeSourceView.svelte render it inside their `.source-frame` element,
  // over the code, while they have a place to show.
  //
  // The element never takes the pointer, so a click on it is a click on the
  // code under it. Its background lets a little of the code under it show
  // (`.source-place` in app-extra.css).
  //
  // The props:
  //   - `place` is the place to show (see `placeText` for what it says).
  //   - `right` is how many pixels at the right edge of `.source-frame`
  //     are taken by something the numbers must not cover: a scroll bar
  //     that has room of its own, or the strip of the ticks.
  //   - `bottom` is the same for the bottom edge.
  let {
    place,
    right = 0,
    bottom = 0,
  }: { place: CaretPlace; right?: number; bottom?: number } = $props();
</script>

<div
  class="source-place"
  style:--taken-right="{right}px"
  style:--taken-bottom="{bottom}px"
>
  {placeText(place)}
</div>
