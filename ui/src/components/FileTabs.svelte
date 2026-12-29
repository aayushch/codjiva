<script lang="ts">
  import { onDestroy, tick, untrack } from 'svelte';
  import { cubicOut } from 'svelte/easing';
  import { PIPELINE_PREFIX } from '$lib/artifacts';
  import { isChangeTab, shortHash } from '$lib/changes';
  import { api } from '$lib/ipc';
  import { app, type MenuItem, type MenuSwatches } from '$lib/state/app.svelte';
  import { changes } from '$lib/state/changes.svelte';
  import { edits } from '$lib/state/edits.svelte';
  import {
    hasSourceView,
    labelsOf,
    sideOf,
    TAB_COLOURS,
    type OpenFile,
    type Side,
  } from '$lib/tabs';
  import { tabDrag } from '$lib/state/tab-drag.svelte';
  import { watches } from '$lib/state/watches.svelte';
  import Icon from './Icon.svelte';

  // The row of file tabs above the toolbar. `app.openFiles` holds one tab for
  // every file, folder, pipeline and change of a file the user has selected
  // and not closed.
  //
  // While the editor area is split, each side has a row of its own with its
  // tabs. `side` says whose row this is. The tab on screen of the side that
  // does not have the focus has a muted line along its top in place of the
  // amber one. The context menu of a tab splits the editor area, moves the
  // tab to the other side, turns the split, and ends it.
  //
  // A change tab shows what a commit, or the changes that are not committed,
  // did to one file (see $lib/changes). It can be told from the tab of the
  // file itself by three things. Its icon is the plus and minus of the
  // Changes button. After its name it has the start of the hash of the
  // commit, or "uncommitted". The name of a file the change deleted is
  // struck through. When the tab is too narrow for both, the words after
  // the name are cut short before the name is.
  //
  // A click on a tab shows what it stands for, in the view it was last looked
  // at in. The tab of what is on screen is drawn with the editor's background
  // and an amber line along its top.
  //
  // A tab is closed with its ✕ button, which is at the left end of the tab,
  // with a click of the middle mouse button, or from its context menu.
  // Closing the tab that is on screen shows the tab next to it.
  //
  // The context menu of the tab of a file or a folder can also copy its path
  // and show it in the file manager. The tab of a file can open the file in
  // the external editor that is set in Settings. For the file on screen the
  // editor is given the line the source view was last sent to.
  //
  // Every tab has the same width. The tabs share the width of the row, and
  // the stylesheet gives the width of a tab a lower and an upper limit. When
  // the tabs are at the lower limit and still wider than the row, the row
  // scrolls sideways. The mouse wheel scrolls it, and the tab on screen is
  // scrolled into view when it changes.
  //
  // Closing several tabs without moving the pointer. A tab that is closed
  // with the pointer leaves the widths of the other tabs as they are, in
  // `kept`. The tab to the right of the closed tab moves to where the closed
  // tab was, so its ✕ button is under the pointer and the next click closes
  // it. The tabs share the width of the row again when the pointer leaves the
  // row.
  //
  // The tabs to the right of a tab that was closed move to their new place
  // in `MOVE_MS` milliseconds. A tab that is opened takes its place at once,
  // and so do the tabs to its right.
  //
  // The user changes the order of the tabs by dragging a tab to another
  // place in its row. The order is kept when the folder is opened again
  // (see `app.moveOpenFile`). While the editor area is split, the tab of a
  // file can also be dragged into the row of the other side, which moves it
  // to that side (see `app.toOtherSide`).
  //
  // A tab has a small amber dot while a job is running for its file, and a
  // small dot in the colour of its name while the user has changed its
  // file in the source view and not saved it (see edits.svelte.ts).
  // Closing such a tab asks about the changes first.
  //
  // The user can give a tab a colour, to find it again among many tabs. The
  // context menu of a tab has a row of round buttons under its commands, one
  // for each colour of `TAB_COLOURS` and one that takes the colour away. A
  // tab with a colour has a line of that colour along its bottom and a
  // faint tint of it as its background. The amber line along the top still
  // shows which tab is on screen. The colour is kept with the tab when the
  // folder is opened again (see `app.colourOpenFile`).
  const titles = $derived(
    Object.fromEntries(
      app.artifacts
        .filter((a) => a.kind === 'pipeline')
        .map((a) => [a.id, a.title]),
    ),
  );
  let { side }: { side: Side } = $props();
  const tabs = $derived(app.openFiles.filter((file) => sideOf(file) === side));
  // The path of the tab that is on screen on this side.
  const shown = $derived(app.panes[side].selected);
  const focused = $derived(app.focusedSide === side);

  // The labels of the tabs by their paths. Tabs of both sides that have the
  // same name show their folders.
  const labels = $derived.by(() => {
    const paths = app.openFiles.map((file) => file.path);
    const made = labelsOf(paths, titles);
    return new Map(paths.map((path, at) => [path, made[at]]));
  });
  // The paths that a running job is about.
  const busy = $derived(
    new Set(
      app.jobs
        .filter((job) => job.status === 'running')
        .map((job) => job.subject),
    ),
  );

  // How long a tab takes to move to a new place or to change its width, in
  // milliseconds.
  const MOVE_MS = 120;

  // True when the user has asked the operating system for less motion. The
  // tabs then change place and width at once.
  const lessMotion = () =>
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  let strip: HTMLDivElement | undefined = $state();

  // Set while the widths of the tabs are kept as they are, and null
  // otherwise. `width` is the width of every tab in pixels. `tabs` is the
  // number of tabs there were when the widths were first kept. The row has an
  // empty space of `width` pixels at its end for every tab closed since then,
  // so the row does not scroll when a tab is closed.
  let kept: { width: number; tabs: number } | null = $state(null);

  // Closes the tab `tab` of `path` for a click of the pointer. The widths of
  // the tabs are kept from now on if the pointer is over the row. The pointer
  // is not over the row when the ✕ button was pressed with the keyboard, and
  // the widths are not kept then, because `release` runs only when the
  // pointer leaves the row.
  function closeByPointer(path: string, tab: HTMLElement) {
    if (!kept && strip?.matches(':hover'))
      kept = {
        width: tab.getBoundingClientRect().width,
        tabs: tabs.length,
      };
    void app.closeOpenFile(path);
  }

  // Stops keeping the widths of the tabs. The tabs share the width of the row
  // again, and each tab changes from the kept width to its new width in
  // `MOVE_MS` milliseconds.
  async function release() {
    if (!kept) return;
    const from = kept.width;
    kept = null;
    await tick();
    if (lessMotion()) return;
    for (const tab of strip?.querySelectorAll('.file-tab') ?? []) {
      const to = tab.getBoundingClientRect().width;
      if (Math.abs(to - from) < 0.5) continue;
      tab.animate(
        [
          { flex: 'none', width: `${from}px` },
          { flex: 'none', width: `${to}px` },
        ],
        { duration: MOVE_MS, easing: 'ease-out' },
      );
    }
  }

  // A new tab needs room in the row, so the widths are no longer kept when a
  // tab is opened.
  let tabCount = 0;
  $effect(() => {
    if (tabs.length > tabCount) kept = null;
    tabCount = tabs.length;
  });

  // Moves a tab from the place it had before the list of tabs changed, `from`,
  // to the place it has now, `to`. Svelte calls this for every tab whose
  // position in the list changed.
  //   - A tab that is now further left is moved over time. It was to the right
  //     of a closed tab, or the user changed the order of the tabs.
  //   - A tab that is now further right is moved over time when the user
  //     changed the order of the tabs (`reordered`). Otherwise it made room
  //     for a new tab, and it is there at once.
  function slide(_tab: Element, { from, to }: { from: DOMRect; to: DOMRect }) {
    const moved = from.left - to.left;
    const movesOverTime = moved > 0 || reordered;
    return {
      duration: movesOverTime && !lessMotion() ? MOVE_MS : 0,
      easing: cubicOut,
      css: (_done: number, left: number) =>
        `transform: translateX(${left * moved}px)`,
    };
  }

  // Dragging a tab to another place.
  //
  // A drag starts when the pointer has moved `DRAG_START` pixels from where
  // the main button was pressed on a tab. While it goes on, the dragged tab
  // is pale, and a line between two tabs shows where it would be put.
  // Releasing the button puts it there. Pressing Escape ends the drag, and
  // every tab stays where it was.
  //
  // Which row the tab is put in (`sideAt`).
  //   - While the pointer is over the row of the other side, the tab is put
  //     in that row. The other side then shows the file and has the focus.
  //   - Anywhere else the tab is put in its own row. Only the sideways
  //     position of the pointer counts then, so the pointer may leave the row
  //     above or below. What is on screen stays the same.
  //   - The tab of a folder, a pipeline or a change stays in its own row,
  //     because it cannot be beside another file.
  //
  // The row the drag started in handles the pointer until the drag ends. It
  // writes the drag into `tabDrag`, which both rows read to draw the line.
  //
  // Scrolling. When the tabs do not fit in the row the tab would be put in,
  // that row scrolls while the pointer is within `SCROLL_EDGE` pixels of its
  // left or right end, or beyond that end, so that a place that is out of
  // view can be reached. It scrolls faster the closer the pointer is to the
  // end, up to `SCROLL_SPEED` pixels a second.
  const DRAG_START = 5;
  // The width of the strip at each end of the row in which a drag scrolls the
  // row, in pixels. It is about a third of the narrowest tab.
  const SCROLL_EDGE = 45;
  // The fastest a drag scrolls the row, in pixels a second. That is about six
  // of the narrowest tabs a second.
  const SCROLL_SPEED = 900;

  // The tab of this row the main button was pressed on, and where. Null while
  // the button is up.
  let pressed: { path: string; x: number; y: number } | null = null;
  // Tells the other row where this row is.
  $effect(() => {
    const own = strip ?? null;
    tabDrag.rows[side] = own;
    return () => {
      if (tabDrag.rows[side] === own) tabDrag.rows[side] = null;
    };
  });
  // Where this row draws the line of a drag: the index of the tab the dragged
  // tab would be in front of, or the number of tabs for the end of the row.
  // It is null when the tab would not be put in this row, and when it would
  // stay where it is.
  const dropAt = $derived.by(() => {
    const drag = tabDrag.now;
    if (!drag || drag.side !== side) return null;
    if (drag.from !== side) return drag.to;
    const from = tabs.findIndex((file) => file.path === drag.path);
    const staysThere = drag.to === from || drag.to === from + 1;
    if (staysThere) return null;
    return drag.to;
  });
  // True from the end of a drag until the click that the release of the button
  // causes has been handled, so that this click does not show the tab.
  let dragJustEnded = false;
  // True while the tabs move to their new places after a drag (see `slide`).
  let reordered = false;

  // While a drag goes on, the root element has the class `dragging-handle`.
  // With it no text can be selected, and the frames of blueprints and films
  // ignore the pointer, so this window still hears the pointer while it is
  // over one of them (see app-extra.css).
  const dragging = $derived(tabDrag.now?.from === side);
  $effect(() => {
    if (!dragging) return;
    document.documentElement.classList.add('dragging-handle');
    return () => document.documentElement.classList.remove('dragging-handle');
  });

  // A press on the ✕ button of a tab does not start a drag.
  function pressTab(event: PointerEvent, path: string) {
    const onButton = (event.target as Element).closest('.file-tab-close');
    if (event.button !== 0 || onButton) return;
    pressed = { path, x: event.clientX, y: event.clientY };
  }

  // The side whose row the tab of `path` would be put in when it is released
  // at the point (`x`, `y`) of the window.
  function sideAt(path: string, x: number, y: number): Side {
    const other: Side = side === 0 ? 1 : 0;
    const box = tabDrag.rows[other]?.getBoundingClientRect();
    if (!box || !hasSourceView(path)) return side;
    const overOther =
      x >= box.left && x < box.right && y >= box.top && y < box.bottom;
    return overOther ? other : side;
  }

  // The place a tab would be put at in the row `row` when it is released at
  // `x`: the index of the first tab whose middle is to the right of `x`, or
  // the number of tabs when there is none.
  function placeAt(row: HTMLElement | null, x: number): number {
    const drawn = [...(row?.querySelectorAll('.file-tab') ?? [])];
    const index = drawn.findIndex((tab) => {
      const box = tab.getBoundingClientRect();
      return x < box.left + box.width / 2;
    });
    if (index < 0) return drawn.length;
    return index;
  }

  // How fast the row `row` scrolls while the pointer of a drag is at `x`, in
  // pixels a second. A negative number scrolls towards the first tab. It is 0
  // while the pointer is near neither end.
  function scrollSpeedAt(row: HTMLElement | null, x: number): number {
    if (!row) return 0;
    const box = row.getBoundingClientRect();
    const fromLeft = Math.max(0, x - box.left);
    const fromRight = Math.max(0, box.right - x);
    if (fromLeft < SCROLL_EDGE)
      return -SCROLL_SPEED * (1 - fromLeft / SCROLL_EDGE);
    if (fromRight < SCROLL_EDGE)
      return SCROLL_SPEED * (1 - fromRight / SCROLL_EDGE);
    return 0;
  }

  // The scrolling of a drag runs once for each frame the window draws, and
  // only while there is something to scroll. `scrollFrame` is the request for
  // the next frame, or 0 while it does not run. `scrollAt` is the time of the
  // frame before. `scrollRest` is the part of a pixel that was left over,
  // because the row scrolls by whole pixels.
  let scrollFrame = 0;
  let scrollAt = 0;
  let scrollRest = 0;

  function scrollWhileDragging(now: number) {
    scrollFrame = 0;
    const drag = tabDrag.now;
    if (!drag) return;
    const row = tabDrag.rows[drag.side];
    const speed = scrollSpeedAt(row, drag.x);
    if (!row || speed === 0) return;
    // A frame that comes late, for example after the window was hidden, counts
    // as 50 milliseconds at most, so that the row does not jump. The time of
    // the first frame can be before `scrollAt`, because the browser takes the
    // time of a frame before it handles the pointer event that started the
    // scrolling. That frame counts as 0 milliseconds.
    const elapsed = Math.max(0, Math.min(now - scrollAt, 50));
    scrollAt = now;
    const wanted = scrollRest + (speed * elapsed) / 1000;
    const whole = Math.trunc(wanted);
    scrollRest = wanted - whole;
    const before = row.scrollLeft;
    row.scrollLeft = before + whole;
    const atItsEnd = whole !== 0 && row.scrollLeft === before;
    if (atItsEnd) return;
    scrollFrame = requestAnimationFrame(scrollWhileDragging);
  }

  function movePointer(event: PointerEvent) {
    if (!pressed) return;
    const { path } = pressed;
    const [x, y] = [event.clientX, event.clientY];
    const moved = Math.hypot(x - pressed.x, y - pressed.y);
    if (!tabDrag.now && moved < DRAG_START) return;
    const into = sideAt(path, x, y);
    const row = tabDrag.rows[into];
    tabDrag.now = { path, from: side, x, side: into, to: placeAt(row, x) };
    const startsScrolling = scrollFrame === 0 && scrollSpeedAt(row, x) !== 0;
    if (startsScrolling) {
      scrollAt = performance.now();
      scrollRest = 0;
      scrollFrame = requestAnimationFrame(scrollWhileDragging);
    }
  }

  // Other tabs are under the pointer after this row has scrolled, by the drag
  // or by the mouse wheel, so the place of the dragged tab is worked out
  // again.
  function onRowScroll() {
    const drag = tabDrag.now;
    if (!drag || drag.side !== side) return;
    tabDrag.now = { ...drag, to: placeAt(strip ?? null, drag.x) };
  }

  // Ends the drag that started in this row, if there is one.
  function endDrag() {
    if (!pressed) return;
    pressed = null;
    tabDrag.now = null;
    cancelAnimationFrame(scrollFrame);
    scrollFrame = 0;
  }
  onDestroy(endDrag);

  function releasePointer(event: PointerEvent) {
    const ended = pressed && tabDrag.now;
    endDrag();
    if (!ended) return;
    dragJustEnded = true;
    setTimeout(() => (dragJustEnded = false), 0);
    const { path } = ended;
    const into = sideAt(path, event.clientX, event.clientY);
    const to = placeAt(tabDrag.rows[into], event.clientX);
    if (into !== side) return void app.toOtherSide(path, to);
    reordered = true;
    setTimeout(() => (reordered = false), MOVE_MS);
    app.moveOpenFile(path, to);
  }

  function cancelDrag(event: KeyboardEvent) {
    if (event.key !== 'Escape' || !pressed || !tabDrag.now) return;
    event.preventDefault();
    event.stopPropagation();
    endDrag();
  }

  // Scrolls the tab on screen into view when another tab is shown, and when a
  // tab is opened or closed. It does not scroll when the order of the tabs
  // changes, so a tab the user has dragged stays in view. It does not scroll
  // while the widths are kept, because then the next ✕ button would no longer
  // be under the pointer.
  const openCount = $derived(tabs.length);
  $effect(() => {
    void [shown, openCount];
    if (untrack(() => kept)) return;
    strip
      ?.querySelector('.file-tab.on')
      ?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  });

  // What a tab's path is, for its icon.
  const iconOf = (path: string) =>
    isChangeTab(path)
      ? 'diff'
      : path.startsWith(PIPELINE_PREFIX)
        ? 'viz'
        : path.endsWith('/')
          ? 'dir'
          : 'file';

  // The tooltip of the tab with the given path. `name` is the name the tab
  // shows.
  function titleOf(path: string, name: string) {
    if (path.startsWith(PIPELINE_PREFIX)) return `Pipeline · ${name}`;
    const shown = changes.tabs[path];
    if (!shown) return path;
    // What the tab compares: the two branches of a comparison, the change
    // of one commit, or the changes that are not committed.
    let what = 'changes that are not committed';
    if (shown.commit) what = `changed by the commit ${shortHash(shown.commit)}`;
    if (shown.compare) {
      const { base, head, sinceSplit } = shown.compare;
      what = `the branch ${head.name} compared with the branch ${base.name}`;
      if (sinceSplit)
        what = `what the branch ${head.name} changed since it left ${base.name}`;
    }
    const words = [shown.file.path, what];
    if (shown.file.status === 'deleted') words.push('deleted');
    return words.join(' · ');
  }

  // The row of colours in the context menu of the tab `file`.
  function coloursFor(file: OpenFile): MenuSwatches {
    const choices = TAB_COLOURS.map((colour) => ({
      colour: `var(--tab-${colour})`,
      label: `Mark this tab ${colour}`,
      chosen: file.colour === colour,
      action: () => app.colourOpenFile(file.path, colour),
    }));
    return {
      label: 'Colour',
      choices: [
        {
          colour: null,
          label: 'No colour',
          chosen: !file.colour,
          action: () => app.colourOpenFile(file.path, null),
        },
        ...choices,
      ],
    };
  }

  // The commands for the split of the editor area in the menu of the tab of
  // `path`. Only the tab of a file can be beside another one, so the tab of a
  // folder, a pipeline or a change has no command that moves it.
  function splitItems(path: string): MenuItem[] {
    const canMove = hasSourceView(path);
    if (!app.split) {
      if (!canMove) return [];
      const disabled = app.openFiles.length < 2;
      return [
        'separator',
        {
          label: 'Split right',
          disabled,
          action: () => app.splitOpenFile(path, 'right'),
        },
        {
          label: 'Split down',
          disabled,
          action: () => app.splitOpenFile(path, 'down'),
        },
      ];
    }
    const down = app.split === 'down';
    const items: MenuItem[] = ['separator'];
    if (canMove)
      items.push({
        label: 'Move to the other side',
        action: () => app.toOtherSide(path),
      });
    items.push(
      {
        label: down ? 'Arrange side by side' : 'Arrange one above the other',
        action: () => app.turnSplit(down ? 'right' : 'down'),
      },
      { label: 'Join the two sides', action: () => app.joinSides() },
    );
    return items;
  }

  function menuFor(path: string): MenuItem[] {
    const items: MenuItem[] = [
      { label: 'Close', action: () => app.closeOpenFile(path) },
      {
        label: 'Close the other tabs',
        disabled: tabs.length < 2,
        action: () => app.closeOtherFiles(path),
      },
      ...splitItems(path),
    ];
    if (path.startsWith(PIPELINE_PREFIX)) return items;
    // A change tab is not a file of the workspace. When a file with its
    // name is on disk, the menu can show that file.
    if (isChangeTab(path)) {
      const file = changes.tabs[path]?.file.file;
      if (file)
        items.push('separator', {
          label: 'Open the file',
          action: () => app.selectFile(file),
        });
      return items;
    }
    items.push('separator');
    // Another program on this computer cannot open a file of a remote
    // machine.
    const isHere = !app.workspace?.machine;
    if (isHere && !path.endsWith('/'))
      items.push({
        label: 'Open in external editor',
        action: () =>
          api
            .openExternal(
              path,
              path === app.selected ? (app.sourceLine ?? undefined) : undefined,
            )
            .catch((error) => app.fail(error)),
      });
    if (isHere)
      items.push(
        {
          label: 'Reveal in file manager',
          action: () => api.reveal(path).catch((error) => app.fail(error)),
        },
        'separator',
      );
    items.push(
      { label: 'Copy path', action: () => app.copyPath(path, true) },
      { label: 'Copy relative path', action: () => app.copyPath(path) },
    );
    return items;
  }
