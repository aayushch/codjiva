<script lang="ts">
  // The panel at the bottom of the window. It has a row of two tabs,
  // "Jobs" and "Terminal", and under the row what the chosen tab shows:
  // the jobs (JobPanel.svelte) or the terminals (TerminalPanel.svelte).
  // The row of tabs keeps its place while what is under it scrolls.
  //
  // App.svelte renders this component while the panel is open
  // (`app.dockOpen`) and gives it its height. `app.dockTab` says which tab
  // is chosen.
  //
  // The buttons at the right end of the row.
  //   - "New terminal" and "End this terminal" are there while the
  //     Terminal tab is chosen.
  //   - "Hide the panel" is always there and is the last one, so it does
  //     not move when the other two appear.
  import { app } from '$lib/state/app.svelte';
  import { terminals } from '$lib/state/terminals.svelte';
  import Icon from './Icon.svelte';
  import JobPanel from './JobPanel.svelte';
  import TerminalPanel from './TerminalPanel.svelte';

  function showTerminals() {
    app.dockTab = 'terminal';
    terminals.focusAsked++;
  }
</script>

<section class="dock-panel">
  <div class="dock-tabs" role="tablist" aria-label="Bottom panel">
    <button
      class="itab"
      role="tab"
      aria-selected={app.dockTab === 'jobs'}
      class:on={app.dockTab === 'jobs'}
      onclick={() => (app.dockTab = 'jobs')}
      >Jobs{#if app.runningJobs}<span
          class="count"
          aria-label="{app.runningJobs} running">{app.runningJobs}</span
        >{/if}</button
    >
    <button
      class="itab"
      role="tab"
      aria-selected={app.dockTab === 'terminal'}
      class:on={app.dockTab === 'terminal'}
      onclick={showTerminals}>Terminal</button
    >
    <span class="dock-tabs-gap"></span>
    {#if app.dockTab === 'terminal'}
      <button
        class="tb-btn tip-end"
        data-tip="New terminal"
        aria-label="New terminal"
        onclick={() => void terminals.add()}><Icon name="plus" /></button
      >
      <button
        class="tb-btn tip-end"
        data-tip="End this terminal"
        aria-label="End this terminal"
        disabled={!terminals.shown}
        onclick={() => terminals.shown && terminals.close(terminals.shown.key)}
        ><Icon name="trash" /></button
      >
    {/if}
    <button
      class="tb-btn tip-end"
      data-tip="Hide the panel"
      aria-label="Hide the panel"
      onclick={() => (app.dockOpen = false)}><Icon name="close" /></button
    >
  </div>
  {#if app.dockTab === 'jobs'}<JobPanel />{:else}<TerminalPanel />{/if}
</section>
