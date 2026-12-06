<script lang="ts">
  import { api, type LogFields, type LogSpan, type WatchState } from '$lib/ipc';
  import { MARK_PARTS, paintLook } from '$lib/line-paint';
  import { nextSearchTicket } from '$lib/source-file';
  import { app } from '$lib/state/app.svelte';
  import { logView } from '$lib/state/log-view.svelte';
  import { watches } from '$lib/state/watches.svelte';
  import { formatBytes } from '$lib/tree';
  import { untrack } from 'svelte';
  import Icon from './Icon.svelte';

  // The "Info" section of the panel beside the source view, for a file
  // the user treats as a log. SourcePanel.svelte shows it in the place
  // where a source file has "References". It has five parts.
  //   - "Overview": how many lines and bytes the file has, when its first
  //     and its last entry were written, and its syntax.
  //   - "Levels": how many lines the syntax paints as errors and as
  //     warnings, where in the file they are, and the last of each.
  //   - "Watches": the patterns the app looks for in this file, also
  //     while the file is not on screen (lib/state/watches.svelte.ts).
  //   - "Fields": what each field of the entries holds. The `record`
  //     part of the syntax divides an entry into fields.
  //   - "Rules": how many lines each rule of the syntax colours.
  //
  // Where the numbers come from.
  //   - The log view on screen (LargeSourceView.svelte) tells this panel
  //     which file it shows, its size, its syntax and its errors and
  //     warnings, through `logView.shown`. This panel does not ask the
  //     core for them a second time.
  //   - The fields and the two times are asked of the core here
  //     (`api.logFields`, `api.logSpan`), and only while this panel is on
  //     screen. While the file grows they are asked again at most once a
  //     second, and the core then reads only the lines that were added.
  //   - The watches come from the `watches` store, which the core tells
  //     what it found.
  //
  // What a click does. The buttons of this panel change the log view
  // through `logView.actions`: they filter its lines, open its table with
  // a filter, or show one of its lines.

  const shown = $derived(logView.shown);
  const syntax = $derived(shown?.syntax ?? null);
  const marks = $derived(shown?.marks ?? null);

  // What `api.logFields` and `api.logSpan` said of the file on screen.
  // `fieldsProblem` is why the fields cannot be read.
  let fields = $state.raw<LogFields | null>(null);
  let span = $state.raw<LogSpan | null>(null);
  let fieldsProblem = $state('');

  // The file and the syntax the fields are asked for. It is empty for a
  // syntax without a `record` part, which has no fields.
  const fieldsKey = $derived(
    shown && syntax?.hasRecord
      ? `${shown.relPath}\n${syntax.id}\n${syntax.version}`
      : '',
  );

  // The asking of the core for the fields.
  //   - `ticket` is the number given to `api.logFields`. It is a new one
  //     for another file or another syntax, so that the core stops
  //     reading for the one before.
  //   - `running` is the `fieldsKey` the core is reading for now, or
  //     empty.
  //   - `again` is true when the file grew while the core was reading.
  //   - `at` is when the core was last asked, and `timer` the timer that
  //     asks it the next time.
  //   - `bytes` is the size the file had when the core was last asked.
  const asking = {
    ticket: 0,
    running: '',
    again: false,
    at: 0,
    timer: 0,
    bytes: -1,
  };
  // The least time between two questions for the same file, in
  // milliseconds.
  const ASK_EVERY = 1000;

  function ask() {
    asking.timer = 0;
    const key = fieldsKey;
    const now = logView.shown;
    if (!key || !now?.syntax) return;
    // One question at a time for a file. A second one waits for the
    // answer of the first.
    if (asking.running === key) return void (asking.again = true);
    asking.running = key;
    asking.again = false;
    asking.at = performance.now();
    asking.bytes = now.bytes;
    const { relPath, stamp } = now;
    const id = now.syntax.id;
    Promise.all([
      api.logFields(relPath, stamp, id, asking.ticket),
      api.logSpan(relPath, stamp, id),
    ])
      .then(([counted, times]) => {
        if (key !== fieldsKey) return;
        if (counted.done) fields = counted;
        span = times;
        fieldsProblem = '';
      })
      .catch((error) => {
        if (key !== fieldsKey) return;
        fieldsProblem =
          error && typeof error === 'object' && 'message' in error
            ? String(error.message)
            : String(error);
      })
      .finally(() => {
        if (asking.running !== key) return;
        asking.running = '';
        if (asking.again) askLater();
      });
  }
  // Asks once `ASK_EVERY` has passed since the last question.
  function askLater() {
    if (asking.timer) return;
    const wait = ASK_EVERY - (performance.now() - asking.at);
    asking.timer = window.setTimeout(ask, Math.max(0, wait));
  }
  // Another file or another syntax: what was counted is dropped, and the
  // core is asked at once.
  $effect(() => {
    const key = fieldsKey;
    untrack(() => {
      fields = null;
      span = null;
      fieldsProblem = '';
      window.clearTimeout(asking.timer);
      asking.timer = 0;
      asking.ticket = nextSearchTicket();
      if (key) ask();
    });
  });
  // The file grew: the core is asked again, at most once every
  // `ASK_EVERY`.
  $effect(() => {
    const bytes = shown?.bytes;
    if (fieldsKey && bytes != null && bytes !== asking.bytes) untrack(askLater);
  });
  $effect(() => () => window.clearTimeout(asking.timer));

  const count = (number: number) => number.toLocaleString('en-US');
  // A number of a field, with at most three digits after the point.
  const number = (value: number) =>
    value.toLocaleString('en-US', { maximumFractionDigits: 3 });
  // A length of time in words, such as "2 h 14 min".
  function lengthOf(ms: number): string {
    const seconds = Math.round(Math.abs(ms) / 1000);
    if (seconds < 60) return `${seconds} s`;
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return `${minutes} min ${seconds % 60} s`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `${hours} h ${minutes % 60} min`;
    return `${Math.floor(hours / 24)} d ${hours % 24} h`;
  }

  // The parts of the file that hold an error or a warning, for the strip
  // under the two numbers: how far along the file each part is in percent,
  // its kind, and its first line. `LogMarks.parts` divides the file into
  // `MARK_PARTS` parts of the same number of lines.
  const levelParts = $derived(
    (marks?.parts ?? []).map(([part, kind]) => ({
      left: (part / MARK_PARTS) * 100,
      kind,
      line: Math.ceil((part * (shown?.lines ?? 0)) / MARK_PARTS) + 1,
    })),
  );

  // The watches of the file on screen.
  const mine = $derived(watches.of(shown?.relPath ?? null));
  // The watch the user is writing.
  let watchQuery = $state('');
  let watchName = $state('');
  let watchRegex = $state(false);
  let watchCase = $state(false);
  async function addWatch() {
    if (!shown || watchQuery === '') return;
    try {
      await watches.add(shown.relPath, {
        name: watchName,
        query: watchQuery,
        regex: watchRegex,
        matchCase: watchCase,
      });
      watchQuery = '';
      watchName = '';
    } catch (error) {
      app.fail(error);
    }
  }
  // Shows the lines a watch found in the log view, and says that the
  // user has looked at the watch.
  function openWatch(watch: WatchState) {
    if (!shown || watch.problem) return;
    logView.actions?.filter(watch);
    void watches.seen(shown.relPath, watch.id).catch(() => {});
  }
  function removeWatch(watch: WatchState) {
    if (!shown) return;
    void watches
      .remove(shown.relPath, watch.id)
      .catch((error) => app.fail(error));
  }

  // The fields whose list of values the user opened to its full length.
  // A list shows `FEW_VALUES` values before that. A field in which no
  // value is there twice, such as a time or a message, has no list: every
  // value would be shown with the number 1.
  const FEW_VALUES = 5;
  let opened = $state<Record<string, boolean>>({});
