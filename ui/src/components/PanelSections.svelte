<script lang="ts" module>
  // One section of the panel, as the component that renders
  // PanelSections.svelte describes it.
  export type PanelSection = {
    // The name of the section. It is the key of the section in `closed`,
    // and the argument the snippets `actions` and `body` are called with.
    key: string;
    // The word in the heading of the section, for example "References".
    title: string;
    // What the section is about, for example the name of a function. The
    // heading shows it after `title`. Left out when there is nothing to
    // name.
    what?: string;
    // False while the section has nothing to show but a hint.
    has: boolean;
    // A CSS class for the body of the section, next to `sp-body`.
    bodyClass?: string;
  };
</script>

<script lang="ts">
  import type { Snippet } from 'svelte';
  import {
    app,
    SOURCE_SPLIT_MAX,
    SOURCE_SPLIT_MIN,
  } from '$lib/state/app.svelte';
  import Splitter from './Splitter.svelte';

  // The frame of the panel on the right of the source view
  // (SourcePanel.svelte) and of the diff view (ChangeTalk.svelte). It draws
  // one or two sections, one above the other. Each section is a heading
  // and a body. The component that renders this one says which sections
  // there are (`sections`), and gives what is in them with two snippets.
  //   - `actions` draws the buttons at the right end of a heading.
  //   - `body` draws what is under a heading.
  // Both are called with the `key` of the section.
  //
  // Closing a section. A click on a heading closes its section to the
  // heading alone, and a second click opens it again. `closed` holds the
  // sections the user closed. The component that renders this one binds
  // `closed`, and sets the key of a section to false to open that section
  // again, for example when it puts something new in it.
  //
  // Which section is open.
  //   - A section the user closed is not open.
  //   - A section that has something to show (`has`) is open.
  //   - A section that has nothing to show is open only while no other
  //     section has anything to show either. Both then show their hint.
  //
  // How the height is shared.
  //   - A section that is not open is its heading alone.
  //   - While two sections are open, the upper one has `app.sourceSplit`
  //     percent of the height and the lower one has the rest. Dragging
  //     the line between them changes that share.
  //   - While one section is open, it has all the height that the
  //     headings leave.
  let {
    sections,
    closed = $bindable({}),
    actions,
    body,
  }: {
    sections: PanelSection[];
    closed?: Record<string, boolean>;
    actions: Snippet<[string]>;
    body: Snippet<[string]>;
  } = $props();

  let panel: HTMLElement | undefined = $state();

  function isOpen(section: PanelSection): boolean {
    if (closed[section.key]) return false;
    if (section.has) return true;
    const anotherHas = sections.some(
      (other) => other.key !== section.key && other.has,
    );
    return !anotherHas;
  }
  const bothOpen = $derived(sections.length === 2 && sections.every(isOpen));

  // The CSS `flex` of the section at the place `at`, counted from 0.
  function flexOf(at: number, open: boolean): string {
    if (!open) return '0 0 auto';
    const isUpperOfTwoOpen = at === 0 && bothOpen;
    if (isUpperOfTwoOpen) return `0 0 ${app.sourceSplit}%`;
    return '1 1 0';
  }

  let splitAtDragStart = 0;
  // `moved` is how far down the pointer is from where the drag began.
  function dragSplit(moved: number) {
    const height = panel?.clientHeight ?? 0;
    if (!height) return;
    app.sourceSplit = Math.min(
      SOURCE_SPLIT_MAX,
      Math.max(SOURCE_SPLIT_MIN, splitAtDragStart + (moved / height) * 100),
    );
  }
</script>

<aside class="inspector source-panel" bind:this={panel}>
  {#each sections as section, at (section.key)}
    {@const open = isOpen(section)}
    {#if at === 1 && bothOpen}
      <div class="sp-split">
        <Splitter
          axis="y"
          label="Resize the two sections of the panel"
          onstart={() => (splitAtDragStart = app.sourceSplit)}
          ondrag={dragSplit}
        />
      </div>
    {/if}
    <section
      class="sp-section"
      class:open
      class:first={at === 0}
      style:flex={flexOf(at, open)}
    >
      <div class="sp-head">
        <button
          class="sp-toggle"
          aria-expanded={open}
          onclick={() => (closed[section.key] = open)}
        >
          <span class="chev">{open ? '▾' : '▸'}</span>
          {section.title}{#if section.what}<span class="sp-what"
              >{section.what}</span
            >{/if}
        </button>
        {@render actions(section.key)}
      </div>
      {#if open}
        <div class="sp-body {section.bodyClass ?? ''}">
          {@render body(section.key)}
        </div>
      {/if}
    </section>
  {/each}
</aside>
