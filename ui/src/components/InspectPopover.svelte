<script lang="ts">
  import { inspect } from '$lib/inspect';
  import { app } from '$lib/state/app.svelte';

  // A box that shows what a piece of selected text stands for: a Unix time
  // as a date, a date as a Unix time, JSON over several lines, and the
  // other readings of `inspect` in lib/inspect.ts. The source views open it
  // with the command "Inspect" of their context menu, which calls
  // `app.openInspect` with the text and the point of the click.
  //
  // `app.inspecting` holds that text and that point. This component draws
  // the box while `app.inspecting` is set.
  //
  // Placing. The top-left corner of the box is at the point of the click.
  // If the box would reach past the right or the bottom edge of the window
  // there, it is moved left or up until it fits, with 8 px to spare.
  //
  // Copying. Every value has a button that puts the value on the
  // clipboard. The button reads "Copied" for a moment afterwards.
  //
  // Closing. The box closes when the user presses Escape, presses the
  // pointer outside it, turns the wheel outside it, resizes the window or
  // switches to another window.
  const MARGIN = 8;
  // How long the button of a value reads "Copied" after it was pressed, in
  // milliseconds.
  const COPIED_FOR = 1200;

  let box: HTMLDivElement | undefined = $state();
  // The place of the box once it has been measured. Both are 0 while the
  // box is closed and until a new box has been measured, and the box is
  // then drawn at the point of the click.
  let left = $state(0);
  let top = $state(0);
  // The value whose button reads "Copied": the position of its reading and
  // of its row, as "2:0". Null when no button does.
  let copied = $state<string | null>(null);
  let copiedTimer: ReturnType<typeof setTimeout> | undefined;

  const readings = $derived(app.inspecting ? inspect(app.inspecting.text) : []);

  $effect(() => {
    const shown = app.inspecting;
    copied = null;
    if (!shown) {
      left = 0;
      top = 0;
      return;
    }
    if (!box) return;
    const size = box.getBoundingClientRect();
    left = Math.max(
      MARGIN,
      Math.min(shown.x, window.innerWidth - size.width - MARGIN),
    );
    top = Math.max(
      MARGIN,
      Math.min(shown.y, window.innerHeight - size.height - MARGIN),
    );
    box.focus();
  });

  function copy(key: string, value: string) {
    navigator.clipboard
      .writeText(value)
      .then(() => {
        copied = key;
        clearTimeout(copiedTimer);
        copiedTimer = setTimeout(() => (copied = null), COPIED_FOR);
      })
      .catch((error) => app.fail(error));
  }

  function onKey(event: KeyboardEvent) {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    app.closeInspect();
  }

  // True when `event` happened outside the open box.
  const outside = (event: Event) =>
    !!app.inspecting && !!box && !box.contains(event.target as Node);

  // The listeners are on the window in the capture phase, so they also see
  // a press or a turn of the wheel that the element under the pointer
  // handles itself.
  function onPress(event: PointerEvent) {
    if (outside(event)) app.closeInspect();
  }
  function onWheel(event: WheelEvent) {
    if (outside(event)) app.closeInspect();
  }
</script>

<svelte:window
  onpointerdowncapture={onPress}
  onwheelcapture={onWheel}
  onresize={() => app.closeInspect()}
  onblur={() => app.closeInspect()}
/>

{#if app.inspecting && readings.length}
  <div
    class="inspect"
    role="dialog"
    aria-label="What the selected text stands for"
    tabindex="-1"
    bind:this={box}
    style:left="{left || app.inspecting.x}px"
    style:top="{top || app.inspecting.y}px"
    onkeydown={onKey}
  >
    {#each readings as reading, at}
      <section class="inspect-reading">
        <h3 class="inspect-title">{reading.title}</h3>
        {#each reading.rows as row, within}
          {@const key = `${at}:${within}`}
          <div class="inspect-row">
            <span class="inspect-label">{row.label}</span>
            <span class="inspect-value" class:several={row.value.includes('\n')}
              >{row.value}</span
            >
            <button
              class="inspect-copy"
              aria-label="Copy {row.label}"
              onclick={() => copy(key, row.value)}
              >{copied === key ? 'Copied' : 'Copy'}</button
            >
          </div>
        {/each}
      </section>
    {/each}
  </div>
{/if}
