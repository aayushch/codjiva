<script lang="ts">
  import { tick, untrack } from 'svelte';
  import { cubicOut } from 'svelte/easing';
  import { PIPELINE_PREFIX } from '$lib/artifacts';
  import { isChangeTab, shortHash } from '$lib/changes';
  import { api } from '$lib/ipc';
  import { app, type MenuItem, type MenuSwatches } from '$lib/state/app.svelte';
  import { changes } from '$lib/state/changes.svelte';
  import { edits } from '$lib/state/edits.svelte';
  import { labelsOf, TAB_COLOURS, type OpenFile } from '$lib/tabs';
  import { watches } from '$lib/state/watches.svelte';
  import Icon from './Icon.svelte';

  // The row of file tabs above the toolbar. `app.openFiles` holds one tab for
  // every file, folder, pipeline and change of a file the user has selected
  // and not closed.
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
  const labels = $derived(
    labelsOf(
      app.openFiles.map((file) => file.path),
      titles,
    ),
  );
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
        tabs: app.openFiles.length,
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
    if (app.openFiles.length > tabCount) kept = null;
    tabCount = app.openFiles.length;
  });

  // Moves a tab from the place it had before the list of tabs changed, `from`,
  // to the place it has now, `to`. Svelte calls this for every tab whose
  // position in the list changed. Only a tab that is now further left is
  // moved over time, which is a tab to the right of a closed tab. A tab that
  // is now further right made room for a new tab and is there at once.
  function slide(_tab: Element, { from, to }: { from: DOMRect; to: DOMRect }) {
    const moved = from.left - to.left;
    return {
      duration: moved > 0 && !lessMotion() ? MOVE_MS : 0,
      easing: cubicOut,
      css: (_done: number, left: number) =>
        `transform: translateX(${left * moved}px)`,
    };
  }

  // Scrolls the tab on screen into view. It does not scroll while the widths
  // are kept, because then the next ✕ button would no longer be under the
  // pointer.
  $effect(() => {
    void [app.selected, app.openFiles.length];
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

  function menuFor(path: string): MenuItem[] {
    const items: MenuItem[] = [
      { label: 'Close', action: () => app.closeOpenFile(path) },
      {
        label: 'Close the other tabs',
        disabled: app.openFiles.length < 2,
        action: () => app.closeOtherFiles(path),
      },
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
    if (!path.endsWith('/'))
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
    items.push(
      {
        label: 'Reveal in file manager',
        action: () => api.reveal(path).catch((error) => app.fail(error)),
      },
      'separator',
      { label: 'Copy path', action: () => app.copyPath(path, true) },
      { label: 'Copy relative path', action: () => app.copyPath(path) },
    );
    return items;
  }
</script>

<!-- The row does not take keyboard focus. Each tab in it does. The row
     listens only for the pointer leaving it. -->
<!-- svelte-ignore a11y_interactive_supports_focus -->
<div
  class="file-tabs"
  role="tablist"
  aria-label="Open files"
  bind:this={strip}
  onwheel={(event) => {
    if (strip && event.deltaY && !event.deltaX)
      strip.scrollLeft += event.deltaY;
  }}
  onpointerleave={release}
>
  {#each app.openFiles as file, i (file.path)}
    {@const label = labels[i]}
    {@const on = file.path === app.selected}
    <div
      class="file-tab"
      class:on
      class:change={isChangeTab(file.path)}
      class:kept
      data-colour={file.colour}
      style:width={kept ? `${kept.width}px` : null}
      animate:slide
      role="tab"
      tabindex="0"
      aria-selected={on}
      title={titleOf(file.path, label.name)}
      onclick={() => app.showOpenFile(file.path)}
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
  {#if kept && kept.tabs > app.openFiles.length}
    <div
      class="file-tabs-gap"
      style:width="{(kept.tabs - app.openFiles.length) * kept.width}px"
    ></div>
  {/if}
</div>
