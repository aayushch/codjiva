<script lang="ts">
  import { untrack } from 'svelte';
  import { api, type NavKind, type OutlineEntry } from '$lib/ipc';
  import { kindWord } from '$lib/nav';
  import { app, textScale } from '$lib/state/app.svelte';
  import { edits } from '$lib/state/edits.svelte';

  // The outline of the file in the source view: what the file defines, in
  // the order of the file, as a tree. SourcePanel.svelte shows it in the
  // section that also lists the definitions and uses of a name, while the
  // user has chosen "Outline" there. `path` is the file.
  //
  // The core parses the file and returns its definitions (`api.navOutline`).
  // Each has a `depth` that says how many other definitions it is written
  // inside, so a definition is under the nearest one before it that is less
  // deep. A definition with others under it has an arrow that hides them
  // and shows them again.
  //
  // A click on a definition goes to its name in the source view.
  //
  // The definition the user is at in the source view has a mark. It is the
  // innermost definition that holds the line `app.sourceFocus`: the line
  // that was clicked or jumped to last while it is in view, and otherwise
  // the line a third of the way down the source view. When that definition
  // is hidden under one the user closed, the closed one has the mark. The
  // list scrolls to the marked definition when it is out of view, unless
  // the pointer is over the list.
  //
  // A file can define thousands of things, so only the rows in view, plus
  // `OVERSCAN` above and below, are in the page. Every row is `rowHeight`
  // pixels tall.
  let { path }: { path: string } = $props();

  const OVERSCAN = 20;
  const rowHeight = $derived(
    Math.round(22 * textScale(app.settings?.codeFontSize)),
  );

  // The definitions that were read last, and the file they belong to. Null
  // for a file that has no outline. `failed` is true when reading failed.
  let entries = $state.raw<OutlineEntry[] | null>(null);
  let entriesOf = $state<string | null>(null);
  let failed = $state(false);
  // True once the definitions on screen are the ones of `path`.
  const ready = $derived(entriesOf === path);

  // Reads the outline of `path`. At most one request runs at a time. A
  // call that comes while one runs is remembered in `again`, and the outline
  // is read once more when the running request has answered.
  let asking = false;
  let again = false;
  async function read() {
    if (asking) {
      again = true;
      return;
    }
    asking = true;
    do {
      again = false;
      const wanted = path;
      let found: OutlineEntry[] | null = null;
      let problem = false;
      try {
        found = await api.navOutline(wanted);
      } catch {
        problem = true;
      }
      // The answer is dropped when another file is shown by now. The effect
      // below has then set `again`.
      if (wanted === path) {
        entries = found;
        failed = problem;
        entriesOf = wanted;
      }
    } while (again);
    asking = false;
  }
  // The outline is read when another file is shown and when the file
  // changes on disk.
  $effect(() => {
    void [path, app.sourceRefresh];
    untrack(read);
  });

  // What the tree needs to know of each definition, at the position the
  // definition has in `entries`.
  //   - `parents` has the position of the definition it is under, or -1.
  //   - `inside` is true for a definition that has others under it.
  //   - `keys` has a text that names the definition by its own name and the
  //     names of the definitions it is under. The arrows remember closed
  //     definitions by this text, so that they stay closed when the file
  //     changes and the outline is read again.
  const tree = $derived.by(() => {
    const list = ready && entries ? entries : [];
    const parents = new Int32Array(list.length);
    const inside = new Uint8Array(list.length);
    const keys: string[] = [];
    // The positions of the definitions the next one can be under,
    // outermost first.
    const around: number[] = [];
    list.forEach((entry, at) => {
      around.length = Math.min(around.length, entry.depth);
      const parent = around.length ? around[around.length - 1] : -1;
      parents[at] = parent;
      if (parent >= 0) inside[parent] = 1;
      keys.push(`${parent >= 0 ? keys[parent] : ''}/${entry.name}`);
      around.push(at);
    });
    return { list, parents, inside, keys };
  });

  // The keys of the definitions the user closed. It is emptied when another
  // file is shown.
  let closed = $state.raw<ReadonlySet<string>>(new Set());
  $effect(() => {
    void path;
    closed = new Set();
  });
  function toggle(at: number) {
    const key = tree.keys[at];
    const next = new Set(closed);
    if (!next.delete(key)) next.add(key);
    closed = next;
  }

  // The positions in `entries` of the definitions that have a row: every
  // definition that is not under a closed one.
  const rows = $derived.by(() => {
    const shown: number[] = [];
    // Definitions deeper than this are under a closed one.
    let limit = Infinity;
    tree.list.forEach((entry, at) => {
      if (entry.depth > limit) return;
      limit = closed.has(tree.keys[at]) ? entry.depth : Infinity;
      shown.push(at);
    });
    return shown;
  });

  let scroller: HTMLDivElement | undefined = $state();
  let scrollTop = $state(0);
  let height = $state(300);
  const first = $derived(
    Math.max(0, Math.floor(scrollTop / rowHeight) - OVERSCAN),
  );
  const last = $derived(
    Math.min(
      rows.length,
      Math.ceil((scrollTop + height) / rowHeight) + OVERSCAN,
    ),
  );
  function measure() {
    if (!scroller) return;
    scrollTop = scroller.scrollTop;
    height = scroller.clientHeight;
  }
  $effect(() => {
    if (!scroller) return;
    const observer = new ResizeObserver(measure);
    observer.observe(scroller);
    return () => observer.disconnect();
  });

  // The position in `entries` of the definition that has the mark, or -1.
  const marked = $derived.by(() => {
    const { list, parents, keys } = tree;
    // The outline is the one of the file on disk. While the user changes
    // the file, the line they are at is another line of the file on disk
    // (see edits.svelte.ts).
    const line = edits.savedLineNear(path, app.sourceFocus);
    // The last definition that starts at or before the line.
    let low = 0;
    let high = list.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (list[middle].firstLine <= line) low = middle + 1;
      else high = middle;
    }
    // That definition, or the nearest one it is under, that also ends at
    // or after the line.
    let at = low - 1;
    while (at >= 0 && list[at].lastLine < line) at = parents[at];
    // The outermost closed definition it is under has the row.
    for (let up = at >= 0 ? parents[at] : -1; up >= 0; up = parents[up])
      if (closed.has(keys[up])) at = up;
    return at;
  });

  // True while the pointer is over the list.
  let pointed = false;
  // Scrolls the list so that the marked definition is in view.
  $effect(() => {
    const at = marked;
    const [shown, tall, view] = [rows, rowHeight, scroller];
    if (at < 0 || !view || pointed) return;
    // `rows` is in rising order, so the row of `at` is found by halving.
    let low = 0;
    let high = shown.length - 1;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (shown[middle] < at) low = middle + 1;
      else high = middle;
    }
    if (shown[low] !== at) return;
    const top = low * tall;
    if (
      top >= view.scrollTop &&
      top + tall <= view.scrollTop + view.clientHeight
    )
      return;
    view.scrollTop = Math.max(0, top - (view.clientHeight - tall) / 2);
  });

  // The colour of a name says roughly what the definition is: something
  // that is called, a type, a fixed value, or a field or variable.
  const LOOKS: Partial<Record<NavKind, 'call' | 'type' | 'value'>> = {
    function: 'call',
    method: 'call',
    macro: 'call',
    class: 'type',
    struct: 'type',
    interface: 'type',
    trait: 'type',
    enum: 'type',
    type: 'type',
    namespace: 'type',
    module: 'type',
    constant: 'value',
    enumerator: 'value',
  };

  // The words after the name of the definition at position `at`: what kind
  // of thing it is, and what it belongs to when it is not written inside
  // that.
  function about(entry: OutlineEntry, at: number) {
    const parent = tree.parents[at];
    const under = parent >= 0 ? tree.list[parent].name : null;
    return (
      (entry.declaration ? 'prototype of a ' : '') +
      kindWord(entry.kind) +
      (entry.container && entry.container !== under
        ? ` of ${entry.container}`
        : '')
    );
  }
