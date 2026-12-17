<script lang="ts">
  import { onMount, tick } from 'svelte';
  import {
    currentStop,
    howTag,
    rootOf,
    stopById,
    stopLabel,
    trailFound,
    trailRows,
    type TrailRow,
  } from '$lib/trail';
  import { app } from '$lib/state/app.svelte';
  import TrailRails from './TrailRails.svelte';

  // The dialog that lists the code trail (`app.trail`, see lib/trail.ts) and
  // goes to one of its stops. It has a text box and, below the box, the
  // same tree of rows as the Trail tab of the sidebar (TrailPanel.svelte).
  // App.svelte shows the dialog while `app.dialog` is 'trail'.
  //
  // The keyboard. The text box has the keyboard focus for as long as the
  // dialog is open, also after a click in the list. One row is the chosen
  // row (`cursor`), and it has a tinted background.
  //   - The up and down arrows choose the row above and the row below.
  //   - Enter goes to the stop of the chosen row and closes the dialog.
  //   - While the box is empty, the right arrow shows the stops of the
  //     chosen file, and the left arrow hides them. On a row under a file,
  //     the left arrow chooses the row of that file.
  //   - Escape closes the dialog. App.svelte handles that key.
  //
  // The pointer. A click on a row goes to its stop and closes the dialog.
  // A click on the arrow of a file hides the stops of the file or shows
  // them. Moving the pointer over a row makes it the chosen row.
  //
  // Searching. Text in the box leaves only the stops that match it (see
  // `trailFound` in lib/trail.ts): the stops in a file whose path contains
  // the text, and the stops whose name contains it. A stop above a match is
  // listed too, in fainter text, so that the match is still under the stops
  // the user followed to reach it. While the box has text, every file
  // shows its stops and has no arrow.
  //
  // Which files show their stops when the dialog opens. Only the file that
  // holds the current stop shows its stops, as in the Trail tab. The
  // arrows the user clicks here are forgotten when the dialog closes, and
  // they do not change the Trail tab.
  //
  // The row of the current stop has a coloured bar at its left edge. When
  // the file that holds the current stop hides its stops, the row of that
  // file has the bar.

  let query = $state('');

  // The `id` of the file the user opened that holds the current stop, or
  // null when the trail is empty.
  const currentFile = $derived.by(() => {
    const current = currentStop(app.trail);
    return current ? rootOf(app.trail, current).id : null;
  });

  // What the user chose with the arrow of a file, by the `id` of the file:
  // true to show its stops and false to hide them. A file that is not in
  // here shows its stops only when it holds the current stop.
  let chosen = $state<Record<number, boolean>>({});
  const closed = $derived(
    new Set(
      app.trail.stops
        .filter(
          (stop) =>
            stop.parent == null &&
            !(chosen[stop.id] ?? stop.id === currentFile),
        )
        .map((stop) => stop.id),
    ),
  );

  // What the search keeps, or null while the box is empty.
  const found = $derived(query.trim() ? trailFound(app.trail, query) : null);
  const rows = $derived(
    found ? trailRows(found.trail) : trailRows(app.trail, closed),
  );

  // The `id` of the stop that the chosen row starts at for the text that
  // is in the box now, or null when the list is empty.
  //   - With text in the box, it is the first row that matches the text.
  //   - With an empty box, it is the row of the current stop.
  //   - With an empty box and no current stop, it is the first row.
  function firstChoice(): number | null {
    const first = found
      ? rows.find((row) => found.matches.has(row.stop.id))
      : rows.find((row) => row.stop.id === app.trail.current);
    return (first ?? rows[0])?.stop.id ?? null;
  }

  // The `id` of the stop of the chosen row.
  let chosenStop = $state(firstChoice());
  // The place of the chosen row in `rows`. It is the first row when the
  // list has no row for `chosenStop`.
  const cursor = $derived(
    Math.max(
      0,
      rows.findIndex((row) => row.stop.id === chosenStop),
    ),
  );

  // The element that holds the rows.
  let list = $state<HTMLElement>();
  // Scrolls the list so that the chosen row is in view. It waits for the
  // page to be drawn with the chosen row first.
  async function reveal() {
    await tick();
    list?.querySelector('.trail-row.on')?.scrollIntoView({ block: 'nearest' });
  }
  onMount(reveal);

  function choose(row: TrailRow | undefined) {
    if (!row) return;
    app.dialog = null;
    app.goToStop(row.stop.id);
  }

  // Hides the stops of the file of `row` when they are listed, and lists
  // them when they are hidden. The row of the file becomes the chosen row.
  function fold(row: TrailRow) {
    chosen[row.stop.id] = !row.open;
    chosenStop = row.stop.id;
    reveal();
  }

  function onInput(event: Event) {
    query = (event.currentTarget as HTMLInputElement).value;
    chosenStop = firstChoice();
    reveal();
  }

  function onKey(event: KeyboardEvent) {
    const row = rows[cursor];
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const next = rows[cursor + (event.key === 'ArrowDown' ? 1 : -1)];
      if (next) chosenStop = next.stop.id;
      reveal();
    } else if (event.key === 'Enter') {
      event.preventDefault();
      choose(row);
    } else if (
      (event.key === 'ArrowRight' || event.key === 'ArrowLeft') &&
      query === '' &&
      row
    ) {
      // The box is empty, so the caret has nowhere to move, and the two
      // arrows work on the tree.
      event.preventDefault();
      const isFile = row.stop.parent == null;
      const show = event.key === 'ArrowRight';
      if (isFile && row.under > 0 && row.open !== show) fold(row);
      else if (!isFile && !show) {
        chosenStop = rootOf(app.trail, row.stop).id;
        reveal();
      }
    }
  }

  // Where the pointer was at the last `mousemove` event the list got, in
  // pixels from the top left corner of the window's page area, or null
  // before the first one.
  let pointer: { x: number; y: number } | null = null;
  // Makes the row of the stop `id` the chosen row when the user moves the
  // pointer over it. A browser also sends `mousemove` when the list scrolls
  // under a pointer that is still, and when the dialog appears under the
  // pointer. Those events must not move the chosen row away from the row
  // the keyboard chose, so two cases are ignored.
  //   - The event has the same position as the event before it.
  //   - The event is the first one, which has no event before it to
  //     compare with.
  function onMove(event: MouseEvent, id: number) {
    const before = pointer;
    if (before?.x === event.clientX && before.y === event.clientY) return;
    pointer = { x: event.clientX, y: event.clientY };
    if (before) chosenStop = id;
  }

  const focus = (el: HTMLInputElement) => el.focus();
