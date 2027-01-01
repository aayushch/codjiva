<script lang="ts">
  import { api, type IgnoreCheck, type Margin, type Settings } from '$lib/ipc';
  import { parsePatterns } from '$lib/ignore';
  import { SHORTCUT_GROUPS } from '$lib/shortcuts';
  import { TAB_COLOURS } from '$lib/tabs';
  import { MOST_MARGINS, TAB_SIZES, tabSizeOf } from '$lib/whitespace';
  import { app, codeFontSize, TEXT_SIZES } from '$lib/state/app.svelte';
  import { formats } from '$lib/state/format.svelte';
  import { lsp } from '$lib/state/lsp.svelte';
  import { updater } from '$lib/state/updater.svelte';
  import ApiProviders from './ApiProviders.svelte';
  import Icon from './Icon.svelte';
  import LogSyntaxSettings from './LogSyntaxSettings.svelte';

  // The Settings dialog. The list on the left names the sections, and the area
  // on the right shows the section that is chosen. Every change is saved at
  // once; there is no Save button.
  function set<K extends keyof Settings>(key: K, value: Settings[K]) {
    if (!app.settings) return;
    app.saveSettings({ ...app.settings, [key]: value });
  }

  const SECTIONS = [
    ['agent', 'Agent', 'Which coding agent draws your blueprints and films.'],
    [
      'keys',
      'API keys',
      'With a key, the app talks to a model provider itself and no agent program is needed.',
    ],
    ['jobs', 'Jobs', 'How much effort and money one job may take.'],
    ['films', 'Films', 'How new films are made and played.'],
    [
      'companions',
      'Companion files',
      'Which other files are suggested when you animate a file.',
    ],
    [
      'editor',
      'Source code',
      'How the source view writes the files you change.',
    ],
    [
      'servers',
      'Language servers',
      'Errors, types and completion in the source view come from the ' +
        'language servers installed on this computer.',
    ],
    [
      'formatters',
      'Formatters',
      'Code is formatted by the formatters installed on this computer.',
    ],
    [
      'logs',
      'Log syntax',
      'The colours of the lines of a file you treat as a log.',
    ],
    [
      'appearance',
      'Appearance',
      'The colours of the app and the size of its text.',
    ],
    [
      'remote',
      'Remote folders',
      'Folders on other machines, which are opened over ssh.',
    ],
    [
      'shortcuts',
      'Keyboard shortcuts',
      'The keys you can use in the app. They cannot be changed.',
    ],
    [
      'experimental',
      'Experimental',
      'Behaviour that is being tried out. A switch here can go away again.',
    ],
    ['updates', 'Updates', 'Newer versions of Codjiva.'],
  ] as const;
  type Section = (typeof SECTIONS)[number][0];
  // The list on the left shows the sections in four groups, with a thin
  // line between one group and the next. The first group is what makes
  // blueprints and films: the agent and the API keys. The second is how they
  // are made: jobs, films and companion files. The third is the source view
  // and the log view. The fourth is the app itself, and it ends with the
  // sections that are opened least. `GROUP_STARTS` holds the first section
  // of the second, the third and the fourth group.
  const GROUP_STARTS: ReadonlySet<Section> = new Set<Section>([
    'jobs',
    'editor',
    'appearance',
  ]);
  // The dialog opens on the section `app.openSettings` named, or on its
  // first section.
  let section = $state<Section>(
    SECTIONS.find(([id]) => id === app.settingsSection)?.[0] ?? 'agent',
  );
  app.settingsSection = null;
  const current = $derived(SECTIONS.find(([id]) => id === section)!);

  // Where the label of an "ⓘ" in the Agent section is shown. The label is
  // drawn inside the scrolling part of the dialog (`.pane`), which cuts off
  // whatever is outside it. When the pointer enters an "ⓘ" that has more
  // room above it than below it in that part, the label is shown above the
  // "ⓘ". Otherwise it is shown below.
  let aboutAbove = $state(false);
  function placeAbout(event: MouseEvent) {
    const mark = event.currentTarget as HTMLElement;
    const pane = mark.closest('.pane')!.getBoundingClientRect();
    const at = mark.getBoundingClientRect();
    aboutAbove = at.top - pane.top > pane.bottom - at.bottom;
  }

  const lengths: [Settings['filmLength'], string][] = [
    ['short', '~1 min'],
    ['standard', '~3 min'],
    ['deep', '~5 min'],
  ];
  const efforts: [Settings['effort'], string][] = [
    ['auto', 'Automatic'],
    ['low', 'Low'],
    ['medium', 'Medium'],
    ['high', 'High'],
    ['agent', 'Agent decides'],
  ];
  // The size of code for the text size that the Appearance section shows as
  // chosen.
  const codeSize = $derived(codeFontSize(app.settings?.codeFontSize));
  const lineEndings: [Settings['lineEnding'], string][] = [
    ['git', 'As git is set up'],
    ['lf', 'LF'],
    ['crlf', 'CRLF'],
  ];
  const indents: [Settings['indentWith'], string][] = [
    ['spaces', 'Spaces'],
    ['tabs', 'Tabs'],
  ];
  const marginStyles: [Margin['style'], string][] = [
    ['solid', 'Solid'],
    ['broken', 'Broken'],
    ['dotted', 'Dotted'],
  ];
  // The colours a margin can have, each with the CSS variable its button is
  // drawn in. The first one stands for no colour of its own.
  const marginColours: [Margin['colour'], string, string][] = [
    [null, 'Default colour', '--shell-border'],
    ...TAB_COLOURS.map((colour): [string, string, string] => [
      colour,
      colour[0].toUpperCase() + colour.slice(1),
      `--tab-${colour}`,
    ]),
  ];
  // The margins as the Source code section lists them. Without a margin in
  // the settings, the section shows one row with an empty column, so there
  // is always a field to type a column into.
  const NEW_MARGIN: Margin = { column: 0, style: 'solid', colour: null };
  const marginRows = $derived.by(() => {
    const margins = app.settings?.margins ?? [];
    if (margins.length === 0) return [NEW_MARGIN];
    return margins;
  });
  function changeMargin(at: number, change: Partial<Margin>) {
    set(
      'margins',
      marginRows.map((margin, i) => {
        if (i !== at) return margin;
        return { ...margin, ...change };
      }),
    );
  }
  // The families of `list` with the family `family` when `on` is true,
  // and without it when `on` is false. The Formatters section uses it for
  // the setting `formatOnSave`.
  function withFamily(
    list: Settings['formatOnSave'],
    family: Settings['formatOnSave'][number],
    on: boolean,
  ): Settings['formatOnSave'] {
    const others = list.filter((one) => one !== family);
    if (!on) return others;
    return [...others, family];
  }
  // The keys that save a file and that format it, as the Formatters
  // section names them. They are written as the Keyboard shortcuts
  // section writes them on this system.
  const onMac = $derived(app.info?.platform === 'macos');
  const saveKeys = $derived(onMac ? '⌘S' : 'Ctrl+S');
  const formatKeys = $derived(onMac ? '⌘K ⌘F' : 'Ctrl+K Ctrl+F');
  // What the Language servers section says at the end of a row, for each
  // phase of a server (see `LspServer` in lib/ipc/types.ts). A server that
  // is installed and not running has nothing there.
  const SERVER_PHASES = {
    detecting: 'Looking…',
    missing: 'Not installed',
    found: '',
    starting: 'Starting…',
    loading: 'Reading the project…',
    ready: 'Running',
    failed: 'Failed',
  };
  const themes: [Settings['theme'], string][] = [
    ['system', 'Match the system'],
    ['light', 'Light'],
    ['dark', 'Dark'],
  ];

  const diffColours: [Settings['diffColours'], string][] = [
    ['red-green', 'Red and green'],
    ['blue-orange', 'Blue and orange'],
  ];

  // The Updates section. `checked` is what the check the user asked for
  // found: 'latest' if this app is the newest version, 'failed' if the
  // release could not be asked, and null before a check and when a newer
  // version was found, which the section shows by itself.
  let checked = $state<'latest' | 'failed' | null>(null);
  async function checkNow() {
    checked = null;
    const asked = await updater.check();
    if (!asked) checked = 'failed';
    else if (updater.status === 'idle') checked = 'latest';
  }
  const lastChecked = $derived(
    updater.lastCheckedAt == null
      ? 'not yet'
      : new Date(updater.lastCheckedAt).toLocaleTimeString([], {
          hour: '2-digit',
          minute: '2-digit',
        }),
  );

  // What the saved ignore patterns match in the open workspace. It is asked for
  // again whenever the Companion files section is shown or the patterns change.
  let ignoreCheck = $state<IgnoreCheck | null>(null);
  $effect(() => {
    const patterns = app.settings?.companionIgnore;
    if (section !== 'companions' || !patterns) return;
    ignoreCheck = null;
    api
      .companionsIgnoreCheck(patterns, [])
      .then((result) => {
        ignoreCheck = result;
      })
      .catch(() => {});
  });
