<script lang="ts">
  import { untrack } from 'svelte';
  import { inDesktopApp } from '$lib/ipc';
  import { applyTheme, onSystemThemeChange } from '$lib/theme';
  import { MOST_MARGINS, tabSizeOf } from '$lib/whitespace';
  import { matchingBranches, matchingCommits } from '$lib/changes';
  import { searchSeed } from '$lib/search';
  import { branches } from '$lib/state/branches.svelte';
  import type { FileSearch } from '$lib/state/file-search.svelte';
  import { changes, type SideTab } from '$lib/state/changes.svelte';
  import { remote } from '$lib/state/remote.svelte';
  import { search } from '$lib/state/search.svelte';
  import { discuss } from '$lib/state/discuss.svelte';
  import { lsp } from '$lib/state/lsp.svelte';
  import { updater } from '$lib/state/updater.svelte';
  import type { Pane } from '$lib/state/pane.svelte';
  import { TAB_COLOURS, type Side } from '$lib/tabs';
  import {
    app,
    DOCK_HEIGHT,
    DOCK_HEIGHT_FILM,
    DOCK_MIN,
    EDITOR_MIN,
    INSPECTOR_MAX,
    INSPECTOR_MIN,
    SIDEBAR_MAX,
    SIDEBAR_MIN,
    textScale,
  } from '$lib/state/app.svelte';
  import AnimateDialog from './components/AnimateDialog.svelte';
  import ChangesPanel from './components/ChangesPanel.svelte';
  import BranchChanges from './components/BranchChanges.svelte';
  import BranchList from './components/BranchList.svelte';
  import CommitList from './components/CommitList.svelte';
  import DiscussionsDialog from './components/DiscussionsDialog.svelte';
  import SideSearch from './components/SideSearch.svelte';
  import ComposeDialog from './components/ComposeDialog.svelte';
  import LogCommandDialog from './components/LogCommandDialog.svelte';
  import LogMergeDialog from './components/LogMergeDialog.svelte';
  import ContextMenu from './components/ContextMenu.svelte';
  import InspectPopover from './components/InspectPopover.svelte';
  import EditorPane from './components/EditorPane.svelte';
  import FileTabs from './components/FileTabs.svelte';
  import FileTree from './components/FileTree.svelte';
  import GitignorePrompt from './components/GitignorePrompt.svelte';
  import Icon from './components/Icon.svelte';
  import Inspector from './components/Inspector.svelte';
  import InstructionsDialog from './components/InstructionsDialog.svelte';
  import Dock from './components/Dock.svelte';
  import Library from './components/Library.svelte';
  import OutlineDialog from './components/OutlineDialog.svelte';
  import Validator from './components/Validator.svelte';
  import QuickOpen from './components/QuickOpen.svelte';
  import SearchPanel from './components/SearchPanel.svelte';
  import RemoteBar from './components/RemoteBar.svelte';
  import RemoteDialog from './components/RemoteDialog.svelte';
  import RemoteQuestion from './components/RemoteQuestion.svelte';
  import Settings from './components/Settings.svelte';
  import SourcePanel from './components/SourcePanel.svelte';
  import Splitter from './components/Splitter.svelte';
  import TitleBar from './components/TitleBar.svelte';
  import TrailDialog from './components/TrailDialog.svelte';
  import TrailPanel from './components/TrailPanel.svelte';
  import Toasts from './components/Toasts.svelte';
  import Toolbar from './components/Toolbar.svelte';
  import NewFileDialog from './components/NewFileDialog.svelte';
  import PromptDialog from './components/PromptDialog.svelte';
  import Welcome from './components/Welcome.svelte';

  $effect(() => {
    app.init().then(async () => {
      // The self-check tour only exists in the desktop app, so its code is
      // loaded only there. A tour drives the window by itself, so the app
      // does not look for updates during one.
      const touring =
        inDesktopApp &&
        (await (await import('$lib/selfcheck')).runSelfCheckIfAsked());
      if (!touring) updater.start();
    });
    return () => {
      updater.stop();
      app.dispose();
    };
  });

  // The file tree colours the name of a file with errors or warnings only
  // while the file has a tab.
  $effect(() => {
    const open = new Set(app.openFiles.map((file) => file.path));
    untrack(() => {
      for (const path of [...lsp.problems.keys()])
        if (!open.has(path)) lsp.problems.delete(path);
    });
  });

  // Keeps the window in the theme the settings ask for. With the `system`
  // setting the theme is applied again whenever the operating system switches
  // between light and dark.
  $effect(() => {
    const setting = app.settings?.theme;
    if (!setting) return;
    app.theme = applyTheme(setting);
    if (setting === 'system')
      return onSystemThemeChange(() => {
        app.theme = applyTheme('system');
      });
  });

  // Tells the style sheets which colours the diff view uses for removed and
  // added lines. They read the `diffColours` setting from the
  // `data-diff-colours` attribute of the page's root element.
  $effect(() => {
    const colours = app.settings?.diffColours;
    if (colours) document.documentElement.dataset.diffColours = colours;
  });

  // The heights of the title bar, the row of file tabs and the toolbar, which
  // the grid in app-shell.css also uses.
  const TITLE_HEIGHT = 36;
  const FILE_TABS_HEIGHT = 34;
  // The bar about the connection to a remote machine. It is not shown while
  // the connection is there and nothing about it is worth knowing.
  const REMOTE_BAR_HEIGHT = 28;
  const showRemoteBar = $derived.by(() => {
    const status = remote.status;
    if (!status || status.state === 'connecting') return false;
    if (status.state !== 'connected') return true;
    return !status.survives && !remote.noteClosed;
  });
  const TOOLBAR_HEIGHT = 44;

  // The three panels around the editor area: the sidebar on the left, the
  // inspector on the right and the job panel at the bottom. They share one
  // behaviour.
  //   - Dragging a panel's inner edge changes its size, between a least and a
  //     greatest size.
  //   - Dragging that edge to less than half of the least size closes the
  //     panel.
  //   - A closed panel leaves its handle on the edge of the window. Dragging
  //     the handle into the window, or clicking it, opens the panel again.
  //   - A button in the title bar and a key open and close each panel.
  //
  // `hasSidebar`, `hasInspector` and `hasDock` say whether the panel belongs on
  // the screen at all, and so whether its handle is there. `showSidebar`,
  // `showInspector` and `showDock` say whether the panel is open. Full screen
  // hides all three. The inspector also needs something to describe: an
  // artifact on screen, or the source view of a file. Beside the source view
  // the panel holds `SourcePanel` in place of `Inspector`. Both use
  // `app.inspectorOpen`, so a panel that is closed beside one of them is
  // closed beside the other too.
  //
  // The width of the panel on the right. Beside a visual it is
  // `app.inspectorWidth`, between INSPECTOR_MIN and INSPECTOR_MAX. Beside
  // the source view it is `app.sourcePanelWidth`. That panel can hold a
  // visual, so its only upper limit is `sourcePanelMax`: the window without
  // the sidebar and without EDITOR_MIN pixels that are kept for the code.
  const hasSidebar = $derived(!!app.workspace && !app.theater);
  const showSidebar = $derived(hasSidebar && app.sidebarOpen);
  // The tab of the sidebar that is open. Outside a git repository the
  // sidebar has no Commits tab and no Branches tab, and shows the file tree
  // in their place.
  const sideTab = $derived.by<SideTab>(() => {
    const needsGit = changes.tab === 'commits' || changes.tab === 'branches';
    if (needsGit && !app.gitRepo) return 'files';
    return changes.tab;
  });
  const commitsOpen = $derived(sideTab === 'commits');
  const branchesOpen = $derived(sideTab === 'branches');
  // The modifier keys as each system writes them, for the labels of the
  // tabs.
  const cmd = $derived(app.info?.platform === 'macos' ? '⌘' : 'Ctrl+');
  const shift = $derived(app.info?.platform === 'macos' ? '⇧' : 'Shift+');
  // Whether the file tree also lists what the ignore files such as
  // `.gitignore` leave out. The eye button in the head of the Files tab
  // switches it.
  const showIgnored = $derived(!!app.settings?.showIgnoredFiles);
  // How many rows the words of the search leave in the list of the Commits
  // tab that is on screen, as text for the search box. It is an empty text
  // while the box is empty.
  const searchCount = $derived.by(() => {
    if (changes.listed) {
      return changes.fileSearch.countOf(changes.set?.files ?? []);
    }
    if (!changes.commitQuery.trim()) return '';
    return `${matchingCommits(changes.commits, changes.commitQuery).length}`;
  });
  // What the button that opens the search box above a list of changed files
  // says. The box finds files by their name, or text in the changed lines.
  const FIND_CHANGED = 'Find files or changed text';
  // The name of that box for a screen reader, and the hint in it while it is
  // empty.
  function fileSearchLabel(search: FileSearch): string {
    if (search.mode === 'text') return 'Find text in the changed lines';
    return 'Find files by their name';
  }
  function fileSearchHint(search: FileSearch): string {
    if (search.mode === 'text') return 'Text in changed lines';
    return 'Part of a path';
  }
  // What the button that opens the search box of the Commits tab says.
  const commitSearchLabel = $derived.by(() => {
    if (changes.listed) return FIND_CHANGED;
    return 'Find in the commits';
  });
  // What the button that opens the search box of the Branches tab says. It
  // names the list that is on screen in that tab.
  const branchSearchLabel = $derived.by(() => {
    if (branches.compared) return FIND_CHANGED;
    return 'Find in the branches';
  });
  // The same for the list of the Branches tab that is on screen: the files
  // that differ between two branches, or the branches.
  const branchSearchCount = $derived.by(() => {
    if (branches.compared) {
      return branches.fileSearch.countOf(branches.set?.files ?? []);
    }
    if (!branches.branchQuery.trim()) return '';
    return `${matchingBranches(branches.list, branches.branchQuery).length}`;
  });
  const hasInspector = $derived(
    (app.artifactShown || app.sourceShown) && !app.theater,
  );
  const showInspector = $derived(hasInspector && app.inspectorOpen);
  let windowWidth = $state(window.innerWidth);
  const sourcePanelMax = $derived(
    Math.max(
      INSPECTOR_MIN,
      windowWidth - (showSidebar ? app.sidebarWidth : 0) - EDITOR_MIN,
    ),
  );
  const panelWidth = $derived(
    app.sourceShown
      ? Math.min(app.sourcePanelWidth, sourcePanelMax)
      : app.inspectorWidth,
  );

  // Whether an artifact is stale is worked out when the window shows it.
  // This runs when the set of shown artifacts has changed.
  $effect(() => {
    void app.shownArtifactKey;
    untrack(() => app.artifactsShown());
  });

  // The discussions are read when a folder is opened or closed.
  $effect(() => {
    void app.workspace?.root;
    discuss.reload();
  });
  // `sourceRefresh` of a side changes when its file changed on disk. That
  // file is the selected file of the side, or the file a change tab on screen
  // compares with. `discuss.filesChanged` reads the discussions again if one
  // of them is about a part of such a file.
  $effect(() => {
    void app.panes.map((pane) => pane.sourceRefresh);
    untrack(() =>
      discuss.filesChanged([
        ...app.panes.map((pane) => pane.selected),
        app.selectedChange?.file.new?.path,
      ]),
    );
  });

  // The sidebar's width when a drag of its handle began, or 0 if the sidebar
  // was closed then.
  let sidebarAtDragStart = 0;
  // `moved` is how far right the pointer is from where the drag began.
  function dragSidebar(moved: number) {
    const wanted = sidebarAtDragStart + moved;
    if (wanted < SIDEBAR_MIN / 2) {
      app.sidebarOpen = false;
      return;
    }
    app.sidebarOpen = true;
    app.sidebarWidth = Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, wanted));
  }
  // The inspector's width when a drag of its handle began, or 0 if the
  // inspector was closed.
  let inspectorAtDragStart = 0;
  // `moved` is how far right the pointer is from where the drag began, so a
  // drag to the left makes the inspector wider.
  function dragInspector(moved: number) {
    const wanted = inspectorAtDragStart - moved;
    if (wanted < INSPECTOR_MIN / 2) {
      app.inspectorOpen = false;
      return;
    }
    app.inspectorOpen = true;
    if (app.sourceShown)
      app.sourcePanelWidth = Math.min(
        sourcePanelMax,
        Math.max(INSPECTOR_MIN, wanted),
      );
    else
      app.inspectorWidth = Math.min(
        INSPECTOR_MAX,
        Math.max(INSPECTOR_MIN, wanted),
      );
  }
  // Saves the panels' sizes and open states half a second after the last
  // change, so that a drag writes the settings file once and not on every
  // pixel.
  $effect(() => {
    void [
      app.sidebarOpen,
      app.sidebarWidth,
      app.inspectorOpen,
      app.inspectorWidth,
      app.dockHeight,
      app.libraryOpen,
      app.libraryHeight,
      app.stepPanelHeight,
      app.sourcePanelWidth,
      app.sourceSplit,
      app.sourceSwapped,
      app.sourceTab,
    ];
    const timer = setTimeout(() => app.saveLayout(), 500);
    return () => clearTimeout(timer);
  });

  // The pointer was released within this many pixels of where it went down,
  // which makes the press a click and not a drag.
  const CLICK_SLACK = 3;
  // The CSS variables for the margin lines of the code views, as the text of
  // a `style` attribute. It is empty when no margin has a column. The first
  // line has the variables `--margin-1-column`, `--margin-1-colour`,
  // `--margin-1-dash` and `--margin-1-period`, the second line has the same
  // ones with a 2, and so on. The rule for `.with-margin` in app-extra.css
  // draws the lines from them.
  const marginVariables = $derived.by(() => {
    const margins = app.settings?.margins ?? [];
    const drawn = margins.filter((margin) => margin.column > 0);
    const variables: string[] = [];

    for (const [at, margin] of drawn.slice(0, MOST_MARGINS).entries()) {
      // The name comes from the settings file, so only a name that the
      // style sheet has a colour for is used.
      const known = TAB_COLOURS.find((colour) => colour === margin.colour);
      const colour = known ? `--tab-${known}` : '--shell-border';

      const name = `--margin-${at + 1}`;
      variables.push(
        `${name}-column: ${margin.column}`,
        `${name}-colour: var(${colour})`,
        `${name}-dash: var(--margin-${margin.style}-dash)`,
        `${name}-period: var(--margin-${margin.style}-period)`,
      );
    }

    return variables.join('; ');
  });
  // The toolbar is a row of its own across the editor area and the inspector,
  // so that it keeps its width when the inspector appears or goes away. The
  // welcome screen has none.
  const showToolbar = $derived(!!app.workspace);
  // The sides of the editor area: one, or two while it is split.
  const shownSides = $derived.by(() => {
    const [first, second] = app.panes;
    const one: { pane: Pane; side: Side }[] = [{ pane: first, side: 0 }];
    if (!app.split) return one;
    return [...one, { pane: second, side: 1 as const }];
  });
  // How much of the editor area a side takes, as a share of 100. One side
  // alone takes all of it.
  function growOf(side: Side): number {
    if (!app.splitShown) return 1;
    if (side === 0) return app.splitShare;
    return 100 - app.splitShare;
  }
  let sides: HTMLDivElement | undefined = $state();
  // The share of the first side when a drag of the divider began.
  let shareAtDragStart = 0;
  // `moved` is how far right or down the pointer is from where the drag of
  // the divider began.
  function dragSides(moved: number) {
    if (!sides) return;
    let room = sides.clientWidth;
    if (app.split === 'down') room = sides.clientHeight - FILE_TABS_HEIGHT;
    if (room > 0) app.setSplitShare(shareAtDragStart + (moved / room) * 100);
  }

  // The row of file tabs is above the toolbar while a workspace is open and
  // at least one file, folder or pipeline has a tab. Full screen hides it.
  const showFileTabs = $derived(
    !!app.workspace && !app.theater && app.openFiles.length > 0,
  );

  // The job panel at the bottom of the window belongs to an open workspace.
  const hasDock = $derived(!!app.workspace && !app.theater);
  const showDock = $derived(hasDock && app.dockOpen);
  let windowHeight = $state(window.innerHeight);
  // The tallest the panel can be: the window without the title bar, the row of
  // file tabs, the toolbar and the height that is kept for the editor area.
  const dockMax = $derived(
    Math.max(
      DOCK_MIN,
      windowHeight -
        TITLE_HEIGHT -
        (showRemoteBar ? REMOTE_BAR_HEIGHT : 0) -
        (showFileTabs ? FILE_TABS_HEIGHT : 0) -
        TOOLBAR_HEIGHT -
        EDITOR_MIN,
    ),
  );
  // The panel's height: the one the user dragged it to or, until they drag it,
  // the height that suits the kind of job. A film job and a step-through job
  // list more steps, so their panel is taller.
  const dockHeight = $derived(
    Math.min(
      dockMax,
      app.dockHeight ??
        (app.job?.request.kind === 'animate' ||
        app.job?.request.kind === 'stepthrough' ||
        (app.job?.request.kind === 'compose' && app.job.request.film)
          ? DOCK_HEIGHT_FILM
          : DOCK_HEIGHT),
    ),
  );
  // The panel's height when a drag of its handle began, or 0 if the panel was
  // closed then.
  let dockAtDragStart = 0;
  // Follows a drag of the panel's handle. `moved` is how far down the pointer
  // is from where the drag began. A drag to less than half of the least height
  // closes the panel. Any other drag opens it and sets its height, between the
  // least height and `dockMax`.
  function dragDock(moved: number) {
    const wanted = dockAtDragStart - moved;
    if (wanted < DOCK_MIN / 2) {
      app.dockOpen = false;
      return;
    }
    app.dockOpen = true;
    app.dockHeight = Math.min(dockMax, Math.max(DOCK_MIN, wanted));
  }
  // A click on the handle of the closed panel, without a drag, opens the panel.
  function endDockDrag(moved: number) {
    if (dockAtDragStart === 0 && Math.abs(moved) < CLICK_SLACK)
      app.dockOpen = true;
  }

  // The tab of the sidebar that Command (Control outside macOS) and Shift
  // with each of these keys opens (see `onKey`). The Search tab has the
  // key F, which `onKey` handles by itself because it also starts a search.
  const SIDE_KEYS: Record<string, SideTab> = {
    e: 'files',
    t: 'trail',
    c: 'commits',
    b: 'branches',
  };

  function onKey(event: KeyboardEvent) {
    const mod = event.metaKey || event.ctrlKey;
    const key = event.key.toLowerCase();
    // Control with the key ` shows and hides the terminal, on macOS too.
    if (
      event.ctrlKey &&
      !event.metaKey &&
      !event.altKey &&
      !event.shiftKey &&
      event.code === 'Backquote' &&
      hasDock &&
      !app.dialog
    ) {
      event.preventDefault();
      app.toggleTerminal();
      return;
    }
    if (event.key === 'Escape' && app.dialog && app.dialog !== 'gitignore') {
      app.dialog = null;
      return;
    }
    // Back and Forward. Command with [ and ] on macOS, Alt with the left and
    // right arrows elsewhere. The arrows are left alone in a text field, where
    // Alt with an arrow moves the caret by a word. The text field that the
    // source view lays over the line the user types in (`.source-field`)
    // does not count as one: these keys work in the code as they do when
    // the user is not typing.
    //
    // The same keys with one more key held move in the code trail (see
    // `trailBack` and `trailForward` in lib/state/app.svelte.ts). The extra
    // key is Option on macOS and Shift elsewhere. On macOS the two keys are
    // told by their place on the keyboard (`event.code`), because Option
    // changes the character they type.
    if (app.workspace && !app.dialog) {
      const mac = app.info?.platform === 'macos';
      const inText = !!(event.target as HTMLElement).closest(
        'input, textarea:not(.source-field), select',
      );
      const inTrail = mac ? event.altKey : event.shiftKey;
      const back = mac
        ? event.metaKey &&
          (inTrail ? event.code === 'BracketLeft' : event.key === '[')
        : event.altKey && event.key === 'ArrowLeft' && !inText;
      const forward = mac
        ? event.metaKey &&
          (inTrail ? event.code === 'BracketRight' : event.key === ']')
        : event.altKey && event.key === 'ArrowRight' && !inText;
      if ((back || forward) && inTrail) {
        event.preventDefault();
        if (back) app.trailBack();
        else app.trailForward();
        return;
      }
      if (back || forward) {
        event.preventDefault();
        if (back) app.goBack();
        else app.goForward();
        return;
      }
    }
    // The two keys with Alt (Option on macOS) that switch what the editor
    // area shows for the selected file.
    //   - Alt with O switches between a C or C++ header and its source file
    //     (see `switchHeaderSource` in lib/state/app.svelte.ts).
    //   - Alt with V switches between the source of the file and its visual
    //     (see `toggleSource` there).
    // Each key is told by its place on the keyboard (`event.code`), because
    // Option changes the character it types on macOS. In a text field the
    // key types that character, so it is left alone there. The text field
    // of the source view (`.source-field`) does not count as one, so the
    // keys work while the user types in the code. Full screen shows a film
    // or a visual alone, so the keys do nothing there.
    if (
      app.workspace &&
      !app.dialog &&
      !app.theater &&
      event.altKey &&
      !mod &&
      !event.shiftKey &&
      (event.code === 'KeyO' || event.code === 'KeyV') &&
      !(event.target as HTMLElement).closest(
        'input, textarea:not(.source-field), select, [contenteditable]',
      )
    ) {
      event.preventDefault();
      if (event.code === 'KeyO') void app.switchHeaderSource();
      else void app.toggleSource();
      return;
    }
    if (!mod) return;
    // Command or Control with A selects all text. In a text field it selects
    // the text of the field. Anywhere else it would select every word in
    // the window, so it is stopped here. The source view selects its own
    // code for this key (see SourceView.svelte).
    if (key === 'a' && !event.altKey) {
      const inField = !!(event.target as HTMLElement).closest(
        'input, textarea, select, [contenteditable]',
      );
      if (!inField) event.preventDefault();
      return;
    }
    // The panels. The key with 0 shows and hides the sidebar, with Alt as well
    // the inspector, and the key with Shift and Y the job panel. Outside macOS,
    // Control with Alt is how some keyboards type a character, so that
    // combination is left alone in a text field.
    if (app.workspace && !app.dialog && event.code === 'Digit0') {
      if (!event.altKey) {
        event.preventDefault();
        app.sidebarOpen = !app.sidebarOpen;
        return;
      }
      if (
        app.info?.platform === 'macos' ||
        !(event.target as HTMLElement).closest('input, textarea, select')
      ) {
        event.preventDefault();
        app.inspectorOpen = !app.inspectorOpen;
        return;
      }
    }
    if (app.workspace && !app.dialog && key === 'y' && event.shiftKey) {
      event.preventDefault();
      app.dockOpen = !app.dockOpen;
      return;
    }
    // The key with Shift and N opens a new window of the app. On macOS the
    // menu bar has an item with that key, which opens the window, so the
    // key is left alone here.
    const newWindowKey = key === 'n' && event.shiftKey && !event.altKey;
    if (newWindowKey && app.info?.platform !== 'macos') {
      event.preventDefault();
      void app.newWindow();
      return;
    }
    // The key with Shift and R reloads the window. On macOS the menu bar has
    // an item for that, with Command and R.
    const reloadKey = key === 'r' && event.shiftKey && !event.altKey;
    if (reloadKey && app.info?.platform !== 'macos') {
      event.preventDefault();
      void app.reloadWindow();
      return;
    }
    // The key with Shift and F finds text in the files. It opens the
    // sidebar on its Search tab and puts the keyboard focus in the box. Text
    // that is selected in the window, when it is a part of one line, is
    // searched for at once. In full screen the sidebar is hidden, so the
    // key does nothing there.
    if (
      app.workspace &&
      !app.dialog &&
      !app.theater &&
      key === 'f' &&
      event.shiftKey &&
      !event.altKey
    ) {
      event.preventDefault();
      app.sidebarOpen = true;
      search.open(searchSeed(window.getSelection()?.toString() ?? ''));
      return;
    }
    // The key with Shift and E, T, C or B opens the sidebar on its Files,
    // Trail, Commits or Branches tab. C and B do nothing in a folder that
    // is not inside a git repository, which has neither a Commits tab nor a
    // Branches tab. In full screen the sidebar is hidden, so the keys do
    // nothing there.
    if (
      app.workspace &&
      !app.dialog &&
      !app.theater &&
      event.shiftKey &&
      !event.altKey &&
      key in SIDE_KEYS
    ) {
      const tab = SIDE_KEYS[key];
      const needsGit = tab === 'commits' || tab === 'branches';
      if (needsGit && !app.gitRepo) return;
      event.preventDefault();
      app.sidebarOpen = true;
      changes.tab = tab;
      return;
    }
    // The key with D lists every discussion in a dialog
    // (DiscussionsDialog.svelte), and closes that dialog when it is open.
    // It also works while the dialog that goes to a file by name or the
    // dialog of the trail is open, and takes its place.
    //   - On macOS the key is Command with D.
    //   - Elsewhere it is Control and Shift with D, because Control with D
    //     is a key of the Vim keys there, which scrolls half a page down.
    const onMac = app.info?.platform === 'macos';
    const withCommand = event.metaKey && !event.shiftKey;
    const withControlShift = event.ctrlKey && event.shiftKey;
    const discussionsKey = onMac ? withCommand : withControlShift;
    if (key === 'd' && app.workspace && !event.altKey && discussionsKey) {
      const takesPlace = app.dialog === 'quickopen' || app.dialog === 'trail';
      if (app.dialog === 'discussions') app.dialog = null;
      else if (!app.dialog || takesPlace) app.dialog = 'discussions';
      else return;
      event.preventDefault();
      return;
    }
    // The key with E lists the code trail in a dialog (TrailDialog.svelte),
    // and closes that dialog when it is open. It also works while the
    // dialog that goes to a file by name is open, and takes its place. On
    // macOS only Command counts, because Control with E moves the caret to
    // the end of the line in a text field there.
    if (
      key === 'e' &&
      app.workspace &&
      !event.shiftKey &&
      !event.altKey &&
      (event.metaKey || app.info?.platform !== 'macos')
    ) {
      if (app.dialog === 'trail') app.dialog = null;
      else if (!app.dialog || app.dialog === 'quickopen') app.dialog = 'trail';
      else return;
      event.preventDefault();
      return;
    }
    // The key with P goes to a file by name, the key with T to a definition
    // by name, and the key with L to a line of the file on screen. All
    // three open the same dialog (QuickOpen.svelte), and close it when it
    // is open.
    if ((key === 'p' || key === 't' || key === 'l') && app.workspace) {
      event.preventDefault();
      if (app.dialog === 'quickopen') app.dialog = null;
      else if (key === 'l') app.openGoToLine();
      else app.openQuickOpen(key === 't');
    } else if (key === 'o') {
      event.preventDefault();
      app.pickAndOpen();
    } else if (key === ',') {
      event.preventDefault();
      app.dialog = 'settings';
    }
  }

  // The keys that go to the previous and the next file of the code trail
  // (see `trailPreviousFile` and `trailNextFile` in
  // lib/state/app.svelte.ts). They are the up and down arrows with the keys
  // held that move in the trail: Option and Command on macOS, Alt and Shift
  // elsewhere.
  //
  // The window calls this function before the element that has the keyboard
  // focus gets the key (the capture phase), and the function stops the key
  // there. The file tree and the list of commits move their own chosen row
  // on an arrow key, with any other keys held, and must not get this one.
  function onTrailFileKey(event: KeyboardEvent) {
    if (!app.workspace || app.dialog) return;
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    const held =
      app.info?.platform === 'macos'
        ? event.metaKey && event.altKey && !event.shiftKey && !event.ctrlKey
        : event.altKey && event.shiftKey && !event.metaKey && !event.ctrlKey;
    if (!held) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.key === 'ArrowUp') app.trailPreviousFile();
    else app.trailNextFile();
  }
