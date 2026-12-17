<script lang="ts">
  import { tick } from 'svelte';
  import { api, type FileHit, type SymbolHit } from '$lib/ipc';
  import { exCommand } from '$lib/edit-keys';
  import { kindWord, lineAsked, splitPath } from '$lib/nav';
  import { app } from '$lib/state/app.svelte';
  import { edits } from '$lib/state/edits.svelte';
  import Icon from './Icon.svelte';

  // The dialog that goes somewhere by name. What the user types is searched
  // for as they type.
  //   - Plain text finds files whose path contains its letters in order.
  //     Choosing one selects the file.
  //   - Text that starts with "#" finds definitions whose name contains what
  //     follows the "#". Choosing one shows it in the source view.
  //   - Text that starts with ":" goes to a line of the file on screen
  //     (`app.lineFile`). What follows the ":" is the number of the line.
  //     The list then has one row, which names the line, and Enter or a
  //     click on the row shows that line in the source view. A number past
  //     the end of the file goes to the last line.
  //     In place of a number, the text can be a command of the Vim editor
  //     for the file on screen: `w` saves the changes the user made in the
  //     source view, `q` closes the tab of the file, `wq` or `x` saves and
  //     then closes, and `q!` closes and drops the changes that are not
  //     saved. The Vim key `:` of the source view opens the dialog for
  //     this.
  // The dialog starts with the text `app.quickOpenStart`. That is "#" when
  // the dialog was opened to find a definition, and ":" when it was opened
  // to go to a line.
  //
  // The chosen row (`cursor`) has a tinted background, and Enter goes to
  // it. The up and down arrows choose the row above and the row below, and
  // the list is scrolled so that the chosen row is in view. Moving the
  // pointer over a row makes it the chosen row.
  type Hit =
    { kind: 'file'; file: FileHit } | { kind: 'symbol'; symbol: SymbolHit };

  let query = $state(app.quickOpenStart);
  app.quickOpenStart = '';
  let hits = $state<Hit[]>([]);
  let cursor = $state(0);
  // Counts searches so that a slow answer to an old query cannot replace a
  // newer one.
  let latest = 0;

  const forSymbols = $derived(query.startsWith('#'));
  const forLine = $derived(query.startsWith(':'));
  // How many lines the file on screen has, or null when that is not known.
  // A file the user is changing has the lines of the changed text.
  const lineCount = $derived(
    edits.lineCount(app.lineFile) ??
      (app.lineFile && app.fileInfo ? app.fileInfo.lines : null),
  );
  // The command the text asks for, when it is one of `w`, `q`, `wq`, `x`
  // and `q!`, and what the row of the list says about it.
  const command = $derived.by(() => {
    const asked = forLine && app.lineFile ? exCommand(query.slice(1)) : null;
    return asked && asked.kind !== 'line' ? asked : null;
  });
  const commandLabel = $derived(
    !command
      ? ''
      : command.kind === 'write'
        ? 'Save the file'
        : command.kind === 'writeQuit'
          ? 'Save the file and close its tab'
          : command.kind === 'quit' && command.force
            ? 'Close the tab and drop the changes that are not saved'
            : 'Close the tab',
  );
  // The line the text asks for, or null while the text names no line.
  const line = $derived(
    forLine && app.lineFile ? lineAsked(query.slice(1), lineCount) : null,
  );

  $effect(() => {
    const text = query;
    const mine = ++latest;
    // A line number is not searched for. The rows of an earlier search are
    // removed, and its answer is ignored if it arrives later.
    if (text.startsWith(':')) {
      hits = [];
      return;
    }
    const search: Promise<Hit[]> = text.startsWith('#')
      ? api
          .navSymbols(text.slice(1), 40)
          .then((found) =>
            found.map((symbol) => ({ kind: 'symbol', symbol }) as const),
          )
      : api
          .filesSearch(text, 40)
          .then((found) =>
            found.map((file) => ({ kind: 'file', file }) as const),
          );
    search
      .then((found) => {
        if (mine !== latest) return;
        hits = found;
        cursor = 0;
      })
      .catch(() => {});
  });

  function choose(hit: Hit | undefined) {
    if (!hit) return;
    app.dialog = null;
    if (hit.kind === 'file') app.selectFile(hit.file.relPath);
    else app.openSpan(hit.symbol);
  }

  // Shows the line the text asks for, and closes the dialog. Nothing
  // happens while the text names no line.
  function goToLine() {
    const path = app.lineFile;
    if (!path || line == null) return;
    app.dialog = null;
    app.selectFile(path, line);
  }

  // Runs `command` on the file on screen, and closes the dialog. Closing
  // a tab whose file has changes that are not saved asks about them
  // first, unless the command is `q!`.
  async function runCommand() {
    const path = app.lineFile;
    const asked = command;
    if (!path || !asked) return;
    app.dialog = null;
    if (asked.kind === 'write') return void (await app.saveFile(path));
    if (asked.kind === 'writeQuit' && !(await app.saveFile(path))) return;
    await app.closeOpenFile(path, asked.kind === 'quit' && asked.force);
  }

  function onKey(event: KeyboardEvent) {
    if (forLine) {
      if (event.key !== 'Enter') return;
      event.preventDefault();
      if (command) void runCommand();
      else goToLine();
      return;
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      cursor = Math.min(hits.length - 1, cursor + 1);
      void reveal();
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      cursor = Math.max(0, cursor - 1);
      void reveal();
    } else if (event.key === 'Enter') {
      event.preventDefault();
      choose(hits[cursor]);
    }
  }

  // The element that holds the rows.
  let list = $state<HTMLElement>();
  // Scrolls the list so that the chosen row is in view. It waits for the
  // page to be drawn with the chosen row first.
  async function reveal() {
    await tick();
    list?.querySelector('.quick-row.on')?.scrollIntoView({ block: 'nearest' });
  }

  // Where the pointer was at the last `mousemove` event the list got, in
  // pixels from the top left corner of the window's page area, or null
  // before the first one.
  let pointer: { x: number; y: number } | null = null;
  // Makes the row at `index` the chosen row when the user moves the pointer
  // over it. A browser also sends `mousemove` when the list scrolls under a
  // pointer that is still, and when the dialog appears under the pointer.
  // Those events must not move the chosen row away from the row the
  // keyboard chose, so two cases are ignored.
  //   - The event has the same position as the event before it.
  //   - The event is the first one, which has no event before it to
  //     compare with.
  function onMove(event: MouseEvent, index: number) {
    const before = pointer;
    if (before?.x === event.clientX && before.y === event.clientY) return;
    pointer = { x: event.clientX, y: event.clientY };
    if (before) cursor = index;
  }

  // Puts the caret at the end of the text the dialog starts with.
  const focus = (el: HTMLInputElement) => {
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  };
</script>

