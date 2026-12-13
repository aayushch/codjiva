<script lang="ts">
  import { untrack } from 'svelte';
  import type { Pin } from '$lib/bookmarks';
  import { splitPath } from '$lib/nav';
  import {
    currentStop,
    filesOfTree,
    howTag,
    rootOf,
    stopById,
    stopLabel,
    trailRows,
    type TrailStop,
  } from '$lib/trail';
  import { app, type MenuItem, type MenuSwatches } from '$lib/state/app.svelte';
  import { sharedColour, TAB_COLOURS } from '$lib/tabs';
  import Icon from './Icon.svelte';
  import TrailRails from './TrailRails.svelte';

  // The Trail tab of the sidebar. It has two lists, one above the other.
  //
  // The code trail (`app.trail`, see lib/trail.ts) shows how the user went
  // from one place in the code to another.
  //   - A file the user opened is a row at the left edge.
  //   - A place the user came to by following a name is a row below the
  //     row it was followed from. It shows the name, and the file and the
  //     line the name led to.
  //   - A place the user came to by a click on a link in an answer of a
  //     discussion is a row below the file the discussion is about. It
  //     shows the file and the line of the place and the tag "cited".
  //     The label that appears over the row names the discussion.
  // The row of the stop the user is at is drawn as chosen. A click on a row
  // goes to that stop. A row with a line has a pin button, which pins that
  // line, or removes the pin when the line is pinned. The button in the
  // heading empties the trail.
  //
  // How the rows under a file are drawn (`trailRows` in lib/trail.ts gives
  // each row its `level`, `start`, `more` and `lines`, and TrailRails.svelte
  // draws them). Every stop under a file has a small square in front of
  // its name, and lines join the squares as in a tree view.
  //   - Names the user followed one after the other are rows in one column.
  //     A vertical line joins the square of each row to the square of the
  //     row directly above it, which is the stop it was followed from.
  //   - A row that starts a branch (`start`) is one step further right than
  //     the stop it was followed from. A vertical line goes down from that
  //     stop, and a horizontal line goes from the vertical line to the
  //     square of the row. A stop has several branches when the user went
  //     back to it and followed another name. The vertical line ends at
  //     the last of them.
  //   - The stops followed from the file itself are branches of the file.
  //     Their vertical line starts below the arrow of the file.
  //   - A row inside a branch has the vertical line of each stop further
  //     up the list that still has a branch below this row (`lines`).
  //
  // Files that are open and closed. A file with stops under it has an arrow
  // in front of its name and the number of those stops at its end. A click
  // on the arrow hides the stops of the file or shows them. Until the user
  // clicks an arrow, only the file that holds the current stop shows its
  // stops. When another stop becomes the current one, the file that holds
  // it shows its stops again. A file that hides the current stop is drawn
  // as chosen.
  //
  // The context menu of a row of the code trail (`openMenu`). Two of its
  // commands are about the tree the row is in: the file the user opened
  // that is at the top of the tree, and every stop under that file. The
  // files of the tree are that file and every file one of those stops is
  // in.
  //   - "Close the tabs of other files" closes every file tab that is not
  //     the tab of a file of the tree.
  //   - The row of colours gives the tabs of the files of the tree one
  //     colour, or takes their colours away. The menu has the row only
  //     while a file of the tree has a tab.
  //   - "Remove from the trail" takes the row out of the trail. The row of
  //     a file is taken out with every stop under it. Any other row is
  //     taken out alone.
  //   - "Copy path" and "Copy relative path" copy the path of the file of
  //     the row.
  //
  // The pinned lines (`app.allPins`) are the lines the user pinned in any
  // file of the workspace, in the order of the files. A click on a row goes
  // to the line, and the button at the end of the row removes the pin.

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
  // When another stop becomes the current one, the file that holds it
  // loses a choice to hide its stops.
  $effect(() => {
    void app.trail.current;
    const file = currentFile;
    if (file != null && untrack(() => chosen[file]) === false)
      delete chosen[file];
  });

  const isOpen = (file: number) => chosen[file] ?? file === currentFile;
  const closed = $derived(
    new Set(
      app.trail.stops
        .filter((stop) => stop.parent == null && !isOpen(stop.id))
        .map((stop) => stop.id),
    ),
  );
  const rows = $derived(trailRows(app.trail, closed));

  const isPinned = (stop: TrailStop) =>
    app.pinsOf(stop.path).some((pin) => pin.line === stop.line);

  // True for the pinned line the source view is at.
  const isShown = (pin: Pin) =>
    app.selected === pin.path &&
    app.tab === 'source' &&
    app.sourceLine === pin.line;

  // The row of colours in the context menu of a row of the trail. `files`
  // holds the paths of the files of the tree the row is in. The button of a
  // colour is drawn as chosen when every tab of those files has that
  // colour. The button for no colour is drawn as chosen when none of those
  // tabs has a colour.
  function coloursFor(files: string[]): MenuSwatches {
    const shared = sharedColour(app.openFiles, new Set(files));
    const choices = TAB_COLOURS.map((colour) => ({
      colour: `var(--tab-${colour})`,
      label: `Mark the tabs of these files ${colour}`,
      chosen: shared === colour,
      action: () => app.colourOpenFiles(files, colour),
    }));
    return {
      label: 'Tab colour',
      choices: [
        {
          colour: null,
          label: 'No colour for the tabs of these files',
          chosen: shared === null,
          action: () => app.colourOpenFiles(files, null),
        },
        ...choices,
      ],
    };
  }

  // Opens the context menu of the row of `stop` (see the top of this file).
  function openMenu(event: MouseEvent, stop: TrailStop) {
    const fileName = splitPath(rootOf(app.trail, stop).path).name;
    const files = filesOfTree(app.trail, stop.id);
    const inTree = new Set(files);
    const tabsOfTree = app.openFiles.filter((file) => inTree.has(file.path));
    const otherTabs = app.openFiles.length - tabsOfTree.length;

    let removes = 'Takes this stop out of the trail. The stops under it stay.';
    if (stop.parent == null)
      removes = `Takes ${fileName} and every stop under it out of the trail. No tab is closed.`;

    const items: MenuItem[] = [
      {
        label: 'Close the tabs of other files',
        detail: `Keeps the tabs of ${fileName} and of the files that were reached from it. Every other tab is closed.`,
        disabled: otherTabs === 0,
        action: () => void app.closeFilesExcept(files, stop.path),
      },
      {
        label: 'Remove from the trail',
        detail: removes,
        action: () => app.removeFromTrail(stop.id),
      },
      'separator',
      { label: 'Copy path', action: () => app.copyPath(stop.path, true) },
      { label: 'Copy relative path', action: () => app.copyPath(stop.path) },
    ];
    let colours: MenuSwatches | undefined;
    if (tabsOfTree.length) colours = coloursFor(files);
    app.openMenu(event, items, colours);
  }

  // The key that pins a line with a double click on its number, as each
  // system writes it.
  const alt = $derived(app.info?.platform === 'macos' ? '⌥' : 'Alt+');
