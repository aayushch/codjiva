<script lang="ts">
  // What the Terminal tab of the panel at the bottom of the window shows
  // (Dock.svelte): the terminal that is chosen and, while there is more
  // than one terminal, the list of them at the left.
  //
  // The terminals themselves are kept in `terminals`
  // (lib/state/terminals.svelte.ts), not here, so that they go on while
  // this component is not rendered: while the panel is closed or shows the
  // jobs. This component puts the drawing of the chosen terminal into the
  // element `place` and keeps it as large as that element.
  //
  // When this component appears and there is no terminal, it starts one.
  // So the first click on the Terminal tab gives a terminal, and so does
  // opening the panel again after the last terminal has ended.
  import { onMount, untrack } from 'svelte';
  import { app } from '$lib/state/app.svelte';
  import { terminals } from '$lib/state/terminals.svelte';

  let place = $state<HTMLDivElement>();

  onMount(() => {
    if (!terminals.list.length && !terminals.adding) void terminals.add();
  });

  // Puts the drawing of the chosen terminal into `place`. The first time
  // a terminal is put there, its shell is started.
  $effect(() => {
    const view = terminals.shown;
    const into = place;
    if (view && into) untrack(() => terminals.attach(view, into));
  });

  // Fits the chosen terminal again whenever `place` gets another size:
  // the user drags the edge of the panel, resizes the window, or the list
  // of terminals appears or goes away.
  $effect(() => {
    if (!place) return;
    const observer = new ResizeObserver(() => {
      if (terminals.shown) terminals.fit(terminals.shown);
    });
    observer.observe(place);
    return () => observer.disconnect();
  });

  // The terminals follow the theme of the app and the size of the code
  // font. A new font size changes how many columns and rows fit.
  $effect(() => {
    void app.theme;
    void app.settings?.codeFontSize;
    untrack(() => {
      terminals.restyle();
      if (terminals.shown) terminals.fit(terminals.shown);
    });
  });

  // Gives the chosen terminal the keyboard focus when it was asked for
  // (`terminals.focusAsked`) and when this component appears.
  $effect(() => {
    void terminals.focusAsked;
    const view = terminals.shown;
    untrack(() => view?.term.focus());
  });

  function menu(event: MouseEvent) {
    const view = terminals.shown;
    if (!view) return;
    app.openMenu(event, [
      {
        label: 'Copy',
        disabled: !view.term.hasSelection(),
        action: () => terminals.copy(view),
      },
      { label: 'Paste', action: () => void terminals.paste(view) },
      { label: 'Select all', action: () => view.term.selectAll() },
      'separator',
      {
        label: 'Clear',
        action: () => {
          view.term.clear();
          view.term.focus();
        },
      },
      'separator',
      { label: 'New terminal', action: () => void terminals.add() },
      { label: 'End this terminal', action: () => terminals.close(view.key) },
    ]);
  }
</script>

<div class="term-dock" class:with-list={terminals.list.length > 1}>
  {#if terminals.list.length > 1}
    <div class="job-list" role="list" aria-label="Terminals">
      {#each terminals.list as one (one.key)}
        <div
          class="job-row"
          class:on={one.key === terminals.shownKey}
          role="listitem"
        >
          <button
            class="job-pick"
            aria-current={one.key === terminals.shownKey}
            onclick={() => terminals.show(one.key)}
            ><span class="name">{one.title}</span></button
          >
          <button
            class="job-drop"
            aria-label="End the terminal {one.title}"
            title="End the terminal"
            onclick={() => terminals.close(one.key)}>✕</button
          >
        </div>
      {/each}
    </div>
  {/if}
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div class="term-place" bind:this={place} oncontextmenu={menu}></div>
</div>
