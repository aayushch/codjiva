<script lang="ts">
  import { kindWord, lastMade, newestFirst, portCount } from '$lib/artifacts';
  import { scopeTitle } from '$lib/discuss';
  import { app, LIBRARY_MIN, TREE_MIN } from '$lib/state/app.svelte';
  import { nameOf } from '$lib/tree';
  import Icon from './Icon.svelte';
  import Poster from './Poster.svelte';
  import Splitter from './Splitter.svelte';

  // The list of everything Codjiva has made in this workspace, at the bottom of
  // the sidebar.
  //
  // Order. The artifact that was generated last is listed first. The last
  // line of every item says when that was.
  //
  // Size. The library starts as tall as its list, up to two fifths of the
  // sidebar, and a longer list scrolls under the heading. Dragging the top edge
  // of the library sets its height, which leaves at least TREE_MIN pixels for
  // the file tree. Clicking the heading hides the list, so that only the
  // heading is left, and shows it again.
  let library: HTMLDivElement | undefined = $state();
  let heightAtDragStart = 0;
  function resize(moved: number) {
    const room = (library?.parentElement?.clientHeight ?? 600) - TREE_MIN;
    app.libraryHeight = Math.round(
      Math.min(
        Math.max(LIBRARY_MIN, room),
        Math.max(LIBRARY_MIN, heightAtDragStart - moved),
      ),
    );
  }
  const formatDuration = (seconds: number) =>
    `${Math.floor(seconds / 60)}:${String(Math.round(seconds % 60)).padStart(2, '0')}`;

  const listed = $derived(newestFirst(app.artifacts));

  // Rows in the page. Every row holds a small frame that draws the
  // artifact, and a folder can have thousands of artifacts, so the page
  // does not get a row for each of them at once. It starts with the first
  // LIST_STEP rows of `listed`. When the list is scrolled to within
  // NEAR_END pixels of its end, the next LIST_STEP rows are added.
  const LIST_STEP = 30;
  const NEAR_END = 600;
  let rowsInPage = $state(LIST_STEP);
  const inPage = $derived(listed.slice(0, rowsInPage));
  function addRowsNearEnd(event: Event) {
    const list = event.currentTarget as HTMLElement;
    const left = list.scrollHeight - list.scrollTop - list.clientHeight;
    if (left < NEAR_END && rowsInPage < listed.length) rowsInPage += LIST_STEP;
  }

  // When an artifact was last generated, as the short text of its last line,
  // such as "5 Mar, 16:30". The year is added for a time in another year.
  // Returns an empty string for an artifact without a readable time.
  function whenMade(artifact: (typeof app.artifacts)[number]): string {
    const made = lastMade(artifact);
    if (!made) return '';
    const date = new Date(made);
    return date.toLocaleString(undefined, {
      day: 'numeric',
      month: 'short',
      year:
        date.getFullYear() === new Date().getFullYear() ? undefined : 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  }

  // A second click on the delete button confirms it. This holds the artifact
  // waiting for that.
  let confirming = $state<string | null>(null);

  // Visuals and films can be ticked to compose them into a pipeline. An
  // artifact without ports records no place where it meets other code, so it
  // cannot be joined.
  // A visual of a part of a file is shown beside its code and is not composed.
  const canTick = (artifact: (typeof app.artifacts)[number]) =>
    artifact.kind !== 'pipeline' &&
    artifact.ports.length > 0 &&
    !artifact.scope;

  // For a visual of a part of a file: the file's name and the part, such as
  // "queue.go › Queue.Push" or "queue.go › lines 4–9". The lines are the ones
  // the part is on now.
  function partOf(artifact: (typeof app.artifacts)[number]): string {
    const scope = artifact.scope;
    if (!scope) return '';
    return `${nameOf(scope.path)} › ${scopeTitle(scope, artifact.scopeNow)}`;
  }
</script>

{#if app.artifacts.length}
  <div
    class="library"
    class:sized={app.libraryOpen && app.libraryHeight != null}
    bind:this={library}
    style:height={app.libraryOpen && app.libraryHeight != null
      ? app.libraryHeight + 'px'
      : null}
  >
    {#if app.libraryOpen}<Splitter
        axis="y"
        label="Resize the library"
        onstart={() => (heightAtDragStart = library?.offsetHeight ?? 0)}
        ondrag={resize}
      />{/if}
    <div class="side-head">
      <button
        class="lib-toggle"
        aria-expanded={app.libraryOpen}
        onclick={() => (app.libraryOpen = !app.libraryOpen)}
      >
        <span class="chev">{app.libraryOpen ? '▾' : '▸'}</span>Codjiva library<span
          class="count">{app.artifacts.length}</span
        ></button
      >
      <span class="grow"></span>
      {#if app.libraryOpen && app.composeSelection.length}
        <button
          class="btn small lib-compose"
          disabled={app.composeSelection.length < 2}
          title={app.composeSelection.length < 2
            ? 'Tick at least two artifacts to join them'
            : 'Join the ticked artifacts into one pipeline'}
          onclick={() => app.askCompose(app.composeSelection)}
          >Compose {app.composeSelection.length}…</button
        >
      {/if}
    </div>
    {#if app.libraryOpen}
      <div class="lib-list" onscroll={addRowsNearEnd}>
        {#each inPage as artifact (artifact.id)}
          {@const made = whenMade(artifact)}
          <div
            class="lib-item"
            class:on={artifact.scope
              ? app.spotlight === artifact.id ||
                (app.sourceShown && app.scopeArtifactId === artifact.id)
              : app.currentArtifact?.id === artifact.id}
            role="button"
            tabindex="0"
            title={artifact.subject.join(', ')}
            onclick={() => app.openArtifact(artifact)}
            onkeydown={(e) => {
              if (e.key === 'Enter') app.openArtifact(artifact);
            }}
          >
            <Poster
              artifactId={artifact.id}
              version={artifact.currentVersion}
            />
            <div class="lib-text">
              <div class="t">{artifact.title}</div>
              {#if artifact.scope}
                <div class="m lib-part">{partOf(artifact)}</div>
              {/if}
              <div class="m">
                {kindWord(artifact)}{artifact.durationSec
                  ? ' · ' + formatDuration(artifact.durationSec)
                  : ''} · v{artifact.currentVersion}{#if artifact.stale}{' · '}<span
                    class="stale">stale</span
                  >{/if}
              </div>
              {#if artifact.kind === 'pipeline'}
                <div class="m">{artifact.parts?.length ?? 0} parts</div>
              {:else if portCount(artifact)}
                <div
                  class="m ports"
                  title={artifact.ports
                    .map((p) => `${p.dir}: ${p.symbol}`)
                    .join('\n')}
                >
                  ports · {portCount(artifact)}
                </div>
              {/if}
              {#if made}
                <time
                  class="m lib-when"
                  datetime={new Date(lastMade(artifact)).toISOString()}
                  title="Generated {new Date(
                    lastMade(artifact),
                  ).toLocaleString()}">{made}</time
                >
              {/if}
            </div>
            {#if canTick(artifact)}
              <input
                type="checkbox"
                class="lib-tick"
                class:shown={app.composeSelection.length > 0}
                aria-label="Use {artifact.title} in a pipeline"
                title="Tick to join this with others in a pipeline"
                checked={app.composeSelection.includes(artifact.id)}
                onclick={(e) => e.stopPropagation()}
                onchange={() => app.toggleCompose(artifact.id)}
              />
            {/if}
            <button
              class="tb-btn lib-del"
              class:armed={confirming === artifact.id}
              title={confirming === artifact.id
                ? 'Click again to delete it and all its versions'
                : 'Delete'}
              aria-label="Delete"
              onclick={(e) => {
                e.stopPropagation();
                if (confirming === artifact.id) {
                  confirming = null;
                  app.deleteArtifact(artifact.id);
                } else confirming = artifact.id;
              }}
              onblur={() => (confirming = null)}
              ><Icon name="close" size={12} /></button
            >
          </div>
        {/each}
      </div>
    {/if}
  </div>
{/if}
