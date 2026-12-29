<script lang="ts">
  import { untrack } from 'svelte';
  import { agoOf, dateOf } from '$lib/blame';
  import { matchingBranches, shortHash } from '$lib/changes';
  import type { GitBranch } from '$lib/ipc';
  import { app, rowHeight, type MenuItem } from '$lib/state/app.svelte';
  import { branches } from '$lib/state/branches.svelte';
  import RowAbout from './RowAbout.svelte';

  // The list of the branches of the repository, in the Branches tab of the
  // sidebar (see lib/state/branches.svelte.ts). App.svelte renders it while
  // no two branches are being compared in that tab.
  //
  // The first row is the branch that is checked out. Below it are the other
  // local branches and then the remote-tracking branches, such as
  // `origin/main`. Each of the two groups has the branch with the newest
  // commit first.
  //
  // A row has the name of the branch and, below it, the start of the hash
  // of its newest commit, the age of that commit and the first line of its
  // message. After the name a row can have these words:
  //   - "current" for the branch that is checked out;
  //   - "remote" for a remote-tracking branch;
  //   - "compare" for the branch the user selected to compare another
  //     branch with (`branches.picked`). The word is followed by a small
  //     button with a cross, which takes that choice back
  //     (`branches.unpick`). While the pointer is over the button, a label
  //     above it says so, and the box about the row is not shown;
  //   - "switching…" while git is checking the branch out.
  //
  // While the pointer is over a row, a box beside the sidebar shows the whole
  // name of the branch and, for its newest commit, the whole first line of
  // the message, the author, the day and the time, and the full hash with a
  // button that copies it (RowAbout.svelte). The row cuts the name and the
  // message short where the sidebar is narrow.
  //
  // The menu of a row. A right click on a row opens it, and so do Enter and
  // Space for the row the cursor is on.
  //   - "Switch to the branch" checks the branch out (`app.switchBranch`).
  //     It is disabled for the branch that is checked out, and while a
  //     switch is running.
  //   - "Select for compare" makes the branch the one whose changes a
  //     comparison shows, as the branch of a pull request is.
  //   - "Compare with …" names the branch that was selected for compare. It
  //     is in the menu of every other branch. It lists the files that
  //     differ between the two branches in this tab
  //     (BranchChanges.svelte). The branch of the menu is the one the
  //     selected branch is compared with, as the branch a pull request is
  //     merged into. So the selected branch has the new version of each
  //     file and the branch of the menu the old version.
  //
  // A click on a row moves the cursor to it and does nothing else.
  //
  // Keys, while the list has focus. The up and down arrow keys, Home and
  // End move the cursor.
  //
  // When the list is read from git. It is read only while this component
  // is on screen.
  //   - When this component appears.
  //   - Whenever git has been asked for the changed files again and gave
  //     another answer (`app.gitChecks`), which happens after a commit, a
  //     checkout or a change of a file.
  //   - When the window comes to the front. A branch that was made, deleted
  //     or fetched in a terminal changes none of what `app.gitChecks`
  //     counts, so the list is read when the user comes back to the app.
  //
  // The search box. While `branches.searching` is true, the head of the
  // sidebar holds a box for words (see App.svelte), and the list holds only
  // the branches that have every word of `branches.branchQuery`, in the
  // name of the branch or in the name of the author of its newest commit.
  //
  // Every row is ROW_HEIGHT pixels tall, and only the rows in view, plus
  // OVERSCAN above and below, are in the page. ROW_HEIGHT grows and shrinks
  // with the text size chosen in Settings (see `rowHeight`).
  const ROW_HEIGHT = $derived(rowHeight(50, app.settings?.codeFontSize));
  const OVERSCAN = 10;

  let viewport: HTMLDivElement | undefined = $state();
  let scrollTop = $state(0);
  let height = $state(600);
  // The position in `rows` of the row the arrow keys move from.
  let cursor = $state(0);
  // The box that describes the row the pointer is over.
  let about: ReturnType<typeof RowAbout> | undefined = $state();
  // Where the label of the button with the cross is: the top left corner of
  // that button, in pixels of the window. Null while the pointer is not over
  // the button. The label is placed by the window and is outside the list,
  // because the list cuts off what is wider than itself.
  let unpickTip = $state<{ left: number; top: number } | null>(null);

  const query = $derived(branches.searching ? branches.branchQuery : '');
  const rows = $derived(matchingBranches(branches.list, query));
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
    const view = viewport;
    const observer = new ResizeObserver(() => {
      height = view.clientHeight;
    });
    observer.observe(view);
    // The list is where the user left it.
    view.scrollTop = branches.top;
    return () => observer.disconnect();
  });

  // `branches.load` reads and writes state of `branches`. It runs outside
  // the tracking of this effect, so that only `app.gitChecks` runs the
  // effect again.
  $effect(() => {
    void app.gitChecks;
    untrack(() => void branches.load());
  });

  // The commands of the menu of the row of `branch`.
  function menuOf(branch: GitBranch): MenuItem[] {
    const items: MenuItem[] = [
      {
        label: 'Switch to the branch',
        disabled: branch.current || branches.switching != null,
        action: () => void app.switchBranch(branch),
      },
      {
        label: 'Select for compare',
        action: () => branches.pick(branch.refname),
      },
    ];
    const picked = branches.pickedBranch;
    if (picked && picked.refname !== branch.refname)
      items.push({
        label: `Compare with ${picked.name}`,
        action: () => void branches.compare(branch.refname, picked.refname),
      });
    return items;
  }

  // Scrolls the list so that the row at `index` is in view.
  function reveal(index: number) {
    if (!viewport) return;
    const top = index * ROW_HEIGHT;
    if (top < viewport.scrollTop) viewport.scrollTop = top;
    else if (top + ROW_HEIGHT > viewport.scrollTop + viewport.clientHeight)
      viewport.scrollTop = top + ROW_HEIGHT - viewport.clientHeight;
  }

  // Opens the menu of the row the cursor is on, under that row.
  function openMenuAtCursor() {
    const branch = rows[cursor];
    const row = viewport?.querySelector<HTMLElement>('.log-row.cursor');
    if (!branch || !row) return;
    hideTips();
    app.openMenuBelow(row, menuOf(branch));
  }

  function onKey(event: KeyboardEvent) {
    let next: number;
    if (event.key === 'ArrowDown') next = Math.min(rows.length - 1, cursor + 1);
    else if (event.key === 'ArrowUp') next = Math.max(0, cursor - 1);
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = rows.length - 1;
    else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      openMenuAtCursor();
      return;
    } else return;
    event.preventDefault();
    cursor = next;
    reveal(next);
  }

  // What the list says in place of its rows, or an empty text when it has
  // rows.
  const note = $derived.by(() => {
    if (!branches.loaded) return 'Reading…';
    if (rows.length > 0) return '';
    if (query.trim()) return 'No branch has these words.';
    return 'This repository has no branches yet.';
  });

  // What the box beside the sidebar says about the row at `index`, or
  // undefined when the list has no row there.
  function describe(index: number) {
    const branch = rows[index];
    if (!branch) return undefined;
    return {
      title: branch.name,
      text: branch.summary,
      notes: [`${branch.author} · ${dateOf(branch.time)}`],
      commit: branch.commit,
    };
  }

  // Removes the box about a row and the label of the button with the cross.
  function hideTips() {
    about?.hide();
    unpickTip = null;
  }

  // The pointer came onto the button with the cross.
  function enterUnpick(button: HTMLElement) {
    if (app.menu) return;
    about?.hide();
    const { left, top } = button.getBoundingClientRect();
    unpickTip = { left, top };
  }

  // The pointer left the button with the cross in the row at `index`. It is
  // still over that row, so the box about the row is shown again. If the
  // pointer left the row as well, the row's own `mouseleave` comes next and
  // removes the box.
  function leaveUnpick(index: number, button: HTMLElement) {
    unpickTip = null;
    const row = button.closest<HTMLElement>('.log-row');
    if (row) about?.show(index, row);
  }

  const now = () => Math.floor(Date.now() / 1000);