</script>

<div class="trail-panel">
  <div class="trail-head">
    <span>Trail</span>
    <span class="grow"></span>
    {#if rows.length}
      <button
        class="tb-btn tip-end"
        data-tip="Clear the trail"
        aria-label="Clear the trail"
        onclick={() => app.clearTrail()}><Icon name="close" /></button
      >
    {/if}
  </div>
  <div class="trail-list" aria-label="Code trail">
    {#each rows as { stop, level, under, open }, index (stop.id)}
      {@const label = stopLabel(stop, stopById(app.trail, stop.parent))}
      {@const tag = howTag(stop.how)}
      {@const pinned = isPinned(stop)}
      {@const isFile = stop.parent == null}
      <!-- The row takes no keyboard focus. The buttons in it do. The row
           listens only for the right-click that opens its menu. -->
      <!-- svelte-ignore a11y_no_static_element_interactions -->
      <div
        class="trail-row"
        class:file={isFile}
        class:on={stop.id === app.trail.current ||
          (!open && stop.id === currentFile)}
        data-level={level}
        oncontextmenu={(event) => openMenu(event, stop)}
      >
        {#if isFile}
          {#if under}
            <button
              class="trail-fold"
              aria-expanded={open}
              aria-label="{open ? 'Hide' : 'Show'} the stops of {label.title}"
              onclick={() => (chosen[stop.id] = !open)}
              >{open ? '▾' : '▸'}</button
            >
          {:else}
            <span class="trail-fold"></span>
          {/if}
        {:else}
          <TrailRails row={rows[index]} below={rows[index + 1]} />
        {/if}
        <button
          class="trail-go"
          title={label.hint}
          aria-current={stop.id === app.trail.current ? 'true' : undefined}
          onclick={() => app.goToStop(stop.id)}
        >
          <span class="name">{label.title}</span>
          <span class="where">{label.where}</span>
          {#if tag}<span class="nav-tag">{tag}</span>{/if}
        </button>
        {#if under}<span class="trail-count">{under}</span>{/if}
        {#if stop.line != null}
          <button
            class="tb-btn trail-act"
            class:pinned
            title={pinned ? 'Remove the pin from this line' : 'Pin this line'}
            aria-label={pinned
              ? 'Remove the pin from this line'
              : 'Pin this line'}
            aria-pressed={pinned}
            onclick={() =>
              pinned ? app.removePin(stop.path, stop.line!) : app.pinStop(stop)}
            ><Icon name="pin" size={13} /></button
          >
        {/if}
      </div>
    {:else}
      <p class="trail-note">
        Open a file and go to a definition. The way you take through the code is
        listed here.
      </p>
    {/each}
  </div>
  <div class="trail-head">
    <span
      >Pinned lines{app.allPins.length ? ` · ${app.allPins.length}` : ''}</span
    >
  </div>
  <div class="trail-list pins" aria-label="Pinned lines">
    {#each app.allPins as pin (`${pin.path}:${pin.line}`)}
      <div class="trail-row" class:on={isShown(pin)}>
        <button
          class="trail-go"
          title="{pin.path}:{pin.line}"
          onclick={() => app.selectFile(pin.path, pin.line)}
        >
          <span class="bookmark-mark pin"></span>
          <span class="where">{splitPath(pin.path).name}:{pin.line}</span>
          <span class="nav-code">{pin.text.trim()}</span>
        </button>
        <button
          class="tb-btn trail-act"
          title="Remove the pin"
          aria-label="Remove the pin from {pin.path}:{pin.line}"
          onclick={() => app.removePin(pin.path, pin.line)}
          ><Icon name="close" size={12} /></button
        >
      </div>
    {:else}
      <p class="trail-note">
        {alt}double-click a line number in the code to pin that line.
      </p>
    {/each}
  </div>
</div>
