<script lang="ts">
  import { app } from '$lib/state/app.svelte';

  // A question with a few answers, such as what to do with the changes of
  // a file that are not saved. `app.choose` shows it by setting `app.prompt`
  // and `app.dialog`, and App.svelte renders this component while
  // `app.dialog` is "prompt".
  //
  // A question can come with what a program printed (`prompt.output`),
  // such as the reason git gives for refusing to switch to a branch. It is
  // shown below the text of the question, in the font of code and with its
  // line breaks kept.
  //
  // A click on an answer gives `app.answerPrompt` the `id` of that answer.
  // Enter picks the answer with `primary`, which has the keyboard focus
  // when the dialog opens. Escape closes the dialog (App.svelte does that
  // for every dialog), and a dialog that is closed without an answer
  // answers "cancel".
  const prompt = $derived(app.prompt);

  $effect(() => () => {
    if (app.prompt) app.answerPrompt('cancel');
  });

  const focus = (button: HTMLButtonElement, first: boolean | undefined) => {
    if (first) button.focus();
  };
</script>

{#if prompt}
  <div class="scrim" role="presentation">
    <div
      class="dialog prompt"
      role="alertdialog"
      aria-labelledby="prompt-title"
      aria-describedby="prompt-text"
    >
      <h2 id="prompt-title">{prompt.title}</h2>
      <p class="lead" id="prompt-text">{prompt.text}</p>
      {#if prompt.output}<pre class="prompt-output">{prompt.output}</pre>{/if}
      <div class="foot">
        {#each prompt.answers as answer (answer.id)}
          <button
            class="btn"
            class:primary={answer.primary}
            use:focus={answer.primary}
            onclick={() => app.answerPrompt(answer.id)}>{answer.label}</button
          >
        {/each}
      </div>
    </div>
  </div>
{/if}
