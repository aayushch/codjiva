<script lang="ts">
  // The app's line icons, drawn inline. Every icon is a 16 x 16 outline with a
  // 1.5 px stroke.
  type Name =
    | 'dir'
    | 'file'
    | 'viz'
    | 'search'
    | 'play'
    | 'pause'
    | 'sound-on'
    | 'sound-off'
    | 'full'
    | 'settings'
    | 'close'
    | 'external'
    | 'target'
    | 'folder-open'
    | 'window-new'
    | 'film'
    | 'reveal'
    | 'again'
    | 'export'
    | 'panel'
    | 'sidebar'
    | 'inspector'
    | 'back'
    | 'forward'
    | 'copy'
    | 'save'
    | 'check'
    | 'code'
    | 'swap'
    | 'pull-request'
    | 'pair'
    | 'chat'
    | 'chat-new'
    | 'trash'
    | 'collapse'
    | 'expand'
    | 'bookmark'
    | 'up'
    | 'down'
    | 'eye'
    | 'diff'
    | 'one-column'
    | 'two-columns'
    | 'pilcrow'
    | 'log'
    | 'ignore-space'
    | 'changed-words'
    | 'branch'
    | 'files'
    | 'search-text'
    | 'commit'
    | 'trail'
    | 'pin'
    | 'doc'
    | 'config'
    | 'image'
    | 'build'
    | 'outline'
    | 'references'
    | 'plus'
    | 'server';

  let { name, size = 14 }: { name: Name; size?: number } = $props();

  const PATHS: Record<Name, string> = {
    // Two units of a rack, each with a light at its left end.
    server:
      'M2 2.5h12v4.5h-12z M2 9h12v4.5h-12z M4.5 4.75h.01 M4.5 11.25h.01 M7 4.75h4.5 M7 11.25h4.5',
    dir: 'M1.5 4.5v8h13v-7H7.5l-1.5-1.5h-4.5z',
    file: 'M3.5 1.5h6l3 3v10h-9z M9.5 1.5v3h3',
    // A small diagram: one box with lines to two boxes on its right.
    viz: 'M1.5 6h4v4h-4z M10.5 2h4v4h-4z M10.5 10h4v4h-4z M5.5 8H8 M10.5 4H8v8h2.5',
    search: 'M11.5 7a4.5 4.5 0 1 1-9 0 4.5 4.5 0 0 1 9 0z M10.5 10.5 14 14',
    play: 'M5 3.5v9l7-4.5z',
    pause: 'M5 3.5v9 M11 3.5v9',
    'sound-on':
      'M2.5 6v4h2.5l3.5 3V3L5 6H2.5z M11 5.5a3.5 3.5 0 0 1 0 5 M12.8 3.5a6.3 6.3 0 0 1 0 9',
    'sound-off': 'M2.5 6v4h2.5l3.5 3V3L5 6H2.5z M11 6l3.5 4 M14.5 6 11 10',
    full: 'M2.5 6V2.5H6 M10 2.5h3.5V6 M13.5 10v3.5H10 M6 13.5H2.5V10',
    // Three sliders, the usual sign for settings.
    settings:
      'M2 4h6.5 M11.5 4H14 M10 2.5a1.5 1.5 0 1 1 0 3 1.5 1.5 0 0 1 0-3z M2 8h2 M7 8h7 M5.5 6.5a1.5 1.5 0 1 1 0 3 1.5 1.5 0 0 1 0-3z M2 12h6.5 M11.5 12H14 M10 10.5a1.5 1.5 0 1 1 0 3 1.5 1.5 0 0 1 0-3z',
    close: 'M3.5 3.5l9 9 M12.5 3.5l-9 9',
    // A plus sign: add one more, such as another terminal.
    plus: 'M8 3v10 M3 8h10',
    external: 'M9.5 2.5h4v4 M13.5 2.5 7.5 8.5 M11.5 9.5v4h-9v-9h4',
    target: 'M13 8A5 5 0 1 1 3 8a5 5 0 0 1 10 0z M8 1v3 M8 12v3 M1 8h3 M12 8h3',
    'folder-open': 'M1.5 12.5v-9H6l1.5 1.5h6v2 M1.5 12.5l2-5.5h11l-2 5.5z',
    // A window with a title bar, and a plus sign at its lower right corner:
    // open one more window.
    'window-new': 'M8 12.5H1.5v-10h12V8 M1.5 5.5h12 M12 10v5 M9.5 12.5h5',
    // A clapperboard with its striped arm raised.
    film: 'M2.5 7.5h11v6h-11z M2.5 7.5 1.9 5.2 12.5 2.3l.6 2.3z M5.4 4.2l1.5 2.1 M9 3.3l1.5 2.1',
    // A folder with a magnifying glass over its corner: find these files in
    // the file manager.
    reveal:
      'M7.5 12.5h-6V4H6l1.5 1.5h7v2.5 M13.5 11a2 2 0 1 1-4 0 2 2 0 0 1 4 0z M13 12.5l1.5 1.5',
    // An arrow that goes round in a circle: make it again.
    again: 'M13.5 8a5.5 5.5 0 1 1-1.6-3.9l1.6 1.4 M13.5 2.5v3h-3',
    // An arrow that points down into a tray: save a copy.
    export: 'M8 2v8 M4.5 6.5 8 10l3.5-3.5 M2.5 11.5v2h11v-2',
    // A window with a panel along its bottom edge.
    panel: 'M2.5 2.5h11v11h-11z M2.5 10h11',
    // A window with a panel along its left edge, and one with a panel along its
    // right edge.
    sidebar: 'M2.5 2.5h11v11h-11z M6 2.5v11',
    inspector: 'M2.5 2.5h11v11h-11z M10 2.5v11',
    back: 'M13 8H3 M7 4 3 8l4 4',
    forward: 'M3 8h10 M9 4l4 4-4 4',
    // Two sheets, one behind the other: make a copy.
    copy: 'M5.5 5.5h8v8h-8z M10.5 5.5v-3h-8v8h3',
    // A storage disk: a square with a cut corner, a shutter at its top and
    // a label at its bottom.
    save: 'M2.5 2.5h8.5l2.5 2.5v8.5h-11z M5.5 2.5v3.5h4.5v-3.5 M5 13.5v-4.5h6v4.5',
    check: 'M3 8.5l3.5 3.5 6.5-7.5',
    // Two angle brackets with a slash between them: source code.
    code: 'M5 4.5 1.5 8 5 11.5 M11 4.5 14.5 8 11 11.5 M9.3 3 6.7 13',
    // Two dots joined by a line, and a third dot whose line goes up and
    // turns to the first one with an arrow: a branch that is offered to be
    // merged into another, which is a pull request.
    'pull-request':
      'M5.5 4a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0z M5.5 12a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0z M13.5 12a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0z M4 5.5v5 M12 10.5V6a2 2 0 0 0-2-2H8 M9.5 2.5 8 4l1.5 1.5',
    // One arrow up and one arrow down: swap the upper and the lower one.
    swap: 'M5 13V3 M2.5 5.5 5 3l2.5 2.5 M11 3v10 M8.5 10.5 11 13l2.5-2.5',
    // One arrow to the right above one arrow to the left: go to the other
    // file of a header and its source file.
    pair: 'M3 5h10 M10.5 2.5 13 5l-2.5 2.5 M13 11H3 M5.5 8.5 3 11l2.5 2.5',
    // A speech bubble: a discussion.
    chat: 'M2.5 3h11v7.5H7L4 13v-2.5H2.5z',
    // The speech bubble of `chat` with a plus sign in it: start a new
    // discussion.
    'chat-new': 'M2.5 3h11v7.5H7L4 13v-2.5H2.5z M8 4.9v3.7 M6.15 6.75h3.7',
    // A bin with a lid, a handle on the lid and two lines down its front:
    // delete.
    trash:
      'M2.5 4.5h11 M6 4.5v-2h4v2 M4 4.5l.7 9h6.6l.7-9 M6.7 7.2v3.8 M9.3 7.2v3.8',
    // Two arrowheads that point at each other: close every group of a list.
    collapse: 'M4.5 2.5 8 6l3.5-3.5 M4.5 13.5 8 10l3.5 3.5',
    // Two arrowheads that point away from each other: open every group of a
    // list.
    expand: 'M4.5 6 8 2.5 11.5 6 M4.5 10 8 13.5 11.5 10',
    // A ribbon with a notch at its lower end: a bookmark.
    bookmark: 'M4.5 2.5h7v11L8 10.5l-3.5 3z',
    up: 'M8 13V3 M4 7l4-4 4 4',
    down: 'M8 3v10 M4 9l4 4 4-4',
    // An eye: show the file as the picture or the page it describes.
    eye: 'M1.5 8s2.5-4.5 6.5-4.5S14.5 8 14.5 8s-2.5 4.5-6.5 4.5S1.5 8 1.5 8z M10 8a2 2 0 1 1-4 0 2 2 0 0 1 4 0z',
    diff: 'M8 2.5v7 M4.5 6h7 M4.5 13.75h7',
    // A page with two lines of text, and a page that a line down its middle
    // divides into two columns.
    'one-column': 'M2.5 2.5h11v11h-11z M5.5 6.5h5 M5.5 9.5h5',
    'two-columns': 'M2.5 2.5h11v11h-11z M8 2.5v11',
    // The paragraph sign ¶: show the marks for spaces, tabs and line endings.
    pilcrow: 'M7.5 13.5v-11 M11 13.5v-11 M13 2.5H6.5a3 3 0 0 0 0 6h1',
    // Lines of text with an arrow down to their end: treat the file as a
    // log, which is read at its end as it grows.
    log: 'M2.5 3.5h11 M2.5 7h11 M2.5 10.5h6 M12 9.5v4 M10.25 11.75 12 13.5l1.75-1.75',
    // The sign for a space (an open box) with a line through it: ignore
    // changes to spaces.
    'ignore-space': 'M2.5 8v3.5h11V8 M4.5 2.5l7 7',
    // Two lines of text, with a box around a part of the second one:
    // highlight the part of a changed line that differs.
    'changed-words': 'M2.5 4.5h11 M2.5 10.5h3 M8 8h5.5v5H8z',
    // Two pages, one behind the other, each with a folded corner: the files
    // of the folder.
    files: 'M6 4.5h4.5l3 3v7H6z M10.5 4.5v3h3 M6 11.5H2.5v-10H7l2 2',
    // Lines of text with a magnifying glass over their end: find text in
    // the files.
    'search-text':
      'M1.5 3.5h7 M1.5 7h3.5 M1.5 10.5h3.5 M12.5 9a3 3 0 1 1-6 0 3 3 0 0 1 6 0z M11.7 11.2 14 13.5',
    // A dot on a line: one commit in the history of a branch.
    commit: 'M1.5 8H5 M11 8h3.5 M11 8a3 3 0 1 1-6 0 3 3 0 0 1 6 0z',
    // Three dots, each joined to the next by a line that goes down and then
    // right: the stops of the code trail.
    trail:
      'M5 3.5a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0z M10 8a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0z M14 12.5a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0z M3.5 5v3H7 M8.5 9.5v3H11',
    // A pin with its head at the top right and its point at the bottom
    // left: pin a line.
    pin: 'M9.5 2 14 6.5 M10.5 3 6.5 7 3.5 7 9 12.5 9 9.5 13 5.5 M6.2 9.8 2.5 13.5',
    // A line between two dots, and a third dot on a line that leaves it: a
    // branch of a git repository.
    branch:
      'M6 4a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0z M6 12a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0z M13 5.5a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0z M4.5 5.5v5 M11.5 7c0 2.5-7 1-7 3.5',
    // The four icons below are for kinds of files in the file tree (see
    // FileIcon.svelte).
    // A sheet of paper with two lines of writing: a file of text for people.
    doc: 'M3.5 1.5h6l3 3v10h-9z M9.5 1.5v3h3 M5.5 8.5h5 M5.5 11h5',
    // Two sliders, each a line with a round knob: a file of settings.
    config:
      'M2 4.5h7 M12 4.5h2 M2 11.5h2 M7 11.5h7 M12 4.5a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0z M7 11.5a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0z',
    // A frame with two hills and a sun: a picture.
    image:
      'M2 3h12v10H2z M2 11.5l3.5-3.5 2.5 2.5 2-2 4 4 M11.5 6a1 1 0 1 1-2 0 1 1 0 0 1 2 0z',
    // A box seen from a corner: a file that says how the project is built.
    build: 'M8 1.5 14 4.5v7L8 14.5 2 11.5v-7z M2 4.5 8 7.5l6-3 M8 7.5v7',
    // Three lines, each starting further right than the one above it: the
    // outline of a file, with definitions inside definitions.
    outline: 'M2.5 3.5h11 M5.5 8h8 M8.5 12.5h5',
    // Three lines, each after a dot: the list of the places that use a
    // name.
    references: 'M2.5 4h.5 M6 4h7.5 M2.5 8h.5 M6 8h7.5 M2.5 12h.5 M6 12h7.5',
  };
</script>

<svg
  class="ico"
  width={size}
  height={size}
  viewBox="0 0 16 16"
  fill="none"
  stroke="currentColor"
  stroke-width="1.5"
  stroke-linecap="round"
  stroke-linejoin="round"
  aria-hidden="true"
>
  <path d={PATHS[name]} />
</svg>