</script>

<div
  class="scrim top"
  role="presentation"
  onclick={(e) => {
    if (e.target === e.currentTarget) app.dialog = null;
  }}
>
  <div
    class="dialog quick"
    role="dialog"
    aria-label="Go to a stop of the trail"
  >
    <input
      class="input"
      placeholder="Go to a stop of the trail…   Type part of a file name or of a name"
      value={query}
      oninput={onInput}
      onkeydown={onKey}
      use:focus
      role="combobox"
      aria-expanded="true"
      aria-controls="trail-pick-list"
      aria-activedescendant={rows[cursor]
        ? `trail-pick-${rows[cursor].stop.id}`
        : undefined}
      spellcheck="false"
      autocomplete="off"
    />
    <!-- A press of a mouse button in the list would take the keyboard focus
         out of the text box. `preventDefault` stops that, and the click
         still reaches the row. -->
    <div
      class="quick-list trail-pick"
      id="trail-pick-list"
      role="listbox"
      tabindex="-1"
      aria-label="Code trail"
      bind:this={list}
      onmousedown={(e) => e.preventDefault()}
    >
      {#each rows as row, index (row.stop.id)}
        {@const stop = row.stop}
        {@const label = stopLabel(stop, stopById(app.trail, stop.parent))}
        {@const tag = howTag(stop.how)}
        <div
          class="trail-row"
          class:file={stop.parent == null}
          class:on={index === cursor}
          class:here={stop.id === app.trail.current ||
            (!row.open && stop.id === currentFile)}
          class:above={found != null && !found.matches.has(stop.id)}
          role="presentation"
          onmousemove={(e) => onMove(e, stop.id)}
        >
          {#if stop.parent != null}
            <TrailRails {row} below={rows[index + 1]} />
          {:else if row.under && !found}
            <button
              class="trail-fold"
              tabindex="-1"
              aria-expanded={row.open}
              aria-label="{row.open
                ? 'Hide'
                : 'Show'} the stops of {label.title}"
              onclick={() => fold(row)}>{row.open ? '▾' : '▸'}</button
            >
          {:else}
            <span class="trail-fold"></span>
          {/if}
          <button
            class="trail-go"
            id="trail-pick-{stop.id}"
            role="option"
            aria-selected={index === cursor}
            tabindex="-1"
            title={label.hint}
            onclick={() => choose(row)}
          >
            <span class="name">{label.title}</span>
            <span class="where">{label.where}</span>
            {#if tag}<span class="nav-tag">{tag}</span>{/if}
          </button>
          {#if row.under}<span class="trail-count">{row.under}</span>{/if}
        </div>
      {:else}
        <p class="trail-note">
          {#if found}
            No stop of the trail has a file or a name like that.
          {:else}
            Open a file and go to a definition. The way you take through the
            code is listed here.
          {/if}
        </p>
      {/each}
    </div>
  </div>
</div>
