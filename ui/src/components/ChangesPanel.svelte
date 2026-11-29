<script lang="ts">
  import { untrack } from 'svelte';
  import { agoOf, dateOf } from '$lib/blame';
  import {
    changeKey,
    changeRows,
    changeTabOf,
    matchingFiles,
    shortHash,
    type ChangeRow,
  } from '$lib/changes';
  import { GIT_LETTER, gitTitle } from '$lib/gitStatus';
  import { app, rowHeight } from '$lib/state/app.svelte';
  import { changes } from '$lib/state/changes.svelte';
  import { diffs } from '$lib/state/diffs.svelte';
  import Icon from './Icon.svelte';

  // What the Commits tab of the sidebar shows while `changes.listed` is
  // set: the files of one commit, or the files with changes that are not
  // committed (see lib/state/changes.svelte.ts). App.svelte renders it
  // below the head of the sidebar, which then has a button that goes back
  // to the list of commits.
  //
  // The foot is one line below the list. For a commit it has the start of
  // the hash, the first line of the message, the author and the age, cut
  // short with dots where the sidebar is too narrow, and then the count of
  // files, which is never cut. While the pointer is over the foot of a
  // commit, a box above it shows the whole message, the author, the day and
  // the time, and the full hash. The foot of the changes that are not
  // committed says "Uncommitted changes" and has the count of files.
  //
  // While the list is being read, when it could not be read and when it is
  // empty, a line in the place of the list says so.
  //
  // The list has one row for every changed file, inside rows for the
  // folders above it, as in the file tree. Folders that hold nothing but one
  // other folder share a row. A click on the row of a folder closes or opens
  // it. A click on the row of a file opens a change tab that shows what the
  // change did to that file (see `app.openChange`). The row of a file has
  // the letter of its status at its right end, and a deleted file has its
  // name struck through.
  //
  // One row is drawn as selected: the row of the file whose change is on
  // screen. That is the file of the change tab on screen. It is also the
  // file whose own tab shows this same change, which is where the user is
  // when they came here through the hash of a commit in the diff view.
  //
  // Keys, while the list has focus. The up and down arrow keys move the
  // cursor. Enter and Space do what a click on the row does. The right
  // arrow key opens a folder and the left arrow key closes it. Escape goes
  // back to the list of commits.
  //
  // Every row is ROW_HEIGHT pixels tall, and only the rows in view, plus
  // OVERSCAN above and below, are in the page. So a commit that changed
  // many thousands of files is listed as fast as a small one. ROW_HEIGHT
  // grows and shrinks with the text size chosen in Settings (see
  // `rowHeight`), and every row is given it.
  //
  // The list of the changes that are not committed is read again whenever
  // git reports other changed files (`app.gitEntries`).
  const ROW_HEIGHT = $derived(rowHeight(26, app.settings?.codeFontSize));
  const OVERSCAN = 12;

  let viewport: HTMLDivElement | undefined = $state();
  let scrollTop = $state(0);
  let height = $state(600);
  // The position in `rows` of the row the arrow keys move from.
  let cursor = $state(0);

  // While the search box in the head of the sidebar is open
  // (`changes.searching`, see App.svelte), the list holds only the files
  // whose path has every word of `changes.fileQuery`.
  const query = $derived(changes.searching ? changes.fileQuery : '');
  const set = $derived(changes.set);
  const files = $derived(set ? matchingFiles(set.files, query) : []);
  const rows = $derived(
    set
      ? changeRows(
          files,
          new Set(Object.keys(changes.closed).filter((p) => changes.closed[p])),
        )
      : [],
  );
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

  // The list git gave when the changes that are not committed were last
  // read for this panel. `changes.show` has read them when the panel
  // appears, so the first list is not a reason to read them again.
  let entriesRead = app.gitEntries;
  $effect(() => {
    const entries = app.gitEntries;
    if (entries === entriesRead) return;
    entriesRead = entries;
    // `changes.load` reads and writes state of `changes`. It runs outside
    // the tracking of this effect, so that only `app.gitEntries` runs the
    // effect again.
    untrack(() => {
      if (changes.listed?.commit === null) void changes.load();
    });
  });

  // The path, as the list has it, of the file whose change is on screen, or
  // null when the change on screen is not one of this list.
  const shownPath = $derived.by(() => {
    if (!set) return null;
    const tab = app.selectedChange;
    if (tab) return tab.commit === set.commit ? tab.file.path : null;
    if (!app.diffing || diffs.path !== app.selected || diffs.baseChange)
      return null;
    const change = diffs.change;
    if (!change || change.commit !== set.commit) return null;
    return set.files.find((file) => file.file === app.selected)?.path ?? null;
  });

  function activate(index: number) {
    const row = rows[index];
    if (!row || !set) return;
    cursor = index;
    if (row.kind === 'dir') changes.toggle(row.path);
    else void app.openChange(changeTabOf(set, row.file));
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
      changes.hide();
      return;
    } else if (event.key === 'ArrowRight' && row?.kind === 'dir') {
      if (!row.open) changes.toggle(row.path);
      else next = Math.min(rows.length - 1, cursor + 1);
    } else if (event.key === 'ArrowLeft' && row?.kind === 'dir' && row.open)
      changes.toggle(row.path);
    else return;
    event.preventDefault();
    cursor = next;
    reveal(next);
  }

  // The tooltip of a row: its path, and for a file what the change did to
  // it.
  function titleOf(row: ChangeRow) {
    if (row.kind === 'dir') return row.path;
    const words = [row.path, gitTitle(row.file.status, false)];
    if (row.file.from) words.push(`renamed from ${row.file.from}`);
    return words.join(' · ');
  }

  const count = $derived(set?.files.length ?? 0);
  const now = () => Math.floor(Date.now() / 1000);

  // What the list says in place of its rows, or an empty text when it has
  // rows.
  const note = $derived(
    changes.problem
      ? changes.problem
      : !changes.loaded
        ? 'Reading…'
        : count > 0
          ? files.length > 0
            ? ''
            : 'No file has these words.'
          : set?.commit
            ? 'This commit changed no file.'
            : 'No uncommitted changes.',
  );

  // Where the box with everything about the commit is on screen, in pixels
  // of the window, or null while it is not shown. `left` is its left edge,
  // `bottom` the distance of its lower edge from the bottom of the window,
  // and `width` its largest width. The box is placed by the window and not
  // by the sidebar, because the sidebar cuts off what is wider than itself.
  let about = $state<{ left: number; bottom: number; width: number } | null>(
    null,
  );
  // Shows the box above the foot `foot`.
  function showAbout(foot: HTMLElement) {
    const at = foot.getBoundingClientRect();
    const left = at.left + 8;
    about = {
      left,
      bottom: window.innerHeight - at.top + 4,
      width: Math.min(460, window.innerWidth - left - 12),
    };
  }
