// The drag of a file tab, which the rows of file tabs share (FileTabs.svelte).
//
// There are two rows while the editor area is split, one for each side. The
// row the drag started in follows the pointer and writes `now`. The row the
// pointer is over draws the line that shows where the tab would be put, and
// that can be the other row.

import type { Side } from '$lib/tabs';

class TabDrag {
  // The drag that is going on, or null.
  //   - `path` is the path of the dragged tab, and `from` the side whose row
  //     the drag started in.
  //   - `x` is where the pointer is, in pixels from the left edge of the
  //     window's page area.
  //   - `side` is the side whose row the tab would be put in. `to` is the
  //     index in that row of the tab it would be in front of, or the number
  //     of tabs in the row for its end.
  now = $state.raw<{
    path: string;
    from: Side;
    x: number;
    side: Side;
    to: number;
  } | null>(null);
  // The element of the row of each side, or null while that row is not in the
  // page.
  rows: [HTMLElement | null, HTMLElement | null] = [null, null];
}

export const tabDrag = new TabDrag();
