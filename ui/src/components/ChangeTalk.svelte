<script lang="ts">
  import { shortHash } from '$lib/changes';
  import { changeLinesLabel, type Target } from '$lib/discuss';
  import { app } from '$lib/state/app.svelte';
  import { discuss } from '$lib/state/discuss.svelte';
  import AskPanel from './AskPanel.svelte';
  import Icon from './Icon.svelte';
  import PanelSections, { type PanelSection } from './PanelSections.svelte';
  import SymbolPanel from './SymbolPanel.svelte';

  // The panel on the right of the diff view. It takes the place that
  // SourcePanel.svelte has beside the text of a file. It holds the
  // discussions about the change on screen (`app.shownChange`), in a
  // section "Discussion". PanelSections.svelte draws the headings and the
  // bodies of the sections of this panel, closes a section when the user
  // clicks its heading, and shares the height between the sections.
  //
  // References. While a name is selected (`app.symbol`), a section
  // "References" is above the discussions. It says where the name is
  // defined and where it is used (SymbolPanel.svelte). The user selects a
  // name by a click on it in the diff view. While no name is selected,
  // the panel has no such section. Selecting another name opens the
  // section when the user had closed it.
  //
  // The section "Discussion" opens again, when the user had closed it,
  // each time the number `app.changeFocus` changes. `app.discussChange`
  // changes that number, and so does the button in the heading that
  // starts another discussion. Both put the keyboard focus in the
  // question box, which is in this section.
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

  // The name whose references the first section lists, or null.
  const symbol = $derived(app.symbol);
  // The sections the user closed by a click on their heading
  // (PanelSections.svelte writes it).
  let closed = $state<Record<string, boolean>>({ refs: false, talk: false });
  $effect(() => {
    void app.symbol;
    closed.refs = false;
  });
  $effect(() => {
    void app.changeFocus;
    closed.talk = false;
  });

  // The sections, the upper one first: the references while a name is
  // selected, and the discussions.
  const sections = $derived.by<PanelSection[]>(() => {
    const talk: PanelSection = {
      key: 'talk',
      title: 'Discussion',
      what,
      has: true,
      bodyClass: 'scope',
    };
    if (!symbol) return [talk];
    const refs: PanelSection = {
      key: 'refs',
      title: 'References',
      what: symbol.lookup.name,
      has: true,
    };
    return [refs, talk];
  });
</script>

<PanelSections {sections} bind:closed>
  {#snippet actions(key)}
    {#if key === 'talk' && target}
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
  {/snippet}
  {#snippet body(key)}
    {#if key === 'refs'}
      <SymbolPanel />
    {:else}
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
    {/if}
  {/snippet}
</PanelSections>
