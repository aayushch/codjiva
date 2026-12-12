<script lang="ts">
  import type { LspCompletion } from '$lib/ipc/types';

  // The list of what can be typed at the caret, which SourceView.svelte
  // shows under the name the user is typing. A language server makes the
  // entries (see `Api.lspCompletion` in lib/ipc/types.ts).
  //
  // The keyboard stays in the text field of the code. SourceView.svelte
  // handles the keys there: the arrow keys change `index`, and Enter and
  // Tab choose the entry at `index`. A press on an entry chooses it. The
  // press does not take the keyboard from the text field.
  //
  // The props:
  //   - `items` are the entries, and `index` is the position of the one
  //     that is marked.
  //   - `x` is the left edge of the list, in pixels of the window.
  //   - `above` says where the list is. When it is false, the top edge of
  //     the list is `y` pixels below the top of the window. When it is
  //     true, the bottom edge of the list is `y` pixels above the bottom
  //     of the window, so that a list low in the window stays inside it.
  //   - `onpick` is called with the position of the entry that was
  //     pressed.
  let {
    items,
    index,
    x,
    y,
    above,
    onpick,
  }: {
    items: LspCompletion[];
    index: number;
    x: number;
    y: number;
    above: boolean;
    onpick: (index: number) => void;
  } = $props();

  let list: HTMLDivElement | undefined = $state();

  // The marked entry is scrolled into view when another one is marked.
  $effect(() => {
    const row = list?.children[index];
    row?.scrollIntoView({ block: 'nearest' });
  });
</script>

<div
  class="completion-list"
  role="listbox"
  aria-label="What can be typed here"
  style:left="{x}px"
  style:top={above ? null : `${y}px`}
  style:bottom={above ? `${y}px` : null}
  bind:this={list}
>
  {#each items as item, at (at)}
    <!-- svelte-ignore a11y_click_events_have_key_events -->
    <div
      class="completion-item"
      class:on={at === index}
      role="option"
      tabindex="-1"
      aria-selected={at === index}
      onmousedown={(event) => event.preventDefault()}
      onclick={() => onpick(at)}
    >
      <span class="completion-label">{item.label}</span>
      {#if item.detail}
        <span class="completion-detail">{item.detail}</span>
      {:else if item.kind}
        <span class="completion-detail">{item.kind}</span>
      {/if}
    </div>
  {/each}
</div>