</script>

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
  class="outline"
  bind:this={scroller}
  onscroll={measure}
  onpointerenter={() => (pointed = true)}
  onpointerleave={() => (pointed = false)}
  style:--outline-row="{rowHeight}px"
>
  {#if !ready}
    <!-- Nothing is shown for the moment it takes to read the outline. -->
  {:else if failed}
    <p class="outline-note">The outline of this file could not be read.</p>
  {:else if !entries}
    <p class="outline-note">This kind of file has no outline.</p>
  {:else if !entries.length}
    <p class="outline-note">This file defines nothing an outline lists.</p>
  {:else}
    <div class="outline-sizer" style:height="{rows.length * rowHeight}px">
      <div class="outline-rows" style:top="{first * rowHeight}px">
        {#each rows.slice(first, last) as at (at)}
          {@const entry = tree.list[at]}
          {@const open = !closed.has(tree.keys[at])}
          <div
            class="outline-row"
            class:on={at === marked}
            style:padding-left="{6 + entry.depth * 14}px"
          >
            {#if tree.inside[at]}
              <button
                class="outline-fold"
                aria-expanded={open}
                aria-label="{open ? 'Hide' : 'Show'} what {entry.name} holds"
                onclick={() => toggle(at)}>{open ? '▾' : '▸'}</button
              >
            {:else}
              <span class="outline-fold"></span>
            {/if}
            <button
              class="outline-go"
              onclick={() => app.openSpan({ path, ...entry })}
            >
              <span class="outline-name {LOOKS[entry.kind] ?? ''}"
                >{entry.name}</span
              >
              <span class="outline-kind">{about(entry, at)}</span>
            </button>
          </div>
        {/each}
      </div>
    </div>
  {/if}
</div>
