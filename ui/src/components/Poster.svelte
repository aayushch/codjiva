<script lang="ts">
  import { api } from '$lib/ipc';
  import { app } from '$lib/state/app.svelte';

  // A small picture of an artifact: its own page, drawn once in a miniature
  // sandboxed frame. The frame is inert, and clicks go to whatever contains
  // this component.
  //
  // Only in view. A frame holds a whole page, which takes several megabytes
  // of memory, so the frame is in the document only while this component is
  // in the visible part of the window. A list of hundreds of artifacts then
  // takes the memory of the few thumbnails that are in view. The frame is
  // added once the component has been in view for `SETTLE_MS`, so that rows
  // that only pass by while the list is scrolled load nothing. It is removed
  // as soon as the component is out of view.
  //
  // Theme. The page is asked for the app's theme, `app.theme`, in its
  // address, and it is loaded again when the theme changes. The page reports
  // the palette it uses in its `ready` message.
  //   - A page built since the light palette exists reports `light` or
  //     `dark` as asked.
  //   - A page built before that reports no palette and is always dark.
  // While the page is dark, this component has the class `dark-page`.
  // styles/theme.css uses that class to keep the area behind the frame dark
  // when the rest of the window is light.
  let { artifactId, version }: { artifactId: string; version: number } =
    $props();

  // How long the component has to be in view before its frame is added, in
  // milliseconds.
  const SETTLE_MS = 200;

  let box: HTMLSpanElement | undefined = $state();
  let frame: HTMLIFrameElement | undefined = $state();
  let inView = $state(false);
  // The palette the page said it uses. It is null until the page has
  // reported one.
  let pageTheme = $state<'light' | 'dark' | null>(null);

  const src = $derived(
    api.artifactUrl(`artifact/${artifactId}/${version}`) +
      `?embed=1&poster=1&theme=${app.theme}`,
  );

  $effect(() => {
    if (!box) return;
    let waiting: ReturnType<typeof setTimeout> | undefined;
    const observer = new IntersectionObserver((entries) => {
      const visible = entries[entries.length - 1].isIntersecting;
      clearTimeout(waiting);
      if (visible) waiting = setTimeout(() => (inView = true), SETTLE_MS);
      else inView = false;
    });
    observer.observe(box);
    return () => {
      clearTimeout(waiting);
      observer.disconnect();
    };
  });

  // A page that is loaded again has not reported its palette yet.
  $effect(() => {
    void [src, inView];
    pageTheme = null;
  });

  // Listens for the page's report only while the frame is in the document,
  // so that the thumbnails out of view handle no messages.
  $effect(() => {
    const page = frame?.contentWindow;
    if (!page) return;
    const report = (event: MessageEvent) => {
      if (event.source !== page || event.data?.cj !== 'ready') return;
      pageTheme = event.data.theme === 'light' ? 'light' : 'dark';
    };
    window.addEventListener('message', report);
    return () => window.removeEventListener('message', report);
  });
</script>

<span
  class="thumb poster"
  class:dark-page={pageTheme === 'dark'}
  bind:this={box}
  >{#if inView}<iframe
      bind:this={frame}
      {src}
      title=""
      sandbox="allow-scripts"
      tabindex="-1"
    ></iframe>{/if}</span
>
