<script lang="ts">
  import { comparedLabel, shortHash } from '$lib/changes';
  import { FILE_KINDS, isView, showsFilm } from '$lib/artifacts';
  import { bookmarkLabel } from '$lib/bookmarks';
  import { counterpartWord } from '$lib/counterpart';
  import { isPicture, previewKindOf } from '$lib/preview';
  import { scopeTitle } from '$lib/discuss';
  import { targetOfArtifact } from '$lib/jobs';
  import { api } from '$lib/ipc';
  import { app, type MenuItem } from '$lib/state/app.svelte';
  import { edits } from '$lib/state/edits.svelte';
  import CommitPicker from './CommitPicker.svelte';
  import Icon from './Icon.svelte';

  // The bar above the editor area and the inspector. From left to right it
  // holds the Back and Forward buttons, the path of what is selected with a
  // button that copies it, the controls of the artifact on screen, and the
  // controls that choose what the editor area shows. Those are last so that
  // they stay at the right end of the bar, in the same place whether or not
  // the selected file has an artifact to show controls for.
  //
  // What the editor area shows for a file. A file has two controls at the
  // right end of the bar.
  //   - The first is a button labelled "Visuals" that opens a menu. The menu
  //     has one command for each kind of artifact that can be made of a file
  //     (`FILE_KINDS`): Blueprint, Film, Step-through, Schema, Lanes and
  //     Structure. Choosing one shows that kind. While an artifact of the
  //     file is on screen, the button has the name of its kind in place of
  //     "Visuals".
  //   - The second is a button with an icon of source code. It shows the
  //     source of the file. Its label, "Source", appears while the pointer is
  //     on it, with the key that switches between the source and the visual
  //     (`app.toggleSource`, which App.svelte calls for that key).
  //
  // A folder has no source view. It has two tabs, Blueprint and Map.
  //
  // Which kind to use for a file. The user can ask the agent which kind of
  // artifact suits the file (`app.askSuggestion`). The "Visuals" button is
  // then underlined, and the command of the kind the agent put first has the
  // word "suggested". The last command of the menu asks the agent.
  //
  // A visual of a part of a file. While such a visual fills the editor area
  // (`app.spotlight`), the bar names the file the part is in and the part,
  // and has the controls of the visual. Of the controls that choose a view
  // of the file, only the "Source" button is shown, at the right end of the
  // bar as for a file. It shows the code again, with the visual beside it
  // (`app.closeSpotlight`).
  //
  // The copy button puts the path inside the workspace on the clipboard, which
  // is the path the bar shows. A right-click on the path opens a menu that
  // can also copy the full path on this computer.
  //
  // A change tab (`app.selectedChange`) has the copy button as well, after
  // the path of its file. It copies the path the bar shows, which is the
  // path from the workspace folder. For a file of the repository that is
  // outside the workspace folder, that path starts with `../`.
  //
  // Header and source file. For a C or C++ header and for a C or C++ source
  // file, a button after the copy button goes to the other file of the two
  // (`app.switchHeaderSource`). It is on the left, after the path, so the
  // buttons at the right end of the bar are in the same place for every
  // kind of file.

  // The parts of the selected path. A folder's path ends with a slash, which is
  // shown after its last part.
  const parts = $derived(
    app.selected ? app.selected.replace(/\/$/, '').split('/') : [],
  );
  const artifact = $derived(app.currentArtifact);
  // What the button that switches between a header and its source file
  // goes to: "header" while a source file is selected, "source file" while
  // a header is selected, and null for any other file, which has no such
  // button.
  const switchesTo = $derived(counterpartWord(app.selected ?? ''));

  // The bookmarks of the file on screen (see SourceView.svelte), and the
  // menu of the bookmark button, which can be used while the text of the
  // file is on screen (`textShown`). The menu has one command for each
  // bookmark, which goes to its line, and a last command that removes them
  // all. For a file without bookmarks it only says how to add one.
  const bookmarks = $derived(app.bookmarksOf(app.selected ?? ''));
  // True for a file whose text can also be shown rendered. The Preview
  // button beside the Source button then switches between the two.
  const canPreview = $derived(previewKindOf(app.selected ?? '') != null);
  // True for a file whose changes can be shown: a file of text in a
  // workspace that is inside a git repository. The Changes button beside
  // the Source button then switches between the text and the changes.
  //
  // While the changes are on screen, the toolbar also has the controls that
  // choose which change is shown (CommitPicker.svelte). They are placed in
  // front of the "Visuals" button. The buttons from "Visuals" to the right
  // end of the bar are lined up with that end, so they stay where they are
  // when these controls appear and disappear.
  const canDiff = $derived(app.gitRepo && !isPicture(app.selected ?? ''));
  // True while the text of the file is on screen, or its changes: the
  // source view is shown and the file is not shown rendered. The buttons
  // for a discussion, the bookmarks, the log view and the marks for spaces
  // and line endings can be used only then.
  const textShown = $derived(app.tab === 'source' && !app.rendered);
  // True while the file on screen has changes the user made in the source
  // view and did not save (see edits.svelte.ts).
  const unsaved = $derived(!!app.selected && edits.unsaved.has(app.selected));
  const bookmarkMenu = (): MenuItem[] => {
    const path = app.selected ?? '';
    if (!bookmarks.length)
      return [
        {
          label: 'No bookmarks in this file',
          detail: 'Double-click a line number to add one.',
          disabled: true,
          action: () => {},
        },
      ];
    return [
      ...bookmarks.map((mark) => ({
        label: bookmarkLabel(mark),
        action: () => app.selectFile(path, mark.line),
      })),
      'separator',
      {
        label: 'Remove all bookmarks of this file',
        action: () => app.clearBookmarks(path),
      },
    ];
  };

  // The menu of the ¶ button, which is shown while the text of a file or
  // its changes are on screen. Its two commands turn the marks for spaces
  // and tabs and the marks for line endings on and off, in the source view
  // and in the diff view alike. Both settings are kept with the layout.
  const whitespaceMenu = (): MenuItem[] => [
    {
      label: 'Show spaces and tabs',
      checked: app.showWhitespace,
      action: () => {
        app.showWhitespace = !app.showWhitespace;
        void app.saveLayout();
      },
    },
    {
      label: 'Show line endings (LF, CRLF)',
      checked: app.showLineEndings,
      action: () => {
        app.showLineEndings = !app.showLineEndings;
        void app.saveLayout();
      },
    },
  ];

  // The kind of the artifact on screen, when the editor area shows an
  // artifact of the selected file. It is null while the source is showing,
  // and while the card that offers to make an artifact is showing.
  const shownKind = $derived(
    artifact && app.tab !== 'source'
      ? (FILE_KINDS.find((kind) => kind.tab === app.tab) ?? null)
      : null,
  );
  // True when the selected file has an artifact of at least one kind.
  const hasAnyKind = $derived(
    FILE_KINDS.some((kind) => app.artifactOfKind(kind.kind) != null),
  );
  // The kind that the agent put first for the selected file, with the
  // agent's reason for it. Null when the agent has not been asked.
  const suggested = $derived.by(() => {
    const first = app.suggestion?.ranked[0];
    const kind = FILE_KINDS.find((one) => one.kind === first?.kind);
    return kind && first ? { ...kind, reason: first.reason } : null;
  });
  // The menu of the "Visuals" button. It has one command per kind of
  // artifact. The sentence on what the kind is for is the command's `detail`,
  // which the menu shows while the pointer is on the command. For the kind
  // the agent put first, the agent's reason comes before that sentence. A
  // command has the word "suggested" when the agent put its kind first, and
  // the word "made" when the file has an artifact of its kind. The last
  // command asks the agent which kind suits the file. It is disabled while no
  // agent is available and while the agent is answering.
  const kindMenu = (): MenuItem[] => [
    ...FILE_KINDS.map((kind) => ({
      label: kind.label,
      detail:
        suggested?.kind === kind.kind
          ? `Suggested for this file. ${suggested.reason}\n\n${kind.about}`
          : kind.about,
      mark: [
        suggested?.kind === kind.kind ? 'suggested' : '',
        app.artifactOfKind(kind.kind) ? 'made' : '',
      ]
        .filter(Boolean)
        .join(' · '),
      action: () => app.setTab(kind.tab),
    })),
    'separator',
    {
      label: app.suggesting
        ? 'Asking which view fits…'
        : app.suggestion
          ? 'Ask again which view fits this file'
          : 'Which view fits this file?',
      disabled: app.suggesting || !app.activeAgent,
      action: () => app.askSuggestion(true),
    },
  ];

  // What the bar says after the path of a change tab: which change the tab
  // shows.
  //   - For a file of a comparison of two branches, it is the names of the
  //     two branches in the order of a pull request (`comparedLabel`).
  //   - For a file of a commit, it is "at" and the start of the hash.
  //   - For a file with changes that are not committed, it is "uncommitted".
  const changeTag = $derived.by(() => {
    const shown = app.selectedChange;
    if (!shown) return '';
    if (shown.compare)
      return comparedLabel(shown.compare.head.name, shown.compare.base.name);
    if (shown.commit) return `at ${shortHash(shown.commit)}`;
    return 'uncommitted';
  });

  // True for a moment after the copy button was pressed. The button shows a
  // tick meanwhile, in place of its icon.
  let copied = $state(false);
  let copiedTimer: ReturnType<typeof setTimeout> | undefined;
  // Copies `path`, which is the path the bar shows, and shows the tick.
  async function copyShownPath(path: string | null) {
    if (!path) return;
    if (!(await app.copyPath(path, false, false))) return;
    copied = true;
    clearTimeout(copiedTimer);
    copiedTimer = setTimeout(() => (copied = false), 1500);
  }
  // The keys for Back and Forward, as the buttons' labels show them. App.svelte
  // handles the keys.
  const mac = $derived(app.info?.platform === 'macos');
  // Back and Forward. A click goes through the places the user has been,
  // one at a time. A click with the Alt key held (Option on a Mac) moves in
  // the code trail instead (see lib/trail.ts). Back then goes to the stop
  // the current stop was reached from, at the line where the user followed
  // the name. Forward goes to the stop under the current stop that the
  // user was at last. Each button is disabled only when neither kind of
  // click has somewhere to go.
  const altClick = $derived(mac ? '⌥-click' : 'Alt+click');
  // The keys that move in the code trail, which App.svelte handles.
  const trailBackKey = $derived(mac ? '⌥⌘[' : 'Alt+Shift+←');
  const trailForwardKey = $derived(mac ? '⌥⌘]' : 'Alt+Shift+→');
  const shown = $derived(
    artifact?.versions.find((v) => v.version === app.shownVersion) ?? null,
  );
  const isPipeline = $derived(artifact?.kind === 'pipeline');
  // A blueprint or a step-through of a single file can be turned into a film. A
  // folder, a film and a pipeline cannot.
  const canAnimate = $derived(
    !!artifact &&
      !isPipeline &&
      !showsFilm(artifact) &&
      !isView(artifact.kind) &&
      !app.selectedIsFolder,
  );

  // True while a job is making the film of the file on screen. The button that
  // makes a film of the file is disabled meanwhile.
  const filmBusy = $derived(
    !!artifact &&
      app.isBusy(
        targetOfArtifact({
          kind: 'film',
          subject: artifact.subject,
          scope: artifact.scope,
        }),
      ),
  );

  // Describes when a version was made, relative to today: "today 14:05",
  // "yesterday", "3 Nov".
  function whenMade(iso: string): string {
    const made = new Date(iso);
    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);
    const days = Math.floor(
      (startOfToday.getTime() - new Date(made).setHours(0, 0, 0, 0)) /
        86_400_000,
    );
    if (days <= 0)
      return (
        'today ' +
        made.toLocaleTimeString(undefined, {
          hour: '2-digit',
          minute: '2-digit',
        })
      );
    if (days === 1) return 'yesterday';
    return made.toLocaleDateString(undefined, {
      day: 'numeric',
      month: 'short',
    });
  }