</script>

<div
  class="scrim"
  role="presentation"
  onclick={(e) => {
    if (e.target === e.currentTarget) app.dialog = null;
  }}
>
  <div class="dialog settings" role="dialog" aria-labelledby="settings-title">
    <nav class="sections" aria-label="Settings sections">
      <h2 id="settings-title">Settings</h2>
      <div role="tablist" aria-orientation="vertical">
        {#each SECTIONS as [id, name] (id)}
          {#if GROUP_STARTS.has(id)}
            <div class="group-line" role="presentation"></div>
          {/if}
          <button
            class="section"
            class:on={section === id}
            role="tab"
            aria-selected={section === id}
            aria-controls="settings-pane"
            onclick={() => (section = id)}>{name}</button
          >
        {/each}
      </div>
    </nav>

    <div
      class="pane"
      id="settings-pane"
      role="tabpanel"
      aria-label={current[1]}
    >
      <h3>{current[1]}</h3>
      <p class="lead">{current[2]}</p>
      {#if app.settings}
        {@const s = app.settings}

        {#if section === 'agent'}
          <!-- One row for each agent: its name and its version. The path of its
               program, what is known about it and what it may change in a
               workspace are the label of the "ⓘ" at the end of the row, which
               is shown while the pointer is over it. The settings of the chosen
               agent, its model and whether it loads the user's own setup, are
               directly below its row. -->
          {#each app.agents as agent (agent.id)}
            {@const chosen = app.activeAgent?.id === agent.id}
            {@const about = [
              agent.ok ? agent.path : null,
              agent.note,
              agent.ok ? agent.limits : null,
            ]
              .filter(Boolean)
              .join('\n\n')}
            <div class="agent" class:off={!agent.ok}>
              <label class="agent-pick">
                <input
                  type="radio"
                  name="agent"
                  disabled={!agent.ok}
                  checked={chosen}
                  onchange={() => set('agent', agent.id)}
                />
                <span class="agent-name">{agent.name}</span>
                {#if agent.version}<span class="agent-version"
                    >{agent.version}</span
                  >{/if}
              </label>
              {#if !agent.ok}<span class="agent-missing">Not available</span
                >{/if}
              {#if about}<span
                  class="agent-about tip-end"
                  class:tip-up={aboutAbove}
                  role="img"
                  data-tip={about}
                  aria-label="About {agent.name}: {about}"
                  onmouseenter={placeAbout}>ⓘ</span
                >{/if}
            </div>
            {#if chosen && (agent.kind !== 'api' || agent.plainArgs?.length)}
              <div class="agent-own">
                {#if agent.kind !== 'api'}
                  <div class="agent-model">
                    <label for="set-model">Model</label>
                    <input
                      id="set-model"
                      class="input"
                      aria-label="Model for {agent.name}"
                      value={s.models[agent.id] ?? ''}
                      placeholder={agent.defaultModel
                        ? `default: ${agent.defaultModel}`
                        : "the agent's own default"}
                      spellcheck="false"
                      onchange={(e) =>
                        set('models', {
                          ...s.models,
                          [agent.id]: e.currentTarget.value.trim(),
                        })}
                    />
                  </div>
                {/if}
                {#if agent.plainArgs?.length}
                  <label class="check own-setup"
                    ><input
                      type="checkbox"
                      checked={s.agentCustomizations}
                      onchange={(e) =>
                        set('agentCustomizations', e.currentTarget.checked)}
                    />
                    <span
                      >Let {agent.name} load my own setup
                      <span class="why"
                        >· off: started with
                        <code>{agent.plainArgs.join(' ')}</code>, without {agent.plainNote ||
                          'the setup you made for it'}</span
                      ></span
                    ></label
                  >
                {/if}
              </div>
            {/if}
          {:else}
            <p class="lead">
              {app.agentsLoaded
                ? 'No agents are known to this version of the app.'
                : 'Looking for agents…'}
            </p>
          {/each}
          <button class="btn small rescan" onclick={() => app.loadAgents(true)}
            >Look for agents again</button
          >
        {:else if section === 'keys'}
          <ApiProviders />
        {:else if section === 'jobs'}
          <div class="field">
            <span class="label">Thinking effort</span>
            <div class="seg">
              {#each efforts as [value, label]}<button
                  class="btn"
                  class:on={s.effort === value}
                  onclick={() => set('effort', value)}>{label}</button
                >{/each}
            </div>
            <div class="why">
              How long the model thinks before it draws. Higher effort takes
              longer and costs more. Automatic uses low effort for a blueprint
              and medium for a film.
            </div>
          </div>
          <div class="field">
            <label for="set-budget">Spending limit per job (US dollars)</label>
            <input
              id="set-budget"
              class="input"
              type="number"
              min="0"
              step="0.5"
              value={s.maxBudgetUsd ?? ''}
              placeholder="none"
              onchange={(e) =>
                set(
                  'maxBudgetUsd',
                  e.currentTarget.value === ''
                    ? null
                    : Math.max(0, Number(e.currentTarget.value)),
                )}
            />
            <div class="why">
              Applies to agents that can enforce a limit. Leave empty for no
              limit.
            </div>
          </div>
          <div class="field">
            <label for="set-fix">Fix rounds</label>
            <input
              id="set-fix"
              class="input"
              type="number"
              min="0"
              max="6"
              value={s.maxFixIterations}
              onchange={(e) =>
                set(
                  'maxFixIterations',
                  Math.min(
                    6,
                    Math.max(0, Math.round(Number(e.currentTarget.value)) || 0),
                  ),
                )}
            />
            <div class="why">
              How many times a result that fails its checks is sent back to the
              agent before you are asked. A round that only repairs a result
              that could not be built or drawn is not counted, once per job.
            </div>
          </div>
        {:else if section === 'films'}
          <div class="field">
            <span class="label">Length of new films</span>
            <div class="seg">
              {#each lengths as [value, label]}<button
                  class="btn"
                  class:on={s.filmLength === value}
                  onclick={() => set('filmLength', value)}>{label}</button
                >{/each}
            </div>
          </div>
          <label class="check"
            ><input
              type="checkbox"
              checked={s.soundOnByDefault}
              onchange={(e) => set('soundOnByDefault', e.currentTarget.checked)}
            />
            <span
              >Start films with sound on
              <div class="why">Films start muted unless this is on.</div></span
            ></label
          >
          <div class="field">
            <label for="set-speed">Base playback speed</label>
            <input
              id="set-speed"
              class="input"
              type="number"
              min="0.3"
              max="1"
              step="0.05"
              value={s.basePlaybackSpeed}
              onchange={(e) =>
                set(
                  'basePlaybackSpeed',
                  Math.min(
                    1,
                    Math.max(0.3, Number(e.currentTarget.value) || 0.6),
                  ),
                )}
            />
            <div class="why">
              How fast new films run between explanations. 0.6 is easy to
              follow. The speed control under a film multiplies this.
            </div>
          </div>
        {:else if section === 'companions'}
          <div class="field">
            <label for="set-companions">Most companion files</label>
            <input
              id="set-companions"
              class="input"
              type="number"
              min="1"
              max="40"
              value={s.maxCompanionFiles}
              onchange={(e) =>
                set(
                  'maxCompanionFiles',
                  Math.min(
                    40,
                    Math.max(
                      1,
                      Math.round(Number(e.currentTarget.value)) || 12,
                    ),
                  ),
                )}
            />
            <div class="why">
              The most files an Animate job reads besides the file itself.
            </div>
          </div>
          <div class="field">
            <label for="set-ignore">Never suggest these files and folders</label
            >
            <textarea
              id="set-ignore"
              class="input patterns"
              rows="8"
              spellcheck="false"
              autocomplete="off"
              placeholder={'vendor/\n/internal/generated/\n*.pb.go'}
              value={s.companionIgnore.join('\n')}
              onchange={(e) =>
                set('companionIgnore', parsePatterns(e.currentTarget.value))}
            ></textarea>
            <div class="why">
              One pattern per line, written like a line of a <code
                >.gitignore</code
              > file. The list applies to every workspace.
            </div>
            <ul class="why forms">
              <li>
                <code>vendor/</code> every folder named vendor, with everything in
                it
              </li>
              <li>
                <code>/internal/generated/</code> that one folder, counted from the
                top of the workspace
              </li>
              <li><code>*.pb.go</code> every file whose name ends that way</li>
              <li>
                <code>!vendor/ours/</code> an exception to an earlier line
              </li>
            </ul>
            {#if ignoreCheck}
              {#if ignoreCheck.invalid.length}<div class="why warn">
                  Cannot be read as a pattern, and matches nothing: {#each ignoreCheck.invalid as bad}<code
                      >{bad}</code
                    >{' '}{/each}
                </div>{/if}
              {#if app.workspace}<div class="why matched">
                  These patterns match {ignoreCheck.matched} code file{ignoreCheck.matched ===
                  1
                    ? ''
                    : 's'} in {app.workspace.name}{ignoreCheck.examples.length
                    ? ', for example ' +
                      ignoreCheck.examples.slice(0, 2).join(' and ')
                    : ''}.
                </div>{/if}
            {/if}
            <div class="why">
              A file you add by name in the Animate dialog is used even when a
              pattern matches it. The Animate dialog can also add to this list:
              use “Ignore always…” next to a suggested file.
            </div>
          </div>
        {:else if section === 'editor'}
          <div class="field">
            <span class="label">Tab size</span>
            <div class="seg">
              {#each TAB_SIZES as size (size)}<button
                  class="btn"
                  class:on={tabSizeOf(s.tabSize) === size}
                  aria-pressed={tabSizeOf(s.tabSize) === size}
                  onclick={() => set('tabSize', size)}>{size}</button
                >{/each}
            </div>
            <div class="why">
              How many characters wide a tab is drawn in the source view and in
              the changes of a file. It is also how many spaces the Tab key puts
              in when it indents with spaces.
            </div>
          </div>
          <div class="field">
            <span class="label">Indent with</span>
            <div class="seg">
              {#each indents as [value, label] (value)}<button
                  class="btn"
                  class:on={s.indentWith === value}
                  aria-pressed={s.indentWith === value}
                  onclick={() => set('indentWith', value)}>{label}</button
                >{/each}
            </div>
            <div class="why">
              What the Tab key puts in: spaces up to the next tab stop, or one
              tab character.
            </div>
          </div>
          <label class="check"
            ><input
              type="checkbox"
              checked={s.detectIndent}
              onchange={(e) => set('detectIndent', e.currentTarget.checked)}
            />
            <span
              >Use the indentation of the file
              <div class="why">
                The Tab key puts in what the file you are changing is indented
                with. “Indent with” and the number of spaces then count only for
                a file that has no indented line. With this off, they count for
                every file.
              </div></span
            ></label
          >
          <div class="field">
            <span class="label">Line endings</span>
            <div class="seg">
              {#each lineEndings as [value, label] (value)}<button
                  class="btn"
                  class:on={s.lineEnding === value}
                  aria-pressed={s.lineEnding === value}
                  onclick={() => set('lineEnding', value)}>{label}</button
                >{/each}
            </div>
            <div class="why">
              A file whose lines all end the same way is saved with that ending.
              This choice is for a file that has both kinds of line ending, or
              none. “As git is set up” reads
              <code>.gitattributes</code>, <code>core.autocrlf</code> and
              <code>core.eol</code>. Where git says nothing, the file gets the
              ending most of its lines have.
            </div>
          </div>
          <div class="field">
            <span class="label">Margin columns</span>
            {#each marginRows as margin, i (i)}
              <div class="margin-row" role="group" aria-label="Margin {i + 1}">
                <input
                  class="input"
                  type="number"
                  min="0"
                  step="1"
                  aria-label="Column"
                  value={margin.column || ''}
                  placeholder="none"
                  onchange={(e) =>
                    changeMargin(i, {
                      column: Math.max(
                        0,
                        Math.round(Number(e.currentTarget.value)) || 0,
                      ),
                    })}
                />
                <div class="seg">
                  {#each marginStyles as [value, label] (value)}<button
                      class="btn"
                      class:on={margin.style === value}
                      aria-pressed={margin.style === value}
                      onclick={() => changeMargin(i, { style: value })}
                      >{label}</button
                    >{/each}
                </div>
                <div class="margin-colours" role="group" aria-label="Colour">
                  {#each marginColours as [value, label, variable] (label)}<button
                      class="menu-swatch"
                      class:chosen={margin.colour === value}
                      aria-pressed={margin.colour === value}
                      aria-label={label}
                      title={label}
                      style:--swatch="var({variable})"
                      onclick={() => changeMargin(i, { colour: value })}
                    ></button>{/each}
                </div>
                {#if marginRows.length > 1}<button
                    class="tb-btn"
                    aria-label="Remove margin {i + 1}"
                    title="Remove"
                    onclick={() =>
                      set(
                        'margins',
                        marginRows.filter((_, other) => other !== i),
                      )}><Icon name="close" /></button
                  >{/if}
              </div>
            {/each}
            <button
              class="btn small margin-add"
              disabled={marginRows.length >= MOST_MARGINS}
              onclick={() => set('margins', [...marginRows, NEW_MARGIN])}
              >Add another margin</button
            >
            <div class="why">
              The source view and the changes of a file draw a thin line after
              this many characters, for example 80, to show where that column
              is. Leave the column empty for no line. There can be up to {MOST_MARGINS}
              margins.
            </div>
          </div>
          <label class="check"
            ><input
              type="checkbox"
              checked={s.trimTrailingWhitespace}
              onchange={(e) =>
                set('trimTrailingWhitespace', e.currentTarget.checked)}
            />
            <span
              >Trim trailing whitespace on save
              <div class="why">
                Saving a file first removes the spaces and tabs at the end of
                every line of it, also of the lines you did not change. Undo
                brings them back.
              </div></span
            ></label
          >
        {:else if section === 'servers'}
          <!-- One row for each family of languages: its name, the server
               that was found for it with its version, and how far that
               server is. The path of the program, and why a server
               failed or is not used for a file, are the label of the "ⓘ"
               at the end of the row. -->
          {#each lsp.servers as server (server.family)}
            {@const about = [server.path, server.detail]
              .filter(Boolean)
              .join('\n\n')}
            <div class="agent" class:off={server.phase === 'missing'}>
              <span class="agent-pick server-row">
                <span class="agent-name">{server.label}</span>
                {#if server.server}<span class="agent-version"
                    >{server.server} · {server.version ??
                      'version unknown'}</span
                  >{/if}
              </span>
              {#if SERVER_PHASES[server.phase]}<span class="agent-missing"
                  >{SERVER_PHASES[server.phase]}</span
                >{/if}
              {#if about}<span
                  class="agent-about tip-end"
                  class:tip-up={aboutAbove}
                  role="img"
                  data-tip={about}
                  aria-label="About the server for {server.label}: {about}"
                  onmouseenter={placeAbout}>ⓘ</span
                >{/if}
            </div>
          {:else}
            <p class="server-note">
              Open a folder to see its language servers.
            </p>
          {/each}
          <p class="server-note">
            Codjiva does not install language servers. Install one yourself, and
            it is found when the folder is opened.
          </p>
        {:else if section === 'formatters'}
          <!-- One row for each family of languages: its name, the
               formatter that is used for it with its version, and the
               switch that formats a file of the family when it is saved.
               A family with more than one installed formatter has a list
               to pick one from. The path of the program is the label of
               the "ⓘ" at the end of the row. -->
          {#each formats.families as family (family.family)}
            {@const used = formats.picked(family, s)}
            <div class="agent" class:off={!used}>
              <span class="agent-pick server-row">
                <span class="agent-name">{family.label}</span>
                {#if family.formatters.length > 1}
                  <select
                    class="format-pick"
                    aria-label="Formatter for {family.label}"
                    value={used?.name}
                    onchange={(e) =>
                      set('formatters', {
                        ...s.formatters,
                        [family.family]: e.currentTarget.value,
                      })}
                  >
                    {#each family.formatters as one (one.name)}
                      <option value={one.name}>{one.name}</option>
                    {/each}
                  </select>
                {/if}
                {#if used}<span class="agent-version"
                    >{used.name} · {used.version ?? 'version unknown'}</span
                  >{/if}
              </span>
              {#if used}
                <label class="format-save">
                  <input
                    type="checkbox"
                    checked={s.formatOnSave.includes(family.family)}
                    onchange={(e) =>
                      set(
                        'formatOnSave',
                        withFamily(
                          s.formatOnSave,
                          family.family,
                          e.currentTarget.checked,
                        ),
                      )}
                  />
                  Format on save
                </label>
                <span
                  class="agent-about tip-end"
                  class:tip-up={aboutAbove}
                  role="img"
                  data-tip={used.program}
                  aria-label="About the formatter for {family.label}: {used.program}"
                  onmouseenter={placeAbout}>ⓘ</span
                >
              {:else}
                <span class="agent-missing">Not installed</span>
              {/if}
            </div>
          {:else}
            <p class="server-note">
              {#if formats.looking}
                Looking for formatters…
              {:else}
                Open a folder to see its formatters.
              {/if}
            </p>
          {/each}
          <p class="server-note">
            Codjiva does not install formatters. Install one yourself, and it is
            found when the folder is opened.
          </p>
          <p class="server-note">
            With "Format on save" on, saving a file of that language with
            {saveKeys} formats it first. {formatKeys} formats the selected lines,
            or the whole file when nothing is selected, whether "Format on save" is
            on or off.
          </p>
        {:else if section === 'logs'}
          <LogSyntaxSettings />
        {:else if section === 'appearance'}
          <div class="field">
            <span class="label">Theme</span>
            <div class="seg">
              {#each themes as [value, label]}<button
                  class="btn"
                  class:on={s.theme === value}
                  aria-pressed={s.theme === value}
                  onclick={() => set('theme', value)}>{label}</button
                >{/each}
            </div>
            <div class="why">
              The colours of the window, and of the blueprints and films shown
              in it. A blueprint or a film made by an earlier version of the app
              stays dark until it is made again. An exported film is dark.
            </div>
          </div>
          <div class="field">
            <span class="label">Text size</span>
            <div class="seg">
              {#each TEXT_SIZES as size (size.code)}<button
                  class="btn"
                  class:on={codeSize === size.code}
                  aria-pressed={codeSize === size.code}
                  onclick={() => set('codeFontSize', size.code)}
                  >{size.name}</button
                >{/each}
            </div>
            <div class="why">
              The size of the text in the sidebar, in the source view and in the
              panel on the right.
            </div>
          </div>
          <div class="field">
            <span class="label">Diff colours</span>
            <div class="seg">
              {#each diffColours as [value, label] (value)}<button
                  class="btn"
                  class:on={s.diffColours === value}
                  aria-pressed={s.diffColours === value}
                  onclick={() => set('diffColours', value)}>{label}</button
                >{/each}
            </div>
            <div class="why">
              The colours of removed and added lines in the diff view. Choose
              blue and orange if red and green are hard to tell apart: added
              lines are then blue and removed lines are orange.
            </div>
          </div>
        {:else if section === 'remote'}
          <div class="field">
            <label for="set-remote-keep">Hours to go on without you</label>
            <input
              id="set-remote-keep"
              class="input"
              type="number"
              min="0"
              value={s.remoteKeepHours}
              onchange={(e) =>
                set(
                  'remoteKeepHours',
                  Math.max(0, Math.round(Number(e.currentTarget.value)) || 0),
                )}
            />
            <div class="why">
              When the connection to a remote machine is lost, terminals,
              commands and jobs go on there for this long, and you find them
              again when the connection is back. With 0 they end at once. They
              also end when you close the folder.
            </div>
          </div>
        {:else if section === 'shortcuts'}
          <!-- The list is lib/shortcuts.ts. Each line shows the keys of the
               system the app runs on. -->
          {@const mac = app.info?.platform === 'macos'}
          <label class="check vim-keys"
            ><input
              type="checkbox"
              checked={s.vimKeys}
              onchange={(e) => set('vimKeys', e.currentTarget.checked)}
            />
            <span
              >Vim keys
              <div class="why">
                Move through the source view and change its text with the keys
                of the Vim editor. The group "Vim keys" below lists them. Every
                other key of the app works as before.
              </div></span
            >
          </label>
          {#each SHORTCUT_GROUPS as group (group.title)}
            <section class="keys-group" aria-label={group.title}>
              <h4>{group.title}</h4>
              {#if group.note}<p class="why">{group.note}</p>{/if}
              <dl>
                {#each group.shortcuts as one (one.does)}
                  <div class="keys-row">
                    <dt>{one.does}</dt>
                    <dd>
                      {#each mac ? one.mac : one.other as keys (keys)}
                        <kbd>{keys}</kbd>
                      {/each}
                    </dd>
                  </div>
                {/each}
              </dl>
            </section>
          {/each}
        {:else if section === 'experimental'}
          <label class="check"
            ><input
              type="checkbox"
              checked={s.diffScrollAsOne}
              onchange={(e) => set('diffScrollAsOne', e.currentTarget.checked)}
            />
            <span
              >Scroll the two columns of the diff view as one
              <div class="why">
                Off: each column scrolls by itself and the other one follows it.
              </div></span
            >
          </label>
        {:else if section === 'updates'}
          <div class="field">
            <span class="label">This version</span>
            <div class="update-row">
              {#if updater.status === 'ready'}
                <span>Version {updater.version} is installed.</span>
                <button class="btn primary" onclick={() => updater.relaunch()}
                  >Restart to use it</button
                >
              {:else if updater.status === 'downloading'}
                <span
                  >Downloading version {updater.version} · {updater.progress}%</span
                >
              {:else if updater.status === 'available'}
                <span>Version {updater.version} is available.</span>
                <button class="btn primary" onclick={() => updater.install()}
                  >Download and install</button
                >
              {:else}
                <span>Codjiva {app.info?.version}</span>
                <button
                  class="btn"
                  disabled={updater.status === 'checking'}
                  onclick={checkNow}
                  >{updater.status === 'checking'
                    ? 'Checking…'
                    : 'Check for updates'}</button
                >
                {#if checked === 'latest'}<span class="update-note"
                    >This is the newest version.</span
                  >{/if}
              {/if}
            </div>
            {#if updater.status === 'error'}
              <div class="why warn">
                {updater.version
                  ? 'The update could not be installed.'
                  : 'The check failed.'}
                {updater.error}
                <button class="link" onclick={() => api.openReleases()}
                  >Open the downloads page</button
                >
              </div>
            {/if}
            {#if updater.notes && updater.status !== 'idle'}
              <div class="why notes">{updater.notes}</div>
            {/if}
            <div class="why">
              Last checked: {lastChecked}. Codjiva asks GitHub for the newest
              release, downloads the installer for this system when you say so,
              and checks its signature before it installs it.
            </div>
          </div>
          <label class="check"
            ><input
              type="checkbox"
              checked={s.checkForUpdates}
              onchange={(e) => set('checkForUpdates', e.currentTarget.checked)}
            />
            <span
              >Look for updates automatically
              <div class="why">
                A few seconds after the app starts, and every two hours while it
                is open. With this off, Codjiva looks only when you click the
                button above.
              </div></span
            ></label
          >
        {/if}
      {/if}
    </div>

    <div class="foot">
      <span class="pill version"
        >{app.info?.name}
        {app.info?.version} · runtime {app.info?.runtimeVersion}</span
      ><span class="saved">Changes are saved as you make them.</span><button
        class="btn small primary"
        onclick={() => (app.dialog = null)}>Done</button
      >
    </div>
  </div>
</div>

<style>
  /* The dialog has a fixed size so that it does not change shape from one
     section to the next. The list of sections is the left column over the full
     height. The right column holds the chosen section, which scrolls, and the
     bar with the Done button under it. */
  .dialog.settings {
    width: min(860px, 94vw);
    height: min(660px, 88vh);
    max-height: none;
    padding: 0;
    overflow: hidden;
    display: grid;
    grid-template-columns: 200px minmax(0, 1fr);
    grid-template-rows: minmax(0, 1fr) auto;
  }
  .sections {
    grid-row: 1 / 3;
    padding: 20px 10px;
    background: var(--shell-window);
    border-right: 1px solid var(--shell-border-soft);
    overflow: auto;
  }
  .sections h2 {
    margin: 0 0 14px;
    padding: 0 12px;
    font-size: 18px;
  }
  .sections [role='tablist'] {
    display: grid;
    gap: 2px;
  }
  /* The line between two groups of sections. */
  .group-line {
    height: 1px;
    margin: 6px 10px;
    background: var(--shell-border-soft);
  }
  .section {
    height: 32px;
    padding: 0 10px;
    border: 0;
    border-left: 2px solid transparent;
    border-radius: 0;
    background: none;
    font: inherit;
    color: var(--shell-text-2);
    text-align: left;
  }
  .section:hover {
    background: var(--shell-button);
    color: var(--second);
  }
  .section.on {
    background: var(--shell-button);
    border-left-color: var(--main);
    color: var(--second);
    font-weight: 700;
  }
  .pane {
    padding: 20px 24px;
    overflow: auto;
  }
  .pane h3 {
    margin: 0 0 4px;
    font-size: 16px;
    color: var(--second);
  }
  .pane .seg {
    flex-wrap: wrap;
  }
  /* A row of the Agent section: the radio button, the name and the
     version of an agent on one line, and at its right end "Not available"
     for an agent that was not found and the "ⓘ" whose label tells more
     about the agent. */
  .agent {
    display: flex;
    align-items: center;
    gap: 10px;
    border-bottom: 1px solid var(--shell-border-soft);
  }
  .agent-pick {
    display: flex;
    align-items: baseline;
    gap: 10px;
    flex: 1;
    min-width: 0;
    padding: 7px 0;
    cursor: pointer;
  }
  .agent.off .agent-pick {
    opacity: 0.6;
    cursor: default;
  }
  /* A row of the Language servers section has nothing to choose. */
  .server-row {
    cursor: default;
  }
  /* The list that picks the formatter of a family, in a row of the
     Formatters section. */
  .format-pick {
    font: inherit;
    font-size: calc(12px * var(--ui-scale));
  }
  /* The switch "Format on save" at the end of a row of the Formatters
     section. It keeps its words on one line. */
  .format-save {
    display: flex;
    align-items: center;
    gap: 6px;
    flex: none;
    font-size: calc(11px * var(--ui-scale));
    white-space: nowrap;
    cursor: pointer;
  }
  /* The sentences under the rows of the Language servers section and of
     the Formatters section. */
  .server-note {
    margin: 10px 0 0;
    font-size: calc(11px * var(--ui-scale));
    line-height: 1.5;
    color: var(--muted);
  }
  .agent-name {
    flex: none;
  }
  .agent-version,
  .agent-missing {
    font-size: calc(11px * var(--ui-scale));
    color: var(--muted);
  }
  .agent-version {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .agent-missing {
    flex: none;
  }
  .agent-about {
    flex: none;
    padding: 0 2px;
    color: var(--muted);
    cursor: help;
  }
  .agent-about:hover {
    color: var(--second);
  }
  /* The label of an "ⓘ" is several sentences long. It is as wide as its
     longest line, up to 340px, and keeps the blank lines between its
     parts. A path without spaces wraps at any character. */
  .agent-about[data-tip]::after {
    width: max-content;
    max-width: 340px;
    white-space: pre-line;
    overflow-wrap: anywhere;
    text-align: left;
  }
  /* The settings of the chosen agent, below its row and in line with its
     name. */
  .agent-own {
    display: grid;
    gap: 8px;
    padding: 8px 0 10px 28px;
    border-bottom: 1px solid var(--shell-border-soft);
  }
  .agent-model {
    display: grid;
    grid-template-columns: max-content minmax(0, 1fr);
    align-items: center;
    gap: 10px;
  }
  .check.own-setup {
    padding: 0;
    border-bottom: 0;
  }
  /* The "Look for agents again" button, below the last option of the Agent
     section. */
  .rescan {
    margin-top: 12px;
  }
  .patterns {
    width: 100%;
    resize: vertical;
    line-height: 1.6;
    min-height: 120px;
  }
  .forms {
    margin: 0;
    padding-left: 18px;
    display: grid;
    gap: 2px;
  }
  .why.warn {
    color: var(--main);
  }
  .why.matched {
    color: var(--shell-text-2);
  }
  /* The Updates section: the version, the button for the next step, and a
     short note after a check, on one line. */
  .update-row {
    display: flex;
    align-items: center;
    gap: 12px;
    flex-wrap: wrap;
  }
  .update-note {
    color: var(--shell-text-2);
  }
  /* The text of a release keeps its own line breaks. */
  .why.notes {
    white-space: pre-wrap;
    max-height: 120px;
    overflow: auto;
  }
  /* The tick box that turns the Vim keys on, above the groups of the
     Keyboard shortcuts section. */
  .check.vim-keys {
    margin-bottom: 16px;
  }
  /* The Keyboard shortcuts section: groups of lines under a heading. Each
     line has what the keys do on the left and the keys on the right, each
     combination of keys in a box of its own. A thin line divides two lines
     of a group. */
  .keys-group {
    margin-bottom: 18px;
  }
  .keys-group h4 {
    margin: 0 0 4px;
    font-size: 11px;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: var(--shell-text-2);
  }
  .keys-group dl {
    margin: 0;
  }
  .keys-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 16px;
    min-height: 30px;
    padding: 3px 0;
    border-top: 1px solid var(--shell-border-soft);
  }
  .keys-row dt {
    color: var(--ink);
  }
  .keys-row dd {
    flex: none;
    margin: 0;
    display: flex;
    gap: 6px;
  }
  .keys-row kbd {
    padding: 2px 7px;
    border: 1px solid var(--shell-border);
    border-radius: 5px;
    background: var(--shell-button);
    font: inherit;
    font-size: 12px;
    color: var(--second);
    white-space: nowrap;
  }
  .link {
    border: 0;
    padding: 0;
    background: none;
    font: inherit;
    color: var(--accent);
    text-decoration: underline;
    cursor: pointer;
  }
  .foot {
    grid-column: 2;
    margin: 0;
    padding: 12px 24px;
    border-top: 1px solid var(--shell-border-soft);
  }
  .saved {
    font-size: 11px;
    color: var(--muted);
  }
</style>
