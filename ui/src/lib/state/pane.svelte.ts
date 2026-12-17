// One side of the editor area: which file it shows, and where the user is in
// that file.
//
// The editor area has one side, or two while the user has split it (see
// `split` in app.svelte.ts). `app.panes` holds the two sides. One of them is
// the focused side (`app.pane`). The toolbar, the panel on the right and
// every command work on the file of that side. `app.selected`, `app.tab` and
// the other fields of `app` with the name of a field below read and write
// the fields of the focused side.

import type { FileInfo, FolderInfo, NavSpan } from '$lib/ipc';
import type { ViewTab } from './app.svelte';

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
  // The first line in view in the source viewer, which the viewer keeps up
  // to date. It is not shown anywhere, so it is a plain number.
  sourceTop = 1;
  // The line of the file the user is at in the source viewer, which the
  // viewer keeps up to date: the line that was clicked or jumped to last
  // while it is in view, and otherwise the line a third of the way down the
  // view. The outline of the file marks the definition this line is in
  // (OutlinePanel.svelte).
  sourceFocus = $state(1);
  // How many times the file in the source viewer has changed on disk while
  // it was selected. The viewer reads the file again when this changes.
  sourceRefresh = $state(0);
  // The first line the source viewer shows when its file is ready. Back and
  // Forward set it so that a file is scrolled as the user left it. With null
  // the viewer goes to `sourceLine`, or to the top of the file.
  resumeSourceAt = $state<number | null>(null);

  // Removes the highlight of the line the last jump led to, and the mark
  // on the name in that line (see `jumpShown`). The source view calls this
  // when the user clicks in the code or presses a key there. `sourceLine`
  // and `sourceSpan` stay as they are, and the next jump is highlighted
  // again, because it raises `sourceReveal`.
  forgetJump() {
    this.sourceSeen = this.sourceReveal;
  }
}
