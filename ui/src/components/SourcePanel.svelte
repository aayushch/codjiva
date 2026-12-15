<script lang="ts">
  import { shortHash } from '$lib/changes';
  import { fileNameOf, scopeTitle } from '$lib/discuss';
  import { app } from '$lib/state/app.svelte';
  import { discuss } from '$lib/state/discuss.svelte';
  import Icon from './Icon.svelte';
  import LogInfoPanel from './LogInfoPanel.svelte';
  import OutlinePanel from './OutlinePanel.svelte';
  import PanelSections, { type PanelSection } from './PanelSections.svelte';
  import ScopePanel from './ScopePanel.svelte';
  import SymbolPanel from './SymbolPanel.svelte';

  // The panel on the right of the code: of the text of a file (the source
  // view) and of a diff (the diff view). App.svelte renders this one
  // component beside both, so the sections, their buttons and the pinned
  // discussions are the same beside both. It takes the place the inspector
  // has beside a visual. It has two sections, one above the other.
  //   - "References" says where the name the user clicked is defined and
  //     used (SymbolPanel.svelte).
  //   - "Discussion" holds the discussions (ScopePanel.svelte).
  //
  // What the discussion section is about depends on what is on screen
  // (`besideDiff`).
  //   - Beside the text of a file: the code the user selected and the
  //     visuals made of that code, or the whole file.
  //   - Beside a diff: the change on screen. That is the change of the one
  //     file, or the whole commit or everything that is not committed
  //     (`app.changeTalkWhole`).
  //   - Beside both: a pinned discussion about code that the user opened.
  //     It takes the place of the two above until the user closes it.
  //
  // Beside a diff the first section lists references only. The outline of
  // a file and the info of a log belong to the text of a file, so they are
  // not offered there, and the button that changes between references and
  // outline is left out.
  // The two are independent: a click on a name changes only the first, and
  // selecting code changes only the second. PanelSections.svelte draws the
  // headings and the bodies of the two sections, closes a section when the
  // user clicks its heading, and shares the height between them.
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
  // `app.sourceSwapped` puts the discussion above the references. The
  // button in the discussion's heading swaps the two.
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
  //
  // While the section shows the discussion about the change on screen, its
  // heading has the button that starts another discussion about the same
  // change. A discussion about a change cannot be pinned, so there is no
  // pin.

  // True while the diff view is on screen, and false while the text of a
  // file is.
  const besideDiff = $derived(app.changeShown);
  // The file whose text is on screen. Beside a diff it is empty: no file's
  // text is on screen then, so every discussion about code counts as one
  // about another file, and its heading names that file.
  const path = $derived(besideDiff ? '' : (app.selected ?? ''));
  const scopes = $derived(discuss.scopesIn(path));
  const openNow = $derived(app.scope ? discuss.nowOf(app.scope) : undefined);
  // What the open discussion is about: the open part of a file, or a whole
  // file. Null while the section lists what the file has, and beside a diff
  // while it shows the discussion about the change (`discuss.codeTarget`).
  const talkTarget = $derived(discuss.codeTarget);
  // What the discussion about the change on screen is about, while the
  // section shows it: beside a diff, with no discussion about code open.
  const changeTarget = $derived.by(() => {
    if (!besideDiff || talkTarget) return null;
    return discuss.changeTarget;
  });
  // The same, as the heading of the section says it after the word
  // "Discussion": the name of the file, "commit" with the start of its
  // hash, or "uncommitted changes".
  const changeWhat = $derived.by(() => {
    const shown = app.shownChange;
    if (!changeTarget || !shown) return undefined;
    const whole = app.changeTalkWhole && !!shown.whole;
    if (!whole) return fileNameOf(shown.file.path ?? '');
    const commit = shown.whole?.commit;
    if (commit) return `commit ${shortHash(commit)}`;
    return 'uncommitted changes';
  });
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
  // The same for the discussion about the change on screen.
  function startNewAboutChange() {
    if (!changeTarget) return;
    discuss.startNew(changeTarget);
    app.changeFocus++;
  }
  const isLog = $derived(!besideDiff && app.isLog(app.selected));
  const outline = $derived(
    !isLog && !besideDiff && app.sourceTab === 'outline',
  );
  // The info of a log and the outline of a file always have something to
  // show.
  const hasRefs = $derived(isLog || outline || !!app.symbol);
  const fileThreads = $derived(discuss.threadsFor({ path, file: true }).length);
  // Beside a diff the section always has the discussion about the change.
  const hasScope = $derived(
    besideDiff ||
      !!talkTarget ||
      scopes.length > 0 ||
      fileThreads > 0 ||
      discuss.pinned.length > 0,
  );
  // The sections the user closed by a click on their heading
  // (PanelSections.svelte writes it).
  let closed = $state<Record<string, boolean>>({ refs: false, scope: false });

  // Opening something in a section opens the section, even if the user had
  // closed it.
  $effect(() => {
    const listsReferences = besideDiff || app.sourceTab === 'refs';
    if (app.symbol && listsReferences) closed.refs = false;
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
  // `app.discussChange` changes `app.changeFocus` when it sends the user
  // to the discussion about the change, and so does the button that
  // starts another one. Both put the keyboard focus in the question box,
  // which is in the discussion section, so the section is opened.
  $effect(() => {
    void app.changeFocus;
    closed.scope = false;
  });

  // What the button that closes the open discussion says. Closing it
  // shows what the section holds otherwise.
  const closeTip = $derived.by(() => {
    if (besideDiff) return 'Close this and show the discussion of the change';
    return 'Close this and list what the file has';
  });

  // The word in the heading of the first section.
  const refsTitle = $derived.by(() => {
    if (isLog) return 'Info';
    if (outline) return 'Outline';
    return 'References';
  });
  // The name whose references the first section lists, for its heading.
  // Nothing while the section shows the info of a log or the outline.
  const refsWhat = $derived.by(() => {
    const listsReferences = !isLog && !outline;
    if (!listsReferences) return undefined;
    return app.symbol?.lookup.name;
  });
  // The two sections, the upper one first.
  const sections = $derived.by<PanelSection[]>(() => {
    const refs: PanelSection = {
      key: 'refs',
      title: refsTitle,
      what: refsWhat,
      has: hasRefs,
      bodyClass: outline ? 'outlined' : undefined,
    };
    const scope: PanelSection = {
      key: 'scope',
      title: 'Discussion',
      what: talkTarget ? talkTitle : changeWhat,
      has: hasScope,
      bodyClass: 'scope',
    };
    if (app.sourceSwapped) return [scope, refs];
    return [refs, scope];
  });
</script>

<PanelSections {sections} bind:closed>
  {#snippet actions(key)}
    {#if key === 'refs' && !isLog && !besideDiff}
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
    {#if key === 'scope'}
      {#if talkTarget && !besideDiff && app.scope && app.scopeArtifactId}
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
      {:else if changeTarget}
        {@const label = `New discussion about ${changeWhat}`}
        <button
          class="tb-btn tip-end"
          data-tip={label}
          aria-label={label}
          disabled={!discuss.shown(changeTarget)}
          onclick={startNewAboutChange}><Icon name="chat-new" /></button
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
          data-tip={closeTip}
          aria-label="Close the discussion"
          onclick={() => app.closeScope()}><Icon name="close" /></button
        >
      {/if}
    {/if}
  {/snippet}
  {#snippet body(key)}
    {#if key === 'scope'}
      <ScopePanel />
    {:else if isLog}
      <LogInfoPanel />
    {:else if outline}
      <OutlinePanel {path} />
    {:else}
      <SymbolPanel />
    {/if}
  {/snippet}
</PanelSections>
