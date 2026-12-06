<script lang="ts">
  import { fileIconOf } from '$lib/file-icon';
  import Icon from './Icon.svelte';

  // The icon of one file in the file tree, chosen by the name of the file
  // (`fileIconOf` in lib/file-icon.ts). `name` is the name of the file
  // without its folders, and `size` is the width and the height of the icon
  // in pixels.
  //
  // A shape is an icon of Icon.svelte. A mark is drawn here as bold text in
  // the same 16 x 16 box, in the colour of the text around the icon. The
  // text takes the font of the element the icon is in.
  let { name, size = 14 }: { name: string; size?: number } = $props();

  const icon = $derived(fileIconOf(name));

  // The size of the letters of a mark, in units of the box. A mark of one
  // character is drawn larger than a mark of two, and both fill the box.
  const letterSize = (text: string) => (text.length === 1 ? 12.5 : 10.3);
  // Where the foot of the letters is, so that a capital letter is in the
  // middle of the height of the box. A capital letter of the app's font is
  // 0.73 times as tall as the size of the letters.
  const footOf = (letters: number) => 8 + 0.365 * letters;
  // The mark of a C++ file is too wide for the box as text, so it is drawn
  // as a `C` with two small plus signs to its right. The `C` is as large as
  // a letter of a mark of two letters and starts where such a mark starts,
  // so the mark is in line with the icons above and below it. C_SIZE is
  // the size of the `C`, C_MIDDLE is the middle of its width, and
  // PLUS_SIGNS draws the two signs.
  const C_SIZE = 10.3;
  const C_MIDDLE = 5.1;
  const PLUS_SIGNS = 'M8.6 8h3 M10.1 6.5v3 M12.4 8h3 M13.9 6.5v3';
</script>

{#if 'shape' in icon}
  <Icon name={icon.shape} {size} />
{:else}
  <svg
    class="ico"
    width={size}
    height={size}
    viewBox="0 0 16 16"
    aria-hidden="true"
  >
    {#if icon.mark === 'C++'}
      <text
        x={C_MIDDLE}
        y={footOf(C_SIZE)}
        font-size={C_SIZE}
        font-weight="700"
        text-anchor="middle"
        fill="currentColor"
        stroke="none">C</text
      >
      <path
        d={PLUS_SIGNS}
        fill="none"
        stroke="currentColor"
        stroke-width="1.2"
      />
    {:else}
      <text
        x="8"
        y={footOf(letterSize(icon.mark))}
        font-size={letterSize(icon.mark)}
        font-weight="700"
        letter-spacing="-0.3"
        text-anchor="middle"
        fill="currentColor"
        stroke="none">{icon.mark}</text
      >
    {/if}
  </svg>
{/if}
