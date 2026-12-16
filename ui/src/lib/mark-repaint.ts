// Makes the browser draw a line of code again when the marks on it change.
//
// SourceView.svelte and LargeSourceView.svelte mark text in the code: the
// places a search found, the uses of the selected name, and others. They
// do it with the CSS Custom Highlight API (`CSS.highlights`). `MarkRepaint`
// is told which marks each line has. It compares that with the marks the
// lines had before, and repaints the lines where the two differ.
//
// TODO: delete this file, its test and its uses in the two views when every
// system the app supports has a WebKit without the bug described here. The
// oldest supported macOS is `minimumSystemVersion` in
// src-tauri/tauri.conf.json. On Linux the app uses WebKitGTK, which has the
// same engine.
//
// Where the bug comes from. The app's window is drawn by the WebKit of the
// user's system, so the app cannot ship a version that has the bug fixed.
// When a mark is added or removed, WebKit has to draw that part of the page
// again. Some versions draw too little of it:
//   - Some versions draw only the box of the letters again. At the default
//     size of the code that box is 18 pixels tall. The background of a mark
//     is as tall as the row, which is 20 pixels, because of the empty box
//     in `.source-text::before` (app-extra.css). The top and the bottom
//     pixel of the mark stay on the screen, as a line above the word and a
//     line below it. A mark that grows while the user types a search is
//     taller in its first letters than in its last ones.
//   - Some versions draw nothing again when a mark is removed with
//     `CSS.highlights.delete`. The whole mark stays on the screen. WebKit
//     621 does this.
// WebKit 626 and 627 do not have the bug. They also draw the block around
// the text again, see `Highlight::repaintRange` in
// https://github.com/WebKit/WebKit/blob/main/Source/WebCore/Modules/highlight/Highlight.cpp
//
// Why this code is needed. A page has no command that repaints an element.
// WebKit does repaint a whole element when its background changes. So this
// code gives the element of the line a background picture that cannot be
// seen. The element is as tall as the row, so the whole mark is drawn
// again.
//
// A line of code must not have a background picture in the style sheet,
// because the picture set here takes its place. A background colour is not
// affected.
//
// The screenshots of the browser tests draw the whole page again, so they
// never show this bug. It can only be seen in a window on a system whose
// WebKit has it.

/** The columns of a line that a mark covers. */
interface MarkedColumns {
  column: number;
  endColumn: number;
}

export class MarkRepaint {
  // The marks of each line as a text, for the lines that have marks. Two
  // equal texts mean the same marks on the same columns.
  //   - `drawn`: the marks at the last call of `repaint`.
  //   - `next`: the marks that `add` was told about since then.
  // Both hold only lines that were in the page, so their size does not
  // depend on the length of the file.
  private drawn = new Map<HTMLElement, string>();
  private next = new Map<HTMLElement, string>();
  private angle = 0;

  /** Notes that the line `row` has the mark `name` on these columns. */
  add(row: HTMLElement, name: string, { column, endColumn }: MarkedColumns) {
    const marks = this.next.get(row) ?? '';
    this.next.set(row, `${marks}${name}:${column}-${endColumn};`);
  }

  /** Repaints each line whose marks are not the ones it had at the last
      call. It is called once after `add` was called for every mark in the
      page. A line that `add` was not called for has no marks. */
  repaint() {
    const before = this.drawn;
    const now = this.next;
    this.drawn = now;
    this.next = new Map();

    const changed: HTMLElement[] = [];
    for (const [row, marks] of now) {
      if (before.get(row) !== marks) changed.push(row);
    }
    for (const row of before.keys()) {
      if (!now.has(row)) changed.push(row);
    }
    if (!changed.length) return;

    // The browser repaints an element only if its style differs from the
    // style it was last drawn with. The angle of the gradient is different
    // at every call, so this also holds when the marks of a line change
    // several times before the browser draws.
    this.angle = (this.angle + 1) % 360;
    const picture = `linear-gradient(${this.angle}deg, transparent, transparent)`;
    for (const row of changed) row.style.backgroundImage = picture;
  }
}
