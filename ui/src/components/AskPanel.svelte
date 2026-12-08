<script lang="ts">
  import {
    NOTES_RUNTIME,
    olderThan,
    targetKey,
    type ShownNote,
    type Target,
  } from '$lib/discuss';
  import type { AskAbout, VisualNode } from '$lib/ipc';
  import { kindWord, showsFilm } from '$lib/artifacts';
  import { formatTime } from '$lib/tree';
  import { app } from '$lib/state/app.svelte';
  import { discuss } from '$lib/state/discuss.svelte';
  import AnswerText from './AnswerText.svelte';
  import Icon from './Icon.svelte';

  // The discussion about a visual, a part of a file, a whole file or a
  // change: the questions the user asked, the answers, and the box in which
  // the next question is written. The inspector shows it beside a visual.
  // The panel beside the source view shows it for the selected code and for
  // the whole file. The panel beside the diff view shows it for a change.
  //
  // The props:
  //   - `target` says what the discussion is about and which visual is on
  //     screen (see `Target`).
  //   - `about` is what the user is looking at now: the part selected in the
  //     visual, the moment of a film, or the lines selected in a change. It
  //     is sent with a question.
  //   - `aboutLabel` is that as a few words for the user, or null.
  //   - `onclearabout` is given when the user can remove what `about`
  //     holds. The words of `aboutLabel` then have a button that calls it.
  //   - `onasked` is called when a question was sent.
  //   - `nodes` are the parts of the visual, to name the part a note is on.
  //   - `runtimeVersion` is the runtime the version on screen was built
  //     with, or null when no visual is on screen.
  //   - `onnote` is called when the user clicks a note in an answer, so
  //     that the component that holds the visual can show the note there.
  //   - `focus` is a number. The question box takes the keyboard focus
  //     whenever it changes.
  //
  // A target can have several discussions. The newest is shown, and a menu
  // chooses another. The row above the messages names the discussion on
  // show and has the button that deletes it. The button that starts another
  // discussion is not in this component. It is in the heading of the panel
  // that renders this component (SourcePanel.svelte, ChangeTalk.svelte and
  // Inspector.svelte), and it calls `discuss.startNew`. A question continues
  // the conversation the agent already has about the target, so it is
  // answered by an agent that has read the code.
  //
  // Deleting takes two clicks. The first click gives the delete button the
  // class `armed` and changes its label to "Click again to delete". The
  // second click deletes the discussion. The button is no longer armed when
  // it loses the keyboard focus.
  //
  // Notes. An answer about a visual can put notes on parts of it. They are
  // listed under the answer, and a click on one shows it on the visual. A
  // visual that was built before the runtime could draw notes shows a line
  // that offers to build it again, which takes no agent.
  //
  // Refining the visual. While a visual is on screen, the last answer can
  // have a button under it that starts a job, which makes a new version of
  // the visual from the discussion (`discuss.apply`). The button is shown
  // only when the user asked a question after the version on screen was
  // made (`followedUp`). The jobs that make a visual of code that has a
  // discussion are given that discussion (see `app.askScoped`), so the
  // version on screen already shows what was said before it was made.
  let {
    target,
    about = {},
    aboutLabel = null,
    nodes = [],
    runtimeVersion = null,
    onnote = () => {},
    onclearabout = null,
    onasked = () => {},
    focus = 0,
  }: {
    target: Target;
    about?: AskAbout;
    aboutLabel?: string | null;
    nodes?: VisualNode[];
    runtimeVersion?: string | null;
    onnote?: (note: ShownNote) => void;
    onclearabout?: (() => void) | null;
    onasked?: () => void;
    focus?: number;
  } = $props();

  const key = $derived(targetKey(target));
  const threads = $derived(discuss.threadsFor(target));
  const thread = $derived(discuss.shown(target));
  const artifact = $derived(target.artifact ?? null);
  // What the discussion is about, as a word in a sentence: "blueprint" or
  // "film" for a visual, "change", "file", or "code" for a part of a file.
  const word = $derived(
    artifact
      ? kindWord(artifact)
      : target.change
        ? 'change'
        : target.file
          ? 'file'
          : 'code',
  );
  const isFilm = $derived(showsFilm(artifact));
  // True when the discussion on show has a question that the user asked
  // after the version of the visual on screen was made. It is false when
  // no visual is on screen.
  const followedUp = $derived.by(() => {
    const made = artifact?.versions.find(
      (one) => one.version === target.version,
    )?.createdAt;
    if (!made || !thread) return false;
    const since = Date.parse(made);
    return thread.messages.some(
      (one) => one.role === 'user' && Date.parse(one.createdAt) > since,
    );
  });
  // The question that is waiting for its answer, when it was asked here.
  const pending = $derived(
    discuss.pending?.key === key ? discuss.pending : null,
  );
  // The notes on the visual on screen, with their numbers.
  const notes = $derived(artifact ? discuss.notesFor(artifact.id) : []);
  const numberOf = (id: string) => notes.find((one) => one.id === id)?.n;
  // True when the version on screen was built before notes could be drawn.
  const tooOld = $derived(
    runtimeVersion != null && olderThan(runtimeVersion, NOTES_RUNTIME),
  );
  // True while a job is making a new version of the visual on screen. A
  // question would continue the same agent conversation, so none is asked
  // meanwhile.
  const busy = $derived(
    !!artifact &&
      app.jobs.some(
        (job) => job.status === 'running' && job.artifactId === artifact.id,
      ),
  );

  let box: HTMLTextAreaElement | undefined = $state();
  let log: HTMLDivElement | undefined = $state();
  // True after the first click on the delete button, until the second
  // click or until the button loses the keyboard focus.
  let confirming = $state(false);

  function send() {
    const text = discuss.drafts[key] ?? '';
    if (!text.trim() || pending || busy) return;
    discuss.ask(target, text, about);
    onasked();
  }

  function onKey(event: KeyboardEvent) {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      send();
    }
  }

  // What a note is on, for the user: the name of its part, or the moment of
  // the film.
  const placeOf = (note: ShownNote) =>
    note.time != null
      ? formatTime(note.time)
      : (nodes.find((node) => node.id === note.part)?.label ?? note.part ?? '');

  function showNote(note: ShownNote) {
    discuss.focusNote = note.id;
    discuss.notesOn = true;
    onnote(note);
  }

  const when = (iso: string) =>
    new Date(iso).toLocaleString(undefined, {
      day: 'numeric',
      month: 'short',
      hour: '2-digit',
      minute: '2-digit',
    });

  // Keeping the newest text in view. `following` is true while the log is
  // scrolled to its end, give or take `AT_END` pixels. While it is true, the
  // log scrolls to its end whenever text is added: while the agent works,
  // while the answer streams in, and when the answer is complete. When the
  // user scrolls up to read, `following` becomes false and new text no longer
  // moves the log. Scrolling back to the end makes it true again.
  //
  // The browser reports a scroll with a scroll event, and that event can
  // arrive a frame after the log moved. Text that is added in between must
  // not undo the scroll. So before the effect below moves the log, it
  // compares the log's scroll position with `seenTop`, the position this
  // component last read or set. If they differ, the user scrolled, and
  // `following` is worked out again from where the log is now.
  //
  // `following` is set to true again, and the log scrolls to its end, when
  // the user asks a question (a new `pending`) and when another discussion
  // is shown (another `key`, or another thread in place of one that was
  // shown). The first question of a new discussion creates its thread when
  // the answer is complete. That thread had no id before, so it is not
  // counted as another discussion, and the log stays where the user left
  // it.
  const AT_END = 24;
  let following = true;
  let lastKey: string | null = null;
  let lastThread: string | null = null;
  let lastPending: unknown = null;

  // The scroll position of the log and the height of its content when this
  // component last read them.
  let seenTop = 0;
  let seenHeight = 0;

  // True when the log is within `AT_END` pixels of the end of a content
  // that is `contentHeight` pixels tall.
  function atEnd(element: HTMLElement, contentHeight: number) {
    return contentHeight - element.scrollTop - element.clientHeight <= AT_END;
  }

  function onLogScroll() {
    if (!log) return;
    following = atEnd(log, log.scrollHeight);
    seenTop = log.scrollTop;
    seenHeight = log.scrollHeight;
  }

  $effect(() => {
    void [thread?.messages.length, pending?.said, pending?.activity];
    const threadId = thread?.id ?? null;
    const started =
      key !== lastKey ||
      (lastThread != null && threadId !== lastThread) ||
      (pending != null && pending !== lastPending);
    lastKey = key;
    lastThread = threadId;
    lastPending = pending;
    if (!log) return;
    if (started) following = true;
    // The user scrolled and the scroll event has not arrived yet. The text
    // that was just added is already part of `log.scrollHeight`, so the
    // position is compared with the height the content had before, or with
    // the height it has now when the content became shorter.
    else if (log.scrollTop !== seenTop)
      following = atEnd(log, Math.min(seenHeight, log.scrollHeight));
    if (following) log.scrollTop = log.scrollHeight;
    seenTop = log.scrollTop;
    seenHeight = log.scrollHeight;
  });

  $effect(() => {
    if (focus) box?.focus();
  });
