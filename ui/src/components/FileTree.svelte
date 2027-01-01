<script lang="ts">
  import { VIEWS } from '$lib/artifacts';
  import { targetOfArtifact } from '$lib/jobs';
  import type { ArtifactKind } from '$lib/ipc';
  import { filesWithDiscussions } from '$lib/discussions';
  import { GIT_LETTER, gitTitle, statusOf } from '$lib/gitStatus';
  import { isPicture, previewKindOf } from '$lib/preview';
  import { app, rowHeight, type MenuItem } from '$lib/state/app.svelte';
  import { discuss } from '$lib/state/discuss.svelte';
  import { lsp } from '$lib/state/lsp.svelte';
  import { ancestorsOf, isAt, parentOf, type TreeRow } from '$lib/tree';
  import FileIcon from './FileIcon.svelte';
  import { watches } from '$lib/state/watches.svelte';
  import Icon from './Icon.svelte';

  // Every row is ROW_HEIGHT pixels tall, so the rows in view can be worked out
  // from the scroll position alone. Only those rows, plus OVERSCAN above and
  // below, are in the page. That keeps a folder with tens of thousands of files
  // as fast as a small one. The height grows and shrinks with the text size
  // chosen in Settings (see `rowHeight`), and every row is given it.
  const ROW_HEIGHT = $derived(rowHeight(26, app.settings?.codeFontSize));
  const OVERSCAN = 12;

  let viewport: HTMLDivElement | undefined = $state();
  let scrollTop = $state(0);
  let height = $state(600);
  // The row that arrow keys move from. It follows the selection, and moves with
  // the keys.
  let cursor = $state(0);

  const rows = $derived(app.rows);

  // For each file or folder that is the subject of an artifact: whether any of
  // those artifacts is stale. A folder's subject path ends with a slash, which
  // the tree's own paths do not.
  const badges = $derived.by(() => {
    const found = new Map<string, boolean>();
    for (const artifact of app.artifacts) {
      for (const subject of artifact.subject) {
        const path = subject.replace(/\/$/, '');
        found.set(path, (found.get(path) ?? false) || artifact.stale);
      }
    }
    return found;
  });
  // For each folder, how many files and folders somewhere inside it have a
  // visual or a film. The row of such a folder has a small dot at its right
  // end, so that a closed folder shows that it leads to one. The dot is
  // smaller than the one a file or folder has for its own visual.
  //
  // The background of a row is left for two things only: the selected row
  // and the row under the mouse.
  const holds = $derived.by(() => {
    const counts = new Map<string, number>();
    for (const path of badges.keys()) {
      for (const dir of ancestorsOf(path))
        counts.set(dir, (counts.get(dir) ?? 0) + 1);
    }
    return counts;
  });
  // What git says about the file or folder of a row, or null when git
  // reports no change for it. The name of such a row has the colour of the
  // status. The row of a file also has the letter of the status at its right
  // end. A folder has the colour only, and it has the colour when a changed
  // file is somewhere inside it, so that the way to a changed file can be
  // followed through closed folders.
  const gitOf = (row: TreeRow) =>
    statusOf(app.gitMarks, row.entry.relPath, row.entry.kind === 'dir');
  // For each file that has a discussion about it or about a part of it:
  // how many such discussions it has (see `filesWithDiscussions` in
  // $lib/discussions). The row of such a file has a small speech bubble at
  // its right end, in front of the dot of a visual.
  const talked = $derived(filesWithDiscussions(discuss.threads));
  // For each folder, how many files somewhere inside it have a discussion.
  // The row of such a folder has a smaller and paler speech bubble, so that
  // a closed folder shows that it leads to a discussion.
  const talkedInside = $derived.by(() => {
    const counts = new Map<string, number>();
    for (const path of talked.keys()) {
      for (const dir of ancestorsOf(path))
        counts.set(dir, (counts.get(dir) ?? 0) + 1);
    }
    return counts;
  });
  // What the speech bubble of a row says while the pointer is over it.
  // `own` is the number of discussions the file of the row has, and
  // `under` the number of files inside the folder of the row that have one.
  function talkTitle(own: number, under: number): string {
    if (own === 1) return 'Has a discussion';
    if (own > 1) return `Has ${own} discussions`;
    if (under === 1) return '1 file inside has a discussion';
    return `${under} files inside have a discussion`;
  }

  // The tooltip of a row: its path, then that an ignore file leaves it out
  // when one does, then what git says about it, then whether its language
  // server found errors or warnings, then how many files and folders inside
  // it have a visual or a film. `inside` is that number.
  function titleOf(row: TreeRow, inside: number) {
    const parts = [row.entry.relPath];
    if (row.entry.ignored) parts.push('ignored');
    const git = gitOf(row);
    if (git) parts.push(gitTitle(git, row.entry.kind === 'dir'));

    const problem = lsp.problems.get(row.entry.relPath);
    if (problem === 'error') parts.push('Has errors');
    if (problem === 'warning') parts.push('Has warnings');

    if (inside)
      parts.push(
        `${inside} inside ${inside === 1 ? 'has' : 'have'} a blueprint or a film`,
      );
    return parts.join(' · ');
  }
  // The path of the selected row. A selected folder's path is stored with a
  // trailing slash.
  const selectedPath = $derived(app.selected?.replace(/\/$/, '') ?? null);
  const first = $derived(
    Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN),
  );
  const last = $derived(
    Math.min(
      rows.length,
      Math.ceil((scrollTop + height) / ROW_HEIGHT) + OVERSCAN,
    ),
  );
  const visible = $derived(rows.slice(first, last));

  $effect(() => {
    if (!viewport) return;
    const observer = new ResizeObserver(() => {
      height = viewport!.clientHeight;
    });
    observer.observe(viewport);
    return () => observer.disconnect();
  });

  // The selected path whose row the effect below has scrolled to. It is a
  // plain variable and not `$state`, so that writing it does not run the
  // effect again.
  let revealed: string | null = null;

  // When the selection changes, this effect moves the cursor to the selected
  // row. A selection can be made outside the tree, for example through
  // quick-open or a file tab, and its row may be scrolled out of view at that
  // moment. In that case the tree is scrolled so that the row is in the
  // middle, with its neighbours above and below it. A row that is already in
  // view stays where it is, so that a click on a row never moves the tree.
  //
  // It does this once for each selection. The effect also runs when `rows`
  // changes, because the selected row can be added to `rows` after the
  // selection was made. Once the row of the selected path has been scrolled
  // to, a change of `rows` does nothing here. So the user can scroll away
  // from the selected file and open or close other folders, and the tree
  // stays where they scrolled it.
  $effect(() => {
    if (!viewport || selectedPath === revealed) return;
    if (selectedPath == null) {
      revealed = null;
      return;
    }
    const index = rows.findIndex((r) => r.entry.relPath === selectedPath);
    if (index < 0) return;
    revealed = selectedPath;
    cursor = index;
    if (!inView(index)) centre(index);
  });

  // True when the whole row at `index` is in the visible part of the tree.
  function inView(index: number) {
    if (!viewport) return false;
    const top = index * ROW_HEIGHT;
    return (
      top >= viewport.scrollTop &&
      top + ROW_HEIGHT <= viewport.scrollTop + viewport.clientHeight
    );
  }

  // Scrolls the tree so that the row at `index` is in the middle of the
  // visible part. For a row near the start or the end of the tree, the
  // browser stops at the end of the scroll range, so the row is as close to
  // the middle as the tree allows.
  function centre(index: number) {
    if (!viewport) return;
    viewport.scrollTop =
      index * ROW_HEIGHT - (viewport.clientHeight - ROW_HEIGHT) / 2;
  }

  // Scrolls the tree just far enough that the row at `index` is in view.
  // The arrow keys use this, so that the tree moves one row at a time.
  function reveal(index: number) {
    if (!viewport) return;
    const top = index * ROW_HEIGHT;
    if (top < viewport.scrollTop) viewport.scrollTop = top;
    else if (top + ROW_HEIGHT > viewport.scrollTop + viewport.clientHeight)
      viewport.scrollTop = top + ROW_HEIGHT - viewport.clientHeight;
  }

  function activate(index: number) {
    const row = rows[index];
    if (!row) return;
    cursor = index;
    if (row.entry.kind === 'dir') app.toggleDir(row.entry.relPath);
    else app.selectFile(row.entry.relPath);
  }

  // The commands of the context menu of a row.
  //
  // The first command of a folder, New file, asks for a name and makes an
  // empty file in that folder (`app.askNewFile`).
  //
  // A file has Visualise, Animate and Step through. A folder has Visualise
  // only, because a film and a step-through follow one file. When the file or
  // folder has an artifact of that kind already, the command says "again"
  // and its dialog starts from the instructions of that version.
  //
  // A command that starts a job is disabled while no agent is available, and
  // while a job is already making that visual or that film.
  //
  // Below those are the views that the runtime draws from data: the schema,
  // lanes and structure views for a file, and the map for a folder.
  //
  // Both kinds of row can copy their path: the full path on this computer,
  // or the path inside the workspace.
  //
  // The last command, Delete, moves the file or the folder to the trash of
  // the operating system, after the user confirmed it (`app.trashEntry`).
  function menuFor(row: TreeRow): MenuItem[] {
    const isDir = row.entry.kind === 'dir';
    // A folder is selected by its path with a slash at the end.
    const path = row.entry.relPath + (isDir ? '/' : '');
    const noAgent = app.agentsLoaded && !app.activeAgent;
    const has = (kind: ArtifactKind) =>
      app.artifacts.some(
        (a) => a.kind === kind && a.subject[0] === path && !a.scope,
      );
    const making = (kind: ArtifactKind) =>
      app.isBusy(targetOfArtifact({ kind, subject: [path] }));
    const items: MenuItem[] = [];
    if (isDir)
      items.push(
        { label: 'New file…', action: () => app.askNewFile(path) },
        'separator',
      );
    items.push({
      label: isDir
        ? has('visual')
          ? 'Visualise this folder again…'
          : 'Visualise this folder…'
        : has('visual')
          ? 'Visualise again…'
          : 'Visualise…',
      disabled: noAgent || making('visual'),
      action: () => app.visualise(path),
    });
    if (!isDir)
      items.push(
        {
          label: has('film') ? 'Animate again…' : 'Animate…',
          disabled: noAgent || making('film'),
          action: () => app.animate(path),
        },
        {
          label: has('stepthrough') ? 'Step through again…' : 'Step through…',
          disabled: noAgent || making('stepthrough'),
          action: () => app.stepThrough(path),
        },
      );
    // The views: a map for a folder, and the other three for a file.
    items.push('separator');
    for (const view of VIEWS) {
      if ((view.name === 'map') !== isDir) continue;
      const what =
        view.name === 'map' ? 'Map this folder' : view.label + ' view';
      items.push({
        label: what + (has(view.name) ? ' again…' : '…'),
        disabled: noAgent || making(view.name),
        action: () => app.makeView(path, view.name),
      });
    }
    // A file that can be shown rendered, such as an SVG picture or an HTML
    // page, has a command that opens it that way.
    if (!isDir && previewKindOf(path))
      items.push('separator', {
        label: 'Preview',
        action: () => app.openPreview(path),
      });
    // In a git repository, a file of text can show its changes. A file
    // that git reports as changed opens on what is not committed, and the
    // command says so.
    if (!isDir && app.gitRepo && !isPicture(path))
      items.push('separator', {
        label: gitOf(row) ? 'Show changes' : 'Show history',
        action: () => app.openDiff(path),
      });
    // The log view. A gzip file is unpacked and shown as a log. A file
    // the user treats as a log can be merged with other logs. A command
    // can be run in the folder of a folder row, and the log view shows
    // what it prints.
    const logItems: MenuItem[] = [];
    if (!isDir && path.endsWith('.gz'))
      logItems.push({
        label: 'Open as a log',
        action: () => void app.unpackLog(path),
      });
    if (!isDir && app.isLog(path))
      logItems.push({
        label: 'Merge with other logs by time…',
        action: () => (app.logDialog = { kind: 'merge', path }),
      });
    if (isDir)
      logItems.push({
        label: 'Run a command…',
        action: () => (app.logDialog = { kind: 'command', dir: path }),
      });
    if (logItems.length) items.push('separator', ...logItems);
    items.push(
      'separator',
      { label: 'Copy path', action: () => app.copyPath(path, true) },
      { label: 'Copy relative path', action: () => app.copyPath(path) },
      'separator',
      { label: 'Delete…', action: () => void app.trashEntry(path) },
    );
    return items;
  }

  // Dragging a file or a folder into another folder.
  //
  // A drag starts when the pointer has moved `DRAG_START` pixels from where
  // the main button was pressed on a row. While it goes on, the name of
  // what is dragged follows the pointer, and the folder it would be moved
  // into is highlighted.
  //   - Over the row of a folder, that folder is the target.
  //   - Over the row of a file, the folder that contains the file is the
  //     target.
  //   - Over the empty part of the tree, the workspace folder is the
  //     target, and the whole tree is outlined.
  //   - There is no target outside the tree, over the folder the dragged
  //     row is in already, and over the dragged folder or anything inside
  //     it.
  // Releasing the button over a target asks the user to confirm and then
  // moves the file or folder (`app.moveEntry`). Releasing it anywhere else,
  // or pressing Escape, ends the drag and moves nothing.
  //
  // Scrolling. While the pointer is over the tree and within `SCROLL_EDGE`
  // pixels of its top or bottom edge, the tree scrolls towards that edge,
  // so that a folder that is out of view can be reached. It scrolls faster
  // the closer the pointer is to the edge, up to `SCROLL_SPEED` pixels a
  // second at the edge itself. It stops when the pointer leaves that strip
  // and when the tree has reached its first or last row.
  const DRAG_START = 5;
  // The height of the strip at the top and at the bottom of the tree in
  // which a drag scrolls the tree, in pixels. It is a little more than one
  // row. A tree lower than four of these strips has strips of a quarter of
  // its height.
  const SCROLL_EDGE = 35;
  // The fastest a drag scrolls the tree, in pixels a second. That is about
  // 23 rows a second.
  const SCROLL_SPEED = 600;
  // The row the main button was pressed on, and where. Null while the
  // button is up.
  let pressed: {
    path: string;
    name: string;
    isDir: boolean;
    x: number;
    y: number;
  } | null = null;
  // The drag that is going on, or null. `x` and `y` are where the pointer
  // is. `into` is the path of the target folder, which is empty for the
  // workspace folder, or null while there is no target.
  let drag = $state<{
    path: string;
    name: string;
    isDir: boolean;
    x: number;
    y: number;
    into: string | null;
  } | null>(null);
  // True from the end of a drag until the click that the release of the
  // button causes has been handled, so that this click does not open the
  // row under the pointer.
  let dragJustEnded = false;

  // While a drag goes on, the root element has the class `dragging-handle`.
  // With it no text can be selected, and the frames of blueprints and films
  // ignore the pointer, so this window still hears the pointer while it is
  // over one of them (see app-extra.css).
  const dragging = $derived(drag != null);
  $effect(() => {
    if (!dragging) return;
    document.documentElement.classList.add('dragging-handle');
    return () => document.documentElement.classList.remove('dragging-handle');
  });

  function pressRow(event: PointerEvent, row: TreeRow) {
    if (event.button !== 0) return;
    pressed = {
      path: row.entry.relPath,
      name: row.entry.name,
      isDir: row.entry.kind === 'dir',
      x: event.clientX,
      y: event.clientY,
    };
  }

  // The folder that the dragged row `path` would be moved into at the point
  // (`x`, `y`) of the window, or null when there is no target there.
  function targetAt(path: string, x: number, y: number): string | null {
    const under = document.elementFromPoint(x, y);
    if (!under || !viewport?.contains(under)) return null;
    const row = under.closest<HTMLElement>('.row');
    let folder = '';
    if (row) {
      const rowPath = row.dataset.path ?? '';
      const rowIsDir = row.dataset.kind === 'dir';
      if (rowIsDir) folder = rowPath;
      else folder = parentOf(rowPath);
    }
    const alreadyThere = folder === parentOf(path);
    const insideItself = isAt(folder, path);
    if (alreadyThere || insideItself) return null;
    return folder;
  }

  // How fast the tree scrolls while the pointer of a drag is at the point
  // (`x`, `y`) of the window, in pixels a second. A negative number scrolls
  // towards the first row. It is 0 while the pointer is outside the tree
  // and while it is in neither strip.
  function scrollSpeedAt(x: number, y: number): number {
    if (!viewport) return 0;
    const box = viewport.getBoundingClientRect();
    const outside =
      x < box.left || x > box.right || y < box.top || y > box.bottom;
    if (outside) return 0;
    const edge = Math.min(SCROLL_EDGE, box.height / 4);
    const fromTop = y - box.top;
    const fromBottom = box.bottom - y;
    if (fromTop < edge) return -SCROLL_SPEED * (1 - fromTop / edge);
    if (fromBottom < edge) return SCROLL_SPEED * (1 - fromBottom / edge);
    return 0;
  }

  // The scrolling of a drag runs once for each frame the window draws, and
  // only while there is something to scroll. `scrollFrame` is the request
  // for the next frame, or 0 while it does not run. `scrollAt` is the time
  // of the frame before. `scrollRest` is the part of a pixel that was left
  // over, because the tree scrolls by whole pixels.
  let scrollFrame = 0;
  let scrollAt = 0;
  let scrollRest = 0;

  function scrollWhileDragging(now: number) {
    scrollFrame = 0;
    if (!drag || !viewport) return;
    const speed = scrollSpeedAt(drag.x, drag.y);
    if (speed === 0) return;
    // A frame that comes late, for example after the window was hidden,
    // counts as 50 milliseconds at most, so that the tree does not jump.
    // The time of the first frame can be before `scrollAt`, because the
    // browser takes the time of a frame before it handles the pointer
    // event that started the scrolling. That frame counts as 0
    // milliseconds.
    const elapsed = Math.max(0, Math.min(now - scrollAt, 50));
    scrollAt = now;
    const wanted = scrollRest + (speed * elapsed) / 1000;
    const whole = Math.trunc(wanted);
    scrollRest = wanted - whole;
    const before = viewport.scrollTop;
    viewport.scrollTop = before + whole;
    const atItsEnd = whole !== 0 && viewport.scrollTop === before;
    if (atItsEnd) return;
    // Other rows are under the pointer now, so the target is worked out
    // again.
    drag.into = targetAt(drag.path, drag.x, drag.y);
    scrollFrame = requestAnimationFrame(scrollWhileDragging);
  }

  function endDrag() {
    pressed = null;
    drag = null;
    cancelAnimationFrame(scrollFrame);
    scrollFrame = 0;
  }

  function movePointer(event: PointerEvent) {
    if (!pressed) return;
    if (!drag) {
      const moved = Math.hypot(
        event.clientX - pressed.x,
        event.clientY - pressed.y,
      );
      if (moved < DRAG_START) return;
    }
    drag = {
      path: pressed.path,
      name: pressed.name,
      isDir: pressed.isDir,
      x: event.clientX,
      y: event.clientY,
      into: targetAt(pressed.path, event.clientX, event.clientY),
    };
    const startsScrolling =
      scrollFrame === 0 && scrollSpeedAt(event.clientX, event.clientY) !== 0;
    if (startsScrolling) {
      scrollAt = performance.now();
      scrollRest = 0;
      scrollFrame = requestAnimationFrame(scrollWhileDragging);
    }
  }

  function releasePointer() {
    const ended = drag;
    endDrag();
    if (!ended) return;
    dragJustEnded = true;
    setTimeout(() => (dragJustEnded = false), 0);
    if (ended.into == null) return;
    // A folder is named by its path with a slash at the end.
    let path = ended.path;
    if (ended.isDir) path += '/';
    void app.moveEntry(path, ended.into);
  }

  function cancelDrag(event: KeyboardEvent) {
    if (event.key !== 'Escape' || !drag) return;
    event.preventDefault();
    endDrag();
  }

  function onKey(event: KeyboardEvent) {
    const row = rows[cursor];
    let next = cursor;
    if (event.key === 'ArrowDown') next = Math.min(rows.length - 1, cursor + 1);
    else if (event.key === 'ArrowUp') next = Math.max(0, cursor - 1);
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = rows.length - 1;
    else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      activate(cursor);
      return;
    } else if (event.key === 'ArrowRight' && row?.entry.kind === 'dir') {
      // Right opens a closed folder, and steps into an open one.
      if (!row.expanded) app.toggleDir(row.entry.relPath);
      else next = Math.min(rows.length - 1, cursor + 1);
    } else if (event.key === 'ArrowLeft' && row) {
      // Left closes an open folder. On anything else it moves to the folder
      // that contains it.
      if (row.entry.kind === 'dir' && row.expanded)
        app.toggleDir(row.entry.relPath);
      else
        for (let i = cursor - 1; i >= 0; i--)
          if (rows[i].depth < row.depth) {
            next = i;
            break;
          }
    } else return;
    event.preventDefault();
    cursor = next;
    reveal(next);
  }
