<script lang="ts">
  import Icon from './Icon.svelte';
  import { app } from '$lib/state/app.svelte';

  // The box that describes what the pointer is over in the sidebar.
  //   - CommitList.svelte and BranchList.svelte show it for a row of their
  //     list, beside the sidebar.
  //   - BranchChanges.svelte shows it for the names of the two branches in
  //     its foot, above the foot.
  //
  // From top to bottom the box has a title, a text, one paler line for each
  // of `notes`, and the full hash of a commit with a button that copies it.
  // The text and the hash are left out when `describe` does not give them.
  //
  // The component that renders the box calls three functions of it:
  //   - `show` when the pointer enters the row or the names. The box appears
  //     at once.
  //   - `hideSoon` when the pointer leaves a row. The box stays for `STAYS`
  //     milliseconds, so that the pointer can be moved from the row into the
  //     box. It stays for as long as the pointer is over the box, where the
  //     text can be selected.
  //   - `hide` when the box must be gone at once, for example because the
  //     list scrolled or the menu of a row opened.
  //
  // With the prop `above`, the box is above the element and starts at its
  // left edge. Without it, the box is to the right of the element and level
  // with its top edge. A box above its element covers rows of the list, so
  // it does not take the pointer, and the rows below it can still be
  // clicked.
  //
  // The box does not appear while a menu of the app is open, because it
  // could cover the menu.
  //
  // The prop `describe` returns what the box says about the row at a
  // position in the list, or undefined when the list has no row there. It
  // is called again when the list changes, so the box always describes the
  // row that is at that position now. BranchChanges.svelte has one foot and
  // no positions, so it passes 0 to `show` and ignores the position here.
  let {
    describe,
    above = false,
  }: {
    describe: (
      index: number,
    ) =>
      | { title: string; text?: string; notes: string[]; commit?: string }
      | undefined;
    above?: boolean;
  } = $props();

  // How long the box stays after the pointer left the row or the box, in
  // milliseconds. It is the time the pointer has to cross from one to the
  // other.
  const STAYS = 200;
  // The room between the element and the box, in pixels.
  const GAP = 6;
  // The least room between the box and the top and bottom edges of the
  // window, in pixels.
  const MARGIN = 8;

  // What the box describes: the position of the row in the list, the top
  // edge of the row, and the left edge the box gets, both edges in pixels of
  // the window. Null while there is no box. The box is placed by the window
  // and not by the list, because the list cuts off what is wider than
  // itself.
  let row = $state<{ index: number; top: number; left: number } | null>(null);
  let box: HTMLDivElement | undefined = $state();
  let top = $state(0);
  // True for a moment after the hash was copied, while its button shows a
  // tick.
  let copied = $state(false);
  let timer: ReturnType<typeof setTimeout> | undefined;

  const info = $derived.by(() => {
    if (!row) return undefined;
    return describe(row.index);
  });

  export function show(index: number, element: HTMLElement) {
    if (app.menu) return;
    clearTimeout(timer);
    const edges = element.getBoundingClientRect();
    let left = edges.right + GAP;
    if (above) left = edges.left;
    row = { index, top: edges.top, left };
    copied = false;
  }

  export function hideSoon() {
    clearTimeout(timer);
    timer = setTimeout(hide, STAYS);
  }

  export function hide() {
    clearTimeout(timer);
    row = null;
  }

  // Puts the box in its place. The place depends on the height of the box,
  // which is known once the box is in the page. A box that would reach past
  // the bottom of the window is moved up until it fits.
  $effect(() => {
    if (!row) return;
    // The list became shorter and has no row at this position any more.
    if (!info) {
      hide();
      return;
    }
    if (!box) return;
    const lowest = window.innerHeight - box.offsetHeight - MARGIN;
    let wanted = row.top;
    if (above) wanted = row.top - box.offsetHeight - GAP;
    top = Math.max(MARGIN, Math.min(wanted, lowest));
  });

  function copyHash(commit: string) {
    navigator.clipboard
      .writeText(commit)
      .then(() => {
        copied = true;
        setTimeout(() => (copied = false), 1200);
      })
      .catch((error) => app.fail(error));
  }
</script>

{#if row && info}
  {@const commit = info.commit}
  <div
    class="changes-whole"
    class:reach={!above}
    role="tooltip"
    bind:this={box}
    style:left="{row.left}px"
    style:top="{top}px"
    style:max-width="460px"
    onmouseenter={() => clearTimeout(timer)}
    onmouseleave={hideSoon}
  >
    <b>{info.title}</b>
    {#if info.text}<p>{info.text}</p>{/if}
    {#each info.notes as note, i (i)}
      <p class="muted">{note}</p>
    {/each}
    {#if commit}
      <p class="muted hash">
        <code>{commit}</code>
        <button
          class="tb-btn tip-up"
          aria-label="Copy the hash of the commit"
          data-tip={copied ? 'Copied' : 'Copy the hash'}
          onclick={() => copyHash(commit)}
          ><Icon name={copied ? 'check' : 'copy'} size={13} /></button
        >
      </p>
    {/if}
  </div>
{/if}
