<script lang="ts">
  import type { TextHit } from '$lib/ipc';
  import { splitPath } from '$lib/nav';
  import { hitParts, hitsByFile, searchSummary } from '$lib/search';
  import { app } from '$lib/state/app.svelte';
  import { search } from '$lib/state/search.svelte';

  // The Search tab of the sidebar. It finds text in every file of the
  // workspace. From top to bottom it has a box for the text with three
  // options, one sentence about the search, and the matches grouped by
  // file. The state is in lib/state/search.svelte.ts.
  //
  // The three options are buttons beside the box.
  //   - "Aa" matches capital and small letters as they are typed.
  //   - "ab" finds the text only where it is a whole word.
  //   - ".*" reads the text as a regular expression.
  //
  // When the search runs. It starts a moment after the user stops typing,
  // and at once when the user presses Enter or changes an option.
  //
  // The list. A click on a match shows it in the source view, with the
  // found text marked. The match that the source view is at is drawn as
  // chosen. The matches of one file can be closed by a click on the heading
  // of the file, so that only the heading is left.
  //
  // The box takes the keyboard focus when this tab appears, and whenever
  // `search.focusAsked` changes, which the key for "Find in files" does.
  let box: HTMLInputElement | undefined = $state();
  $effect(() => {
    void search.focusAsked;
    box?.focus();
    box?.select();
  });

  const files = $derived(hitsByFile(search.hits));

  // The files whose matches the user closed, by their path. Another text in
  // the box opens every file again.
  let closed = $state<Record<string, boolean>>({});
  $effect(() => {
    void search.query;
    closed = {};
  });

  // The sentence between the box and the list.
  const note = $derived.by(() => {
    if (search.problem) return search.problem;
    if (search.status === 'running') return 'Searching…';
    if (search.status === 'done' && search.outcome)
      return searchSummary(
        search.outcome.total,
        search.outcome.files,
        search.outcome.truncated,
      );
    return 'Type text to find it in the files of this folder.';
  });

  // Changes one of the three options and searches again at once.
  function setOption(option: 'matchCase' | 'wholeWord' | 'regex') {
    search[option] = !search[option];
    void search.run();
  }

  // True for the match the source view is at.
  const isShown = (hit: TextHit) =>
    app.selected === hit.path &&
    app.sourceLine === hit.line &&
    app.sourceSpan?.column === hit.column;
</script>

<div class="search-panel">
  <div class="search-box" role="search">
    <input
      class="input"
      type="text"
      placeholder="Find in files"
      aria-label="Find in files"
      spellcheck="false"
      autocomplete="off"
      bind:this={box}
      bind:value={search.query}
      oninput={() => search.changed()}
      onkeydown={(event) => {
        if (event.key !== 'Enter') return;
        event.preventDefault();
        void search.run();
      }}
    />
    <button
      class="tb-btn search-option"
      class:on={search.matchCase}
      aria-pressed={search.matchCase}
      aria-label="Match case"
      data-tip="Match case"
      onclick={() => setOption('matchCase')}>Aa</button
    >
    <button
      class="tb-btn search-option"
      class:on={search.wholeWord}
      aria-pressed={search.wholeWord}
      aria-label="Match whole word"
      data-tip="Match whole word"
      onclick={() => setOption('wholeWord')}
      ><span class="whole-word">ab</span></button
    >
    <button
      class="tb-btn search-option tip-end"
      class:on={search.regex}
      aria-pressed={search.regex}
      aria-label="Use a regular expression"
      data-tip="Use a regular expression"
      onclick={() => setOption('regex')}>.*</button
    >
  </div>
  <p class="search-note" class:problem={!!search.problem} aria-live="polite">
    {note}
  </p>
  <div class="search-results">
    {#each files as file (file.path)}
      {@const where = splitPath(file.path)}
      <button
        class="nav-file"
        title={file.path}
        aria-expanded={!closed[file.path]}
        onclick={() => (closed[file.path] = !closed[file.path])}
      >
        <span class="chev">{closed[file.path] ? '▸' : '▾'}</span>
        <span class="name">{where.name}</span>
        <span class="muted">{where.folder}</span>
        <span class="grow"></span>
        <span class="muted">{file.hits.length}</span>
      </button>
      {#if !closed[file.path]}
        {#each file.hits as hit (`${hit.line}:${hit.column}`)}
          {@const parts = hitParts(hit)}
          <button
            class="nav-row ref-row"
            class:on={isShown(hit)}
            onclick={() => app.openSpan(hit)}
          >
            <span class="nav-num">{hit.line}</span>
            <span class="nav-code"
              >{parts.before}<mark>{parts.match}</mark>{parts.after}</span
            >
          </button>
        {/each}
      {/if}
    {/each}
  </div>
</div>