</script>

<svelte:window
  onpointermove={movePointer}
  onpointerup={releasePointer}
  onpointercancel={releasePointer}
  onkeydowncapture={cancelDrag}
/>

<div
  class="tree"
  class:drop-root={drag?.into === ''}
  role="tree"
  tabindex="0"
  aria-label="Files"
  bind:this={viewport}
  onscroll={() => (scrollTop = viewport!.scrollTop)}
  onkeydown={onKey}
>
  <div class="tree-sizer" style:height="{rows.length * ROW_HEIGHT}px">
    <div style:transform="translateY({first * ROW_HEIGHT}px)">
      {#each visible as row, i (row.entry.relPath)}
        {@const index = first + i}
        {@const inside = holds.get(row.entry.relPath) ?? 0}
        {@const ownTalks = talked.get(row.entry.relPath) ?? 0}
        {@const talksUnder = talkedInside.get(row.entry.relPath) ?? 0}
        {@const git = gitOf(row)}
        <div
          class="row"
          style:height="{ROW_HEIGHT}px"
          class:selected={row.entry.relPath === selectedPath}
          class:cursor={index === cursor}
          class:ignored={row.entry.ignored}
          class:dragged={drag?.path === row.entry.relPath}
          class:drop={drag?.into === row.entry.relPath}
          style:--depth={row.depth}
          data-git={git}
          data-problem={lsp.problems.get(row.entry.relPath)}
          data-path={row.entry.relPath}
          data-kind={row.entry.kind}
          role="treeitem"
          aria-selected={row.entry.relPath === selectedPath}
          aria-expanded={row.entry.kind === 'dir' ? row.expanded : undefined}
          tabindex="-1"
          title={titleOf(row, inside)}
          onpointerdown={(event) => pressRow(event, row)}
          onclick={() => {
            if (!dragJustEnded) activate(index);
          }}
          onkeydown={() => {}}
          oncontextmenu={(event) => {
            cursor = index;
            app.openMenu(event, menuFor(row));
          }}
        >
          <span class="chev"
            >{row.entry.kind === 'dir' ? (row.expanded ? '▾' : '▸') : ''}</span
          >
          {#if row.entry.kind === 'dir'}
            <Icon name="dir" />
          {:else}
            <FileIcon name={row.entry.name} />
          {/if}
          <span class="name">{row.entry.name}</span>
          {#if row.entry.kind === 'dir'}
            <button
              class="tb-btn folder-viz tip-end"
              title=""
              data-tip="Visualise this folder as a whole"
              aria-label="Visualise the folder {row.entry.name}"
              onclick={(e) => {
                e.stopPropagation();
                cursor = index;
                app.selectFolder(row.entry.relPath);
              }}><Icon name="viz" size={13} /></button
            >
          {/if}
          {#if git && row.entry.kind === 'file'}
            <span class="git-letter">{GIT_LETTER[git]}</span>
          {/if}
          {#if watches.fresh(row.entry.relPath) > 0}
            <span class="watch-dot" title="A watch of this file found new lines"
            ></span>
          {/if}
          {#if ownTalks > 0 || talksUnder > 0}
            <span
              class="talk-mark"
              class:inside={ownTalks === 0}
              title={talkTitle(ownTalks, talksUnder)}
              ><Icon name="chat" size={ownTalks > 0 ? 12 : 10} /></span
            >
          {/if}
          {#if badges.has(row.entry.relPath)}
            <span
              class="badge dot"
              class:hollow={badges.get(row.entry.relPath)}
              title={badges.get(row.entry.relPath)
                ? 'Has a blueprint that is stale'
                : 'Has a blueprint'}
            ></span>
          {:else if inside > 0}
            <span class="dot inside"></span>
          {/if}
        </div>
      {/each}
    </div>
  </div>
</div>
{#if drag}
  <div
    class="tree-drag"
    style:left="{drag.x + 12}px"
    style:top="{drag.y + 8}px"
  >
    {drag.name}
  </div>
{/if}
