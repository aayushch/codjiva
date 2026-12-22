<script lang="ts">
  import Icon from './Icon.svelte';

  // The bar that finds text in the code on screen: a box for the text, which
  // place is shown and how many there are, a button that tells capital
  // letters from small ones, buttons for the previous and the next place,
  // and a button that closes the bar. SourceView.svelte,
  // LargeSourceView.svelte and DiffView.svelte render it.
  //
  // The component that renders the bar does the search and scrolls to a
  // place. The bar only reports what the user typed and pressed.
  //
  // The props:
  //   - `query` is the text in the box, and `matchCase` is true when capital
  //     letters are told from small ones.
  //   - `input` is the element of the box, for the component that renders
  //     the bar to give it the keyboard focus.
  //   - `label` is the hint in the empty box and its name for a screen
  //     reader.
  //   - `count` says which place is shown and how many there are, such as
  //     "2 of 14". It is an empty text while there is nothing to say.
  //   - `canStep` is true when there is a place to go to.
  //   - `onnext` is called to go to the next place, or with false to the one
  //     before.
  //   - `onkey` is called for every key that is pressed in the box.
  //   - `onclose` is called when the user presses the button that closes the
  //     bar.
  //
  // A press in the bar is not a press in the code under it, so the bar keeps
  // its pointer events to itself.
  let {
    query = $bindable(''),
    matchCase = $bindable(false),
    input = $bindable(),
    label,
    count,
    canStep,
    onnext,
    onkey,
    onclose,
  }: {
    query?: string;
    matchCase?: boolean;
    input?: HTMLInputElement;
    label: string;
    count: string;
    canStep: boolean;
    onnext: (forward: boolean) => void;
    onkey: (event: KeyboardEvent) => void;
    onclose: () => void;
  } = $props();
</script>

<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<!-- svelte-ignore a11y_click_events_have_key_events -->
<div
  class="source-find"
  role="search"
  onmousedown={(event) => event.stopPropagation()}
  onclick={(event) => event.stopPropagation()}
  ondblclick={(event) => event.stopPropagation()}
  oncontextmenu={(event) => event.stopPropagation()}
>
  <input
    class="input"
    placeholder={label}
    aria-label={label}
    spellcheck="false"
    autocomplete="off"
    bind:this={input}
    bind:value={query}
    onkeydown={onkey}
  />
  <span class="find-count" aria-live="polite">{query ? count : ''}</span>
  <button
    class="tb-btn find-case tip-end"
    class:on={matchCase}
    aria-pressed={matchCase}
    aria-label="Match case"
    data-tip="Match case"
    onclick={() => (matchCase = !matchCase)}>Aa</button
  >
  <button
    class="tb-btn tip-end"
    aria-label="Previous match"
    data-tip="Previous (Shift+Enter)"
    disabled={!canStep}
    onclick={() => onnext(false)}><Icon name="up" /></button
  >
  <button
    class="tb-btn tip-end"
    aria-label="Next match"
    data-tip="Next (Enter)"
    disabled={!canStep}
    onclick={() => onnext(true)}><Icon name="down" /></button
  >
  <button
    class="tb-btn tip-end"
    aria-label="Close the search"
    data-tip="Close (Esc)"
    onclick={onclose}><Icon name="close" /></button
  >
</div>
