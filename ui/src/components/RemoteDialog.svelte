<script lang="ts">
  import { api, type AppError, type RemoteFolders } from '$lib/ipc';
  import { app } from '$lib/state/app.svelte';
  import Icon from './Icon.svelte';

  // The dialog that opens a folder on a remote machine. App.svelte renders it
  // while `app.dialog` is "remote". It has two steps.
  //
  // The machine. The user picks one of the machines their ssh config names,
  // or types what they would type after the command `ssh`. What is typed also
  // cuts the list down to the machines that have it in their name.
  //
  // The folder. The app connects to the machine, which can make `ssh` ask for
  // a password (RemoteQuestion.svelte), and lists the folders in the home
  // folder there. A click on a folder goes into it. The full path can be
  // typed as well. "Open" opens the folder whose content is listed.
  //
  // A folder can have many thousands of folders in it. The list starts with
  // LIST_STEP rows. When it is scrolled to within NEAR_END pixels of its end,
  // the next LIST_STEP rows are added.
  const LIST_STEP = 100;
  const NEAR_END = 400;

  let machines = $state.raw<string[]>([]);
  let typed = $state('');
  // The machine that was picked, or null in the first step.
  let machine = $state<string | null>(null);
  let folders = $state.raw<RemoteFolders | null>(null);
  let path = $state('');
  // True while the app connects, lists a folder or opens one.
  let busy = $state(false);
  let problem = $state('');
  let rowsInPage = $state(LIST_STEP);
  // Counts the requests, so that an answer the user no longer waits for is
  // dropped.
  let asked = 0;
  // True once the folder is being opened. The connection is then needed, and
  // is not closed when this dialog goes away.
  let opening = false;

  const fitting = $derived.by(() => {
    const words = typed.trim().toLowerCase();
    return machines.filter((name) => name.toLowerCase().includes(words));
  });
  const rows = $derived(folders?.names.slice(0, rowsInPage) ?? []);

  $effect(() => {
    api
      .remoteMachines()
      .then((found) => (machines = found))
      .catch((error) => show(error));
    return () => {
      asked++;
      if (machine && !opening) void api.remoteDismiss(machine);
    };
  });

  function show(error: unknown) {
    const { message, detail } = error as AppError;
    problem = [message ?? String(error), detail].filter(Boolean).join('\n');
  }

  // Lists the folder `wanted` of the machine, or the home folder for null.
  async function list(wanted: string | null) {
    if (!machine) return;
    const mine = ++asked;
    busy = true;
    problem = '';
    try {
      const found = await api.remoteFolders(machine, wanted);
      if (mine !== asked) return;
      folders = found;
      path = found.path;
      rowsInPage = LIST_STEP;
    } catch (error) {
      if (mine !== asked) return;
      show(error);
      // Without a connection there is no folder to go on from.
      if (!folders) machine = null;
    } finally {
      if (mine === asked) busy = false;
    }
  }

  function pick(name: string) {
    if (!name || busy) return;
    machine = name;
    void list(null);
  }

  // Goes back to the list of machines, and stops the connection that is
  // being made.
  function back() {
    asked++;
    if (machine) void api.remoteDismiss(machine);
    machine = null;
    folders = null;
    busy = false;
    problem = '';
  }

  // The path of the folder `name` in the folder that is listed.
  function inside(name: string): string {
    const base = folders?.path ?? '/';
    if (base.endsWith('/')) return base + name;
    return `${base}/${name}`;
  }

  async function open() {
    if (!machine || !folders || busy) return;
    opening = true;
    const { address } = folders;
    app.dialog = null;
    await app.openWorkspace(address);
  }

  function addRowsNearEnd(event: Event) {
    const view = event.currentTarget as HTMLElement;
    const left = view.scrollHeight - view.scrollTop - view.clientHeight;
    const more = (folders?.names.length ?? 0) > rowsInPage;
    if (left < NEAR_END && more) rowsInPage += LIST_STEP;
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
  <div class="dialog remote" role="dialog" aria-labelledby="remote-title">
    {#if !machine}
      <form
        onsubmit={(event) => {
          event.preventDefault();
          pick(typed.trim());
        }}
      >
        <h2 id="remote-title">Open remote folder</h2>
        <p class="lead">
          Type what you would type after <code>ssh</code>, or pick a machine
          from your ssh config.
        </p>
        <input
          class="input"
          aria-label="Machine"
          placeholder="user@host"
          spellcheck="false"
          autocomplete="off"
          autocapitalize="off"
          use:focus
          bind:value={typed}
        />
        {#if fitting.length}
          <div class="remote-list">
            {#each fitting as name (name)}
              <button
                type="button"
                class="remote-row"
                onclick={() => pick(name)}
                ><Icon name="server" size={14} /><span class="name">{name}</span
                ></button
              >
            {/each}
          </div>
        {/if}
        {#if problem}<div class="warn-box" role="alert">{problem}</div>{/if}
        <div class="foot">
          <button type="button" class="btn" onclick={() => (app.dialog = null)}
            >Cancel</button
          >
          <button type="submit" class="btn primary" disabled={!typed.trim()}
            >Connect</button
          >
        </div>
      </form>
    {:else}
      <form
        onsubmit={(event) => {
          event.preventDefault();
          void list(path.trim() || null);
        }}
      >
        <h2 id="remote-title">Open a folder on {machine}</h2>
        {#if folders}
          <input
            class="input"
            aria-label="Path"
            spellcheck="false"
            autocomplete="off"
            autocapitalize="off"
            use:focus
            bind:value={path}
          />
          <div class="remote-list folders" class:busy onscroll={addRowsNearEnd}>
            {#if folders.parent !== null}
              {@const parent = folders.parent}
              <button
                type="button"
                class="remote-row"
                onclick={() => list(parent)}
                ><Icon name="dir" size={14} /><span class="name">..</span
                ></button
              >
            {/if}
            {#each rows as name (name)}
              <button
                type="button"
                class="remote-row"
                onclick={() => list(inside(name))}
                ><Icon name="dir" size={14} /><span class="name">{name}</span
                ></button
              >
            {/each}
            {#if !folders.names.length}
              <div class="changes-note">This folder has no folders in it.</div>
            {/if}
          </div>
        {:else}
          <p class="lead" role="status">Connecting…</p>
        {/if}
        {#if problem}<div class="warn-box" role="alert">{problem}</div>{/if}
        <div class="foot">
          <button type="button" class="btn" onclick={back}>Other machine</button
          >
          <button type="button" class="btn" onclick={() => (app.dialog = null)}
            >Cancel</button
          >
          {#if folders && path.trim() !== folders.path}
            <button type="submit" class="btn primary" disabled={busy}
              >Go to this path</button
            >
          {:else}
            <button
              type="button"
              class="btn primary"
              disabled={!folders || busy}
              onclick={open}>Open</button
            >
          {/if}
        </div>
      </form>
    {/if}
  </div>
</div>
