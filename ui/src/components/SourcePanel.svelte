<script lang="ts">
  import { fileNameOf, scopeTitle } from '$lib/discuss';
  import {
    app,
    SOURCE_SPLIT_MAX,
    SOURCE_SPLIT_MIN,
  } from '$lib/state/app.svelte';
  import { discuss } from '$lib/state/discuss.svelte';
  import Icon from './Icon.svelte';
  import LogInfoPanel from './LogInfoPanel.svelte';
  import OutlinePanel from './OutlinePanel.svelte';
  import ScopePanel from './ScopePanel.svelte';
  import Splitter from './Splitter.svelte';
  import SymbolPanel from './SymbolPanel.svelte';

  // The panel on the right of the source view. It takes the place the
  // inspector has beside a visual. It has two sections, one above the other.
  //   - "References" says where the name the user clicked is defined and
  //     used (SymbolPanel.svelte).
  //   - "Discussion" holds the discussion about the code the user selected
  //     and the visuals made of that code, or the discussion about the
  //     whole file (ScopePanel.svelte).
  // The two are independent: a click on a name changes only the first, and
  // selecting code changes only the second.
  //
  // What is open in the discussion section is a part of the file on screen
  // or that whole file, with one exception. A pinned discussion stays open
  // when the user goes to another file (see `pinnedThreads` in
  // state/app.svelte.ts), so the section can show a discussion about a file
  // that is not on screen. Its heading then starts with the name of that
  // file.
  //
  // The heading of the first section has a button at its right end that
  // changes what the section shows (`app.sourceTab`).
  //   - While the section shows the references, the button has the icon of
  //     an outline and the label "Outline". A click shows what the file
  //     defines, as a tree (OutlinePanel.svelte), and the heading says
  //     "Outline".
  //   - While the section shows the outline, the button has the icon of a
  //     list and the label "References". A click shows the references
  //     again.
  // The command "Find references" shows the references too. A click on a
  // name in the code does not change what the section shows.
  //
  // A file the user treats as a log (`app.isLog`) has no names to look
  // up. For such a file the first section is "Info" in place of
  // "References": what the log holds, and the watches of the file
  // (LogInfoPanel.svelte). Its heading has no such button. The rest of
  // this comment says "references" for that section too.
  //
  // How the height is shared.
  //   - While both sections have something to show, the upper one has
  //     `app.sourceSplit` percent of the height. Dragging the line between
  //     them changes that share.
  //   - While one section has nothing to show and the other has, the empty
  //     one is only its heading and the other has the rest.
  //   - While neither has anything to show, both show their hint, split as
  //     in the first case.
  // A click on a heading closes its section to the heading alone, and
  // opens it again. `app.sourceSwapped` puts the discussion above the
  // references. The button in the discussion's heading swaps the two.
  //
  // While a part of a file or a whole file is open in the discussion
  // section, its heading also has two more buttons.
  //   - The button with a speech bubble and a plus sign starts another
  //     discussion about the same part, or about the same whole file, and
  //     puts the keyboard focus in the question box. The discussions that
  //     exist are kept, and the menu above the messages chooses between
  //     them.
  //   - The button with a pin pins the discussion on show, and takes the
  //     pin away when it is pinned. It is drawn as pressed while the
  //     discussion is pinned.
  // Both are disabled while the section shows a discussion that has no
  // question yet, because there is nothing to pin and nothing to start
  // again.
  let panel: HTMLElement | undefined = $state();

  const path = $derived(app.selected ?? '');
  const scopes = $derived(discuss.scopesIn(path));
  const openNow = $derived(app.scope ? discuss.nowOf(app.scope) : undefined);
  // What the open discussion is about: the open part of a file, or a whole
  // file. Null while the section lists what the file has.
  const talkTarget = $derived(discuss.openTarget);
  // The discussion on show in the section, or null.
  const talkThread = $derived(talkTarget ? discuss.shown(talkTarget) : null);
  const talkPinned = $derived(!!talkThread && discuss.isPinned(talkThread.id));
  // The name of the file the open discussion is about, when that file is
  // not the file on screen. Empty otherwise.
  const talkElsewhere = $derived(
    talkTarget && talkTarget.path !== path ? fileNameOf(talkTarget.path) : '',
  );
  // What the open discussion is about, as the heading of the section says
  // it after the word "Discussion".
  //   - A part of the file on screen: the name or the lines of the part.
  //   - The whole file on screen: "whole file".
  //   - A part of another file: the name of that file, then the part.
  //   - Another whole file: the name of that file.
  const talkTitle = $derived(
    app.scope
      ? (talkElsewhere ? `${talkElsewhere} › ` : '') +
          scopeTitle(app.scope, openNow)
      : talkElsewhere || 'whole file',
  );
  // The same, as the words that end the label of the button that starts
  // another discussion.
  const talkAbout = $derived(
    app.scope
      ? talkTitle
      : talkElsewhere
        ? `the whole file ${talkElsewhere}`
        : 'the whole file',
  );
  // Starts another discussion about `talkTarget` and puts the keyboard
  // focus in the question box.
  function startNew() {
    if (!talkTarget) return;
    discuss.startNew(talkTarget);
    app.scopeFocus++;
  }
  const isLog = $derived(app.isLog(app.selected));
  const outline = $derived(!isLog && app.sourceTab === 'outline');
  // The info of a log and the outline of a file always have something to
  // show.
  const hasRefs = $derived(isLog || outline || !!app.symbol);
  const fileThreads = $derived(discuss.threadsFor({ path, file: true }).length);
  const hasScope = $derived(
    !!talkTarget ||
      scopes.length > 0 ||
      fileThreads > 0 ||
      discuss.pinned.length > 0,
  );
  // The sections the user closed by a click on their heading.
  let closed = $state({ refs: false, scope: false });
  const refsOpen = $derived(!closed.refs && (hasRefs || !hasScope));
  const scopeOpen = $derived(!closed.scope && (hasScope || !hasRefs));
  const order = $derived(
    app.sourceSwapped
      ? (['scope', 'refs'] as const)
      : (['refs', 'scope'] as const),
  );
  const isOpen = (section: 'refs' | 'scope') =>
    section === 'refs' ? refsOpen : scopeOpen;

  // Opening something in a section opens the section, even if the user had
  // closed it.
  $effect(() => {
    if (app.symbol && app.sourceTab === 'refs') closed.refs = false;
  });
  // Shows the references or the outline in the first section, and opens
  // the section.
  function choose(tab: 'refs' | 'outline') {
    app.sourceTab = tab;
    closed.refs = false;
  }
  $effect(() => {
    if (talkTarget) closed.scope = false;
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
  {#each order as section, at (section)}
    {@const open = isOpen(section)}
    {#if at === 1 && refsOpen && scopeOpen}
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
      style:flex={open
        ? at === 0 && refsOpen && scopeOpen
          ? `0 0 ${app.sourceSplit}%`
          : '1 1 0'
        : '0 0 auto'}
    >
      <div class="sp-head">
        <button
          class="sp-toggle"
          aria-expanded={open}
          onclick={() => (closed[section] = open)}
        >
          <span class="chev">{open ? '▾' : '▸'}</span>
          {#if section === 'refs' && isLog}
            Info
          {:else if section === 'refs' && outline}
            Outline
          {:else if section === 'refs'}
            References{#if app.symbol}<span class="sp-what"
                >{app.symbol.lookup.name}</span
              >{/if}
          {:else}
            Discussion{#if talkTarget}<span class="sp-what">{talkTitle}</span
              >{/if}
          {/if}
        </button>
        {#if section === 'refs' && !isLog}
          {@const other = outline ? 'refs' : 'outline'}
          {@const label = outline ? 'References' : 'Outline'}
          <button
            class="tb-btn tip-end sp-switch"
            data-tip={label}
            aria-label={label}
            onclick={() => choose(other)}
            ><Icon name={outline ? 'references' : 'outline'} /></button
          >
        {/if}
        {#if section === 'scope'}
          {#if app.scope && app.scopeArtifactId}
            {@const id = app.scopeArtifactId}
            <button
              class="tb-btn tip-end"
              data-tip="Show the visual in place of the code"
              aria-label="Maximise the visual"
              onclick={() => app.openSpotlight(id)}><Icon name="full" /></button
            >
          {/if}
          {#if talkTarget}
            {@const label = `New discussion about ${talkAbout}`}
            <button
              class="tb-btn tip-end"
              data-tip={label}
              aria-label={label}
              disabled={!talkThread}
              onclick={startNew}><Icon name="chat-new" /></button
            >
            {@const pinLabel = talkPinned
              ? 'Unpin this discussion'
              : 'Pin this discussion: keep it open in every file'}
            <button
              class="tb-btn tip-end"
              class:on={talkPinned}
              data-tip={pinLabel}
              aria-label={pinLabel}
              aria-pressed={talkPinned}
              disabled={!talkThread}
              onclick={() => talkThread && discuss.togglePin(talkThread.id)}
              ><Icon name="pin" /></button
            >
          {/if}
          <button
            class="tb-btn tip-end"
            data-tip={`Move the discussion ${
              app.sourceSwapped ? 'below' : 'above'
            } the ${isLog ? 'info' : 'references'}`}
            aria-label="Swap the two sections"
            onclick={() => (app.sourceSwapped = !app.sourceSwapped)}
            ><Icon name="swap" /></button
          >
          {#if talkTarget}
            <button
              class="tb-btn tip-end"
              data-tip="Close this and list what the file has"
              aria-label="Close the discussion"
              onclick={() => app.closeScope()}><Icon name="close" /></button
            >
          {/if}
        {/if}
      </div>
      {#if open}
        <div
          class="sp-body"
          class:scope={section === 'scope'}
          class:outlined={section === 'refs' && outline}
        >
          {#if section === 'scope'}
            <ScopePanel />
          {:else if isLog}
            <LogInfoPanel />
          {:else if outline}
            <OutlinePanel {path} />
          {:else}
            <SymbolPanel />
          {/if}
        </div>
      {/if}
    </section>
  {/each}
</aside>