</script>

<!-- A mouse with side buttons sends button 3 for Back and button 4 for Forward.
     -->
<svelte:window
  bind:innerHeight={windowHeight}
  bind:innerWidth={windowWidth}
  onkeydown={onKey}
  onkeydowncapture={onTrailFileKey}
  onfocus={() => app.windowFocused()}
  onblur={() => app.windowBlurred()}
  onmouseup={(e) => {
    if (app.workspace && !app.dialog && (e.button === 3 || e.button === 4)) {
      e.preventDefault();
      if (e.button === 3) app.goBack();
      else app.goForward();
    }
  }}
/>

<div
  class="app"
  class:theater={app.theater}
  class:with-margin={marginVariables !== ''}
  style={marginVariables}
  style:--sidebar-w="{showSidebar ? app.sidebarWidth : 0}px"
  style:--remote-h="{showRemoteBar ? REMOTE_BAR_HEIGHT : 0}px"
  style:--tabs-h="{showFileTabs ? FILE_TABS_HEIGHT : 0}px"
  style:--bar-h="{showToolbar ? TOOLBAR_HEIGHT : 0}px"
  style:--inspector-w="{showInspector ? panelWidth : 0}px"
  style:--dock-h="{showDock ? dockHeight : 0}px"
  style:--panel-scale={textScale(app.settings?.codeFontSize)}
  style:--tab-size={tabSizeOf(app.settings?.tabSize)}
