<script lang="ts">
  import { onDestroy } from 'svelte';
  import {
    api,
    type AppError,
    type AskEvent,
    type SyntaxDraft,
    type SyntaxSample,
  } from '$lib/ipc';
  import { app } from '$lib/state/app.svelte';
  import { formatBytes } from '$lib/tree';

  // The dialog in which the agent writes a syntax for the log file at
  // `relPath`, or changes the syntax of that file. LargeSourceView.svelte
  // renders it when the user chooses one of two lines in the menu of the
  // syntax button, and removes it when `onclose` is called.
  //   - "New syntax (AI assist)…" renders it with `syntaxId` null. The
  //     agent writes a new syntax.
  //   - "Refine syntax (AI assist)…" renders it with the id of the syntax
  //     of the file in `syntaxId`. The agent changes that syntax as the
  //     user asks.
  //
  // The dialog has three steps.
  //   1. It says how much of the file would be sent to the agent, and
  //      shows that text when the user asks for it. With `syntaxId`, it
  //      also has a box for what the agent should change. Nothing is
  //      sent until the user clicks "Send".
  //   2. While the agent works, it shows what the agent is doing.
  //   3. It shows the syntax the agent wrote, and what the app found when
  //      it tried that syntax on lines of the file.
  //
  // In step 3 the user can ask for a change to the syntax on screen. The
  // user writes what should change in the box under the syntax and clicks
  // "Refine". The agent gets the syntax on screen, that text and the same
  // part of the file, and the dialog shows steps 2 and 3 again. The user
  // can do this any number of times.
  //
  // Stopping the agent. While the agent writes a new syntax, the button
  // "Cancel" stops it and closes the dialog. While the agent changes a
  // syntax, the button "Stop" stops it, and the dialog shows what it
  // showed before the agent was asked, with the text of the box kept.
  //
  // "Save and use" saves the syntax on screen as a new file of the user
  // and calls `onsaved` with its id. With `syntaxId`, the button is named
  // "Save", and it saves the syntax on screen as the file of the user for
  // `syntaxId`. "Discard" closes the dialog and keeps nothing.
  let {
    relPath,
    syntaxId = null,
    onclose,
    onsaved,
  }: {
    relPath: string;
    syntaxId?: string | null;
    onclose: () => void;
    onsaved: (id: string) => void;
  } = $props();

  // What would be sent, once the app has read it from the file.
  let sample = $state<SyntaxSample | null>(null);
  let showSample = $state(false);
  // The text of the syntax `syntaxId`, once the app has read it.
  let startText = $state<string | null>(null);
  // The name of this request while the agent works, for cancelling it.
  let askId = $state<string | null>(null);
  // True while the agent changes a syntax, and false while it writes a
  // new one.
  let changing = $state(false);
  let agent = $state('');
  let activity = $state('');
  let notice = $state('');
  let draft = $state<SyntaxDraft | null>(null);
  // What the user asked for that led to `draft`, or an empty text for a
  // syntax the agent wrote anew.
  let askedFor = $state('');
  // The text of the box for what the agent should change.
  let request = $state('');
  let problem = $state('');
  let saving = $state(false);

  $effect(() => {
    const path = relPath;
    api
      .syntaxSample(path)
      .then((made) => {
        if (path === relPath) sample = made;
      })
      .catch((error) => (problem = messageOf(error)));
  });
  $effect(() => {
    const id = syntaxId;
    if (id == null) return;
    api
      .syntaxText(id)
      .then(({ text }) => {
        if (id === syntaxId) startText = text;
      })
      .catch((error) => (problem = messageOf(error)));
  });

  // The sentence of an error of the app, with its detail when it has one.
  function messageOf(error: unknown): string {
    const { message, detail } = (error ?? {}) as Partial<AppError>;
    if (!message) return String(error);
    return detail ? `${message} ${detail}` : message;
  }

  // Lets the agent work, and shows its answer as `draft`.
  //   - With `from` null, the agent writes a new syntax for the file. The
  //     syntax on screen is removed first.
  //   - With a text in `from`, the agent changes that syntax as the box
  //     `request` says. The syntax on screen stays until the answer has
  //     arrived, so it is on screen again when the agent fails or the
  //     user stops it.
  let asked = 0;
  async function ask(from: string | null) {
    if (askId) return;
    const wanted = request.trim();
    if (from != null && !wanted) return;
    const id = `syntax-${Date.now()}-${++asked}`;
    askId = id;
    changing = from != null;
    problem = '';
    notice = '';
    activity = '';
    if (from == null) draft = null;
    const onEvent = (event: AskEvent) => {
      if (askId !== id) return;
      if (event.type === 'started') agent = event.agent;
      else if (event.type === 'tool')
        activity = `${event.name} ${event.summary}`.trim();
      else if (event.type === 'text') activity = 'Writing the syntax';
      else notice = event.text;
    };
    try {
      const made =
        from == null
          ? await api.syntaxGenerate(relPath, id, onEvent)
          : await api.syntaxRefine(relPath, from, wanted, id, onEvent);
      if (askId !== id) return;
      draft = made;
      askedFor = from == null ? '' : wanted;
      if (from != null) request = '';
    } catch (error) {
      if (askId === id && (error as AppError).code !== 'cancelled')
        problem = messageOf(error);
    } finally {
      if (askId === id) askId = null;
    }
  }

  // The text the agent changes when the user asks for a change: the
  // syntax on screen, or the text of the syntax `syntaxId` before the
  // agent has answered.
  const changeFrom = $derived(draft?.text ?? startText);

  // Stops the agent. The dialog stays open and shows what it showed
  // before the agent was asked.
  function stop() {
    if (askId) api.jobCancel(askId).catch(() => {});
    askId = null;
  }

  // Stops the agent when it is working, and closes the dialog.
  function close() {
    stop();
    onclose();
  }
  onDestroy(() => {
    if (askId) api.jobCancel(askId).catch(() => {});
  });

  async function save() {
    if (!draft || saving) return;
    saving = true;
    try {
      onsaved(await api.syntaxSave(syntaxId, draft.text));
    } catch (error) {
      problem = messageOf(error);
    } finally {
      saving = false;
    }
  }

  // Escape closes only this dialog. The key press is handled before it
  // reaches the key handler of the app.
  function onKey(event: KeyboardEvent) {
    if (event.key !== 'Escape') return;
    event.stopPropagation();
    close();
  }

  // Enter with Command or Control in the box for what the agent should
  // change sends it, as a click on the button beside the box does.
  function onRequestKey(event: KeyboardEvent) {
    if (event.key !== 'Enter' || !(event.metaKey || event.ctrlKey)) return;
    event.preventDefault();
    if (changeFrom != null && sample) void ask(changeFrom);
  }

  const name = $derived(relPath.split('/').pop() ?? relPath);
  const syntaxName = $derived(
    app.syntaxes.find((one) => one.id === syntaxId)?.name ?? syntaxId ?? '',
  );
  const count = (n: number) => n.toLocaleString('en-US');
