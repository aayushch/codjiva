<script lang="ts">
  import { onDestroy } from 'svelte';
  import {
    api,
    type AppError,
    type SyntaxCheck,
    type SyntaxDraft,
    type SyntaxSample,
  } from '$lib/ipc';
  import { paintLook } from '$lib/line-paint';
  import { app } from '$lib/state/app.svelte';
  import { formatBytes } from '$lib/tree';

  // The dialog in which the user writes the text of one syntax.
  // LogSyntaxSettings.svelte renders it over the Settings dialog for a new
  // syntax (`id` is null) and for a syntax that exists (`id` is its id),
  // and removes it when `onclose` is called.
  //
  // Layout. The heading is at the top and the buttons "Cancel" and "Save"
  // are at the bottom, and neither scrolls. Between them are two columns.
  //   - The left column is the text of the syntax. Under it are the names
  //     of its rules, each drawn in the style of its rule, and what of
  //     the text cannot be used.
  //   - The right column has the part "AI assist" (see `askAgent`) and a
  //     short description of how a syntax is written. This column scrolls
  //     when it is taller than the dialog.
  //
  // Closing. "Save" writes the text as the file of the user for the
  // syntax and closes the dialog. "Cancel" and the Escape key close it and
  // keep nothing. A click outside of the dialog does nothing, so that a
  // text the user is writing is not lost by a click beside it.
  let {
    id,
    name,
    text: startText,
    ships,
    onclose,
  }: {
    // The id of the syntax, or null for a new one.
    id: string | null;
    // The name of the syntax in the lists, or an empty text for a new one.
    name: string;
    // The text the editor starts with.
    text: string;
    // True when a syntax of this id ships with the app.
    ships: boolean;
    onclose: () => void;
  } = $props();

  // svelte-ignore state_referenced_locally
  let text = $state(startText);
  // What the core says of the text in the editor, and why the text is not
  // a syntax at all, or an empty text.
  let check = $state<SyntaxCheck | null>(null);
  let unreadable = $state('');

  // Asks the core what the text in the editor means, a moment after the
  // user stopped typing.
  $effect(() => {
    const now = text;
    let cancelled = false;
    const timer = setTimeout(() => {
      api
        .syntaxCheck(now)
        .then((answer) => {
          if (cancelled) return;
          check = answer;
          unreadable = '';
        })
        .catch((error) => {
          if (cancelled) return;
          check = null;
          unreadable = [error?.message, error?.detail]
            .filter(Boolean)
            .join(' ');
        });
    }, 200);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  });

  async function save() {
    if (askId || unreadable) return;
    try {
      await api.syntaxSave(id, text);
      onclose();
    } catch (error) {
      app.fail(error);
    }
  }

  // Stops an agent that is working, and closes the dialog.
  function close() {
    stopAgent();
    onclose();
  }

  // AI assist: letting the agent change the text in the editor. The user
  // writes what should change in the box `request` and clicks "Ask the
  // agent".
  //   - The agent that is chosen in Settings gets the text in the editor
  //     and the text of the box.
  //   - When the file on screen is one the user treats as a log
  //     (`logPath`) and the box `withLog` is ticked, the agent also gets
  //     a part of that file, and the app tries the answer on lines of it.
  //   - The answer replaces the text in the editor. Nothing is saved
  //     until the user clicks "Save". "Put the earlier text back" puts
  //     the text from before the answer in the editor again.
  // The editor cannot be typed in while the agent works. The agent runs
  // in the open folder, so the button is disabled while no folder is
  // open.
  let request = $state('');
  let withLog = $state(true);
  // The name of the request while the agent works, for stopping it.
  let askId = $state<string | null>(null);
  let agentName = $state('');
  let activity = $state('');
  let notice = $state('');
  let agentProblem = $state('');
  // The last answer of the agent: the text the editor had before it, the
  // file whose lines the answer was tried on, if any, and the answer.
  let answer = $state<{
    before: string;
    triedOn: string | null;
    draft: SyntaxDraft;
  } | null>(null);

  // The file on screen when the user treats it as a log, and what of it
  // would be sent to the agent.
  const logPath = $derived(app.isLog(app.selected) ? app.selected : null);
  const logName = $derived(logPath?.split('/').pop() ?? '');
  let logSample = $state<SyntaxSample | null>(null);
  $effect(() => {
    const path = logPath;
    logSample = null;
    if (!path) return;
    api
      .syntaxSample(path)
      .then((made) => {
        if (path === logPath) logSample = made;
      })
      .catch(() => {});
  });

  const count = (n: number) => n.toLocaleString('en-US');

  // How much of the log would be sent, such as " (120 lines, 9.4 KB)",
  // or an empty text until the app has read it.
  const sizeOfSample = $derived(
    logSample
      ? ` (${count(logSample.lines)} ` +
          `${logSample.lines === 1 ? 'line' : 'lines'}, ` +
          `${formatBytes(logSample.bytes)})`
      : '',
  );

  let asked = 0;
  async function askAgent() {
    const wanted = request.trim();
    if (askId || !wanted) return;
    const ask = `syntax-editor-${Date.now()}-${++asked}`;
    const before = text;
    const triedOn = withLog ? logPath : null;
    askId = ask;
    agentProblem = '';
    notice = '';
    activity = '';
    try {
      const draft = await api.syntaxRefine(
        triedOn,
        before,
        wanted,
        ask,
        (event) => {
          if (askId !== ask) return;
          if (event.type === 'started') agentName = event.agent;
          else if (event.type === 'tool')
            activity = `${event.name} ${event.summary}`.trim();
          else if (event.type === 'text') activity = 'Writing the syntax';
          else notice = event.text;
        },
      );
      if (askId !== ask) return;
      answer = { before, triedOn, draft };
      text = draft.text;
      request = '';
    } catch (error) {
      const { code, message, detail } = (error ?? {}) as Partial<AppError>;
      if (askId === ask && code !== 'cancelled')
        agentProblem = [message ?? String(error), detail]
          .filter(Boolean)
          .join(' ');
    } finally {
      if (askId === ask) askId = null;
    }
  }

  // Stops the agent. The text in the editor stays as it is.
  function stopAgent() {
    if (askId) api.jobCancel(askId).catch(() => {});
    askId = null;
  }
  onDestroy(stopAgent);

  // Enter with Command or Control in the box sends it to the agent.
  function onRequestKey(event: KeyboardEvent) {
    if (event.key !== 'Enter' || !(event.metaKey || event.ctrlKey)) return;
    event.preventDefault();
    if (app.workspace) void askAgent();
  }

  // True while the editor holds the last answer of the agent as the agent
  // wrote it.
  const answerShown = $derived(!!answer && text === answer.draft.text);
  // What does not fit the log in the last answer: the sentences that the
  // list under the editor (`check.problems`) does not already have.
  const logProblems = $derived(
    (answer?.draft.problems ?? []).filter(
      (one) => !(check?.problems ?? []).includes(one),
    ),
  );

  // Escape closes only this dialog. The key press is handled before it
  // reaches the key handler of the app, which would close Settings.
  function onKey(event: KeyboardEvent) {
    if (event.key !== 'Escape') return;
    event.stopPropagation();
    close();
  }
