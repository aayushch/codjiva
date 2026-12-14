<script lang="ts">
  import { untrack } from 'svelte';
  import {
    comparedLabel,
    compareKey,
    compareTabOf,
    matchingFiles,
    shortHash,
  } from '$lib/changes';
  import type { GitChangedFile } from '$lib/ipc';
  import { app } from '$lib/state/app.svelte';
  import { branches } from '$lib/state/branches.svelte';
  import ChangedFileTree from './ChangedFileTree.svelte';

  // What the Branches tab of the sidebar shows while `branches.compared` is
  // set: the files that differ between two branches (see
  // lib/state/branches.svelte.ts). App.svelte renders it below the head of
  // the sidebar, which then has a button that goes back to the list of
  // branches.
  //
  // The two branches are `set.base` and `set.head`. A file is listed with
  // what `set.head` did to it compared with `set.base`: a file that only
  // `set.head` has counts as added, and a file that only `set.base` has
  // counts as deleted.
  //
  // The list itself is drawn by ChangedFileTree.svelte: one row for every
  // file that differs, inside rows for the folders above it, with the keys
  // that move through the rows. This component tells it what a click does.
  //   - A click on the row of a folder closes or opens the folder
  //     (`branches.toggle`).
  //   - A click on the row of a file opens a change tab that shows the two
  //     versions of that file (see `app.openChange`).
  //   - Escape goes back to the list of branches (`branches.back`).
  //
  // One row is drawn as selected: the row of the file whose change tab is
  // on screen.
  //
  // The foot is one line below the list. It has the names of the two
  // branches with an arrow between them, cut short with dots where the
  // sidebar is too narrow, and then the count of files, which is never cut.
  // While the pointer is over the foot, its tooltip has both names in full
  // with the start of the hash of the commit each branch was compared at.
  //
  // While the list is being read, when it could not be read and when it is
  // empty, a line in the place of the list says so.
  //
  // The list is read again when one of the two branches has another newest
  // commit. To learn that, the list of branches is read whenever git has
  // been asked for the changed files again and gave another answer
  // (`app.gitChecks`), and when the window comes to the front, because a
  // fetch in a terminal changes none of what `app.gitChecks` counts.
  // `branches.load` then reads the comparison again if a newest commit is
  // another one.

  // While the search box in the head of the sidebar is open
  // (`branches.searching`, see App.svelte), the list holds only the files
  // whose path has every word of `branches.fileQuery`.
  const query = $derived(branches.searching ? branches.fileQuery : '');
  const set = $derived(branches.set);
  const files = $derived(set ? matchingFiles(set.files, query) : []);

  // The answer git had given when this panel appeared. `branches.compare`
  // has read the comparison by then, so that answer is not a reason to read
  // the list of branches.
  let checksRead = app.gitChecks;
  $effect(() => {
    const checks = app.gitChecks;
    if (checks === checksRead) return;
    checksRead = checks;
    // `branches.load` reads and writes state of `branches`. It runs outside
    // the tracking of this effect, so that only `app.gitChecks` runs the
    // effect again.
    untrack(() => void branches.load());
  });

  // True for the file of the list whose change tab is on screen.
  function isShown(file: GitChangedFile): boolean {
    if (!set) return false;
    const tabKey = compareKey(set.base.refname, set.head.refname, file.path);
    return app.selected === tabKey;
  }

  // Opens the change tab of `file`.
  function open(file: GitChangedFile) {
    if (set) void app.openChange(compareTabOf(set, file));
  }

  const count = $derived(set?.files.length ?? 0);

  // What the list says in place of its rows, or an empty text when it has
  // rows.
  const note = $derived.by(() => {
    if (branches.problem) return branches.problem;
    if (!branches.setLoaded) return 'Reading…';
    if (count === 0) return 'The two branches have the same files.';
    if (files.length === 0) return 'No file has these words.';
    return '';
  });

  // The tooltip of the foot: each branch with the start of the hash of the
  // commit it was compared at.
  const footTitle = $derived.by(() => {
    if (!set) return '';
    const base = `${set.base.name} at ${shortHash(set.base.commit)}`;
    const head = `${set.head.name} at ${shortHash(set.head.commit)}`;
    return comparedLabel(base, head);
  });
</script>

<svelte:window onfocus={() => void branches.load()} />

<ChangedFileTree
  {files}
  closed={branches.closed}
  label="Files that differ"
  {note}
  {isShown}
  ontoggle={(path) => branches.toggle(path)}
  onopen={open}
  onleave={() => branches.back()}
/>
{#if set && branches.setLoaded && !branches.problem}
  <div class="changes-foot" title={footTitle}>
    <span class="changes-what"
      ><code>{set.base.name}</code> → <code>{set.head.name}</code></span
    >
    <span class="changes-count">{count} {count === 1 ? 'file' : 'files'}</span>
  </div>
{/if}
