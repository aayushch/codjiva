<script lang="ts">
  import { changeRows, type ChangeRow } from '$lib/changes';
  import { GIT_LETTER, gitTitle } from '$lib/gitStatus';
  import type { ChangeHit, GitChangedFile } from '$lib/ipc';
  import { hitParts } from '$lib/search';
  import { app, rowHeight } from '$lib/state/app.svelte';
  import Icon from './Icon.svelte';

  // A list of changed files, drawn as a tree. Two components of the sidebar
  // render it: ChangesPanel.svelte for the files of a commit and for the
  // files with changes that are not committed, and BranchChanges.svelte for
  // the files that differ between two branches. Each of them reads its
  // files from git, and has the foot below the list.
  //
  // The list has one row for every file of `files`, inside rows for the
  // folders above it, as in the file tree. Folders that hold nothing but
  // one other folder share a row. The row of a file has the letter of its
  // status at its right end, and a deleted file has its name struck
  // through.
  //
  // While the user searches for text in the changed lines, the row of each
  // file has a row below it for every place that was found: `+` for a line
  // the change added or `−` for a line it removed, the number of the line,
  // and the line itself with the found text marked.
  //
  // The props:
  //   - `files` are the files to list. The component that renders this one
  //     has already left out the files that the words of its search box do
  //     not match.
  //   - `hits` are the places that were found, by the path of their file. It
  //     is empty while no text is searched for.
  //   - `closed` holds the folders the user closed, by their path, with the
  //     value true. The rows inside a closed folder are left out.
  //   - `label` names the list for a screen reader.
  //   - `note` is a line shown in the place of the rows, for example while
  //     the files are being read. It is an empty text when there are rows
  //     to show.
  //   - `isShown` says whether `file` is the file whose change is on screen
  //     in the editor area. The row of that file is drawn as selected.
  //   - `ontoggle` is called with the path of a folder, to close it when it
  //     is open and to open it when it is closed.
  //   - `onopen` is called with a file, to show its change.
  //   - `onhit` is called with a file and a place in it, to show the change of
  //     the file at that place.
  //   - `onleave` is called when the user presses Escape.
  //
  // A click on the row of a folder calls `ontoggle`. A click on the row of
  // a file calls `onopen`, and a click on a place that was found calls `onhit`.
  //
  // Keys, while the list has focus. The up and down arrow keys, Home and
  // End move the cursor. Enter and Space do what a click on the row does.
  // The right arrow key opens a folder and the left arrow key closes it.
  // Escape calls `onleave`.
  //
  // Every row is ROW_HEIGHT pixels tall, and only the rows in view, plus
  // OVERSCAN above and below, are in the page. So a list of many thousands
  // of files is drawn as fast as a short one. ROW_HEIGHT grows and shrinks
  // with the text size chosen in Settings (see `rowHeight`), and every row
  // is given it.
  let {
    files,
    hits,
    closed,
    label,
    note,
    isShown,
    ontoggle,
    onopen,
    onhit,
    onleave,
  }: {
    files: GitChangedFile[];
    hits: ReadonlyMap<string, ChangeHit[]>;
    closed: Record<string, boolean>;
    label: string;
    note: string;
    isShown: (file: GitChangedFile) => boolean;
    ontoggle: (path: string) => void;
    onopen: (file: GitChangedFile) => void;
    onhit: (file: GitChangedFile, hit: ChangeHit) => void;
    onleave: () => void;
  } = $props();

  const ROW_HEIGHT = $derived(rowHeight(26, app.settings?.codeFontSize));
  const OVERSCAN = 12;

  let viewport: HTMLDivElement | undefined = $state();
  let scrollTop = $state(0);
  let height = $state(600);
  // The position in `rows` of the row the arrow keys move from.
  let cursor = $state(0);

  const closedPaths = $derived(
    new Set(Object.keys(closed).filter((path) => closed[path])),
  );
  const rows = $derived(changeRows(files, closedPaths, hits));
  const first = $derived(
    Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN),
  );
  const last = $derived(
    Math.min(
      rows.length,
      Math.ceil((scrollTop + height) / ROW_HEIGHT) + OVERSCAN,
    ),
  );
  const visible = $derived(rows.slice(first, last));

  $effect(() => {
    if (!viewport) return;
    const observer = new ResizeObserver(() => {
      height = viewport!.clientHeight;
    });
    observer.observe(viewport);
    return () => observer.disconnect();
  });

  function activate(index: number) {
    const row = rows[index];
    if (!row) return;
    cursor = index;
    if (row.kind === 'dir') ontoggle(row.path);
    else if (row.kind === 'hit') onhit(row.file, row.hit);
    else onopen(row.file);
  }

  // Scrolls the list so that the row at `index` is in view.
  function reveal(index: number) {
    if (!viewport) return;
    const top = index * ROW_HEIGHT;
    if (top < viewport.scrollTop) viewport.scrollTop = top;
    else if (top + ROW_HEIGHT > viewport.scrollTop + viewport.clientHeight)
      viewport.scrollTop = top + ROW_HEIGHT - viewport.clientHeight;
  }

  function onKey(event: KeyboardEvent) {
    const row = rows[cursor];
    let next = cursor;
    if (event.key === 'ArrowDown') next = Math.min(rows.length - 1, cursor + 1);
    else if (event.key === 'ArrowUp') next = Math.max(0, cursor - 1);
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = rows.length - 1;
    else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      activate(cursor);
      return;
    } else if (event.key === 'Escape') {
      event.preventDefault();
      onleave();
      return;
    } else if (event.key === 'ArrowRight' && row?.kind === 'dir') {
      if (!row.open) ontoggle(row.path);
      else next = Math.min(rows.length - 1, cursor + 1);
    } else if (event.key === 'ArrowLeft' && row?.kind === 'dir' && row.open)
      ontoggle(row.path);
    else return;
    event.preventDefault();
    cursor = next;
    reveal(next);
  }

  // The tooltip of a row: its path, and for a file what was done to it. For a
  // place that was found it is the line of code.
  function titleOf(row: ChangeRow) {
    if (row.kind === 'dir') return row.path;
    if (row.kind === 'hit') return row.name;
    const words = [row.path, gitTitle(row.file.status, false)];
    if (row.file.from) words.push(`renamed from ${row.file.from}`);
    return words.join(' · ');
  }

  // The sign in front of the name of a row: an arrow that points down for
  // an open folder, one that points right for a closed folder, and nothing
  // for a file.
  function chevronOf(row: ChangeRow): string {
    if (row.kind !== 'dir') return '';
    return row.open ? '▾' : '▸';
  }

  // The git status whose colour the name of a row has. A place that was found
  // has none.
  function statusOf(row: ChangeRow) {
    if (row.kind === 'dir') return row.status;
    if (row.kind === 'file') return row.file.status;
    return undefined;
  }
