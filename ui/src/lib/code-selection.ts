// The code the user has selected in a source view, as places of the text.
// SourceView.svelte and LargeSourceView.svelte use it for the keys that
// delete, replace, cut or paste over selected code.
//
// The lines in the page. `rows` is the element that holds them. Each line is a
// `.source-line` with its number in `data-line`, and its code is in the
// `.source-text` inside it.

// A place in the text: the line, counted from 1, and how many characters of
// that line are in front of it.
export type CodePlace = { line: number; col: number };
export type CodeRange = { from: CodePlace; to: CodePlace };

// What the functions here need to know of the lines.
//   - `lengthOf` gives how many characters a line has.
//   - `hidden` gives how many characters the page has in front of the first
//     character of a line that the text of the line does not have (see
//     `marksBefore` in SourceView.svelte). Without it, there are none.
export type CodeLines = {
  lengthOf: (line: number) => number;
  hidden?: (line: number) => number;
};

// The place of a point of the page that is inside a line, or null for any
// other point.
//
// The browser can put an end of the selection on a part of a line that is not
// its code. A drag that ends at the start of a line, for example, often ends
// on its line number.
//   - A point in front of the code, such as on the number, is the start of
//     the line.
//   - A point behind the code is the end of the line.
function placeIn(
  rows: HTMLElement,
  lines: CodeLines,
  node: Node | null,
  offset: number,
): CodePlace | null {
  const element = node instanceof Element ? node : node?.parentElement;
  const row = element?.closest<HTMLElement>('.source-line');
  const holder = row?.querySelector('.source-text');
  if (!node || !holder || !row || !rows.contains(row)) return null;
  const line = Number(row.dataset.line);
  const length = lines.lengthOf(line);
  if (!holder.contains(node)) {
    const code = new Range();
    code.selectNodeContents(holder);
    const isInFront = code.comparePoint(node, offset) < 0;
    return { line, col: isInFront ? 0 : length };
  }
  const before = new Range();
  before.setStart(holder, 0);
  before.setEnd(node, offset);
  const col = before.toString().length - (lines.hidden?.(line) ?? 0);
  return { line, col: Math.min(Math.max(0, col), length) };
}

// Undoes the selection WebKit makes by itself on a right-click.
//
// WebKit on macOS selects the word under the pointer when the user
// right-clicks text, between the press of the button and the `contextmenu`
// event. That selection cannot be cancelled. In the code it would make the
// menu offer Cut and Copy for a word the user never selected, and Paste
// would replace that word instead of going where the user clicked.
//
// `pressed` is called on the press of the right button, and keeps what was
// selected then. `undo` is called when the menu is about to open.
//   - When the right button was pressed since the last menu, and the
//     selection changed since that press, it selects again what was
//     selected at the press, or nothing when nothing was.
//   - When the menu opens without such a press, as from the keyboard,
//     nothing is changed.
export class RightClickSelection {
  // What was selected at the last press of the right button: a range, or
  // null when nothing was. Undefined when the button was not pressed since
  // the last menu.
  private before: Range | null | undefined = undefined;

  pressed() {
    const selection = window.getSelection();
    const hasRange = !!selection?.rangeCount && !selection.isCollapsed;
    this.before = hasRange ? selection!.getRangeAt(0).cloneRange() : null;
  }

  undo() {
    const before = this.before;
    this.before = undefined;
    const selection = window.getSelection();
    if (before === undefined || !selection) return;
    const now = selection.rangeCount ? selection.getRangeAt(0) : null;
    if (!now || selection.isCollapsed) return;
    const same =
      !!before &&
      now.compareBoundaryPoints(Range.START_TO_START, before) === 0 &&
      now.compareBoundaryPoints(Range.END_TO_END, before) === 0;
    if (same) return;
    selection.removeAllRanges();
    if (before) selection.addRange(before);
  }
}

// True when `place` is inside `range`, its two ends included.
export function isWithin(place: CodePlace, range: CodeRange): boolean {
  const before = (a: CodePlace, b: CodePlace) =>
    a.line < b.line || (a.line === b.line && a.col <= b.col);
  return before(range.from, place) && before(place, range.to);
}

// The places where the selection of the page starts and ends in the code, or
// null when no code is selected.
//
// When a selection ends at the start of a line, the line break above that line
// is part of it, so no empty line is left when the code is deleted. For an end
// that is in no line, the selection starts with the first line after it, or
// ends with the last line in front of it.
export function selectedCode(
  rows: HTMLElement,
  lines: CodeLines,
): CodeRange | null {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || !selection.rangeCount) return null;
  const range = selection.getRangeAt(0);
  if (!range.intersectsNode(rows)) return null;

  let from = placeIn(rows, lines, range.startContainer, range.startOffset);
  let to = placeIn(rows, lines, range.endContainer, range.endOffset);
  if (!from || !to) {
    let firstAfter: CodePlace | null = null;
    let lastBefore: CodePlace | null = null;
    for (const row of rows.querySelectorAll<HTMLElement>('.source-line')) {
      const holder = row.querySelector('.source-text');
      if (!holder) continue;
      const line = Number(row.dataset.line);
      const code = new Range();
      code.selectNodeContents(holder);
      const startsAfter =
        code.compareBoundaryPoints(Range.START_TO_START, range) >= 0;
      const endsBefore =
        code.compareBoundaryPoints(Range.END_TO_END, range) <= 0;
      if (startsAfter) firstAfter ??= { line, col: 0 };
      if (endsBefore) lastBefore = { line, col: lines.lengthOf(line) };
    }
    from ??= firstAfter;
    to ??= lastBefore;
  }
  if (!from || !to) return null;
  const isEmpty =
    from.line > to.line || (from.line === to.line && from.col >= to.col);
  return isEmpty ? null : { from, to };
}

