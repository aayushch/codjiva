<script lang="ts">
  import { api, type AppError } from '$lib/ipc';
  import { app } from '$lib/state/app.svelte';

  // The dialog in which the user types a command whose output the log
  // view follows. App.svelte renders it while `app.logDialog` names a
  // command, and removes it when `onclose` is called.
  //
  // `dir` is the folder of the workspace the command runs in, with a
  // slash at its end, or an empty text for the top folder. "Run" starts
  // the command. The file that the output of the command is written to is
  // then opened in the log view, which keeps to the end of that file.
  let { dir, onclose }: { dir: string; onclose: () => void } = $props();

  let command = $state('');
  let starting = $state(false);
  let problem = $state('');
  let input = $state<HTMLInputElement | null>(null);
  $effect(() => input?.focus());

  async function run() {
    if (!command.trim() || starting) return;
    starting = true;
    problem = '';
    try {
      const path = await api.logCommandStart(command, dir);
      app.openSpool(path, true);
      onclose();
    } catch (error) {
      const { message, detail } = error as AppError;
      problem = detail ? `${message} ${detail}` : (message ?? String(error));
    } finally {
      starting = false;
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
    aria-labelledby="log-command-title"
  >
    <h2 id="log-command-title">Follow the output of a command</h2>
    <p class="lead">
      The command runs with the shell in
      {#if dir}<code>{dir}</code>{:else}the top folder{/if}. What it prints is
      written to a file in <code>.codjiva/logs</code>, and the log view follows
      that file. The command is stopped when you close the folder or the app.
    </p>
    <div class="field">
      <label for="log-command">Command</label>
      <input
        id="log-command"
        class="input"
        spellcheck="false"
        autocomplete="off"
        placeholder="docker compose logs -f"
        bind:this={input}
        bind:value={command}
        onkeydown={(e) => {
          if (e.key === 'Enter') void run();
        }}
      />
    </div>
    {#if problem}<div class="warn-box">{problem}</div>{/if}
    <div class="foot">
      <button class="btn" onclick={onclose}>Cancel</button>
      <button
        class="btn primary"
        disabled={!command.trim() || starting}
        onclick={run}>Run</button
      >
    </div>
  </div>
</div>
