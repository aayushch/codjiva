<script lang="ts">
  import type { Pin } from '$lib/bookmarks';
  import { splitPath } from '$lib/nav';
  import {
    howTag,
    stopById,
    stopLabel,
    trailRows,
    type TrailStop,
  } from '$lib/trail';
  import { app } from '$lib/state/app.svelte';
  import Icon from './Icon.svelte';

  // The Trail tab of the sidebar. It has two lists, one above the other.
  //
  // The code trail (`app.trail`, see lib/trail.ts) shows how the user went
  // from one place in the code to another.
  //   - A file the user opened is a row at the left edge.
  //   - A place the user came to by following a name is a row under the
  //     row it was followed from, set in by one step. It shows the name,
  //     and the file and the line the name led to.
  // The row of the stop the user is at is drawn as chosen. A click on a row
  // goes to that stop. A row with a line has a pin button, which pins that
  // line, or removes the pin when the line is pinned. The button in the
  // heading empties the trail.
  //
  // The pinned lines (`app.allPins`) are the lines the user pinned in any
  // file of the workspace, in the order of the files. A click on a row goes
  // to the line, and the button at the end of the row removes the pin.
  const rows = $derived(trailRows(app.trail));

  // A row of the trail is set in by this many steps at most, so that a long
  // chain of names still has room for its text in a narrow sidebar.
  const MAX_INDENT = 10;

  const isPinned = (stop: TrailStop) =>
    app.pinsOf(stop.path).some((pin) => pin.line === stop.line);

  // True for the pinned line the source view is at.
  const isShown = (pin: Pin) =>
    app.selected === pin.path &&
    app.tab === 'source' &&
    app.sourceLine === pin.line;

  // The key that pins a line with a double click on its number, as each
  // system writes it.
  const alt = $derived(app.info?.platform === 'macos' ? '⌥' : 'Alt+');
</script>

<div class="trail-panel">
  <div class="trail-head">
    <span>Trail</span>
    <span class="grow"></span>
    {#if rows.length}
      <button
        class="tb-btn tip-end"
        data-tip="Clear the trail"
        aria-label="Clear the trail"
        onclick={() => app.clearTrail()}><Icon name="close" /></button
      >
    {/if}
  </div>
  <div class="trail-list" aria-label="Code trail">
    {#each rows as { stop, depth } (stop.id)}
      {@const label = stopLabel(stop, stopById(app.trail, stop.parent))}
      {@const tag = howTag(stop.how)}
      {@const pinned = isPinned(stop)}
      <div
        class="trail-row"
        class:on={stop.id === app.trail.current}
        style:--depth={Math.min(depth, MAX_INDENT)}
      >
        <button
          class="trail-go"
          title={label.hint}
          aria-current={stop.id === app.trail.current ? 'true' : undefined}
          onclick={() => app.goToStop(stop.id)}
        >
          <span class="name">{label.title}</span>
          <span class="where">{label.where}</span>
          {#if tag}<span class="nav-tag">{tag}</span>{/if}
        </button>
        {#if stop.line != null}
          <button
            class="tb-btn trail-act"
            class:pinned
            title={pinned ? 'Remove the pin from this line' : 'Pin this line'}
            aria-label={pinned
              ? 'Remove the pin from this line'
              : 'Pin this line'}
            aria-pressed={pinned}
            onclick={() =>
              pinned ? app.removePin(stop.path, stop.line!) : app.pinStop(stop)}
            ><Icon name="pin" size={13} /></button
          >
        {/if}
      </div>
    {:else}
      <p class="trail-note">
        Open a file and go to a definition. The way you take through the code is
        listed here.
      </p>
    {/each}
  </div>
  <div class="trail-head">
    <span
      >Pinned lines{app.allPins.length ? ` · ${app.allPins.length}` : ''}</span
    >
  </div>
  <div class="trail-list pins" aria-label="Pinned lines">
    {#each app.allPins as pin (`${pin.path}:${pin.line}`)}
      <div class="trail-row" class:on={isShown(pin)}>
        <button
          class="trail-go"
          title="{pin.path}:{pin.line}"
          onclick={() => app.selectFile(pin.path, pin.line)}
        >
          <span class="bookmark-mark pin"></span>
          <span class="where">{splitPath(pin.path).name}:{pin.line}</span>
          <span class="nav-code">{pin.text.trim()}</span>
        </button>
        <button
          class="tb-btn trail-act"
          title="Remove the pin"
          aria-label="Remove the pin from {pin.path}:{pin.line}"
          onclick={() => app.removePin(pin.path, pin.line)}
          ><Icon name="close" size={12} /></button
        >
      </div>
    {:else}
      <p class="trail-note">
        {alt}double-click a line number in the code to pin that line.
      </p>
    {/each}
  </div>
</div>