</script>

<!-- The controls of the artifact on screen: its badges, the version picker and
     the actions on the version. `staleWhy` is the text that explains the
     "stale" badge. -->
<!-- The ¶ button, which opens `whitespaceMenu`. It is on while either kind
     of mark is shown. With `disabled` true the button cannot be used. -->
{#snippet whitespaceButton(disabled: boolean)}
  <button
    class="tab whitespace-tab tip-end"
    class:on={app.showWhitespace || app.showLineEndings}
    {disabled}
    data-tip="Spaces, tabs and line endings"
    aria-label="Spaces, tabs and line endings"
    aria-haspopup="menu"
    onclick={(event) =>
      app.openMenuBelow(event.currentTarget, whitespaceMenu())}
    ><Icon name="pilcrow" size={16} /></button
  >
{/snippet}

{#snippet controls(staleWhy: string)}
  {#if artifact && app.shownVersion != null}
    {@const version = app.shownVersion}
    {#if artifact.stale}<span class="badge-stale" title={staleWhy}>stale</span
      >{/if}
    {#if shown && !shown.passed}<span
        class="badge-issues"
        title="Problems the checks found and the agent could not fix"
        >{shown.errors} issue{shown.errors === 1 ? '' : 's'}</span
      >{/if}
    <select
      class="select"
      aria-label="Version"
      value={String(version)}
      onchange={(e) => app.pickVersion(Number(e.currentTarget.value))}
    >
      {#each [...artifact.versions].reverse() as one (one.version)}
        <option value={String(one.version)}
          >v{one.version} · {whenMade(one.createdAt)}{one.version ===
          artifact.currentVersion
            ? ''
            : ' (earlier)'}</option
        >
      {/each}
    </select>
    <span class="actions">
      <button
        class="tb-btn"
        data-tip={isPipeline ? 'Compose again…' : 'Regenerate…'}
        aria-label={isPipeline ? 'Compose again…' : 'Regenerate…'}
        disabled={app.artifactBusy}
        onclick={() => app.askRegenerate()}
        ><Icon name="again" size={16} /></button
      >
      {#if canAnimate}<button
          class="tb-btn"
          data-tip="Make a film of this file…"
          aria-label="Animate…"
          disabled={filmBusy}
          onclick={() => app.askAnimate()}
          ><Icon name="film" size={16} /></button
        >{/if}
      <button
        class="tb-btn"
        data-tip="Export as an HTML file"
        aria-label="Export HTML"
        onclick={() => app.exportArtifact()}
        ><Icon name="export" size={16} /></button
      >
      <button
        class="tb-btn tip-end"
        data-tip="Open in the browser"
        aria-label="Open in browser"
        onclick={() =>
          api
            .artifactOpenInBrowser(artifact.id, version)
            .catch((e) => app.fail(e))}
        ><Icon name="external" size={16} /></button
      >
      {#if !app.workspace?.machine}
        <button
          class="tb-btn tip-end"
          data-tip="Show the files in {app.info?.dotDir ?? '.codjiva'}"
          aria-label="Reveal in {app.info?.dotDir ?? '.codjiva'}"
          onclick={() =>
            api.artifactReveal(artifact.id, version).catch((e) => app.fail(e))}
          ><Icon name="reveal" size={16} /></button
        >
      {/if}
    </span>
  {/if}
{/snippet}

<div class="toolbar">
  <span class="history">
    <button
      class="tb-btn tip-start"
      data-tip="Back ({mac
        ? '⌘['
        : 'Alt+←'}) · Back in the trail ({trailBackKey} or {altClick})"
      aria-label="Back"
      disabled={!app.canGoBack && !app.canTrailBack}
      onclick={(event) => (event.altKey ? app.trailBack() : app.goBack())}
      ><Icon name="back" size={16} /></button
    >
    <button
      class="tb-btn tip-start"
      data-tip="Forward ({mac
        ? '⌘]'
        : 'Alt+→'}) · Forward in the trail ({trailForwardKey} or {altClick})"
      aria-label="Forward"
      disabled={!app.canGoForward && !app.canTrailForward}
      onclick={(event) => (event.altKey ? app.trailForward() : app.goForward())}
      ><Icon name="forward" size={16} /></button
    >
  </span>
  {#if app.selectedPipelineId}
    <span class="crumb">Pipeline / <b>{artifact?.title ?? ''}</b></span>
    <span class="spacer"></span>
    {@render controls(
      'A source file of one of its parts changed after this version was made',
    )}
  {:else if app.spotlight && artifact?.scope}
    <!-- The file the part is in. It is not always the selected file: the
         visual of a pinned discussion can be shown from beside any file. -->
    {@const names = artifact.scope.path.split('/')}
    <span class="crumb"
      >{#each names.slice(0, -1) as part}{part}{' / '}{/each}{names[
        names.length - 1
      ]}{' › '}<b>{scopeTitle(artifact.scope, artifact.scopeNow)}</b></span
    >
    <span class="spacer"></span>
    {@render controls(
      'The code of this part changed after this version was made',
    )}
    <span class="divider"></span>
    <span class="tabs">
      <button
        class="tab source-tab tip-end"
        data-tip="Source · {mac
          ? '⌥V'
          : 'Alt+V'} shows the code again, with this visual beside it"
        aria-label="Source"
        onclick={() => app.closeSpotlight()}
        ><Icon name="code" size={16} /></button
      >
    </span>
  {:else if app.selectedChange}
    {@const shown = app.selectedChange}
    {@const names = shown.file.path.split('/')}
    <span class="crumb"
      >{#each names.slice(0, -1) as part}{part}{' / '}{/each}<b
        class:gone={shown.file.status === 'deleted'}
        >{names[names.length - 1]}</b
      ></span
    >
    <button
      class="tb-btn copy-path"
      data-tip={copied ? 'Copied' : 'Copy the path'}
      aria-label="Copy the path"
      onclick={() => copyShownPath(shown.file.path)}
      ><Icon name={copied ? 'check' : 'copy'} size={14} /></button
    >
    <span class="crumb-tag">{changeTag}</span>
    <span class="spacer"></span>
    <span class="tabs">
      <button
        class="tab discuss-tab tip-end"
        data-tip="Discuss the changes of this file"
        aria-label="Discuss the changes of this file"
        onclick={() => app.discussChange()}
        ><Icon name="chat" size={16} /></button
      >
      {@render whitespaceButton(false)}
      {#if shown.file.file}
        {@const file = shown.file.file}
        <button
          class="tab source-tab tip-end"
          data-tip="Open the file"
          aria-label="Open the file"
          onclick={() => app.selectFile(file)}
          ><Icon name="code" size={16} /></button
        >
      {/if}
    </span>
  {:else if app.selected}
    {@const path = app.selected}
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <span
      class="crumb"
      oncontextmenu={(event) =>
        app.openMenu(event, [
          { label: 'Copy path', action: () => app.copyPath(path, true) },
          { label: 'Copy relative path', action: () => app.copyPath(path) },
        ])}
      >{#each parts.slice(0, -1) as part}{part}{' / '}{/each}<b
        >{parts[parts.length - 1]}{app.selectedIsFolder ? '/' : ''}</b
      ></span
    >
    <button
      class="tb-btn copy-path"
      data-tip={copied ? 'Copied' : 'Copy the path'}
      aria-label="Copy the path"
      onclick={() => copyShownPath(app.selected)}
      ><Icon name={copied ? 'check' : 'copy'} size={14} /></button
    >
    {#if switchesTo}
      <button
        class="tb-btn switch-pair"
        data-tip="Go to the {switchesTo} ({mac ? '⌥O' : 'Alt+O'})"
        aria-label="Go to the {switchesTo}"
        onclick={() => app.switchHeaderSource()}
        ><Icon name="pair" size={14} /></button
      >
    {/if}
    <span class="spacer"></span>
    {#if artifact && app.tab !== 'source'}
      {@render controls('A source file changed after this version was made')}
      <span class="divider"></span>
    {/if}
    {#if app.diffing}<CommitPicker />{/if}
    <span class="tabs">
      {#if app.selectedIsFolder}
        <button
          class="tab"
          class:on={app.tab === 'visual'}
          onclick={() => app.setTab('visual')}
          >Blueprint{#if app.visualArtifact}<span
              class="has"
              title="This folder has a blueprint"
            ></span>{/if}</button
        >
        <button
          class="tab"
          class:on={app.tab === 'map'}
          onclick={() => app.setTab('map')}
          >Map{#if app.viewArtifact('map')}<span
              class="has"
              title="This folder has a map"
            ></span>{/if}</button
        >
      {:else}
        <button
          class="tab kinds"
          class:on={app.tab !== 'source'}
          class:suggested={suggested != null}
          aria-haspopup="menu"
          title={suggested
            ? `Suggested for this file: ${suggested.label}. ${suggested.reason}`
            : undefined}
          onclick={(event) =>
            app.openMenuBelow(event.currentTarget, kindMenu())}
          >{shownKind ? shownKind.label : 'Visuals'} ▾{#if hasAnyKind}<span
              class="has"
              title="This file has at least one of these"
            ></span>{/if}</button
        >
        <!-- The buttons from here to the Source button are in the bar for
             every file, in the same places. A button that cannot be used
             for what is on screen is disabled.

             The buttons are in four groups, with a thin line (`tab-gap`)
             between two groups.
               - Save writes the file.
               - Discuss and Bookmarks open what the user has noted about
                 the file.
               - Preview and Log show the file in another way than as its
                 text.
               - Changes, the marks for spaces and line endings, and Source
                 belong to the code of the file. -->
        <span class="tab-gap" aria-hidden="true"></span>
        <!-- Saves the changes the user made to the file in the source
             view. It is disabled while the file has none. -->
        <button
          class="tab save-tab tip-end"
          disabled={!unsaved}
          data-tip="Save · {mac ? '⌘S' : 'Ctrl+S'}"
          aria-label="Save the changes of this file"
          onclick={() => app.selected && app.saveFile(app.selected)}
          ><Icon name="save" size={16} /></button
        >
        <span class="tab-gap" aria-hidden="true"></span>
        <button
          class="tab discuss-tab tip-end"
          disabled={!textShown}
          data-tip={app.diffing
            ? 'Discuss the changes of this file'
            : 'Discuss this file'}
          aria-label={app.diffing
            ? 'Discuss the changes of this file'
            : 'Discuss this file'}
          onclick={() =>
            app.diffing ? app.discussChange() : app.openFileTalk()}
          ><Icon name="chat" size={16} /></button
        >
        <button
          class="tab bookmarks-tab tip-end"
          disabled={!textShown}
          data-tip="Bookmarks of this file"
          aria-label="Bookmarks of this file"
          aria-haspopup="menu"
          onclick={(event) =>
            app.openMenuBelow(event.currentTarget, bookmarkMenu())}
          ><Icon name="bookmark" size={16} />{#if bookmarks.length}<span
              class="count">{bookmarks.length}</span
            >{/if}</button
        >
        <span class="tab-gap" aria-hidden="true"></span>
        <button
          class="tab preview-tab tip-end"
          class:on={!!app.rendered}
          aria-pressed={!!app.rendered}
          disabled={app.tab !== 'source' || !canPreview}
          data-tip={app.rendered ? 'Show the text' : 'Preview'}
          aria-label="Preview"
          onclick={() => app.togglePreview()}
          ><Icon name="eye" size={16} /></button
        >
        <button
          class="tab log-tab tip-end"
          class:on={app.isLog(app.selected)}
          data-tip={app.isLog(app.selected)
            ? 'This file is treated as a log · click to turn that off'
            : 'Treat this file as a log'}
          aria-label="Treat this file as a log"
          aria-pressed={app.isLog(app.selected)}
          disabled={!textShown}
          onclick={() => app.selected && app.toggleLog(app.selected)}
          ><Icon name="log" size={16} /></button
        >
        <span class="tab-gap" aria-hidden="true"></span>
        <button
          class="tab diff-tab tip-end"
          class:on={app.diffing}
          aria-pressed={app.diffing}
          disabled={app.tab !== 'source' || !canDiff}
          data-tip={app.diffing ? 'Show the text' : 'Changes'}
          aria-label="Changes"
          onclick={() => app.toggleDiff()}
          ><Icon name="diff" size={16} /></button
        >
        {@render whitespaceButton(!textShown)}
        <button
          class="tab source-tab tip-end"
          class:on={app.tab === 'source'}
          data-tip="Source · {mac
            ? '⌥V'
            : 'Alt+V'} switches between the source and the visual"
          aria-label="Source"
          onclick={() => app.setTab('source')}
          ><Icon name="code" size={16} /></button
        >
      {/if}
    </span>
  {:else}
    <span class="crumb">{app.workspace?.name ?? ''}</span>
  {/if}
</div>
