<script lang="ts">
  import { app, type MenuItem, type MenuSwatch } from '$lib/state/app.svelte';
  import { textMenuAt } from '$lib/text-menu';
  import Icon from './Icon.svelte';

  // The app's menu: a short list of commands. It is used as the context menu,
  // at the point where the user right-clicked, and as the menu of a button,
  // under that button. `app.menu` holds the commands and the point. This
  // component draws the menu while `app.menu` is set.
  //
  // The webview's own context menu never opens in this window. This
  // component cancels every `contextmenu` event of the window
  // (`onContextMenu`), so a right-click shows a menu of the app or no menu.
  //   - A component that has a menu for the place opens it with
  //     `app.openMenu`.
  //   - Where no component opened a menu, a text field gets a menu with
  //     Cut, Copy, Paste and Select all, and a right-click on selected text
  //     gets a menu with Copy (see lib/text-menu.ts).
  //   - Anywhere else no menu opens.
  // A page inside a frame is a document of its own, and its right-clicks
  // do not reach this window. The page of an artifact cancels them itself
  // (see `protocol.rs` in src-tauri).
  //
  // Placing. The menu's top-left corner is at the point in `app.menu`. If the
  // menu would reach past the right or the bottom edge of the window there,
  // it is moved left or up until it fits, with 8 px to spare.
  //
  // Closing. The menu closes when the user chooses a command, presses Escape,
  // presses the pointer anywhere outside it, scrolls, resizes the window or
  // switches to another window.
  //
  // The selected text. The first command takes the keyboard focus when the
  // menu opens, and WebKit then removes the selection of the page. So the
  // range that was selected is kept, and drawn in the colour of a selection
  // as the highlight `menu-selection` while the menu is open. When the menu
  // closes without a command, the element that had the focus gets it back
  // and the range is selected again, so the user can go on from there. After
  // a command it is not selected again, because the command can have changed
  // the text, as Cut and Paste do.
  //
  // Keys. The up and down arrow keys move through the commands that are not
  // disabled, and Enter or Space runs the one that has focus. The first such
  // command has focus when the menu opens.
  //
  // A menu can have a row of colours under its commands (`app.menu.swatches`).
  // Each colour is a round button, and a click on one closes the menu and
  // runs the action of that colour. The up and down arrow keys reach the
  // buttons after the last command. While a button of the row has focus, the
  // left and right arrow keys move along the row as well.
  //
  // A command can have a short word, `mark`, which is drawn at the right end
  // of its label.
  //
  // A command that turns a setting on and off has `checked`. While the
  // setting is on, a tick is drawn in front of the label. While it is off,
  // the room for the tick stays empty, so the labels stay lined up.
  //
  // A command can also have a sentence of explanation, `detail`. The menu
  // lists labels only, and no sentence is on screen when the menu opens. The
  // sentence of a command is shown in a box beside the menu, level with that
  // command, while the pointer is on the command, and after an arrow key
  // moved the focus to it. The box is on the left of the menu. It is on the
  // right when the menu is too close to the left edge of the window for the
  // box to fit there.
  const MARGIN = 8;
  // The width in pixels that the box of a sentence needs beside the menu: the
  // box itself and the gap between it and the menu. `.menu-detail` in
  // app-extra.css sets both.
  const DETAIL_ROOM = 280;

  let box: HTMLDivElement | undefined = $state();
  // The menu's place once it has been measured. Both are 0 while no menu is
  // open and until a new menu has been measured, and the menu is then drawn
  // at the point of the click.
  let left = $state(0);
  let top = $state(0);
  // The position in `app.menu.items` of the command whose sentence is on
  // screen, or null when no sentence is on screen.
  let explained = $state<number | null>(null);

  // What was selected and had the focus when the menu opened, or null while
  // no menu is open. `chosen` is true once a command was chosen.
  let kept: { range: Range | null; focused: Element | null } | null = null;
  let chosen = false;
  const canMark =
    typeof CSS !== 'undefined' &&
    'highlights' in CSS &&
    typeof Highlight !== 'undefined';

  // Keeps the selection before the menu takes the focus. A selection inside a
  // text field is kept by the field itself.
  function keepSelection() {
    const selection = window.getSelection();
    const focused = document.activeElement;
    const inField = !!focused?.closest('input, textarea');
    let range: Range | null = null;
    const hasRange = !!selection?.rangeCount && !selection.isCollapsed;
    if (hasRange && !inField) range = selection.getRangeAt(0).cloneRange();
    kept = { range, focused };
    chosen = false;
    if (range && canMark)
      CSS.highlights.set('menu-selection', new Highlight(range));
  }

  // Gives the focus and the selection back after the menu closed.
  function giveSelectionBack() {
    const was = kept;
    kept = null;
    if (canMark) CSS.highlights.delete('menu-selection');
    if (!was || chosen) return;
    const focused = was.focused as HTMLElement | null;
    const canFocus = !!focused?.isConnected && focused !== document.body;
    if (canFocus) focused.focus({ preventScroll: true });
    const range = was.range;
    if (!range || !range.startContainer.isConnected) return;
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
  }

  $effect(() => {
    const menu = app.menu;
    explained = null;
    if (!menu) {
      left = 0;
      top = 0;
      giveSelectionBack();
      return;
    }
    if (!box) return;
    if (!kept) keepSelection();
    const size = box.getBoundingClientRect();
    left = Math.max(
      MARGIN,
      Math.min(menu.x, window.innerWidth - size.width - MARGIN),
    );
    top = Math.max(
      MARGIN,
      Math.min(menu.y, window.innerHeight - size.height - MARGIN),
    );
    commands()[0]?.focus();
  });

  // The buttons of the commands that can be chosen, top to bottom.
  const commands = () =>
    Array.from(
      box?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? [],
    );

  function choose(item: Exclude<MenuItem, 'separator'> | MenuSwatch) {
    chosen = true;
    app.closeMenu();
    item.action();
  }

  function onKey(event: KeyboardEvent) {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      app.closeMenu();
      return;
    }
    const focused = document.activeElement;
    const onSwatch = focused?.classList.contains('menu-swatch') ?? false;
    const forward =
      event.key === 'ArrowDown' || (onSwatch && event.key === 'ArrowRight');
    const back =
      event.key === 'ArrowUp' || (onSwatch && event.key === 'ArrowLeft');
    if (!forward && !back) return;
    event.preventDefault();
    const list = commands();
    if (!list.length) return;
    const at = list.indexOf(focused as HTMLButtonElement);
    const step = forward ? 1 : -1;
    const next = list[(at + step + list.length) % list.length];
    next.focus();
    // A button of the row of colours has no `data-at` and no sentence.
    const position = next.dataset.at;
    if (position == null) explained = null;
    else explained = Number(position);
  }

  // Handles every right-click in the window, before the element under the
  // pointer does.
  //
  // The event is cancelled here, so the webview's own menu does not open.
  // The listener is in the capture phase because some elements stop the
  // event from reaching the window, and the event must be cancelled for
  // those as well.
  //
  // The menu for text is opened by a timer, so that it runs after every
  // other listener of the event. By then a component that has a menu for
  // the place has opened it, and `app.menu` is set. The menu for text opens
  // only when `app.menu` is still empty.
  function onContextMenu(event: MouseEvent) {
    event.preventDefault();
    setTimeout(() => {
      if (app.menu) return;
      const items = textMenuAt(event.target, event.clientX, event.clientY);
      if (items) app.openMenu(event, items);
    });
  }

  // A press of the pointer outside the menu closes it. The listener is on the
  // window in the capture phase, so it also sees a press that the element
  // under the pointer handles itself.
  function onPress(event: PointerEvent) {
    if (app.menu && box && !box.contains(event.target as Node)) app.closeMenu();
  }