</script>

<svelte:window onkeydowncapture={onKey} />

<div class="scrim syntax-editor-scrim" role="presentation">
  <div
    class="dialog syntax-editor"
    role="dialog"
    aria-labelledby="syntax-editor-title"
  >
    <header class="syntax-editor-head">
      <h2 id="syntax-editor-title">
        {id == null ? 'New syntax' : `Edit syntax “${name}”`}
      </h2>
      <p class="lead">
        {#if id == null}
          A syntax is a text of rules. Change the example on the left, or say
          what you need under AI assist.
        {:else if ships}
          This syntax ships with the app. Save keeps your changed text, and
          Reset in the list of syntaxes brings the shipped text back.
        {:else}
          Change the text on the left, or say what should change under AI
          assist.
        {/if}
      </p>
    </header>

    <div class="syntax-editor-body">
      <div class="syntax-editor-main">
        <textarea
          class="input syntax-text"
          aria-label="The text of the syntax"
          spellcheck="false"
          readonly={!!askId}
          bind:value={text}></textarea>
        <div class="syntax-editor-check">
          {#if unreadable}
            <div class="syntax-problem" role="alert">{unreadable}</div>
          {:else if check}
            <div class="syntax-rules">
              <span class="syntax-rules-label">Rules</span>
              {#each check.paints as paint, at (at)}
                {@const look = paintLook(paint, 'span')}
                <span class="syntax-rule {look.classes}" style={look.style}
                  >{paint.name}</span
                >
              {:else}
                <span class="syntax-kind">none that can be used</span>
              {/each}
            </div>
            {#each check.problems as problem (problem)}
              <div class="syntax-problem">{problem}</div>
            {/each}
          {/if}
        </div>
      </div>

      <aside class="syntax-editor-side">
        <section class="syntax-assist">
          <h3>AI assist</h3>
          <textarea
            class="input"
            rows="3"
            spellcheck="false"
            aria-label="What the agent should change"
            placeholder="What should change? For example: colour the request ids."
            readonly={!!askId}
            bind:value={request}
            onkeydown={onRequestKey}></textarea>
          {#if logPath}
            <label class="syntax-with-log">
              <input
                type="checkbox"
                disabled={!!askId}
                bind:checked={withLog}
              />
              <span
                >Also send a part of {logName}{sizeOfSample}, and try the answer
                on its lines</span
              >
            </label>
          {/if}
          <div class="syntax-buttons">
            {#if askId}
              <button class="btn small" onclick={stopAgent}>Stop</button>
            {:else}
              <button
                class="btn small"
                disabled={!request.trim() || !app.workspace}
                onclick={askAgent}>Ask the agent</button
              >
              {#if answerShown}
                <button
                  class="btn small"
                  onclick={() => {
                    if (answer) text = answer.before;
                    answer = null;
                  }}>Put the earlier text back</button
                >
              {/if}
            {/if}
          </div>
          {#if askId}
            <div class="syntax-agent-doing" aria-live="polite">
              {agentName || 'The agent'}: {activity || 'Starting…'}
            </div>
            {#if notice}<div class="why">{notice}</div>{/if}
          {:else if answer && answerShown}
            <div class="syntax-answer">
              {agentName || 'The agent'} wrote the text on the left.
              {#if answer.draft.corrected}It was sent back once to be put right.{/if}
              {#if answer.draft.tried}
                A rule colours {count(answer.draft.coloured)} of {count(
                  answer.draft.tried,
                )} lines of {answer.triedOn?.split('/').pop()} that were tried.
                {#if answer.draft.entries}
                  The table has fields for {count(answer.draft.divided)} of {count(
                    answer.draft.entries,
                  )} entries.
                {/if}
              {/if}
            </div>
            {#each logProblems as one (one)}
              <div class="syntax-problem">{one}</div>
            {/each}
          {/if}
          {#if agentProblem}
            <div class="syntax-problem" role="alert">{agentProblem}</div>
          {/if}
          <div class="why">
            {#if app.workspace}
              The agent that is chosen in Settings gets the text on the left and
              what you write here. Its answer replaces the text and is not saved
              until you click Save.
            {:else}
              Open a folder to ask the agent. The agent runs in the open folder.
            {/if}
          </div>
        </section>

        <section class="syntax-notation">
          <h3>How a syntax is written</h3>
          <dl>
            <dt><code>name</code></dt>
            <dd>The name of the syntax in the lists.</dd>
            <dt><code>[[rule]]</code></dt>
            <dd>
              One rule. It has a <code>name</code>, a pattern in
              <code>match</code> or a list of whole words in
              <code>words</code>, and a <code>style</code>.
            </dd>
            <dt><code>paint</code></dt>
            <dd>
              <code>"line"</code> colours the whole line,
              <code>"match"</code> every place the pattern matches, and the name of
              a group of the pattern what that group matched.
            </dd>
            <dt><code>style</code></dt>
            <dd>
              error, warn, info, debug, trace, dim, red, orange, yellow, green,
              cyan, blue, purple or pink.
            </dd>
            <dt><code>start</code></dt>
            <dd>
              A pattern that the first line of an entry matches. A line that
              does not match it belongs to the line above it.
            </dd>
            <dt><code>[record]</code></dt>
            <dd>
              Divides an entry into the columns of the table, with one named
              group of <code>pattern</code> for each column.
            </dd>
          </dl>
          <div class="why">
            The first rule that paints the line and matches gives the line its
            style.
          </div>
        </section>
      </aside>
    </div>

    <footer class="foot">
      <button class="btn" onclick={close}>Cancel</button>
      <button
        class="btn primary"
        disabled={!!unreadable || !!askId}
        onclick={save}>Save</button
      >
    </footer>
  </div>
</div>
