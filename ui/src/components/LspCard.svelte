<script lang="ts">
  import type { LspDiagnostic } from '$lib/ipc/types';
  import type { HoverBlock } from '$lib/lsp';

  // The card SourceView.svelte shows when the pointer rests on code that
  // a language server has something to say about. From top to bottom it
  // shows the errors and warnings at that place, and what the server says
  // about the name there, such as its type.
  //
  // Everything is drawn as text, and nothing as HTML, because the words
  // come from the files of the workspace.
  //
  // The props:
  //   - `x` is the left edge of the card, in pixels of the window.
  //   - `above` says where the card is. When it is false, the top edge of
  //     the card is `y` pixels below the top of the window. When it is
  //     true, the bottom edge of the card is `y` pixels above the bottom
  //     of the window, so that a card low in the window stays inside it.
  //   - `marks` are the errors and warnings to list.
  //   - `blocks` are the paragraphs and blocks of code of the server (see
  //     `hoverBlocks` in lib/lsp.ts).
  //   - `onenter` and `onleave` are called when the pointer enters and
  //     leaves the card. SourceView.svelte keeps the card open while the
  //     pointer is on it, so that its text can be selected and copied.
  let {
    x,
    y,
    above,
    marks,
    blocks,
    onenter,
    onleave,
  }: {
    x: number;
    y: number;
    above: boolean;
    marks: LspDiagnostic[];
    blocks: HoverBlock[];
    onenter: () => void;
    onleave: () => void;
  } = $props();

  // Who found a diagnostic and under which code, such as "clangd
  // (unused-variable)". Empty when the server gave neither.
  function origin(mark: LspDiagnostic): string {
    if (mark.source && mark.code) return `${mark.source} (${mark.code})`;
    return mark.source ?? mark.code ?? '';
  }
</script>

<div
  class="lsp-card"
  role="tooltip"
  style:left="{x}px"
  style:top={above ? null : `${y}px`}
  style:bottom={above ? `${y}px` : null}
  onmouseenter={onenter}
  onmouseleave={onleave}
>
  {#each marks as mark, index (index)}
    <div class="lsp-card-mark {mark.severity}">
      <span class="lsp-card-message">{mark.message}</span>
      {#if origin(mark)}
        <span class="lsp-card-origin">{origin(mark)}</span>
      {/if}
    </div>
  {/each}
  {#if marks.length && blocks.length}
    <div class="lsp-card-rule"></div>
  {/if}
  {#each blocks as block, index (index)}
    {#if block.code}
      <pre class="lsp-card-code">{block.text}</pre>
    {:else}
      <p class="lsp-card-text">{block.text}</p>
    {/if}
  {/each}
</div>
