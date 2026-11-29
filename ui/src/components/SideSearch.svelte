<script lang="ts">
  // The search box of the Commits tab of the sidebar: a box for words, and
  // the number of rows the words leave. App.svelte renders it in the head
  // of the sidebar, in place of the two tabs, while `changes.searching` is
  // true. So the list below the head stays where it is when the box
  // appears. CommitList.svelte and ChangesPanel.svelte cut their list down
  // to the rows that hold the words.
  //
  // The props:
  //   - `value` is the text in the box. App.svelte binds it to the words of
  //     the list that is on screen.
  //   - `label` names the box for a screen reader, and `placeholder` is the
  //     hint in the empty box.
  //   - `count` is the number of rows the words leave, as text, or an empty
  //     text while the box is empty.
  //   - `onclose` is called when the user presses Escape in the box.
  //
  // The box takes the keyboard focus when it appears.
  let {
    value = $bindable(''),
    label,
    placeholder,
    count = '',
    onclose,
  }: {
    value?: string;
    label: string;
    placeholder: string;
    count?: string;
    onclose: () => void;
  } = $props();

  let box: HTMLInputElement | undefined = $state();
  $effect(() => {
    box?.focus();
  });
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
  {#if count}<span class="muted">{count}</span>{/if}
</div>