// The point of the page at a place of the text, or null while its line is not
// in the page.
function pointAt(
  rows: HTMLElement,
  lines: CodeLines,
  { line, col }: CodePlace,
): { node: Node; offset: number } | null {
  const holder = rows.querySelector(
    `.source-line[data-line="${line}"] .source-text`,
  );
  if (!holder) return null;
  let left = col + (lines.hidden?.(line) ?? 0);
  const walker = document.createTreeWalker(holder, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const length = node.textContent?.length ?? 0;
    if (left <= length) return { node, offset: left };
    left -= length;
  }
  return { node: holder, offset: holder.childNodes.length };
}

// One end of a selection: its place in the text, and the point of the page it
// is at. `node` is null while the line of the end is not in the page.
type End = { place: CodePlace; node: Node | null };

// The selection of one source view, kept as places of the text.
//
// The browser knows a selection only by points of the page. It loses an end of
// the selection in two cases, and moves that end to another place of the page.
//   - The line of the end leaves the page, because only the lines in view and
//     a few around them are in it. That happens when the user scrolls while
//     or after they select a long stretch of code.
//   - The line of the end is drawn again, for example with its colours.
// This class remembers where in the text both ends are. After lines were drawn
// it selects the right code in the page again: up to the edge of the lines in
// the page when an end is further away.
//
// The anchor is the end where the selection began, and the focus is the end the
// user moves.
//
// The browser may lay the page out when its selection is read. So no function
// here is called while the lines of the page are being replaced.
export class HeldSelection {
  private ends: { anchor: End; focus: End } | null = null;
  // True when the anchor is the place where the pointer was pressed (`press`).
  // It is then not read from the browser.
  private isPressed = false;

  // `rows` gives the element that holds the lines in the page.
  constructor(
    private readonly rows: () => HTMLElement | undefined,
    private readonly lines: CodeLines,
  ) {}

  // Forgets the selection: a press of the pointer starts another one, the text
  // changed, or another file is shown.
  forget() {
    this.ends = null;
    this.isPressed = false;
  }

  // The pointer was pressed at `place`, where a drag would begin.
  //
  // The line can be drawn again before the pointer moves or while it does. The
  // browser then goes on with the start of the line as the anchor. So the
  // anchor of a drag stays at `place`, and is corrected in the page.
  press(place: CodePlace) {
    const rows = this.rows();
    const node = rows && pointAt(rows, this.lines, place)?.node;
    if (!node) return this.forget();
    this.ends = { anchor: { place, node }, focus: { place, node } };
    this.isPressed = true;
  }

  // Remembers the whole text as selected. `last` is the place of its end.
  holdAll(last: CodePlace) {
    this.isPressed = false;
    this.ends = {
      anchor: { place: { line: 1, col: 0 }, node: null },
      focus: { place: last, node: null },
    };
  }

  // True while a selection is remembered. Both ends are at one place between a
  // press of the pointer and the first movement of a drag, and nothing is
  // selected then.
  get isHeld(): boolean {
    if (!this.ends) return false;
    const [a, b] = [this.ends.anchor.place, this.ends.focus.place];
    return a.line !== b.line || a.col !== b.col;
  }

  // True while an end of the selection is not in the page, so that the
  // selection of the browser is only a part of it.
  get reachesOut(): boolean {
    return !!this.ends && !(this.ends.anchor.node && this.ends.focus.node);
  }

  // The code that is selected, or null when none is.
  range(): CodeRange | null {
    const rows = this.rows();
    if (!rows) return null;
    if (!this.reachesOut || !this.ends) return selectedCode(rows, this.lines);
    const [a, b] = [this.ends.anchor.place, this.ends.focus.place];
    const isForward = a.line < b.line || (a.line === b.line && a.col < b.col);
    const [from, to] = isForward ? [a, b] : [b, a];
    const isEmpty = from.line === to.line && from.col === to.col;
    return isEmpty ? null : { from, to };
  }