</script>

<svelte:window
  oncontextmenucapture={onContextMenu}
  onpointerdowncapture={onPress}
  onresize={() => app.closeMenu()}
  onblur={() => app.closeMenu()}
  onwheel={() => app.closeMenu()}
/>

{#if app.menu}
  <div
    class="menu"
    class:detail-after={(left || app.menu.x) < DETAIL_ROOM}
    role="menu"
    tabindex="-1"
    bind:this={box}
    style:left="{left || app.menu.x}px"
    style:top="{top || app.menu.y}px"
    onkeydown={onKey}
    oncontextmenu={(event) => event.preventDefault()}
  >
    {#each app.menu.items as item, at}
      {#if item === 'separator'}
        <div class="menu-line" role="separator"></div>
      {:else}
        <button
          class="menu-item"
          class:checkable={item.checked != null}
          role={item.checked == null ? 'menuitem' : 'menuitemcheckbox'}
          aria-checked={item.checked}
          data-at={at}
          aria-describedby={item.detail ? `menu-detail-${at}` : undefined}
          disabled={item.disabled}
          onclick={() => choose(item)}
          onpointerenter={() => (explained = at)}
          onpointerleave={() => (explained = null)}
          >{#if item.checked}<span class="menu-check"
              ><Icon name="check" size={12} /></span
            >{/if}<span class="menu-label"
            >{item.label}{#if item.mark}<span class="menu-mark"
                >{item.mark}</span
              >{/if}</span
          >{#if item.detail}<span
              class="menu-detail"
              class:shown={explained === at}
              id="menu-detail-{at}">{item.detail}</span
            >{/if}</button
        >
      {/if}
    {/each}
    {#if app.menu.swatches}
      {#if app.menu.items.length}
        <div class="menu-line" role="separator"></div>
      {/if}
      <div
        class="menu-swatches"
        role="group"
        aria-label={app.menu.swatches.label}
      >
        <span class="menu-swatches-label">{app.menu.swatches.label}</span>
        {#each app.menu.swatches.choices as swatch (swatch.label)}
          <button
            class="menu-swatch"
            class:none={swatch.colour == null}
            class:chosen={swatch.chosen}
            role="menuitemradio"
            aria-checked={swatch.chosen}
            aria-label={swatch.label}
            title={swatch.label}
            style:--swatch={swatch.colour}
            onclick={() => choose(swatch)}
          ></button>
        {/each}
      </div>
    {/if}
  </div>
{/if}
