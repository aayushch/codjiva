<script lang="ts">
  import { untrack } from 'svelte';
  import {
    branchName,
    comparedLabel,
    compareKey,
    compareTabOf,
    shortHash,
  } from '$lib/changes';
  import type { ChangeHit, ChangeTarget, GitChangedFile } from '$lib/ipc';
  import { app } from '$lib/state/app.svelte';
  import { branches } from '$lib/state/branches.svelte';
  import ChangedFileTree from './ChangedFileTree.svelte';
  import Icon from './Icon.svelte';
  import RowAbout from './RowAbout.svelte';

  // What the Branches tab of the sidebar shows while `branches.compared` is
  // set: the files that differ between two branches (see
  // lib/state/branches.svelte.ts). App.svelte renders it below the head of
  // the sidebar, which then has a button that goes back to the list of
  // branches.
  //
  // The two branches are named as in a pull request. `head` is the branch
  // whose changes are shown, and `base` the branch it is compared with,
  // which a pull request would merge it into. A file is listed with what
  // `head` did to it: a file that only `head` has counts as added, and a
  // file that `head` does not have counts as deleted.
  //
  // The comparison shows one of two things, and a button in the foot
  // changes between them (`branches.setSinceSplit`).
  //   - Every difference between the two branches as they are now. A
  //     comparison starts with this.
  //   - Only what `head` changed since the two branches parted, which is
  //     what a pull request of `head` into `base` shows. The button is
  //     drawn as pressed meanwhile.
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
  // The foot is one line below the list. From left to right it has:
  //   - the names of the two branches in the order of a pull request,
  //     "head → base", cut short with dots where the sidebar is too narrow.
  //     While the pointer is over them, a box above the foot has both
  //     names in full and says which commits are compared
  //     (RowAbout.svelte);
  //   - directly after the names, a button that exchanges the two branches
  //     (`branches.swap`);
  //   - at the right end, the button that changes between the two things a
  //     comparison shows, and the count of files, which is never cut.
  // The foot is there for as long as two branches are compared, also while
  // the list is being read and when it could not be read, so that the two
  // buttons can always be reached.
  //
  // The label of each button (`data-tip`) is drawn above the button, because
  // the foot is near the bottom of the window, and starts at the left edge
  // of the button, so that it runs to the right over the editor area and
  // is not cut off at the left edge of the window.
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
  // (`branches.searching`, see App.svelte), the list holds only what
  // `branches.fileSearch` finds: the files whose path has the words of the box,
  // or the files that hold its text in a changed line.
  const search = branches.fileSearch;
  const set = $derived(branches.set);
  const files = $derived.by(() => {
    if (!set) return [];
    return branches.searching ? search.filesOf(set.files) : set.files;
  });
  // The comparison on screen as the search for text names it, or null while
  // the list of its files is not there.
  const target = $derived.by((): ChangeTarget | null => {
    if (!set) return null;
    return { kind: 'compare', from: set.from, to: set.head.commit };
  });
  // `set` is another object whenever the list was read again. The changed
  // lines can then be other ones, so they are searched again.
  $effect(() => {
    void [set, search.query, search.mode];
    const wanted = branches.searching ? target : null;
    untrack(() => search.want(wanted));
  });
  $effect(() => () => search.stop());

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
    const tabKey = compareKey(
      set.base.refname,
      set.head.refname,
      file.path,
      set.sinceSplit,
    );
    return app.selected === tabKey;
  }

  // Opens the change tab of `file`.
  function open(file: GitChangedFile) {
    if (set) void app.openChange(compareTabOf(set, file));
  }

  // Opens the change tab of `file` at a place that the search found.
  function openAt(file: GitChangedFile, hit: ChangeHit) {
    if (set) void app.openChangeAt(compareTabOf(set, file), hit);
  }

  const count = $derived(set?.files.length ?? 0);

  // What the list says in place of its rows, or an empty text when it has
  // rows.
  const note = $derived.by(() => {
    if (branches.problem) return branches.problem;
    if (!branches.setLoaded) return 'Reading…';
    if (count === 0 && set?.sinceSplit)
      return `${set.head.name} changed no file since it left ${set.base.name}.`;
    if (count === 0) return 'The two branches have the same files.';
    if (files.length === 0) return search.emptyNote;
    return '';
  });

  // The two branches that are compared, as `branches.compared` has them,
  // with the names the interface shows. Null while no two are compared.
  const compared = $derived.by(() => {
    const now = branches.compared;
    if (!now) return null;
    return {
      head: branchName(now.head),
      base: branchName(now.base),
      sinceSplit: now.sinceSplit,
    };
  });

  // The box above the foot.
  let about: ReturnType<typeof RowAbout> | undefined = $state();

  // Which commits are compared, or undefined until git has answered.
  const comparedCommits = $derived.by(() => {
    if (!set) return undefined;
    const head = `${set.head.name} at ${shortHash(set.head.commit)}`;
    const from = shortHash(set.from);
    if (set.sinceSplit)
      return `What ${head} changed since the two parted at ${from}`;
    return `${head} compared with ${set.base.name} at ${from}`;
  });

  // What the box above the foot says: both names in full, and the commits
  // that are compared.
  function describe() {
    if (!compared) return undefined;
    return {
      title: comparedLabel(compared.head, compared.base),
      text: comparedCommits,
      notes: [],
    };
  }

  // What the label of the button that changes between the two things a
  // comparison shows says. The label is one line that is drawn over the
  // editor area, so it is short and does not repeat the names of the
  // branches. "The first branch" is the one in front of the arrow.
  const splitTip = $derived.by(() => {
    if (compared?.sinceSplit)
      return 'Pull request view is on · click to show every difference';
    return 'Pull request view: only what the first branch changed';
  });
</script>

<svelte:window onfocus={() => void branches.load()} />

<ChangedFileTree
  {files}
  hits={search.hits}
  closed={branches.closed}
  label="Files that differ"
  {note}
  {isShown}
  ontoggle={(path) => branches.toggle(path)}
  onopen={open}
  onhit={openAt}
  onleave={() => branches.back()}
/>
{#if compared}
  <div class="changes-foot compared">
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <span
      class="changes-what"
      onmouseenter={(event) => about?.show(0, event.currentTarget)}
      onmouseleave={() => about?.hide()}
      ><code>{compared.head}</code> → <code>{compared.base}</code></span
    >
    <button
      class="tb-btn tip-up tip-start"
      aria-label="Swap the two branches"
      data-tip="Swap the two branches"
      onclick={() => branches.swap()}><Icon name="pair" size={14} /></button
    >
    <span class="grow"></span>
    <button
      class="tb-btn tip-up tip-start"
      class:on={compared.sinceSplit}
      aria-pressed={compared.sinceSplit}
      aria-label="Compare as a pull request"
      data-tip={splitTip}
      onclick={() => branches.setSinceSplit(!compared.sinceSplit)}
      ><Icon name="pull-request" size={14} /></button
    >
    {#if set && branches.setLoaded && !branches.problem}
      <span class="changes-count">{count} {count === 1 ? 'file' : 'files'}</span
      >
    {/if}
  </div>
  <RowAbout bind:this={about} {describe} above />
{/if}
