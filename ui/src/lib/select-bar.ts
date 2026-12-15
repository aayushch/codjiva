// Where the bar that offers to discuss or visualise selected lines is put
// (the `.select-bar` of SourceView.svelte, LargeSourceView.svelte and
// DiffView.svelte). Kept apart from the components so it can be tested.
//
// The bar is at the right edge of the code and level with the first
// selected line. Lines of code start at the left edge and few reach the
// right one, so the bar seldom covers code there, and the selected lines
// stay readable while it is on screen.

// How far the right edge of the bar is from the right edge of the code, in
// pixels. The ticks at the right edge of a code view are inside this room:
// the widest lane of them ends 53 pixels from the edge (`.source-tick.level`
// in app-extra.css).
export const BAR_GAP = 60;

// The height of the bar in pixels, as `.select-bar` in app-extra.css gives
// it: buttons of 22 pixels, 2 pixels of padding above and below, and a
// border of 1 pixel.
export const BAR_HEIGHT = 28;

// The least distance in pixels between the bar and the upper and the lower
// edge of the code.
const EDGE = 4;

// A box of the window, in pixels from its top-left corner.
export type Box = { top: number; right: number; bottom: number };

// The place of the bar, for `position: fixed`: `right` is the distance of
// its right edge from the right edge of the window, and `top` the distance
// of its upper edge from the top of the window.
export type BarPlace = { right: number; top: number };

// The place of the bar for a selection.
//   - `code` is the box of the element that shows the code.
//   - `lineTop` is the upper edge of the first selected line, in pixels
//     from the top of the window. It is null when that line is not in the
//     page, because the selection started above the lines that are drawn.
//   - `windowWidth` is the width of the window.
//   - `scrollBar` is the width of what lies over the right edge of the
//     code, such as its scroll bar.
//
// The bar is level with the first selected line while that line is in
// view. When the line is above the view, or not in the page, the bar is at
// the upper edge of the code. It is never lower than the lower edge of the
// code allows.
export function selectBarPlace(
  code: Box,
  lineTop: number | null,
  windowWidth: number,
  scrollBar = 0,
): BarPlace {
  const highest = code.top + EDGE;
  const lowest = code.bottom - BAR_HEIGHT - EDGE;
  let top = lineTop ?? highest;
  if (top > lowest) top = lowest;
  if (top < highest) top = highest;
  return { right: windowWidth - code.right + scrollBar + BAR_GAP, top };
}
