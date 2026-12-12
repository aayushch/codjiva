<script lang="ts">
  import { shortHash } from '$lib/changes';
  import { changeLinesLabel, type Target } from '$lib/discuss';
  import {
    app,
    SOURCE_SPLIT_MAX,
    SOURCE_SPLIT_MIN,
  } from '$lib/state/app.svelte';
  import { discuss } from '$lib/state/discuss.svelte';
  import AskPanel from './AskPanel.svelte';
  import Icon from './Icon.svelte';
  import Splitter from './Splitter.svelte';
  import SymbolPanel from './SymbolPanel.svelte';

  // The panel on the right of the diff view. It takes the place that
  // SourcePanel.svelte has beside the text of a file. It holds the
  // discussions about the change on screen (`app.shownChange`).
  //
  // References. While a name is selected (`app.symbol`), a section
  // "References" is above the discussions. It says where the name is
  // defined and where it is used (SymbolPanel.svelte). The user selects a
  // name by a click on it in the diff view. While no name is selected,
  // the panel has no such section.
  //   - A click on the heading of the section closes it to the heading
  //     alone, and opens it again. Selecting another name opens it.
  //   - While the section is open, it has `app.sourceSplit` percent of
  //     the height of the panel, which is the share the references have
  //     in SourcePanel.svelte. Dragging the line under it changes that
  //     share.
  //
  // Two buttons under the heading choose what the discussions are about.
  //   - "This file": what the change did to the one file on screen.
  //   - "Whole commit", or "All uncommitted changes": everything the change
  //     did, in every file. "Explain this commit" in the bar of the diff
  //     view asks its question here.
  // A comparison of two versions that the user chose belongs to no single
  // change, so it has only the first of the two and the buttons are left
  // out.
  //
  // Lines the user selected in the diff view (`app.changeLines`) are sent
  // with the next question about the file, and are named beside the Ask
  // button until the question is sent or the user removes them.
  //
  // The heading has a button with a speech bubble and a plus sign. A click
  // on it starts another discussion about the same file or the same whole
  // change, and puts the keyboard focus in the question box. The
  // discussions that exist are kept. The button is disabled while the panel
  // already shows a discussion that has no question yet.
  //
  // The agent reads a change with git. An agent that cannot run git is not
  // asked, and a line says so.
  const shown = $derived(app.shownChange);
  const whole = $derived(app.changeTalkWhole && !!shown?.whole);
  const change = $derived(shown ? (whole ? shown.whole : shown.file) : null);
  const target = $derived<Target | null>(change ? { path: '', change } : null);
  // The lines are lines of the file on screen, so they are sent only with
  // a question about that file.
  const lines = $derived(whole ? null : app.changeLines);
  const fileName = $derived(shown?.file.path?.split('/').pop() ?? '');
  const commit = $derived(shown?.whole?.commit ?? null);
  const noGit = $derived(app.activeAgent?.readsGit === false);
  // What the discussions are about, as the heading says it.
  const what = $derived(
    whole
      ? commit
        ? `commit ${shortHash(commit)}`
        : 'uncommitted changes'
      : fileName,
  );

  let panel: HTMLElement | undefined = $state();
  // The name whose references the first section lists, or null.
  const symbol = $derived(app.symbol);
  // True after the user closed the section of the references by a click
  // on its heading. Selecting another name opens the section again.
  let refsClosed = $state(false);
  $effect(() => {
    void app.symbol;
    refsClosed = false;
  });
  const refsOpen = $derived(!!symbol && !refsClosed);
  // How much of the panel's height the section of the references has: its
  // share while it is open, and its heading alone while it is closed.
  const refsFlex = $derived.by(() => {
    if (refsOpen) return `0 0 ${app.sourceSplit}%`;
    return '0 0 auto';
  });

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
  {#if symbol}
    <section
      class="sp-section first"
      class:open={refsOpen}
      style:flex={refsFlex}
    >
      <div class="sp-head">
        <button
          class="sp-toggle"
          aria-expanded={refsOpen}
          onclick={() => (refsClosed = refsOpen)}
        >
          <span class="chev">{refsOpen ? '▾' : '▸'}</span>
          References<span class="sp-what">{symbol.lookup.name}</span>
        </button>
      </div>
      {#if refsOpen}
        <div class="sp-body">
          <SymbolPanel />
        </div>
      {/if}
    </section>
    {#if refsOpen}
      <div class="sp-split">
        <Splitter
          axis="y"
          label="Resize the two sections of the panel"
          onstart={() => (splitAtDragStart = app.sourceSplit)}
          ondrag={dragSplit}
        />
      </div>
    {/if}
  {/if}
  <section class="sp-section open" class:first={!symbol} style:flex="1 1 0">
    <div class="sp-head">
      <span class="sp-toggle"
        >Discussion<span class="sp-what">{what}</span></span
      >
      {#if target}
        {@const about = target}
        {@const label = `New discussion about ${what}`}
        <button
          class="tb-btn tip-end"
          data-tip={label}
          aria-label={label}
          disabled={!discuss.shown(about)}
          onclick={() => {
            discuss.startNew(about);
            app.changeFocus++;
          }}><Icon name="chat-new" /></button
        >
      {/if}
    </div>
    <div class="sp-body scope">
      {#if shown?.whole}
        <div class="scope-kinds" role="group" aria-label="What to discuss">
          <button
            class="chip"
            class:on={!whole}
            aria-pressed={!whole}
            onclick={() => (app.changeTalkWhole = false)}>This file</button
          >
          <button
            class="chip"
            class:on={whole}
            aria-pressed={whole}
            onclick={() => (app.changeTalkWhole = true)}
            >{commit ? 'Whole commit' : 'All uncommitted changes'}</button
          >
        </div>
      {/if}
      {#if noGit}
        <p class="muted">
          {app.activeAgent?.name} cannot read git history yet, so it cannot answer
          a question about a change. Choose another agent in Settings.
        </p>
      {/if}
      {#if target}
        <AskPanel
          {target}
          about={lines ? { lines } : {}}
          aboutLabel={lines ? changeLinesLabel(lines) : null}
          onclearabout={() => (app.changeLines = null)}
          onasked={() => (app.changeLines = null)}
          focus={app.changeFocus}
        />
      {:else}
        <p class="muted">Nothing is compared yet.</p>
      {/if}
    </div>
  </section>
</aside>
