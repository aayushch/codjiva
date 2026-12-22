<script lang="ts">
  import { untrack } from 'svelte';
  import { agoOf, dateOf } from '$lib/blame';
  import { changeKey, changeTabOf, shortHash } from '$lib/changes';
  import type { ChangeHit, ChangeTarget, GitChangedFile } from '$lib/ipc';
  import { app } from '$lib/state/app.svelte';
  import { changes } from '$lib/state/changes.svelte';
  import { diffs } from '$lib/state/diffs.svelte';
  import ChangedFileTree from './ChangedFileTree.svelte';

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
  // The list itself is drawn by ChangedFileTree.svelte: one row for every
  // changed file, inside rows for the folders above it, with the keys that
  // move through the rows. This component tells it what a click does.
  //   - A click on the row of a folder closes or opens the folder
  //     (`changes.toggle`).
  //   - A click on the row of a file opens a change tab that shows what the
  //     change did to that file (see `app.openChange`).
  //   - Escape goes back to the list of commits (`changes.hide`).
  //
  // One row is drawn as selected: the row of the file whose change is on
  // screen. That is the file of the change tab on screen. It is also the
  // file whose own tab shows this same change, which is where the user is
  // when they came here through the hash of a commit in the diff view.
  //
  // The list of the changes that are not committed is read again whenever
  // git reports other changed files (`app.gitEntries`).

  // While the search box in the head of the sidebar is open
  // (`changes.searching`, see App.svelte), the list holds only what
  // `changes.fileSearch` finds: the files whose path has the words of the box,
  // or the files that hold its text in a changed line.
  const search = changes.fileSearch;
  const set = $derived(changes.set);
  const files = $derived.by(() => {
    if (!set) return [];
    return changes.searching ? search.filesOf(set.files) : set.files;
  });
  // The change on screen as the search for text names it, or null while the
  // list of its files is not there.
  const target = $derived.by((): ChangeTarget | null => {
    if (!set) return null;
    if (set.commit) return { kind: 'commit', commit: set.commit };
    return { kind: 'uncommitted' };
  });
  // `set` is another object whenever the list was read again. The changed
  // lines can then be other ones, so they are searched again.
  $effect(() => {
    void [set, search.query, search.mode];
    const wanted = changes.searching ? target : null;
    untrack(() => search.want(wanted));
  });
  $effect(() => () => search.stop());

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
    // A tab that shows a file of a comparison of two branches has no
    // commit, like the changes that are not committed, and is of neither
    // list.
    if (tab?.compare) return null;
    if (tab) return tab.commit === set.commit ? tab.file.path : null;
    if (!app.diffing || diffs.path !== app.selected || diffs.baseChange)
      return null;
    const change = diffs.change;
    if (!change || change.commit !== set.commit) return null;
    return set.files.find((file) => file.file === app.selected)?.path ?? null;
  });

  // True for the file of the list whose change is on screen: the file
  // `shownPath` names, or the file of the change tab on screen.
  function isShown(file: GitChangedFile): boolean {
    const tabKey = changeKey(set?.commit ?? null, file.path);
    return file.path === shownPath || app.selected === tabKey;
  }

  // Opens the change tab of `file`.
  function open(file: GitChangedFile) {
    if (set) void app.openChange(changeTabOf(set, file));
  }

  // Opens the change tab of `file` at a place that the search found.
  function openAt(file: GitChangedFile, hit: ChangeHit) {
    if (set) void app.openChangeAt(changeTabOf(set, file), hit);
  }

  const count = $derived(set?.files.length ?? 0);
  const now = () => Math.floor(Date.now() / 1000);

  // What the list says in place of its rows, or an empty text when it has
  // rows.
  const note = $derived.by(() => {
    if (changes.problem) return changes.problem;
    if (!changes.loaded) return 'Reading…';
    // The change has files, and the words of the search box may leave none.
    if (count > 0) {
      if (files.length > 0) return '';
      return search.emptyNote;
    }
    if (set?.commit) return 'This commit changed no file.';
    return 'No uncommitted changes.';
  });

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

<ChangedFileTree
  {files}
  hits={search.hits}
  closed={changes.closed}
  label="Changed files"
  {note}
  {isShown}
  ontoggle={(path) => changes.toggle(path)}
  onopen={open}
  onhit={openAt}
  onleave={() => changes.hide()}
/>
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