</script>

{#if !shown}
  <p class="li-hint">Reading the file…</p>
{:else}
  <div class="log-info">
    <section class="li-part" aria-label="Overview">
      <h5>Overview</h5>
      <dl class="li-facts">
        <dt>Lines</dt>
        <dd>{count(shown.lines)}</dd>
        <dt>Size</dt>
        <dd>{formatBytes(shown.bytes)}</dd>
        {#if fields}
          <dt>Entries</dt>
          <dd>{count(fields.entries)}</dd>
        {/if}
        {#if span?.field}
          <dt>First entry</dt>
          <dd class="mono">{span.first ?? '—'}</dd>
          <dt>Last entry</dt>
          <dd class="mono">{span.last ?? '—'}</dd>
          {#if span.firstMs != null && span.lastMs != null}
            <dt>Covers</dt>
            <dd>{lengthOf(span.lastMs - span.firstMs)}</dd>
          {/if}
        {/if}
        <dt>Syntax</dt>
        <dd>{syntax?.name ?? 'No syntax'}</dd>
      </dl>
    </section>

    {#if !syntax}
      <p class="li-hint">
        Choose a syntax for this file, with the syntax button above its lines,
        to see its levels, its fields and its rules.
      </p>
    {:else}
      <section class="li-part" aria-label="Levels">
        <h5>Levels</h5>
        {#if !marks}
          <p class="li-hint">Counting…</p>
        {:else if marks.errors + marks.warnings === 0}
          <p class="li-hint">
            No line is painted as an error or as a warning by this syntax.
          </p>
        {:else}
          <div class="li-levels">
            {#each [['error', marks.errors, 'error', 'errors'], ['warn', marks.warnings, 'warning', 'warnings']] as const as [kind, lines, one, many] (kind)}
              {@const on = shown.levels.includes(kind)}
              <button
                class="log-level lp lp-{kind}"
                class:on
                aria-pressed={on}
                aria-label="Show only the {many}"
                disabled={lines === 0 && !on}
                onclick={() => logView.actions?.toggleLevel(kind)}
                >{count(lines)} {lines === 1 ? one : many}</button
              >
            {/each}
          </div>
          <!-- Where in the file the errors and the warnings are. The left
               end is the first line. A click shows that part of the
               file. -->
          <div class="li-strip" aria-label="Where they are in the file">
            {#each levelParts as part (part.left)}
              <button
                class="li-strip-tick lp lp-{part.kind}"
                style:left="{part.left}%"
                aria-label="Show line {part.line}"
                onclick={() => logView.actions?.showLine(part.line)}
              ></button>
            {/each}
          </div>
          <dl class="li-facts">
            {#each [['Last error', marks.lastError], ['Last warning', marks.lastWarning]] as const as [label, line] (label)}
              {#if line != null}
                <dt>{label}</dt>
                <dd>
                  <button
                    class="li-link"
                    onclick={() => logView.actions?.showLine(line)}
                    >line {count(line)}</button
                  >
                </dd>
              {/if}
            {/each}
          </dl>
        {/if}
      </section>
    {/if}

    <section class="li-part" aria-label="Watches">
      <h5>Watches</h5>
      {#each mine as watch (watch.id)}
        <div class="li-watch" class:fresh={watch.fresh > 0}>
          <button
            class="li-watch-open"
            aria-label="Show the lines of the watch {watch.name}"
            disabled={!!watch.problem}
            onclick={() => openWatch(watch)}
          >
            <span class="li-watch-name">{watch.name}</span>
            {#if watch.fresh > 0}
              {#key watch.fresh}
                <span class="li-watch-new">{count(watch.fresh)} new</span>
              {/key}
            {/if}
            <span class="li-watch-total"
              >{watch.reading ? 'reading…' : count(watch.total)}</span
            >
          </button>
          <button
            class="tb-btn"
            aria-label="Remove the watch {watch.name}"
            title="Remove"
            onclick={() => removeWatch(watch)}
            ><Icon name="close" size={10} /></button
          >
          {#if watch.problem}
            <div class="li-watch-problem">{watch.problem}</div>
          {:else}
            {#if watch.name !== watch.query}
              <span class="li-watch-query">{watch.query}</span>
            {/if}
            {#if watch.lastLine != null}
              {@const line = watch.lastLine}
              <button
                class="li-watch-last"
                aria-label="Show line {line}"
                onclick={() => logView.actions?.showLine(line)}
                ><span class="li-watch-line">{count(line)}</span>
                {watch.lastText}</button
              >
            {/if}
          {/if}
        </div>
      {:else}
        <p class="li-hint">
          A watch looks for a text in this file, also while another file is on
          screen, and shows a dot on the file when a new line holds it.
        </p>
      {/each}
      <form
        class="li-watch-add"
        onsubmit={(event) => {
          event.preventDefault();
          void addWatch();
        }}
      >
        <div class="li-watch-box">
          <input
            class="li-watch-input"
            aria-label="The text a new watch looks for"
            placeholder="Text to watch for"
            spellcheck="false"
            autocomplete="off"
            bind:value={watchQuery}
          />
          <button
            type="button"
            class="log-filter-toggle"
            class:on={watchCase}
            aria-pressed={watchCase}
            aria-label="Capital and small letters differ"
            title="Capital and small letters differ"
            onclick={() => (watchCase = !watchCase)}>Aa</button
          >
          <button
            type="button"
            class="log-filter-toggle"
            class:on={watchRegex}
            aria-pressed={watchRegex}
            aria-label="The text is a pattern"
            title="The text is a pattern (regular expression)"
            onclick={() => (watchRegex = !watchRegex)}>.*</button
          >
        </div>
        <div class="li-watch-box">
          <input
            class="li-watch-input"
            aria-label="A name for the new watch"
            placeholder="Name (optional)"
            spellcheck="false"
            autocomplete="off"
            bind:value={watchName}
          />
          <button class="btn small" disabled={watchQuery === ''}>Add</button>
        </div>
      </form>
    </section>

    {#if syntax}
      <section class="li-part" aria-label="Fields">
        <h5>Fields</h5>
        {#if !syntax.hasRecord}
          <p class="li-hint">
            This syntax does not say how a line is divided into fields. Add a
            "record" part to it to see what the fields hold.
          </p>
        {:else if fieldsProblem}
          <p class="li-hint">{fieldsProblem}</p>
        {:else if !fields}
          <p class="li-hint">Counting…</p>
        {:else}
          {#each fields.problems as problem (problem)}
            <p class="li-hint">{problem}</p>
          {/each}
          {#each fields.fields as field (field.name)}
            {@const all = opened[field.name]}
            <div class="li-field">
              <div class="li-field-head">
                <span class="li-field-name">{field.name}</span>
                <span class="li-field-about">
                  {#if field.distinct == null}
                    more than 10,000 different values
                  {:else}
                    {count(field.distinct)}
                    {field.distinct === 1 ? 'value' : 'different values'}
                  {/if}
                  {#if field.missing > 0}· {count(field.missing)} empty{/if}
                </span>
              </div>
              {#if field.numbers && field.type !== 'time'}
                <div class="li-field-numbers">
                  least {number(field.numbers.min)} · mean
                  {number(field.numbers.mean)} · greatest
                  {number(field.numbers.max)}
                </div>
              {/if}
              {#if (field.top[0]?.[1] ?? 0) > 1}
                {#each all ? field.top : field.top.slice(0, FEW_VALUES) as [value, lines] (value)}
                  <button
                    class="li-value"
                    aria-label="Show the entries whose {field.name} is {value}"
                    title="Show these entries in the table"
                    style:--share="{(lines / Math.max(1, field.count)) * 100}%"
                    onclick={() =>
                      logView.actions?.tableFilter(field.name, value)}
                    ><span class="li-value-text">{value}</span><span
                      class="li-value-count">{count(lines)}</span
                    ></button
                  >
                {/each}
                {#if field.top.length > FEW_VALUES}
                  <button
                    class="li-link"
                    onclick={() => (opened[field.name] = !all)}
                    >{all
                      ? 'Show fewer'
                      : `Show ${field.top.length - FEW_VALUES} more`}</button
                  >
                {/if}
              {:else if field.distinct}
                <div class="li-field-numbers">No value is there twice.</div>
              {/if}
            </div>
          {/each}
        {/if}
      </section>

      <section class="li-part" aria-label="Rules">
        <h5>Rules</h5>
        {#each syntax.paints as paint, at (at)}
          {@const look = paintLook(paint, 'span')}
          <div class="li-rule">
            <span class="syntax-rule {look.classes}" style={look.style}
              >{paint.name}</span
            >
            <span class="li-rule-count"
              >{marks ? count(marks.rules[at] ?? 0) : '…'}</span
            >
          </div>
        {:else}
          <p class="li-hint">This syntax has no rule.</p>
        {/each}
      </section>
    {/if}
  </div>
{/if}
