<script lang="ts">
  import type { AppError } from '$lib/ipc';
  import { app } from '$lib/state/app.svelte';

  // The dialog in which the user types the name of a new file. The context
  // menu of a folder in the file tree opens it (FileTree.svelte).
  // `app.newFileIn` is the path of that folder, with a slash at its end.
  //
  // "Create" makes an empty file with that name in the folder, shows it in
  // the source view and closes the dialog (`app.createFile`). When the file
  // cannot be made, for example because the folder has a file of that name,
  // the dialog stays open and says why.
  let name = $state('');
  let creating = $state(false);
  let problem = $state('');

  async function create(event: SubmitEvent) {
    event.preventDefault();
    if (!name.trim() || creating) return;
    creating = true;
    problem = '';
    try {
      await app.createFile(app.newFileIn, name.trim());
    } catch (error) {
      const { message, detail } = error as AppError;
      problem = message ?? String(error);
      if (detail) problem += ` ${detail}`;
    } finally {
      creating = false;
    }
  }

  const focus = (input: HTMLInputElement) => input.focus();
</script>

<div
  class="scrim"
  role="presentation"
  onclick={(e) => {
    if (e.target === e.currentTarget) app.dialog = null;
  }}
>
  <div class="dialog new-file" role="dialog" aria-labelledby="new-file-title">
    <form onsubmit={create}>
      <h2 id="new-file-title">New file</h2>
      <p class="lead">In <code>{app.newFileIn}</code></p>
      <div class="field">
        <label for="new-file-name">Name</label>
        <input
          id="new-file-name"
          class="input"
          spellcheck="false"
          autocomplete="off"
          autocapitalize="off"
          use:focus
          bind:value={name}
        />
      </div>
      {#if problem}<div class="warn-box" role="alert">{problem}</div>{/if}
      <div class="foot">
        <button type="button" class="btn" onclick={() => (app.dialog = null)}
          >Cancel</button
        >
        <button
          type="submit"
          class="btn primary"
          disabled={!name.trim() || creating}>Create</button
        >
      </div>
    </form>
  </div>
</div>
