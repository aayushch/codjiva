<script lang="ts">
  import { app } from '$lib/state/app.svelte';
  import { discuss } from '$lib/state/discuss.svelte';
  import ArtifactFrame from './ArtifactFrame.svelte';
  import Icon from './Icon.svelte';

  // Shows a still visual or a step-through in the sandboxed frame, with zoom
  // controls over its corner. Panning, zooming with the wheel or a pinch,
  // hovering and clicking are handled by the visual itself.
  //
  // `steps` is true for a step-through. A step-through has a strip of panels
  // along the bottom of its frame, so the zoom controls are placed above that
  // strip and not in the corner, where they would cover it.
  //
  // The height of the strip. The page inside the frame draws the strip, and
  // the user sets its height by dragging the strip's top edge there. The page
  // and this component exchange the height in `panel` messages.
  //   - When the page reports `ready` for a step-through, this component
  //     sends it `app.stepPanelHeight`, the height the user chose last, or
  //     null if they never chose one.
  //   - The page reports the height the strip has whenever it changes. That
  //     height is kept in `stripHeight` and places the zoom controls. It can
  //     be less than the height sent, because the page keeps room for the
  //     drawing in a low window.
  //   - When the report says the user dragged the strip (`byUser`), the
  //     height also becomes `app.stepPanelHeight`, which the app saves with
  //     its layout.
  // A step-through built before the strip could be resized ignores the
  // message and reports nothing. Its strip is always STRIP_DEFAULT tall.
  //
  // Full screen. With `fullScreen` set, the zoom controls end with a button
  // that shows the visual alone in a window that fills the screen
  // (`app.setTheater`), as the film player does for a film. The F key does
  // the same as the button, and Escape leaves full screen. If this component
  // is removed while the full screen it started is still on, it leaves full
  // screen, so the window is never left without its panels. `fullScreen` is
  // not set for the visual in the panel beside the source view, because full
  // screen hides that panel.
  //
  // Notes. `artifactId` is the id of the artifact the page shows, or null
  // for a page that is not an artifact of the workspace, which has no notes.
  // The notes that answers of discussions put on that artifact are
  // sent to the page in a `notes` message when the page is ready, and again
  // whenever the notes change or are switched on or off. The page draws a
  // mark for each. When the user clicks a mark, the page reports it in a
  // `note` message, and `onnote` is called with the note's id and whether
  // its text is now showing. A page built before notes existed ignores the
  // message.
  let {
    src,
    title,
    steps = false,
    fullScreen = false,
    artifactId = null,
    onselect = () => {},
    onnote = () => {},
  }: {
    src: string;
    title: string;
    steps?: boolean;
    fullScreen?: boolean;
    artifactId?: string | null;
    onselect?: (nodeId: string | null) => void;
    onnote?: (id: string, open: boolean) => void;
  } = $props();

  let frame: ReturnType<typeof ArtifactFrame> | undefined = $state();
  let canvas: HTMLDivElement | undefined = $state();
  let problem = $state<string | null>(null);
  // The height of the strip, in pixels, until the page reports another.
  const STRIP_DEFAULT = 190;
  let stripHeight = $state(STRIP_DEFAULT);
  // True once the page has reported that it is ready for messages.
  let ready = $state(false);
  const notes = $derived(artifactId ? discuss.notesFor(artifactId) : []);
  $effect(() => {
    const list = notes.map((note) => ({
      id: note.id,
      n: note.n,
      part: note.part,
      kind: note.kind,
      text: note.text,
    }));
    if (ready) send({ cj: 'notes', notes: list, on: discuss.notesOn });
  });

  export function send(message: Record<string, unknown>) {
    frame?.send(message);
  }

  function onmessage(message: any) {
    if (message.cj === 'selected') onselect(message.nodeId);
    // A step-through reports the state that the step on screen is in.
    else if (message.cj === 'step') app.stepNode = message.nodeId ?? null;
    else if (message.cj === 'ready') {
      ready = true;
      if (message.stepper) send({ cj: 'panel', height: app.stepPanelHeight });
    } else if (message.cj === 'note') {
      discuss.focusNote = message.open ? message.id : null;
      onnote(message.id, !!message.open);
    } else if (message.cj === 'panel') {
      if (typeof message.height !== 'number') return;
      stripHeight = message.height;
      if (message.byUser) app.stepPanelHeight = message.height;
    } else if (message.cj === 'picked') {
      // The user pointed at an element for their feedback.
      app.picked =
        message.selector || message.part ? { ...message, cj: undefined } : null;
      app.picking = false;
      if (!app.picked)
        app.notify(
          'Nothing with a name is drawn there. Click a part, a label or a marker.',
        );
    } else if (message.cj === 'error') problem = message.message;
  }

  // True while the window is in the full screen that this component
  // started.
  let startedFullScreen = false;
  function setFullScreen(on: boolean) {
    startedFullScreen = on;
    void app.setTheater(on);
  }
  $effect(() => () => {
    if (startedFullScreen && app.theater) void app.setTheater(false);
  });

  // The keys of full screen. A key typed into a field, pressed in the file
  // tree or pressed while a dialog is open is not for the visual. A key
  // pressed with Alt, Control or Command belongs to the app.
  function onKey(event: KeyboardEvent) {
    if (!fullScreen || app.dialog) return;
    const target = event.target as HTMLElement;
    if (target.closest('input, textarea, select, [role="tree"]')) return;
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === 'f' || event.key === 'F') setFullScreen(!app.theater);
    else if (event.key === 'Escape' && app.theater) setFullScreen(false);
  }

  // While this visual is on screen, the rest of the app reaches it through
  // `app.frameSend`, for example to switch a layer from the inspector, and asks
  // `app.frameRect` where it is.
  $effect(() => {
    const rect = () => canvas?.getBoundingClientRect() ?? null;
    app.frameSend = send;
    app.frameRect = rect;
    return () => {
      if (app.frameSend === send) app.frameSend = null;
      if (app.frameRect === rect) app.frameRect = null;
    };
  });
</script>

<svelte:window onkeydown={onKey} />

<div class="canvas" bind:this={canvas}>
  <ArtifactFrame bind:this={frame} {src} {title} {onmessage} />
  {#if problem}<div class="frame-problem">{problem}</div>{/if}
  <div
    class="zoomctl"
    class:above-strip={steps}
    style:--strip-h="{stripHeight}px"
  >
    <button
      class="btn tip-up tip-end"
      aria-label="Zoom out"
      data-tip="Zoom out"
      onclick={() => send({ cj: 'zoom', factor: 0.8 })}>−</button
    >
    <button
      class="btn tip-up tip-end"
      aria-label="Fit"
      data-tip="Fit the whole visual"
      onclick={() => send({ cj: 'fit' })}>⤢</button
    >
    <button
      class="btn tip-up tip-end"
      aria-label="Zoom in"
      data-tip="Zoom in"
      onclick={() => send({ cj: 'zoom', factor: 1.25 })}>+</button
    >
    {#if fullScreen}
      <button
        class="btn tip-up tip-end"
        aria-label="Full screen"
        data-tip="{app.theater ? 'Leave full screen' : 'Full screen'} (F)"
        onclick={() => setFullScreen(!app.theater)}
        ><Icon name="full" size={14} /></button
      >
    {/if}
  </div>
</div>
