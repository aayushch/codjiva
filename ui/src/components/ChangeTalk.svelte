<script lang="ts">
  import { shortHash } from '$lib/changes';
  import { changeLinesLabel, type Target } from '$lib/discuss';
  import { app } from '$lib/state/app.svelte';
  import AskPanel from './AskPanel.svelte';

  // The panel on the right of the diff view. It takes the place that
  // SourcePanel.svelte has beside the text of a file. It holds the
  // discussions about the change on screen (`app.shownChange`), and has no
  // section for references, because a name in the diff view cannot be
  // clicked.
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
</script>

<aside class="inspector source-panel">
  <section class="sp-section open first" style:flex="1 1 0">
    <div class="sp-head">
      <span class="sp-toggle"
        >Discussion<span class="sp-what"
          >{whole
            ? commit
              ? `commit ${shortHash(commit)}`
              : 'uncommitted changes'
            : fileName}</span
        ></span
      >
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
