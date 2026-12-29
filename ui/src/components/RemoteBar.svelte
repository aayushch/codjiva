<script lang="ts">
  import { remote } from '$lib/state/remote.svelte';

  // The thin bar below the title bar about the connection to the remote
  // machine that has the open folder. App.svelte renders it while
  // `remoteBarShown` is true, and gives it a row of the window, so that it
  // covers nothing.
  //
  // The bar has one of four texts.
  //   - The connection was lost, and the app is making a new one. Files can
  //     be read and changed meanwhile, and a save waits.
  //   - A new connection needs the user. The button connects, and `ssh` then
  //     asks for what it needs (RemoteQuestion.svelte).
  //   - What ran on the machine is gone. The button opens the folder there
  //     again.
  //   - The machine ends everything that runs there when the connection is
  //     lost. The user can close this note.
  const name = $derived(remote.machine ?? '');
  const state = $derived(remote.status?.state);
  const why = $derived.by(() => {
    if (remote.problem) return remote.problem;
    const status = remote.status;
    if (status?.state === 'needsUser') return status.why;
    if (status?.state === 'ended') return status.why;
    return '';
  });
  const button = $derived.by(() => {
    if (remote.busy) return 'Connecting…';
    if (state === 'ended') return 'Open the folder again';
    return 'Connect';
  });
</script>

<div class="remote-bar" class:quiet={state === 'connected'} role="status">
  {#if state === 'reconnecting'}
    <span class="remote-text"
      >Reconnecting to <b>{name}</b>… You can go on reading and typing. Saves
      wait until the connection is back.</span
    >
  {:else if state === 'connected'}
    <span class="remote-text"
      ><b>{name}</b> ends terminals, commands and jobs when the connection is
      lost. An administrator can change that with
      <code>loginctl enable-linger</code>.</span
    >
    <button
      class="remote-close"
      aria-label="Hide this note"
      onclick={() => (remote.noteClosed = true)}>✕</button
    >
  {:else}
    <span class="remote-text">
      {#if state === 'ended'}
        The connection to <b>{name}</b> is gone, and what ran there has ended.
      {:else}
        The connection to <b>{name}</b> needs you.
      {/if}
      {#if why}<span class="remote-why">{why}</span>{/if}
    </span>
    <button
      class="remote-act"
      disabled={remote.busy}
      onclick={() => remote.connect()}>{button}</button
    >
  {/if}
</div>