  // Called when the browser reports that the selection of the page changed.
  // `dragging` is true while the user selects code with the pointer.
  //   - An end that is not in the page stays where it was. The browser has it
  //     at the edge of the lines in the page.
  //   - The focus follows the pointer during a drag.
  //   - When something outside the code was selected, the selection of the
  //     code is forgotten.
  changed(dragging: boolean) {
    const rows = this.rows();
    const selection = window.getSelection();
    if (!rows || !selection) return this.forget();
    if (selection.rangeCount) {
      const range = selection.getRangeAt(0);
      if (!range.intersectsNode(rows)) return this.forget();
    }
    if (this.reachesOut && !dragging) return;
    if (selection.isCollapsed && !dragging) return this.forget();
    const read = this.read(selection.anchorNode, selection.anchorOffset);
    const keepsAnchor = this.isPressed || this.reachesOut;
    const anchor = keepsAnchor && this.ends ? this.ends.anchor : read;
    const focus =
      this.read(selection.focusNode, selection.focusOffset) ??
      (anchor && this.edge(anchor.place));
    if (!anchor || !focus) {
      if (!keepsAnchor) this.forget();
      return;
    }
    this.ends = { anchor, focus };
    if (keepsAnchor) this.correctAnchor(rows, selection, read);
  }

  // Puts the anchor of the browser where it belongs in the page, when the
  // browser has it somewhere else: at the place of the press, or at the edge of
  // the lines in the page when that place is not in the page. `read` is where
  // the browser has it.
  private correctAnchor(
    rows: HTMLElement,
    selection: Selection,
    read: End | null,
  ) {
    const anchor = this.ends?.anchor;
    const { focusNode, focusOffset } = selection;
    if (!anchor || !focusNode || selection.isCollapsed) return;
    const point = this.pointFor(rows, anchor.place);
    const now = point && placeIn(rows, this.lines, point.node, point.offset);
    if (!point || !now) return;
    const isRight = read?.place.line === now.line && read.place.col === now.col;
    if (isRight) return;
    anchor.node = point.isEdge ? null : point.node;
    selection.setBaseAndExtent(
      point.node,
      point.offset,
      focusNode,
      focusOffset,
    );
  }

  // Called after lines were drawn in the page. `mayShow` is false while the
  // keyboard is in a text field, whose own selection must not be replaced.
  redrawn(dragging: boolean, mayShow: boolean) {
    const rows = this.rows();
    const selection = window.getSelection();
    if (!rows || !selection || !this.ends) return;
    if (!dragging && !this.isHeld) return this.forget();
    const { anchor, focus } = this.ends;
    const isThere = (end: End) => !!end.node?.isConnected;
    // The pointer may have moved the focus since the browser last reported it.
    if (dragging && isThere(focus)) {
      const now = this.read(selection.focusNode, selection.focusOffset);
      if (now) Object.assign(focus, now);
    }
    if (isThere(anchor) && isThere(focus)) return;
    const start = this.pointFor(rows, anchor.place);
    const end = this.pointFor(rows, focus.place);
    if (!start || !end) return;
    anchor.node = start.isEdge ? null : start.node;
    focus.node = end.isEdge ? null : end.node;
    // Before the first movement of a drag nothing is selected. The browser
    // would end the drag when its selection is set now. `changed` corrects the
    // anchor after that movement.
    if (!mayShow || !this.isHeld) return;
    const isOutOfView = start.node === end.node && start.offset === end.offset;
    if (isOutOfView && start.isEdge && end.isEdge) {
      if (!dragging) selection.removeAllRanges();
      return;
    }
    selection.setBaseAndExtent(start.node, start.offset, end.node, end.offset);
  }

  // An end of the selection of the browser, or null when it is in no line.
  private read(node: Node | null, offset: number): End | null {
    const rows = this.rows();
    const place = rows && placeIn(rows, this.lines, node, offset);
    return place ? { place, node } : null;
  }

  // The end of the selection of the browser that is not at `anchor`, for a drag
  // whose pointer is in no line, such as below the last one.
  private edge(anchor: CodePlace): End | null {
    const rows = this.rows();
    const range = rows && selectedCode(rows, this.lines);
    if (!rows || !range) return null;
    const isBelow = anchor.line <= range.from.line;
    const place = isBelow ? range.to : range.from;
    return { place, node: pointAt(rows, this.lines, place)?.node ?? null };
  }

  // The point of the page for `place`. For a line that is not in the page it is
  // the start of the first line in the page or the end of the last one, and
  // `isEdge` is true.
  private pointFor(
    rows: HTMLElement,
    place: CodePlace,
  ): { node: Node; offset: number; isEdge: boolean } | null {
    const point = pointAt(rows, this.lines, place);
    if (point) return { ...point, isEdge: false };
    const inPage = rows.querySelectorAll<HTMLElement>('.source-line');
    const numberOf = (row: HTMLElement) => Number(row.dataset.line);
    if (!inPage.length) return null;
    const first = numberOf(inPage[0]);
    const last = numberOf(inPage[inPage.length - 1]);
    const isAbove = place.line < first;
    const edge = isAbove
      ? { line: first, col: 0 }
      : { line: last, col: this.lines.lengthOf(last) };
    const at = pointAt(rows, this.lines, edge);
    return at && { ...at, isEdge: true };
  }
}