</script>

<div
  class="tree changes-tree"
  role="tree"
  tabindex="0"
  aria-label="Changed files"
  bind:this={viewport}
  onscroll={() => (scrollTop = viewport!.scrollTop)}
  onkeydown={onKey}
>
  {#if note}<div class="changes-note">{note}</div>{/if}
  <div class="tree-sizer" style:height="{rows.length * ROW_HEIGHT}px">
    <div style:transform="translateY({first * ROW_HEIGHT}px)">
      {#each visible as row, i (row.kind + row.path)}
        {@const index = first + i}
        {@const selected =
          row.kind === 'file' &&
          (row.path === shownPath ||
            app.selected === changeKey(set?.commit ?? null, row.path))}
        <div
          class="row"
          style:height="{ROW_HEIGHT}px"
          class:selected
          class:cursor={index === cursor}
          class:gone={row.kind === 'file' && row.file.status === 'deleted'}
          style:--depth={row.depth}
          data-git={row.kind === 'dir' ? row.status : row.file.status}
          role="treeitem"
          aria-selected={selected}
          aria-expanded={row.kind === 'dir' ? row.open : undefined}
          tabindex="-1"
          title={titleOf(row)}
          onclick={() => activate(index)}
          onkeydown={() => {}}
        >
          <span class="chev"
            >{row.kind === 'dir' ? (row.open ? '▾' : '▸') : ''}</span
          >
          <Icon name={row.kind === 'dir' ? 'dir' : 'file'} />
          <span class="name">{row.name}</span>
          {#if row.kind === 'file'}
            <span class="git-letter">{GIT_LETTER[row.file.status]}</span>
          {/if}
        </div>
      {/each}
    </div>
  </div>
</div>
{#if set && changes.loaded && !changes.problem}
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div
    class="changes-foot"
    onmouseenter={(event) => {
      if (set.commit) showAbout(event.currentTarget);
    }}
    onmouseleave={() => (about = null)}
  >
    {#if set.commit}
      <span class="changes-what"
        ><code>{shortHash(set.commit)}</code> · {set.summary} · {set.author}
        · {agoOf(set.time, now())}</span
      >
    {:else}
      <span class="changes-what">Uncommitted changes</span>
    {/if}
    <span class="changes-count">{count} {count === 1 ? 'file' : 'files'}</span>
  </div>
  {#if about && set.commit}
    <div
      class="changes-whole"
      role="tooltip"
      style:left="{about.left}px"
      style:bottom="{about.bottom}px"
      style:max-width="{about.width}px"
    >
      <b>{set.summary}</b>
      {#if set.body}<p class="body">{set.body}</p>{/if}
      <p class="muted">{set.author} · {dateOf(set.time)}</p>
      <p class="muted"><code>{set.commit}</code></p>
    </div>
  {/if}
{/if}
