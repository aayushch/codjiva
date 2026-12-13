<script lang="ts">
  import type { LspDiagnostic } from '$lib/ipc/types';
  import type { HoverBlock } from '$lib/lsp';

  // The card SourceView.svelte shows when the pointer rests on code that
  // a language server has something to say about. From top to bottom it
  // shows the errors and warnings at that place, and what the server says
  // about the name there, such as its type.
  //
  // What the server says is drawn in three ways (see `HoverBlock` in
  // lib/lsp.ts):
  //   - A block of code is drawn in the colours of the source view once
  //     SourceView.svelte has had it coloured, and as plain text until
  //     then.
  //   - A paragraph of text is drawn as plain text. Words of it that
  //     link to a web address are a button, which calls `onlink` with the
  //     address. The address is the tooltip of the button, so that the
  //     user sees where the link leads before a click.
  //   - A line that the server put between two parts is drawn as a line
  //     across the card.
  //
  // The words come from the files of the workspace, so they are never
  // read as HTML. The only HTML in the card is the coloured lines of a
  // block of code. lib/highlight-core.ts writes those lines, and it
  // escapes the code in them.
  //
  // The props:
  //   - `x` is the left edge of the card, in pixels of the window.
  //   - `above` says where the card is. When it is false, the top edge of
  //     the card is `y` pixels below the top of the window. When it is
  //     true, the bottom edge of the card is `y` pixels above the bottom
  //     of the window, so that a card low in the window stays inside it.
  //   - `marks` are the errors and warnings to list.
  //   - `blocks` are the blocks of code, the paragraphs and the lines
  //     between them of the server (see `hoverBlocks` in lib/lsp.ts).
  //   - `onlink` is called with a web address when the user clicks the
  //     words that link to it. SourceView.svelte opens the address in the
  //     user's browser.
  //   - `onenter` and `onleave` are called when the pointer enters and
  //     leaves the card. SourceView.svelte keeps the card open while the
  //     pointer is on it, so that its text can be selected and copied.
  let {
    x,
    y,
    above,
    marks,
    blocks,
    onlink,
    onenter,
    onleave,
  }: {
    x: number;
    y: number;
    above: boolean;
    marks: LspDiagnostic[];
    blocks: HoverBlock[];
    onlink: (address: string) => void;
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
    {#if block.kind === 'rule'}
      <div class="lsp-card-rule"></div>
    {:else if block.kind === 'text'}
      <!-- The paragraph keeps the line breaks of its text, so the pieces
           follow each other here without a line break between them. -->
      <p class="lsp-card-text">
        {#each block.pieces as piece, at (at)}{#if piece.address}<button
              class="lsp-card-link"
              title={piece.address}
              onclick={() => onlink(piece.address)}>{piece.text}</button
            >{:else}{piece.text}{/if}{/each}
      </p>
    {:else if block.html}
      <pre class="lsp-card-code">{@html block.html.join('\n')}</pre>
    {:else}
      <pre class="lsp-card-code">{block.text}</pre>
    {/if}
  {/each}
</div>