</script>

<svelte:window
  onpointermove={movePointer}
  onpointerup={releasePointer}
  onpointercancel={endDrag}
  onkeydowncapture={cancelDrag}
/>

<!-- The row does not take keyboard focus. Each tab in it does. The row
     listens only for the pointer leaving it. -->
<!-- svelte-ignore a11y_interactive_supports_focus -->
<div
  class="file-tabs"
  class:beside={!focused}
  class:second={side === 1}
  role="tablist"
  aria-label={side === 1 ? 'Open files of the second side' : 'Open files'}
  bind:this={strip}
  onwheel={(event) => {
    if (strip && event.deltaY && !event.deltaX)
      strip.scrollLeft += event.deltaY;
  }}
  onscroll={onRowScroll}
  onpointerleave={release}
>
  {#each tabs as file, i (file.path)}
    {@const label = labels.get(file.path) ?? { name: file.path, where: '' }}
    {@const on = file.path === shown}
    <div
      class="file-tab"
      class:on
      class:change={isChangeTab(file.path)}
      class:kept
      class:dragged={tabDrag.now?.path === file.path}
      class:drop-before={dropAt === i}
      class:drop-after={dropAt === tabs.length && i === tabs.length - 1}
      data-colour={file.colour}
      style:width={kept ? `${kept.width}px` : null}
      animate:slide
      role="tab"
      tabindex="0"
      aria-selected={on}
      title={titleOf(file.path, label.name)}
      onpointerdown={(event) => pressTab(event, file.path)}
      onclick={() => {
        if (!dragJustEnded) app.showOpenFile(file.path);
      }}
      onauxclick={(event) => {
        if (event.button !== 1) return;
        event.preventDefault();
        closeByPointer(file.path, event.currentTarget);
      }}
      onkeydown={(event) => {
        if (event.target !== event.currentTarget) return;
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        app.showOpenFile(file.path);
      }}
      oncontextmenu={(event) =>
        app.openMenu(event, menuFor(file.path), coloursFor(file))}
    >
      <button
        class="file-tab-close"
        aria-label="Close {label.name}"
        title="Close"
        onclick={(event) => {
          event.stopPropagation();
          const tab = event.currentTarget.parentElement;
          if (tab) closeByPointer(file.path, tab);
        }}><Icon name="close" size={10} /></button
      >
      <Icon name={iconOf(file.path)} size={13} />
      <span
        class="name"
        class:gone={changes.tabs[file.path]?.file.status === 'deleted'}
        >{label.name}</span
      >
      {#if label.where}<span class="where">{label.where}</span>{/if}
      {#if edits.unsaved.has(file.path)}<span
          class="unsaved"
          title="This file has changes that are not saved"
        ></span>{/if}
      {#if busy.has(file.path)}<span
          class="busy"
          title="A job is running for this file"
        ></span>{/if}
      {#if watches.fresh(file.path) > 0}<span
          class="watch-dot"
          title="A watch of this file found new lines"
        ></span>{/if}
    </div>
  {/each}
  {#if kept && kept.tabs > tabs.length}
    <div
      class="file-tabs-gap"
      style:width="{(kept.tabs - tabs.length) * kept.width}px"
    ></div>
  {/if}
</div>