</script>

<svelte:window onfocus={() => void branches.load()} />

<div
  class="tree branch-log"
  role="listbox"
  tabindex="0"
  aria-label="Branches"
  bind:this={viewport}
  onscroll={() => {
    scrollTop = viewport!.scrollTop;
    branches.top = scrollTop;
    hideTips();
  }}
  onkeydown={onKey}
>
  {#if note}<div class="changes-note">{note}</div>{/if}
  <div class="tree-sizer" style:height="{rows.length * ROW_HEIGHT}px">
    <div style:transform="translateY({first * ROW_HEIGHT}px)">
      {#each visible as branch, i (branch.refname)}
        {@const index = first + i}
        <!-- svelte-ignore a11y_click_events_have_key_events -->
        <div
          class="log-row"
          style:height="{ROW_HEIGHT}px"
          class:selected={branch.current}
          class:cursor={index === cursor}
          role="option"
          aria-selected={branch.current}
          tabindex="-1"
          onclick={() => (cursor = index)}
          onmouseenter={(event) => about?.show(index, event.currentTarget)}
          onmouseleave={() => about?.hideSoon()}
          oncontextmenu={(event) => {
            cursor = index;
            hideTips();
            app.openMenu(event, menuOf(branch));
          }}
        >
          <span class="log-title"
            ><span class="log-summary">{branch.name}</span
            >{#if branches.switching === branch.refname}<span class="log-merge"
                >switching…</span
              >{:else if branch.current}<span class="log-merge">current</span
              >{/if}{#if branch.remote}<span class="log-merge">remote</span
              >{/if}{#if branches.picked === branch.refname}<span
                class="log-merge picked"
                >compare<button
                  class="unpick"
                  aria-label="Do not compare with this branch"
                  onmouseenter={(event) => enterUnpick(event.currentTarget)}
                  onmouseleave={(event) =>
                    leaveUnpick(index, event.currentTarget)}
                  onclick={(event) => {
                    event.stopPropagation();
                    unpickTip = null;
                    branches.unpick();
                  }}>✕</button
                ></span
              >{/if}</span
          >
          <span class="log-detail"
            ><code>{shortHash(branch.commit)}</code> · {agoOf(
              branch.time,
              now(),
            )} · {branch.summary}</span
          >
        </div>
      {/each}
    </div>
  </div>
</div>
<RowAbout bind:this={about} {describe} />
{#if unpickTip}
  <div
    class="job-tip"
    role="tooltip"
    style:left="{unpickTip.left}px"
    style:top="{unpickTip.top}px"
  >
    Do not compare with this branch
  </div>
{/if}