</script>

<svelte:window onkeydowncapture={onKey} />

{#snippet requestBox()}
  <textarea
    class="input syntax-agent-request"
    rows="2"
    spellcheck="false"
    aria-label="What the agent should change"
    placeholder="What should the agent change? For example: colour the request ids, or add a column for the thread."
    bind:value={request}
    onkeydown={onRequestKey}></textarea>
{/snippet}

<div
  class="scrim syntax-agent-scrim"
  role="presentation"
  onclick={(e) => {
    if (e.target === e.currentTarget) close();
  }}
>
  <div
    class="dialog syntax-agent"
    role="dialog"
    aria-labelledby="syntax-agent-title"
  >
    <h2 id="syntax-agent-title">
      {#if syntaxId != null}Refine the syntax “{syntaxName}”{:else}Write a
        syntax for {name}{/if}
    </h2>
    {#if askId}
      <p class="lead">
        {agent || 'The agent'} is {changing ? 'changing' : 'writing'} the syntax.
      </p>
      <div class="syntax-agent-doing" aria-live="polite">
        {activity || 'Starting…'}
      </div>
      {#if notice}<div class="why">{notice}</div>{/if}
    {:else if draft}
      <p class="lead">
        {#if askedFor}
          {agent || 'The agent'} changed the syntax “{draft.name ||
            'Untitled'}”. You asked: “{askedFor}”
        {:else}
          {agent || 'The agent'} wrote the syntax “{draft.name || 'Untitled'}”.
        {/if}
        {#if draft.corrected}It was sent back once to be put right.{/if}
      </p>
      <div class="syntax-agent-tried">
        A rule colours {count(draft.coloured)} of {count(draft.tried)} lines that
        were tried.
        {#if draft.entries}
          The table has fields for {count(draft.divided)} of {count(
            draft.entries,
          )} entries.
        {/if}
      </div>
      {#if draft.problems.length}
        <div class="warn-box">
          <b>What does not fit the log</b>
          <ul>
            {#each draft.problems as one, at (at)}
              <li>{one}</li>
            {/each}
          </ul>
        </div>
      {/if}
      <textarea
        class="input syntax-agent-text"
        readonly
        spellcheck="false"
        aria-label="The syntax the agent wrote">{draft.text}</textarea
      >
      {@render requestBox()}
      <div class="why">
        “Refine” sends this syntax, what you write in the box, and the same part
        of the file to the agent.
      </div>
    {:else if syntaxId != null}
      <p class="lead">
        The agent that is chosen in Settings gets this syntax, what you write
        here, and a part of {name}. It writes the syntax again with that change.
        You see it before anything is saved.
      </p>
      {@render requestBox()}
    {:else}
      <p class="lead">
        The agent that is chosen in Settings gets a part of the file and writes
        the rules that colour its lines and divide them into the columns of the
        table. You see the syntax before anything is saved.
      </p>
    {/if}
    {#if !askId && !draft}
      <div class="syntax-agent-size">
        {#if sample}
          What is sent: {count(sample.lines)}
          {sample.lines === 1 ? 'line' : 'lines'} of the file and the shapes of its
          lines, {formatBytes(sample.bytes)} in all. Nothing in it is hidden or replaced.
          <button
            class="btn small"
            aria-expanded={showSample}
            onclick={() => (showSample = !showSample)}
            >{showSample ? 'Hide it' : 'Show it'}</button
          >
        {:else if !problem}
          Reading the file…
        {/if}
      </div>
      {#if showSample && sample}
        <textarea
          class="input syntax-agent-text"
          readonly
          spellcheck="false"
          aria-label="What is sent to the agent">{sample.text}</textarea
        >
      {/if}
    {/if}
    {#if problem}<div class="warn-box">{problem}</div>{/if}

    <div class="foot">
      {#if askId}
        {#if changing}
          <button class="btn" onclick={stop}>Stop</button>
        {:else}
          <button class="btn" onclick={close}>Cancel</button>
        {/if}
      {:else if draft}
        <button class="btn" onclick={close}>Discard</button>
        {#if syntaxId == null}
          <button class="btn" onclick={() => ask(null)}>Write it again</button>
        {/if}
        <button
          class="btn"
          disabled={!request.trim()}
          onclick={() => changeFrom != null && ask(changeFrom)}>Refine</button
        >
        <button class="btn primary" disabled={saving} onclick={save}
          >{syntaxId == null ? 'Save and use' : 'Save'}</button
        >
      {:else if syntaxId != null}
        <button class="btn" onclick={close}>Cancel</button>
        <button
          class="btn primary"
          disabled={!sample || startText == null || !request.trim()}
          onclick={() => ask(startText)}>Send</button
        >
      {:else}
        <button class="btn" onclick={close}>Cancel</button>
        <button class="btn primary" disabled={!sample} onclick={() => ask(null)}
          >Send</button
        >
      {/if}
    </div>
  </div>
</div>