>
  {#if !app.theater}<TitleBar />{/if}
  {#if showRemoteBar}<RemoteBar />{/if}

  {#if showSidebar}
    <aside class="sidebar">
      <!-- The head of the sidebar. It holds the tabs of the sidebar, each
           drawn as an icon: "Files" with the file tree, "Search", which
           finds text in the files (SearchPanel.svelte), "Trail" with the
           code trail and the pinned lines (TrailPanel.svelte), and
           "Commits" with the commits of the branch (see
           lib/state/changes.svelte.ts), and "Branches" with the branches
           of the repository (see lib/state/branches.svelte.ts). The
           Commits tab and the Branches tab are there only in a git
           repository. They are the last tabs, so the other tabs do not
           move when git has answered and they appear. While the search of
           the Commits tab or of the Branches tab is open, the box for its
           words and a button that closes it take the place of the tabs and
           of the other buttons, so the head keeps its height and the list
           below it does not move. -->
      <div class="side-head">
        {#if branchesOpen && branches.searching}
          {#if branches.compared}
            <SideSearch
              bind:value={branches.fileSearch.query}
              bind:mode={branches.fileSearch.mode}
              label={fileSearchLabel(branches.fileSearch)}
              placeholder={fileSearchHint(branches.fileSearch)}
              count={branchSearchCount}
              onclose={() => branches.toggleSearch()}
            />
          {:else}
            <SideSearch
              bind:value={branches.branchQuery}
              label="Find in the branches"
              placeholder="Name or author"
              count={branchSearchCount}
              onclose={() => branches.toggleSearch()}
            />
          {/if}
          <button
            class="tb-btn tip-end"
            data-tip="Close the search"
            aria-label="Close the search"
            onclick={() => branches.toggleSearch()}
            ><Icon name="close" /></button
          >
        {:else if commitsOpen && changes.searching}
          {#if changes.listed}
            <SideSearch
              bind:value={changes.fileSearch.query}
              bind:mode={changes.fileSearch.mode}
              label={fileSearchLabel(changes.fileSearch)}
              placeholder={fileSearchHint(changes.fileSearch)}
              count={searchCount}
              onclose={() => changes.toggleSearch()}
            />
          {:else}
            <SideSearch
              bind:value={changes.commitQuery}
              label="Find in the commits"
              placeholder="Message, hash or author"
              count={searchCount}
              onclose={() => changes.toggleSearch()}
            />
          {/if}
          <button
            class="tb-btn tip-end"
            data-tip="Close the search"
            aria-label="Close the search"
            onclick={() => changes.toggleSearch()}><Icon name="close" /></button
          >
        {:else}
          <div class="side-tabs" role="tablist" aria-label="Sidebar">
            <button
              class="side-tab tip-start"
              class:on={sideTab === 'files'}
              role="tab"
              aria-selected={sideTab === 'files'}
              aria-label="Files"
              data-tip="Files ({shift}{cmd}E)"
              onclick={() => (changes.tab = 'files')}
              ><Icon name="files" size={15} /></button
            >
            <button
              class="side-tab tip-start"
              class:on={sideTab === 'search'}
              role="tab"
              aria-selected={sideTab === 'search'}
              aria-label="Search"
              data-tip="Find in files ({shift}{cmd}F)"
              onclick={() => (changes.tab = 'search')}
              ><Icon name="search-text" size={15} /></button
            >
            <button
              class="side-tab tip-start"
              class:on={sideTab === 'trail'}
              role="tab"
              aria-selected={sideTab === 'trail'}
              aria-label="Trail"
              data-tip="Trail and pinned lines ({shift}{cmd}T)"
              onclick={() => (changes.tab = 'trail')}
              ><Icon name="trail" size={15} /></button
            >
            {#if app.gitRepo}
              <button
                class="side-tab tip-start"
                class:on={commitsOpen}
                role="tab"
                aria-selected={commitsOpen}
                aria-label="Commits"
                data-tip="Commits ({shift}{cmd}C)"
                onclick={() => (changes.tab = 'commits')}
                ><Icon name="commit" size={15} /></button
              >
              <button
                class="side-tab tip-start"
                class:on={branchesOpen}
                role="tab"
                aria-selected={branchesOpen}
                aria-label="Branches"
                data-tip="Branches ({shift}{cmd}B)"
                onclick={() => (changes.tab = 'branches')}
                ><Icon name="branch" size={15} /></button
              >
            {/if}
          </div>
          <span class="grow"></span>
          {#if commitsOpen}
            <button
              class="tb-btn tip-end"
              data-tip={commitSearchLabel}
              aria-label={commitSearchLabel}
              onclick={() => changes.toggleSearch()}
              ><Icon name="search" /></button
            >
          {/if}
          {#if branchesOpen}
            <button
              class="tb-btn tip-end"
              data-tip={branchSearchLabel}
              aria-label={branchSearchLabel}
              onclick={() => branches.toggleSearch()}
              ><Icon name="search" /></button
            >
          {/if}
          {#if branchesOpen && branches.compared}
            <button
              class="tb-btn tip-end"
              data-tip="Back to the branches"
              aria-label="Back to the branches"
              onclick={() => branches.back()}><Icon name="back" /></button
            >
          {:else if commitsOpen && changes.listed}
            <button
              class="tb-btn tip-end"
              data-tip="Back to the commits"
              aria-label="Back to the commits"
              onclick={() => changes.hide()}><Icon name="back" /></button
            >
          {:else if sideTab === 'files'}
            <button
              class="tb-btn ignored-toggle tip-end"
              class:on={showIgnored}
              aria-pressed={showIgnored}
              data-tip={showIgnored
                ? 'Hide ignored files'
                : 'Show ignored files'}
              aria-label="Show ignored files"
              onclick={() => app.toggleIgnoredFiles()}
              ><Icon name="eye" /></button
            >
            <button
              class="tb-btn tip-end"
              data-tip="Go to file ({app.info?.platform === 'macos'
                ? '⌘'
                : 'Ctrl+'}P)"
              aria-label="Go to file"
              onclick={() => app.openQuickOpen()}><Icon name="search" /></button
            >
          {:else if sideTab === 'trail'}
            <button
              class="tb-btn tip-end"
              data-tip="Go to a stop of the trail ({cmd}E)"
              aria-label="Go to a stop of the trail"
              onclick={() => (app.dialog = 'trail')}
              ><Icon name="search" /></button
            >
          {/if}
        {/if}
      </div>
      {#if branchesOpen && branches.compared}
        <BranchChanges />
      {:else if branchesOpen}
        <BranchList />
      {:else if commitsOpen && changes.listed}
        <ChangesPanel />
      {:else if commitsOpen}
        <CommitList />
      {:else if sideTab === 'search'}
        <SearchPanel />
      {:else if sideTab === 'trail'}
        <TrailPanel />
      {:else}
        <FileTree />
      {/if}
      <Library />
    </aside>
  {/if}
  {#if hasSidebar}
    <div class="side-edge" class:closed={!showSidebar}>
      <Splitter
        label="Resize the sidebar"
        hint={showSidebar
          ? undefined
          : 'Drag right or click to show the sidebar'}
        onstart={() =>
          (sidebarAtDragStart = showSidebar ? app.sidebarWidth : 0)}
        ondrag={dragSidebar}
        onend={(moved) => {
          if (sidebarAtDragStart === 0 && Math.abs(moved) < CLICK_SLACK)
            app.sidebarOpen = true;
        }}
      />
    </div>
  {/if}

  {#if showFileTabs}
    <!-- The tabs of the side on the right are beside those of the side on
         the left. Their row begins where that side begins. -->
    <div class="tab-row" style:--split-share={app.splitShare / 100}>
      <FileTabs side={0} />
      {#if app.split === 'right'}<FileTabs side={1} />{/if}
    </div>
  {/if}
  {#if showToolbar}<Toolbar />{/if}

  <main class="main">
    {#if !app.workspace}
      <!-- While the app starts, it may be opening the folder that was open
           when it last stopped, so the welcome screen waits for that. -->
      {#if !app.starting}<Welcome />{/if}
    {:else}
      <!-- The sides of the editor area. While the focused side shows
           something that fills the editor area, the other side is not
           rendered, but the row of tabs above the lower side stays, so that
           its tabs can be reached. -->
      <div
        class="editor-sides"
        class:split={app.splitShown}
        class:down={app.split === 'down'}
        bind:this={sides}
      >
        {#each shownSides as { pane, side } (pane)}
          {#if side === 1 && app.split === 'down'}
            <FileTabs side={1} />
          {/if}
          {#if side === 1 && app.splitShown}
            <div class="sides-edge" class:level={app.split === 'down'}>
              <Splitter
                axis={app.split === 'down' ? 'y' : 'x'}
                label="Resize the two sides of the editor"
                onstart={() => (shareAtDragStart = app.splitShare)}
                ondrag={dragSides}
                onend={() => app.splitResized()}
              />
            </div>
          {/if}
          {#if !app.split || app.splitShown || pane === app.pane}
            <div class="editor-side" style:flex-grow={growOf(side)}>
              <EditorPane {pane} {side} />
            </div>
          {/if}
        {/each}
      </div>
    {/if}
  </main>

  {#if showInspector}
    {#if app.changeShown || app.sourceShown}
      <SourcePanel />
    {:else}
      <Inspector />
    {/if}
  {/if}
  {#if hasInspector}
    <div class="insp-edge" class:closed={!showInspector}>
      <Splitter
        label="Resize the inspector"
        hint={showInspector
          ? undefined
          : 'Drag left or click to show the inspector'}
        onstart={() => (inspectorAtDragStart = showInspector ? panelWidth : 0)}
        ondrag={dragInspector}
        onend={(moved) => {
          if (inspectorAtDragStart === 0 && Math.abs(moved) < CLICK_SLACK)
            app.inspectorOpen = true;
        }}
      />
    </div>
  {/if}
  {#if showDock}<Dock />{/if}
  {#if hasDock}
    <div class="dock-edge" class:closed={!showDock}>
      <Splitter
        axis="y"
        label="Resize the job panel"
        hint={showDock ? undefined : 'Drag up or click to show the job panel'}
        onstart={() => (dockAtDragStart = showDock ? dockHeight : 0)}
        ondrag={dragDock}
        onend={endDockDrag}
      />
    </div>
  {/if}
</div>

{#if app.dialog === 'quickopen'}<QuickOpen />{/if}
{#if app.dialog === 'trail'}<TrailDialog />{/if}
{#if app.dialog === 'discussions'}<DiscussionsDialog />{/if}
{#if app.dialog === 'settings'}<Settings />{/if}
{#if app.dialog === 'gitignore'}<GitignorePrompt />{/if}
{#if app.dialog === 'instructions'}<InstructionsDialog />{/if}
{#if app.dialog === 'animate'}<AnimateDialog />{/if}
{#if app.dialog === 'outline'}<OutlineDialog />{/if}
{#if app.dialog === 'compose'}<ComposeDialog />{/if}
{#if app.dialog === 'newfile'}<NewFileDialog />{/if}
{#if app.dialog === 'remote'}<RemoteDialog />{/if}
{#if app.dialog === 'prompt'}<PromptDialog />{/if}
{#if app.logDialog?.kind === 'command'}
  <LogCommandDialog
    dir={app.logDialog.dir}
    onclose={() => (app.logDialog = null)}
  />
{:else if app.logDialog?.kind === 'merge'}
  <LogMergeDialog
    path={app.logDialog.path}
    onclose={() => (app.logDialog = null)}
  />
{/if}
<ContextMenu />
<InspectPopover />
<Validator />
<RemoteQuestion />
<Toasts />