</script>

<div class="ask">
  {#if threads.length}
    <div class="ask-head">
      {#if threads.length > 1 || !thread}
        <select
          class="select"
          aria-label="Discussion"
          value={thread?.id ?? ''}
          onchange={(event) => {
            const id = event.currentTarget.value;
            if (id) discuss.choose(target, id);
            else discuss.startNew(target);
          }}
        >
          {#if !thread}<option value="">New discussion</option>{/if}
          {#each threads as one (one.id)}
            <option value={one.id}>{one.title}</option>
          {/each}
        </select>
      {:else}
        <span class="ask-title" title={thread.title}>{thread.title}</span>
      {/if}
      {#if thread}
        {@const label = confirming
          ? 'Click again to delete this discussion and its notes'
          : 'Delete this discussion'}
        <button
          class="tb-btn tip-end"
          class:armed={confirming}
          data-tip={label}
          aria-label={label}
          disabled={!!pending}
          onclick={() => {
            if (!confirming) return void (confirming = true);
            confirming = false;
            discuss.deleteThread(thread.id);
          }}
          onblur={() => (confirming = false)}><Icon name="trash" /></button
        >
      {/if}
    </div>
  {/if}

  {#if artifact && notes.length}
    <div class="ask-notes">
      <button
        class="layer"
        role="switch"
        aria-checked={discuss.notesOn}
        onclick={() => (discuss.notesOn = !discuss.notesOn)}
      >
        <span class="switch" class:on={discuss.notesOn}></span>Notes on the {word}
        · {notes.length}
      </button>
      {#if tooOld && target.version != null}
        {@const version = target.version}
        <p class="ask-old">
          This {word} was built before notes could be drawn on it.
          <button
            class="btn small"
            disabled={discuss.updating !== null || busy}
            onclick={() => discuss.update(artifact, version)}
            >{discuss.updating === artifact.id
              ? 'Updating…'
              : 'Update it'}</button
          >
          No agent is needed.
        </p>
      {/if}
    </div>
  {/if}

  <div class="ask-log" bind:this={log} onscroll={onLogScroll}>
    {#if !thread && !pending}
      <p class="muted">
        {#if artifact}
          Ask anything about this {word} or the code behind it. The agent that drew
          it answers, and can put notes on its parts.
        {:else if target.change}
          Ask anything about this change. The agent reads it with git.
        {:else}
          Ask anything about this {word}. The answer names the lines it relies
          on.
        {/if}
      </p>
    {/if}
    {#each thread?.messages ?? [] as message, at (at)}
      {#if message.role === 'user'}
        <div class="ask-q">
          <div class="ask-who">
            {message.author || 'You'} · {when(message.createdAt)}
          </div>
          <div class="ask-words">{message.text}</div>
        </div>
      {:else}
        <div class="ask-a">
          <div class="ask-who">
            {message.author}{message.model ? ' · ' + message.model : ''}
          </div>
          <AnswerText text={message.text} refs={message.refs ?? []} {thread} />
          {#each message.notes ?? [] as raw (raw.id)}
            {@const note = notes.find((one) => one.id === raw.id)}
            {#if note}
              <button
                class="ask-note"
                class:flag={note.kind === 'flag'}
                class:on={discuss.focusNote === note.id}
                title="Show this note on the {word}"
                onclick={() => showNote(note)}
              >
                <span class="n">{numberOf(note.id)}</span>
                <span class="where">{placeOf(note)}</span>
                {#if note.text}<span class="t">{note.text}</span>{/if}
              </button>
            {/if}
          {/each}
          {#if artifact && target.version != null && thread && followedUp && at === (thread.messages.length ?? 0) - 1}
            {@const version = target.version}
            <button
              class="btn small ask-apply"
              disabled={busy || !!pending || !app.activeAgent}
              title="Make a new version of the {word} that also shows what the discussion found after this version was made"
              onclick={() => discuss.apply(artifact, version, thread)}
              >Refine the {word} from the follow-up…</button
            >
          {/if}
        </div>
      {/if}
    {/each}
    {#if pending}
      <div class="ask-q">
        <div class="ask-who">You</div>
        <div class="ask-words">{pending.text}</div>
      </div>
      <div class="ask-a waiting">
        <div class="ask-who">
          {pending.agent ?? 'Starting the agent'}{pending.continues
            ? ' · continues the conversation'
            : ''}
        </div>
        {#if pending.notice}<p class="muted">{pending.notice}</p>{/if}
        {#if pending.said}
          <AnswerText text={pending.said} />
        {:else}
          <p class="muted">{pending.activity || 'Thinking'}…</p>
        {/if}
        <button class="btn small" onclick={() => discuss.cancel()}>Stop</button>
      </div>
    {/if}
  </div>

  <div class="ask-box">
    <textarea
      class="input"
      rows="2"
      bind:this={box}
      bind:value={discuss.drafts[key]}
      onkeydown={onKey}
      aria-label="Question"
      placeholder={artifact
        ? isFilm
          ? 'Ask about this film. For example: why is the batch kept here?'
          : 'Ask about this ' + word + '. For example: where can this fail?'
        : target.change
          ? 'Ask about this change. For example: what could this break?'
          : target.file
            ? 'Ask about this file. For example: what is it responsible for?'
            : 'Ask about this code. For example: when is this called?'}
    ></textarea>
    <div class="line">
      {#if aboutLabel}<span class="pill" title="Sent with your question"
          >{aboutLabel}{#if onclearabout}<button
              class="pill-clear"
              aria-label="Do not send {aboutLabel}"
              title="Do not send this with the question"
              onclick={onclearabout}>✕</button
            >{/if}</span
        >{/if}
      <span class="grow"></span>
      <button
        class="btn small primary"
        disabled={!(discuss.drafts[key] ?? '').trim() ||
          !!discuss.pending ||
          busy ||
          !app.activeAgent}
        title={busy
          ? `A new version of this ${word} is being made. Ask when that job has finished.`
          : discuss.pending && !pending
            ? 'Another question is waiting for its answer.'
            : undefined}
        onclick={send}>Ask</button
      >
    </div>
  </div>
</div>
