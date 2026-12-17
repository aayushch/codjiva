<script lang="ts">
  import { tick } from 'svelte';
  import {
    matchingDiscussions,
    type DiscussionEntry,
    type DiscussionKind,
  } from '$lib/discussions';
  import { app } from '$lib/state/app.svelte';
  import { discuss } from '$lib/state/discuss.svelte';
  import Icon from './Icon.svelte';

  // The dialog that lists every discussion of the workspace and goes to one
  // of them. It has a text box and, below the box, one row for each
  // discussion, the one that was added to last first. App.svelte shows the
  // dialog while `app.dialog` is 'discussions'.
  //
  // A row has two lines, and every row is as tall as every other.
  //   - The first line is the title of the discussion, which is the start
  //     of its first question. A title that is too long for the line is
  //     cut short with dots.
  //   - The second line says what the discussion is about. It starts with
  //     the name of the file, which is never cut short. After it come the
  //     part of the file, the visual or the change, and then the path of
  //     the folder the file is in, in fainter text. The folder is cut
  //     short first when the line is too long, and then the part.
  // A word at the right end of the row says which of the four kinds the
  // discussion is (`KIND_WORD`). The tooltip of a row has the whole title
  // and the whole path.
  //
  // Searching. Text in the box leaves only the discussions that hold every
  // word of it (see `matchingDiscussions` in $lib/discussions): in the
  // title, in the name of the file, in the name of the part, or in the
  // start of the code the discussion was started about.
  //
  // Going to a discussion (`discuss.goTo`). The dialog closes, and the app
  // shows the file, the visual or the change the discussion is about, with
  // the discussion open in the panel beside it.
  //
  // The keyboard. The text box has the keyboard focus for as long as the
  // dialog is open, also after a click in the list. One row is the chosen
  // row (`cursor`), and it has a tinted background.
  //   - The up and down arrows choose the row above and the row below.
  //   - Enter goes to the discussion of the chosen row.
  //   - Escape closes the dialog. App.svelte handles that key.
  //
  // The pointer. A click on a row goes to its discussion. Moving the
  // pointer over a row makes it the chosen row.
  //
  // Rows in the page. A workspace can have thousands of discussions, so the
  // page does not get a row for each of them at once. It starts with the
  // first LIST_STEP rows. When the list is scrolled to within NEAR_END
  // pixels of its end, or the chosen row is the last row in the page, the
  // next LIST_STEP rows are added.
  const LIST_STEP = 50;
  const NEAR_END = 400;

  // The word at the right end of a row, for each kind of discussion.
  const KIND_WORD: Record<DiscussionKind, string> = {
    part: 'code',
    file: 'file',
    visual: 'visual',
    change: 'change',
  };

  let query = $state('');
  const found = $derived(matchingDiscussions(discuss.entries, query));
  let rowsInPage = $state(LIST_STEP);
  const rows = $derived(found.slice(0, rowsInPage));
  // The place of the chosen row in `rows`.
  let cursor = $state(0);

  // The element that holds the rows.
  let list = $state<HTMLElement>();
  // Scrolls the list so that the chosen row is in view. It waits for the
  // page to be drawn with the chosen row first.
  async function reveal() {
    await tick();
    list?.querySelector('.quick-row.on')?.scrollIntoView({ block: 'nearest' });
  }

  // Adds the next rows to the page when there are more.
  function addRows() {
    if (rowsInPage < found.length) rowsInPage += LIST_STEP;
  }

  function onScroll() {
    if (!list) return;
    const left = list.scrollHeight - list.scrollTop - list.clientHeight;
    if (left < NEAR_END) addRows();
  }

  function onInput(event: Event) {
    query = (event.currentTarget as HTMLInputElement).value;
    rowsInPage = LIST_STEP;
    cursor = 0;
    if (list) list.scrollTop = 0;
  }

  function choose(entry: DiscussionEntry | undefined) {
    if (!entry) return;
    app.dialog = null;
    void discuss.goTo(entry.thread);
  }

  function onKey(event: KeyboardEvent) {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (cursor >= rows.length - 1) addRows();
      cursor = Math.min(cursor + 1, Math.max(0, found.length - 1));
      void reveal();
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      cursor = Math.max(0, cursor - 1);
      void reveal();
    } else if (event.key === 'Enter') {
      event.preventDefault();
      choose(rows[cursor]);
    }
  }

  // Where the pointer was at the last `mousemove` event the list got, in
  // pixels from the top left corner of the window's page area, or null
  // before the first one. A browser also sends `mousemove` when the list
  // scrolls under a pointer that is still, and when the dialog appears
  // under the pointer. Those events must not move the chosen row away from
  // the row the keyboard chose, so an event at the same position as the one
  // before it is ignored, and so is the first event.
  let pointer: { x: number; y: number } | null = null;
  function onMove(event: MouseEvent, index: number) {
    const before = pointer;
    if (before?.x === event.clientX && before.y === event.clientY) return;
    pointer = { x: event.clientX, y: event.clientY };
    if (before) cursor = index;
  }

  // What the list says in place of its rows.
  const none = $derived.by(() => {
    if (query.trim()) return 'No discussion has these words.';
    return 'There is no discussion yet. Select code in a file and choose Discuss.';
  });

  const focus = (el: HTMLInputElement) => el.focus();
</script>

<div
  class="scrim top"
  role="presentation"
  onclick={(e) => {
    if (e.target === e.currentTarget) app.dialog = null;
  }}
>
  <div class="dialog quick" role="dialog" aria-label="Go to a discussion">
    <input
      class="input"
      placeholder="Go to a discussion…   Type words of its title, its file or its code"
      value={query}
      oninput={onInput}
      onkeydown={onKey}
      use:focus
      role="combobox"
      aria-expanded="true"
      aria-controls="discussion-pick-list"
      aria-activedescendant={rows[cursor]
        ? `discussion-pick-${rows[cursor].thread.id}`
        : undefined}
      spellcheck="false"
      autocomplete="off"
    />
    <!-- A press of a mouse button in the list would take the keyboard focus
         out of the text box. `preventDefault` stops that, and the click
         still reaches the row. -->
    <div
      class="quick-list discussion-pick"
      id="discussion-pick-list"
      role="listbox"
      tabindex="-1"
      aria-label="Discussions"
      bind:this={list}
      onscroll={onScroll}
      onmousedown={(e) => e.preventDefault()}
    >
      {#each rows as entry, index (entry.thread.id)}
        <button
          class="quick-row"
          class:on={index === cursor}
          id="discussion-pick-{entry.thread.id}"
          role="option"
          aria-selected={index === cursor}
          tabindex="-1"
          title="{entry.title} · {entry.where}"
          onclick={() => choose(entry)}
          onmousemove={(e) => onMove(e, index)}
        >
          <Icon name="chat" />
          <span class="lines">
            <span class="name">{entry.title}</span>
            <span class="where">
              {#if entry.file}<span class="file">{entry.file}</span>{/if}
              {#if entry.part}<span class="part">{entry.part}</span>{/if}
              {#if entry.folder}<span class="folder">{entry.folder}</span>{/if}
            </span>
          </span>
          <span class="nav-tag">{KIND_WORD[entry.kind]}</span>
        </button>
      {:else}
        <div class="quick-none">{none}</div>
      {/each}
    </div>
  </div>
</div>