<div
  class="scrim top"
  role="presentation"
  onclick={(e) => {
    if (e.target === e.currentTarget) app.dialog = null;
  }}
>
  <div
    class="dialog quick"
    role="dialog"
    aria-label="Go to a file, a name or a line"
  >
    <input
      class="input"
      placeholder="Go to file…   Start with # for a definition by name, or : for a line"
      bind:value={query}
      onkeydown={onKey}
      use:focus
      spellcheck="false"
      autocomplete="off"
    />
    <div class="quick-list" role="listbox" bind:this={list}>
      {#if forLine}
        {#if !app.lineFile}
          <div class="quick-none">
            Select a file of text to go to one of its lines.
          </div>
        {:else if command}
          <button
            class="quick-row on"
            role="option"
            aria-selected="true"
            onclick={runCommand}
          >
            <Icon name="target" /><span class="name">{commandLabel}</span><span
              class="where">{app.lineFile}</span
            >
          </button>
        {:else if line == null}
          <div class="quick-none">
            Type a line number of {splitPath(app.lineFile).name}{lineCount
              ? `, from 1 to ${lineCount}`
              : ''}.
          </div>
        {:else}
          <button
            class="quick-row on"
            role="option"
            aria-selected="true"
            onclick={goToLine}
          >
            <Icon name="target" /><span class="name">Go to line {line}</span
            ><span class="where">{app.lineFile}</span>
          </button>
        {/if}
      {:else}
        {#each hits as hit, i (hit.kind === 'file' ? hit.file.relPath : `${hit.symbol.path}:${hit.symbol.line}:${hit.symbol.column}`)}
          <button
            class="quick-row"
            class:on={i === cursor}
            role="option"
            aria-selected={i === cursor}
            onclick={() => choose(hit)}
            onmousemove={(event) => onMove(event, i)}
          >
            {#if hit.kind === 'file'}
              <Icon name="file" /><span class="name">{hit.file.name}</span><span
                class="where">{hit.file.relPath}</span
              >
            {:else}
              <Icon name="target" /><span class="name">{hit.symbol.name}</span
              ><span class="where"
                >{kindWord(hit.symbol.kind)}{hit.symbol.container
                  ? ` of ${hit.symbol.container}`
                  : ''} · {hit.symbol.path}:{hit.symbol.line}</span
              >
            {/if}
          </button>
        {:else}
          <div class="quick-none">
            {#if forSymbols}
              {query.slice(1).trim()
                ? 'No definition has a name like that.'
                : 'Type part of the name of a function, a type or a variable.'}
            {:else}
              {query.trim() ? 'No file matches.' : 'Type part of a file name.'}
            {/if}
          </div>
        {/each}
      {/if}
    </div>
  </div>
</div>
