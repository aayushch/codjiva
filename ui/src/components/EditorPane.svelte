<script lang="ts">
  import { isStepped, PIPELINE_PREFIX, showsFilm } from '$lib/artifacts';
  import { isChangeTab } from '$lib/changes';
  import { api } from '$lib/ipc';
  import { fileKey, largeFiles } from '$lib/large-files.svelte';
  import { app } from '$lib/state/app.svelte';
  import type { Pane } from '$lib/state/pane.svelte';
  import type { Side } from '$lib/tabs';
  import DiffView from './DiffView.svelte';
  import EditorEmpty from './EditorEmpty.svelte';
  import FilmPlayer from './FilmPlayer.svelte';
  import LargeSourceView from './LargeSourceView.svelte';
  import PreviewView from './PreviewView.svelte';
  import SourceView from './SourceView.svelte';
  import VisualFrame from './VisualFrame.svelte';

  // One side of the editor area. App.svelte renders one, or two while the
  // user has split the editor area (see `split` in lib/state/app.svelte.ts).
  // `pane` holds what the side shows, and `side` says which side it is.
  //
  // Both sides can show the text of a file or its preview. Anything else,
  // such as a blueprint, a film or the changes of a file, is shown only by
  // the side that has the focus, which then fills the editor area. A side
  // without the focus whose tab is a folder, a pipeline or a change shows a
  // note in its place, and a click on the note shows that tab.
  //
  // A press of the pointer anywhere in a side gives it the focus, and so
  // does the keyboard focus moving into it. The press then does what it
  // always does, so a click in the code of the other side puts the caret
  // there at once.
  let { pane, side }: { pane: Pane; side: Side } = $props();

  const focused = $derived(app.pane === pane);
  const showsText = $derived(app.showsText(pane));
  const preview = $derived(pane.selected ? app.previewOf(pane.selected) : null);
  // A log, and a file too large to be read as one text, are shown by
  // LargeSourceView.svelte on either side.
  const isLarge = $derived(
    !!pane.selected &&
      (app.isLog(pane.selected) ||
        largeFiles.has(fileKey(app.workspace?.root ?? '', pane.selected))),
  );

  // What the note of a side without the focus says about its tab.
  const note = $derived.by(() => {
    const path = pane.selected ?? '';
    if (isChangeTab(path)) return 'The changes of a file';
    if (path.startsWith(PIPELINE_PREFIX)) return 'A pipeline';
    return path;
  });

  // The page of a preview is a frame, which keeps a press of the pointer to
  // itself. While the side does not have the focus, an element over the
  // frame receives the press.
  const coversPreview = $derived(!focused && showsText && !!preview);

  function takeFocus() {
    if (!focused) void app.focusSide(side);
  }
</script>

<!-- The handlers only give the side the focus. The views inside the side have
     their own controls and keys. -->
<div
  class="editor-pane"
  class:beside={!focused}
  onpointerdowncapture={takeFocus}
  onfocusincapture={takeFocus}
>
  {#if showsText && pane.selected}
    {#if preview}
      <PreviewView
        relPath={pane.selected}
        kind={preview}
        refresh={pane.sourceRefresh}
      />
      {#if coversPreview}<div class="pane-cover"></div>{/if}
    {:else if isLarge}
      <LargeSourceView
        relPath={pane.selected}
        line={pane.sourceLine}
        span={pane.sourceSpan}
        top={pane.resumeSourceAt}
        reveal={pane.sourceReveal}
        refresh={pane.sourceRefresh}
        log={app.isLog(pane.selected)}
        {pane}
        {focused}
      />
    {:else}
      <SourceView
        relPath={pane.selected}
        line={pane.sourceLine}
        span={pane.sourceSpan}
        top={pane.resumeSourceAt}
        reveal={pane.sourceReveal}
        refresh={pane.sourceRefresh}
        {pane}
        {focused}
      />
    {/if}
  {:else if !focused}
    <div class="canvas">
      <div class="empty">
        <div class="card">
          <div class="path">{note}</div>
          <p>This is not shown beside another file. Click to show it.</p>
        </div>
      </div>
    </div>
  {:else if !app.selected}
    <div class="canvas">
      <div class="empty">
        <div class="card">
          <div class="path">
            Select a file in the explorer to see what Codjiva can draw from it.
          </div>
        </div>
      </div>
    </div>
  {:else if app.selectedChange}
    {#key app.selectedChange.key}
      <DiffView
        relPath={app.selectedChange.file.path}
        refresh={app.sourceRefresh}
        entry={app.selectedChange}
      />
    {/key}
  {:else if app.diffing}
    <DiffView relPath={app.selected} refresh={app.sourceRefresh} />
  {:else if app.artifactShown && app.currentArtifact}
    {#key `${app.currentArtifact.id}/${app.shownVersion}`}
      {#if showsFilm(app.currentArtifact)}
        <FilmPlayer
          src={api.artifactUrl(
            `artifact/${app.currentArtifact.id}/${app.shownVersion}`,
          ) + '?embed=1'}
          title={app.currentArtifact.title}
          artifactId={app.currentArtifact.id}
          feedback
        />
      {:else}
        <VisualFrame
          src={api.artifactUrl(
            `artifact/${app.currentArtifact.id}/${app.shownVersion}`,
          ) + '?embed=1'}
          title={app.currentArtifact.title}
          steps={isStepped(app.currentArtifact.kind)}
          fullScreen
          artifactId={app.currentArtifact.id}
          onselect={(nodeId) => (app.selectedNode = nodeId)}
          onnote={(_id, open) => {
            if (open) app.inspectorTab = 'ask';
          }}
        />
      {/if}
    {/key}
  {:else}
    <div class="canvas"><EditorEmpty /></div>
  {/if}
</div>
