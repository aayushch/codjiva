<script lang="ts">
  import { untrack } from 'svelte';
  import { agoOf, dateOf } from '$lib/blame';
  import { matchingCommits, shortHash } from '$lib/changes';
  import Icon from './Icon.svelte';
  import { app, rowHeight } from '$lib/state/app.svelte';
  import { changes } from '$lib/state/changes.svelte';

  // The list of the commits of the current branch, in the Commits tab of
  // the sidebar (see lib/state/changes.svelte.ts). App.svelte renders it
  // while no commit is open in that tab.
  //
  // The first row is "Uncommitted changes" while git reports changed files.
  // Below it are the commits, newest first. A row has the first line of the
  // commit message and, below it, the start of the hash, the author and the
  // age. A commit that joins two lines of history has the word "merge"
  // after its message, and its message is paler. A click on a row lists the
  // files of that change in this tab (ChangesPanel.svelte).
  //
  // While the pointer is over a row, a box beside the sidebar shows the
  // whole first line of the message, the author, the day and the time, and
  // the full hash. It appears at once. The pointer can be moved from the
  // row into the box: the box stays for `ABOUT_STAYS` milliseconds after
  // the pointer left the row, and for as long as the pointer is over the
  // box. In the box the text can be selected, and a button copies the
  // hash.
  //
  // When the workspace is a folder inside the repository, git lists only
  // the commits that changed something in that folder.
  //
  // The list is read from git in parts. The next part is read when the user
  // has scrolled near the end of what was read. Every row is ROW_HEIGHT
  // pixels tall, and only the rows in view, plus OVERSCAN above and below,
  // are in the page.
  //
  // One row is drawn as selected: the row of the commit whose change is on
  // screen in the diff view.
  //
  // When the user comes back to this list from the files of a change, the
  // row of that change has a pale tint of the theme's main colour for a
  // moment, and the tint then fades away. This shows the user which change
  // they were looking at.
  //
  // Keys, while the list has focus. The up and down arrow keys move the
  // cursor, and Enter and Space do what a click on the row does.
  //
  // The list is read again whenever git has been asked for the changed
  // files again (`app.gitChecks`), which happens when the window comes to
  // the front and when a file changes on disk.
  //
  // The search box. While `changes.searching` is true, the head of the
  // sidebar holds a box for words (see App.svelte), and the list holds only
  // the commits whose message, hash or author has every word
  // (`changes.commitQuery`). Only the commits that
  // were read are looked through. While the commits that are left do not
  // fill the list, older parts are read, until one fills it or the branch
  // has no older commit.
  //
  // ROW_HEIGHT grows and shrinks with the text size chosen in Settings (see
  // `rowHeight`), and every row is given it.
  const ROW_HEIGHT = $derived(rowHeight(50, app.settings?.codeFontSize));
  const OVERSCAN = 10;
  // The change the user came back from, as `changes.leftChange` describes
  // it, or null. Its row has the fading background. It is taken from
  // `changes` once, when this list appears, so that the row fades only one
  // time. It is null again when the fading has ended.
  let leftChange = $state(changes.leftChange);
  changes.leftChange = null;
  // The next part is read when fewer than this many rows are below the
  // rows in view.
  const READ_AHEAD = 40;

  let viewport: HTMLDivElement | undefined = $state();
  let scrollTop = $state(0);
  let height = $state(600);
  // The position in `rows` of the row the arrow keys move from.
  let cursor = $state(0);

  // The rows of the list. A null stands for the row of the changes that
  // are not committed.
  const query = $derived(changes.searching ? changes.commitQuery : '');
  const found = $derived(matchingCommits(changes.commits, query));
  // The row of the changes that are not committed is left out while the
  // list is cut down to words, unless the words are in its own name.
  const pendingShown = $derived(
    app.gitEntries.length > 0 &&
      matchingCommits(
        [
          {
            commit: '',
            author: '',
            time: 0,
            summary: 'Uncommitted changes',
            merge: false,
          },
        ],
        query,
      ).length > 0,
  );
  const rows = $derived([...(pendingShown ? [null] : []), ...found]);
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
    view.scrollTop = changes.commitsTop;
    return () => observer.disconnect();
  });

  // A list that took the place of another one starts at its top, where
  // the new commits are. The number is compared with the one the list had
  // when this component appeared, so that a list the user comes back to
  // stays where they left it.
  const replacedAtStart = changes.commitsReplaced;
  let replacedSeen = replacedAtStart;
  $effect(() => {
    const replaced = changes.commitsReplaced;
    if (replaced === replacedSeen || !viewport) return;
    replacedSeen = replaced;
    viewport.scrollTop = 0;
    scrollTop = 0;
    changes.commitsTop = 0;
  });

  // `changes.loadCommits` reads and writes state of `changes`. It runs
  // outside the tracking of this effect, so that only `app.gitChecks` runs
  // the effect again.
  $effect(() => {
    void app.gitChecks;
    untrack(() => void changes.loadCommits());
  });

  // The next part is read when the rows in view are near the end of the
  // list. The effect also runs when a part was read (`changes.commits`):
  // while the list is cut down to words, a part may add no row, and the
  // part after it is then read as well.
  $effect(() => {
    void changes.commits;
    if (last >= rows.length - READ_AHEAD)
      untrack(() => void changes.loadMoreCommits());
  });

  // The full hash of the commit whose change the diff view shows, or null.
  // An empty text stands for the changes that are not committed.
  const shown = $derived.by(() => {
    const whole = app.shownChange?.whole;
    return whole ? (whole.commit ?? '') : null;
  });

  function activate(index: number) {
    if (index < 0 || index >= rows.length) return;
    cursor = index;
    const row = rows[index];
    void changes.show(row ? row.commit : null);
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
    let next: number;
    if (event.key === 'ArrowDown') next = Math.min(rows.length - 1, cursor + 1);
    else if (event.key === 'ArrowUp') next = Math.max(0, cursor - 1);
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = rows.length - 1;
    else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      activate(cursor);
      return;
    } else return;
    event.preventDefault();
    cursor = next;
    reveal(next);
  }

  // The row the pointer is over, and where the box about it is on screen,
  // in pixels of the window. Null while the pointer is over no row. The box
  // is placed by the window and not by the sidebar, because the sidebar
  // cuts off what is wider than itself.
  let about = $state<{ index: number; left: number; top: number } | null>(null);
  // How long the box stays after the pointer left the row or the box, in
  // milliseconds. It is the time the pointer has to cross from one to the
  // other.
  const ABOUT_STAYS = 200;
  let aboutTimer: ReturnType<typeof setTimeout> | undefined;
  // Removes the box after `ABOUT_STAYS` milliseconds, unless `keepAbout`
  // or `showAbout` is called before that.
  function hideAboutSoon() {
    clearTimeout(aboutTimer);
    aboutTimer = setTimeout(() => (about = null), ABOUT_STAYS);
  }
  const keepAbout = () => clearTimeout(aboutTimer);
  // Removes the box at once.
  function hideAbout() {
    clearTimeout(aboutTimer);
    about = null;
  }
  // True for a moment after the hash was copied, while its button shows a
  // tick.
  let copied = $state(false);
  function copyHash(commit: string) {
    navigator.clipboard
      .writeText(commit)
      .then(() => {
        copied = true;
        setTimeout(() => (copied = false), 1200);
      })
      .catch((error) => app.fail(error));
  }
  // Shows the box for the row at `index`, to the right of the element
  // `row` and level with it. Near the bottom of the window the box is moved
  // up, so that it stays inside the window.
  function showAbout(index: number, row: HTMLElement) {
    clearTimeout(aboutTimer);
    const at = row.getBoundingClientRect();
    about = {
      index,
      left: at.right + 6,
      top: Math.max(8, Math.min(at.top, window.innerHeight - 120)),
    };
  }
  const aboutRow = $derived(about ? rows[about.index] : undefined);

  const pending = $derived(app.gitEntries.length);
  const now = () => Math.floor(Date.now() / 1000);
