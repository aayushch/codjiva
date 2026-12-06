<script lang="ts">
  import { api, type AppError } from '$lib/ipc';
  import { app } from '$lib/state/app.svelte';

  // The dialog in which the user chooses the logs that are merged with
  // the log at `path`. App.svelte renders it while `app.logDialog` names
  // a merge, and removes it when `onclose` is called.
  //
  // The dialog lists every other file the user treats as a log. "Merge"
  // writes the entries of `path` and of the chosen files into one new
  // file, in the order of their times, and opens that file in the log
  // view.
  let { path, onclose }: { path: string; onclose: () => void } = $props();

  const others = $derived(
    Object.keys(app.logFiles)
      .filter((one) => one !== path)
      .sort(),
  );
  let chosen = $state<Record<string, boolean>>({});
  const picked = $derived(others.filter((one) => chosen[one]));
  let merging = $state(false);
  let problem = $state('');

  async function merge() {
    if (!picked.length || merging) return;
    merging = true;
    problem = '';
    try {
      app.openSpool(await api.logMerge([path, ...picked]));
      onclose();
    } catch (error) {
      const { message, detail } = error as AppError;
      problem = detail ? `${message} ${detail}` : (message ?? String(error));
    } finally {
      merging = false;
    }
  }

  // Escape closes only this dialog. The key press is handled before it
  // reaches the key handler of the app.
  function onKey(event: KeyboardEvent) {
    if (event.key !== 'Escape') return;
    event.stopPropagation();
    onclose();
  }
</script>

<svelte:window onkeydowncapture={onKey} />

<div
  class="scrim log-dialog-scrim"
  role="presentation"
  onclick={(e) => {
    if (e.target === e.currentTarget) onclose();
  }}
>
  <div
    class="dialog log-dialog"
    role="dialog"
    aria-labelledby="log-merge-title"
  >
    <h2 id="log-merge-title">Merge logs by time</h2>
    <p class="lead">
      The entries of <code>{path}</code> and of the logs you choose are written
      into one new file in <code>.codjiva/logs</code>, in the order of their
      times. Each log needs a syntax with a field of the type time. The new file
      holds the logs as they are now.
    </p>
    {#if others.length}
      <div class="log-merge-list">
        {#each others as one (one)}
          <label class="log-merge-row">
            <input type="checkbox" bind:checked={chosen[one]} />
            <span>{one}</span>
          </label>
        {/each}
      </div>
    {:else}
      <div class="why">
        No other file is treated as a log. Turn the log view on for the other
        files first.
      </div>
    {/if}
    {#if problem}<div class="warn-box">{problem}</div>{/if}
    <div class="foot">
      <button class="btn" onclick={onclose}>Cancel</button>
      <button
        class="btn primary"
        disabled={!picked.length || merging}
        onclick={merge}>Merge</button
      >
    </div>
  </div>
</div>
