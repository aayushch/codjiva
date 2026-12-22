<script lang="ts">
  import type { FileSearchMode } from '$lib/state/file-search.svelte';
  import Icon from './Icon.svelte';

  // The search box of the Commits tab and of the Branches tab of the sidebar:
  // a box for words, and a number that says how much was found. App.svelte
  // renders it in the head of the sidebar, in place of the tabs, while
  // `changes.searching` or `branches.searching` is true. So the list below
  // the head stays where it is when the box appears. The component that draws
  // the list cuts it down to the rows that were found.
  //
  // Above a list of changed files, the box has two buttons that say what it
  // searches: the names of the files, or the text of the changed lines (see
  // lib/state/file-search.svelte.ts). A click on one puts the keyboard focus
  // back into the box.
  //
  // The props:
  //   - `value` is the text in the box. App.svelte binds it to the words of
  //     the list that is on screen.
  //   - `label` names the box for a screen reader, and `placeholder` is the
  //     hint in the empty box.
  //   - `count` is how much was found, as text, or an empty text while there
  //     is nothing to say.
  //   - `mode` is what the box searches. The two buttons are there only when
  //     it is given.
  //   - `onclose` is called when the user presses Escape in the box.
  //
  // The box takes the keyboard focus when it appears.
  let {
    value = $bindable(''),
    label,
    placeholder,
    count = '',
    mode = $bindable(),
    onclose,
  }: {
    value?: string;
    label: string;
    placeholder: string;
    count?: string;
    mode?: FileSearchMode;
    onclose: () => void;
  } = $props();

  let box: HTMLInputElement | undefined = $state();
  $effect(() => {
    box?.focus();
  });

  function setMode(next: FileSearchMode) {
    mode = next;
    box?.focus();
  }
</script>

<div class="side-search">
  <input
    class="input"
    type="text"
    spellcheck="false"
    autocomplete="off"
    aria-label={label}
    {placeholder}
    bind:this={box}
    bind:value
    onkeydown={(event) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      onclose();
    }}
  />
  {#if mode}
    <div class="diff-switch" role="group" aria-label="What to search">
      <button
        class="tip-end"
        class:on={mode === 'name'}
        aria-pressed={mode === 'name'}
        aria-label="File name"
        data-tip="File name"
        onclick={() => setMode('name')}><Icon name="file" size={13} /></button
      ><button
        class="tip-end"
        class:on={mode === 'text'}
        aria-pressed={mode === 'text'}
        aria-label="Text in files"
        data-tip="Text in changed lines"
        onclick={() => setMode('text')}
        ><Icon name="search-text" size={13} /></button
      >
    </div>
  {/if}
  {#if count}<span class="muted">{count}</span>{/if}
</div>