</script>

<div
  class="tree commit-log"
  role="listbox"
  tabindex="0"
  aria-label="Commits"
  bind:this={viewport}
  onscroll={() => {
    scrollTop = viewport!.scrollTop;
    changes.commitsTop = scrollTop;
    hideAbout();
  }}
  onkeydown={onKey}
>
  {#if changes.commitsLoaded && rows.length === 0}
    <div class="changes-note">
      {query.trim()
        ? changes.moreCommits
          ? 'Looking through older commits…'
          : 'No commit has these words.'
        : 'This branch has no commits yet.'}
    </div>
  {:else if !changes.commitsLoaded}
    <div class="changes-note">Reading…</div>
  {/if}
  <div class="tree-sizer" style:height="{rows.length * ROW_HEIGHT}px">
    <div style:transform="translateY({first * ROW_HEIGHT}px)">
      {#each visible as row, i (row ? row.commit : 'pending')}
        {@const index = first + i}
        {@const selected = shown != null && shown === (row ? row.commit : '')}
        <!-- svelte-ignore a11y_click_events_have_key_events -->
        <div
          class="log-row"
          style:height="{ROW_HEIGHT}px"
          class:selected
          class:cursor={index === cursor}
          class:merge={row?.merge}
          class:left={leftChange === (row ? row.commit : '')}
          onanimationend={(event) => {
            if (event.target === event.currentTarget) leftChange = null;
          }}
          role="option"
          aria-selected={selected}
          tabindex="-1"
          onclick={() => activate(index)}
          onmouseenter={(event) => showAbout(index, event.currentTarget)}
          onmouseleave={hideAboutSoon}
        >
          {#if row}
            <span class="log-title"
              ><span class="log-summary"
                >{row.summary || shortHash(row.commit)}</span
              >{#if row.merge}<span class="log-merge">merge</span>{/if}</span
            >
            <span class="log-detail"
              ><code>{shortHash(row.commit)}</code> · {row.author} · {agoOf(
                row.time,
                now(),
              )}</span
            >
          {:else}
            <span class="log-title"
              ><span class="log-summary">Uncommitted changes</span></span
            >
            <span class="log-detail"
              >{pending} changed {pending === 1 ? 'file' : 'files'}</span
            >
          {/if}
        </div>
      {/each}
    </div>
  </div>
</div>
{#if about && aboutRow !== undefined}
  <div
    class="changes-whole reach"
    role="tooltip"
    style:left="{about.left}px"
    style:top="{about.top}px"
    style:max-width="460px"
    onmouseenter={keepAbout}
    onmouseleave={hideAboutSoon}
  >
    {#if aboutRow}
      {@const commit = aboutRow.commit}
      <b>{aboutRow.summary || shortHash(commit)}</b>
      {#if aboutRow.merge}<p class="muted">A merge commit</p>{/if}
      <p class="muted">{aboutRow.author} · {dateOf(aboutRow.time)}</p>
      <p class="muted hash">
        <code>{commit}</code>
        <button
          class="tb-btn"
          aria-label="Copy the hash of the commit"
          title={copied ? 'Copied' : 'Copy the hash'}
          onclick={() => copyHash(commit)}
          ><Icon name={copied ? 'check' : 'copy'} size={13} /></button
        >
      </p>
    {:else}
      <b>Uncommitted changes</b>
      <p class="muted">The files with changes that are not committed</p>
    {/if}
  </div>
{/if}