</script>

<div
  class="tree changes-tree"
  role="tree"
  tabindex="0"
  aria-label={label}
  bind:this={viewport}
  onscroll={() => (scrollTop = viewport!.scrollTop)}
  onkeydown={onKey}
>
  {#if note}<div class="changes-note">{note}</div>{/if}
  <div class="tree-sizer" style:height="{rows.length * ROW_HEIGHT}px">
    <div style:transform="translateY({first * ROW_HEIGHT}px)">
      {#each visible as row, i (row.kind + row.path)}
        {@const index = first + i}
        {@const selected = row.kind === 'file' && isShown(row.file)}
        <div
          class="row"
          style:height="{ROW_HEIGHT}px"
          class:selected
          class:cursor={index === cursor}
          class:gone={row.kind === 'file' && row.file.status === 'deleted'}
          style:--depth={row.depth}
          data-git={statusOf(row)}
          role="treeitem"
          aria-selected={selected}
          aria-expanded={row.kind === 'dir' ? row.open : undefined}
          tabindex="-1"
          title={titleOf(row)}
          onclick={() => activate(index)}
          onkeydown={() => {}}
        >
          <span class="chev">{chevronOf(row)}</span>
          {#if row.kind === 'hit'}
            {@const parts = hitParts(row.hit)}
            <span class="hit-line" class:removed={row.hit.removed}
              >{row.hit.removed ? '−' : '+'}{row.hit.line}</span
            >
            <span class="nav-code"
              >{parts.before}<mark>{parts.match}</mark>{parts.after}</span
            >
          {:else}
            <Icon name={row.kind === 'dir' ? 'dir' : 'file'} />
            <span class="name">{row.name}</span>
          {/if}
          {#if row.kind === 'file'}
            <span class="git-letter">{GIT_LETTER[row.file.status]}</span>
          {/if}
        </div>
      {/each}
    </div>
  </div>
</div>
