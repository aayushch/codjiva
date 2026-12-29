<script lang="ts">
  import { app } from '$lib/state/app.svelte';
  import { updater } from '$lib/state/updater.svelte';
  import Icon from './Icon.svelte';
  import Logo from './Logo.svelte';

  // On macOS the window's own buttons are drawn over the left end of this bar,
  // so the bar's content starts to the right of them. In full screen those
  // buttons are hidden.
  //
  //
  // While a workspace is open the bar has three buttons that show and hide the
  // panels around the editor area: the sidebar button at the left end, and the
  // job panel and inspector buttons at the right end. The inspector button is
  // disabled while the panel has nothing to describe: no visual or film is on
  // screen, and the source view is not on screen either.
  //
  // For a folder on a remote machine, the name of the machine is shown after
  // the name of the folder.
  //
  // In a git repository, the name of the branch that is checked out
  // (`app.gitBranch`) is shown after the name of the app. A name that is too
  // long for the bar is cut short, and the label that appears while the
  // pointer is over the name gives all of it.
  //
  // The update notice is at the left of the agent status while a newer
  // version of the app waits, is being installed, is ready or failed to
  // install. Its button does the next step: install, restart, or try again.
  //
  // The button that opens a new window is shown on Windows and Linux. On
  // macOS the File menu of the menu bar has "New Window", and Windows and
  // Linux have no menu bar.
  const mac = $derived(app.info?.platform === 'macos' && !app.theater);
  const hasMenuBar = $derived(app.info?.platform === 'macos');
  // The modifier keys as each system writes them, for the labels of the
  // buttons.
  const cmd = $derived(app.info?.platform === 'macos' ? '⌘' : 'Ctrl+');
  const alt = $derived(app.info?.platform === 'macos' ? '⌥' : 'Alt+');
  const shift = $derived(app.info?.platform === 'macos' ? '⇧' : 'Shift+');
</script>

<div class="titlebar" class:mac data-tauri-drag-region>
  {#if app.workspace}
    <button
      class="tb-btn tip-start"
      class:on={app.sidebarOpen}
      data-tip="{app.sidebarOpen ? 'Hide' : 'Show'} the sidebar ({cmd}0)"
      aria-label="Sidebar"
      aria-pressed={app.sidebarOpen}
      onclick={() => (app.sidebarOpen = !app.sidebarOpen)}
      ><Icon name="sidebar" /></button
    >
  {/if}
  <Logo />
  {#if app.workspace}
    <span class="ws" data-tauri-drag-region>{app.workspace.name}</span>
    {#if app.workspace.machine}
      <span
        class="title-branch title-machine"
        data-tip="This folder is on the remote machine {app.workspace.machine}"
        data-tauri-drag-region
        ><Icon name="server" size={13} /><span
          class="name"
          data-tauri-drag-region>{app.workspace.machine}</span
        ></span
      >
    {/if}
    {#if app.gitBranch}
      <span
        class="title-branch"
        data-tip="The branch that is checked out: {app.gitBranch}"
        data-tauri-drag-region
        ><Icon name="branch" size={13} /><span
          class="name"
          data-tauri-drag-region>{app.gitBranch}</span
        ></span
      >
    {/if}
  {:else}
    <span class="ws" data-tauri-drag-region>Codjiva</span>
  {/if}
  <span class="agent">
    {#if updater.noticeShown}
      <span class="update" role="status">
        {#if updater.status === 'ready'}
          <button class="update-act" onclick={() => updater.relaunch()}
            >Restart to update</button
          >
        {:else if updater.status === 'downloading'}
          <span class="update-text">Updating · {updater.progress}%</span>
        {:else if updater.status === 'error'}
          <button
            class="update-act"
            title={updater.error ?? ''}
            onclick={() => updater.install()}>Update failed · Retry</button
          >
        {:else}
          <button class="update-act" onclick={() => updater.install()}
            >Update to {updater.version}</button
          >
        {/if}
        {#if updater.status !== 'downloading'}
          <button
            class="update-close"
            aria-label="Hide the update notice"
            onclick={() => (updater.dismissed = true)}>✕</button
          >
        {/if}
      </span>
    {/if}
    {#if app.runningJobs > 0}
      <span class="dot"></span>
      {#if app.runningJobs === 1}
        {app.jobs.find((job) => job.status === 'running')?.agent ??
          app.activeAgent?.name ??
          'Agent'} · working
      {:else}
        {app.runningJobs} jobs running
      {/if}
    {:else if app.activeAgent}
      <span class="dot cool"></span> {app.activeAgent.name} · ready
    {:else if app.agentsLoaded}
      <button class="agent-none" onclick={() => (app.dialog = 'settings')}
        ><span class="dot off"></span> No agent available</button
      >
    {:else}
      <span class="dot off"></span> Looking for agents…
    {/if}
    {#if app.workspace}
      <button
        class="tb-btn"
        class:on={app.dockOpen}
        data-tip="{app.dockOpen
          ? 'Hide'
          : 'Show'} the job panel ({shift}{cmd}Y)"
        aria-label="Job panel"
        aria-pressed={app.dockOpen}
        onclick={() => (app.dockOpen = !app.dockOpen)}
        ><Icon name="panel" /></button
      >
      <button
        class="tb-btn tip-end"
        class:on={app.inspectorOpen && (app.artifactShown || app.sourceShown)}
        disabled={!app.artifactShown && !app.sourceShown}
        data-tip="{app.inspectorOpen
          ? 'Hide'
          : 'Show'} the inspector ({alt}{cmd}0)"
        aria-label="Inspector"
        aria-pressed={app.inspectorOpen}
        onclick={() => (app.inspectorOpen = !app.inspectorOpen)}
        ><Icon name="inspector" /></button
      >
    {/if}
    {#if !hasMenuBar}
      <button
        class="tb-btn tip-end"
        data-tip="New window ({cmd}{shift}N)"
        aria-label="New window"
        onclick={() => app.newWindow()}><Icon name="window-new" /></button
      >
    {/if}
    <button
      class="tb-btn tip-end"
      data-tip="Open folder…"
      aria-label="Open folder"
      onclick={() => app.pickAndOpen()}><Icon name="folder-open" /></button
    >
    <button
      class="tb-btn tip-end"
      data-tip="Settings"
      aria-label="Settings"
      onclick={() => (app.dialog = 'settings')}><Icon name="settings" /></button
    >
  </span>
</div>
