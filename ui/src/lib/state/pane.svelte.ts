// One side of the editor area: which file it shows, and where the user is in
// that file.
//
// The editor area has one side, or two while the user has split it (see
// `split` in app.svelte.ts). `app.panes` holds the two sides. One of them is
// the focused side (`app.pane`). The toolbar, the panel on the right and
// every command work on the file of that side. `app.selected`, `app.tab` and
// the other fields of `app` with the name of a field below read and write
// the fields of the focused side.

import type { FileInfo, FolderInfo, GitSide, NavSpan } from '$lib/ipc';
import type { ViewTab } from './app.svelte';

// The line from which the user went to another place, for example by "Go to
// definition".
//   - `path` is what was selected then: the path of a file, or the name of a
//     change tab.
//   - `line` is a line of the text on screen when `version` is null.
//     Otherwise the user was in the diff view, and it is a line of that
//     version of the file.
export type Origin = { path: string; line: number; version: GitSide | null };

// How long the line in `returned` stays highlighted, in milliseconds. It is
// the length of the `came-back` animation in the stylesheet, and the same as
// the length of the highlight in the diff view.
const RETURNED_MS = 900;

export class Pane {
  // The path of the selected file, and what is known about it once it has
  // been read. A folder can be selected too, to make a visual of the whole
  // folder. Its path ends with a slash, and what is known about it is in
  // `folderInfo` instead.
  selected = $state<string | null>(null);
  fileInfo = $state<FileInfo | null>(null);
  folderInfo = $state<FolderInfo | null>(null);
  // Which view of the file this side shows. A side that is not focused
  // shows the source of its file.
  tab = $state<ViewTab>('visual');
  // The line the source viewer scrolls to and highlights, when a code
  // reference was followed. The highlight is drawn only while `jumpShown` is
  // true. The line itself is kept after the highlight is gone, because a
  // file tab, Back and Forward, and the key that goes to the next bookmark
  // use it as the place the user is at in the file.
  sourceLine = $state<number | null>(null);
  // The characters of `sourceLine` that the source viewer marks, when what
  // was followed leads to a name and not only to a line.
  sourceSpan = $state<NavSpan | null>(null);
  // How many times the source viewer has been asked to show `sourceLine`.
  // The viewer scrolls to the line whenever this number changes, so that
  // going to the same line twice scrolls there twice.
  sourceReveal = $state(0);
  // The number `sourceReveal` had when the user last clicked in the code or
  // pressed a key there (`forgetJump`). It is -1 before the first time.
  private sourceSeen = $state(-1);
  // True while the source viewer draws the highlight of `sourceLine` and
  // the mark on `sourceSpan`: from a jump to a line until the user clicks
  // in the code or presses a key there. The highlight shows where the jump
  // arrived, and the user has seen that by then.
  jumpShown = $derived(
    this.sourceLine != null && this.sourceReveal !== this.sourceSeen,
  );
  // The file the source viewer had on screen last, and the first line that
  // was in view in it. The viewer keeps it up to date with `scrolledTo`. It
  // is null before a file is on screen. It is not shown anywhere, so it is
  // a plain value.
  private sourceTop: { path: string; line: number } | null = null;
  // The line of the file the user is at in the source viewer, which the
  // viewer keeps up to date: the line that was clicked or jumped to last
  // while it is in view, and otherwise the line a third of the way down the
  // view. The outline of the file marks the definition this line is in
  // (OutlinePanel.svelte).
  sourceFocus = $state(1);
  // How many times the file in the source viewer has changed on disk while
  // it was selected. The viewer reads the file again when this changes.
  sourceRefresh = $state(0);
  // The first line the source viewer shows when its file is ready. It is set
  // when the user comes back to a file, so that the file is scrolled as they
  // left it. With null the viewer goes to `sourceLine`, or to the top of the
  // file.
  resumeSourceAt = $state<number | null>(null);
  // The line Back returns to, until the view that shows its file takes it
  // with `takeOrigin`. It is null when Back has no such line.
  origin: Origin | null = null;
  // The line the source viewer highlights for a moment, because Back
  // returned to it. It is null when no line is highlighted for that reason.
  returned = $state.raw<Origin | null>(null);
  private returnedTimer: ReturnType<typeof setTimeout> | undefined;

  // The source viewer calls this whenever it has scrolled: `line` is now the
  // first line in view of the file at `path`.
  scrolledTo(path: string, line: number) {
    this.sourceTop = { path, line };
  }

  // The first line in view of the file at `path`, or null when the source
  // viewer of this side has not shown that file last.
  topOf(path: string): number | null {
    if (this.sourceTop?.path !== path) return null;
    return this.sourceTop.line;
  }

  // Forgets where the source viewer was scrolled to. It is called when this
  // side goes to another file, so that `topOf` gives no position from an
  // earlier visit while the file is still being read.
  forgetTop() {
    this.sourceTop = null;
  }

  // Returns `origin` and sets it to null when it is a line of what is
  // selected as `path`. Returns null otherwise.
  takeOrigin(path: string): Origin | null {
    const { origin } = this;
    if (origin?.path !== path) return null;
    this.origin = null;
    return origin;
  }

  // Highlights the line Back returned to for a moment. The source viewer
  // calls this when the file at `path` is on screen and scrolled. The
  // highlight of an earlier jump is removed, so that only the line the user
  // came from is highlighted.
  showOrigin(path: string) {
    const origin = this.takeOrigin(path);
    if (!origin || origin.version) return;
    this.forgetJump();
    this.returned = origin;
    clearTimeout(this.returnedTimer);
    this.returnedTimer = setTimeout(() => (this.returned = null), RETURNED_MS);
  }

  // Removes the highlight of the line the last jump led to, and the mark
  // on the name in that line (see `jumpShown`). The source view calls this
  // when the user clicks in the code or presses a key there. `sourceLine`
  // and `sourceSpan` stay as they are, and the next jump is highlighted
  // again, because it raises `sourceReveal`.
  forgetJump() {
    this.sourceSeen = this.sourceReveal;
  }
}
