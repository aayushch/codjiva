<script lang="ts">
  import { remote } from '$lib/state/remote.svelte';

  // The question the program `ssh` asks while it connects to a remote
  // machine. App.svelte renders this component while `remote.question` is
  // set, above every other dialog.
  //
  // The words are those of `ssh`, and they are shown as they are. The dialog
  // has one of three forms.
  //   - A question for yes or no, such as whether the key of a machine that
  //     was never connected before is right. The button that has the keyboard
  //     focus is "No".
  //   - A field for a password, a passphrase or a code. What is typed is not
  //     shown. The app keeps it nowhere.
  //   - A text without a field, such as that a security key has to be
  //     touched. It goes away by itself.
  const question = $derived(remote.question);
  const isConfirm = $derived.by(() => {
    if (question?.kind === 'confirm') return true;
    return question?.text.includes('(yes/no') ?? false;
  });
  const needsNothing = $derived(question?.kind === 'none');
  let typed = $state('');

  // A second question, such as the code after the password, starts with an
  // empty field.
  $effect(() => {
    void question?.token;
    typed = '';
  });

  const focus = (element: HTMLElement) => element.focus();

  function onKey(event: KeyboardEvent) {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    remote.answer(null);
  }
</script>

{#if question}
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div class="scrim remote-question-scrim" onkeydown={onKey}>
    <div
      class="dialog prompt"
      role="alertdialog"
      aria-labelledby="remote-question-title"
    >
      <form
        onsubmit={(event) => {
          event.preventDefault();
          remote.answer(typed);
        }}
      >
        <h2 id="remote-question-title">ssh asks</h2>
        <pre class="prompt-output">{question.text.trim()}</pre>
        {#if !isConfirm && !needsNothing}
          {#key question.token}
            <input
              class="input"
              type="password"
              aria-label="Answer"
              autocomplete="off"
              use:focus
              bind:value={typed}
            />
          {/key}
        {/if}
        <div class="foot">
          {#if isConfirm}
            <button
              type="button"
              class="btn"
              use:focus
              onclick={() => remote.answer('no')}>No</button
            >
            <button
              type="button"
              class="btn primary"
              onclick={() => remote.answer('yes')}>Yes</button
            >
          {:else}
            <button
              type="button"
              class="btn"
              onclick={() => remote.answer(null)}>Cancel</button
            >
            {#if !needsNothing}
              <button type="submit" class="btn primary">Continue</button>
            {/if}
          {/if}
        </div>
      </form>
    </div>
  </div>
{/if}
