<script lang="ts">
  import { api, type Association, type SyntaxInfo } from '$lib/ipc';
  import { paintLook } from '$lib/line-paint';
  import { app } from '$lib/state/app.svelte';
  import LogSyntaxEditor from './LogSyntaxEditor.svelte';

  // The "Log syntax" section of the Settings dialog. It has two parts, each
  // with its own heading.
  //   - "Syntaxes" lists the syntaxes: the ones that ship with the app and
  //     the files of the user. "New syntax" and the "Edit" button of a
  //     syntax open LogSyntaxEditor.svelte, a dialog of its own in which
  //     the text of one syntax is written.
  //   - "File associations" lists which syntax the files with a certain
  //     name get. Each line has the name or pattern on the left and the
  //     syntax on the right. A pattern that is too long for its place is
  //     cut in the middle: its start and its last part, which for a path
  //     is the name of the file, stay in view, and the whole pattern is
  //     shown while the pointer is on it. A line is added with the boxes
  //     in the last row of the list.
  //
  // Syntax files are kept in the folder the app keeps its own files in.
  // They belong to the user and not to a workspace, so they are never
  // written into a folder the user opens.

  // The list of associations, read again whenever a syntax file or the
  // list itself changed.
  let associations = $state<Association[]>([]);
  $effect(() => {
    void app.syntaxTick;
    api
      .syntaxAssociations()
      .then((list) => (associations = list))
      .catch(() => {});
  });

  // The text a new syntax starts with.
  const TEMPLATE = String.raw`name = "My log"

# A line that does not match "start" belongs to the line above it.
# start = '^{{iso8601}}'

[[rule]]
name = "error"
match = '\b(ERROR|FATAL)\b'
paint = "line"
style = "error"

[[rule]]
name = "warning"
match = '\bWARN\b'
paint = "line"
style = "warn"
`;

  // What LogSyntaxEditor.svelte is shown with, or null while it is not
  // shown: the id of the syntax, or null for a new one, its name, the
  // text the editor starts with, and whether a syntax of that id ships
  // with the app.
  let editing = $state<{
    id: string | null;
    name: string;
    text: string;
    ships: boolean;
  } | null>(null);

  async function edit(syntax: SyntaxInfo) {
    try {
      const { text } = await api.syntaxText(syntax.id);
      editing = {
        id: syntax.id,
        name: syntax.name,
        text,
        ships: syntax.ships,
      };
    } catch (error) {
      app.fail(error);
    }
  }

  function startNew() {
    editing = { id: null, name: '', text: TEMPLATE, ships: false };
  }

  // Removes the file of the user for `syntax`. A syntax that ships with
  // the app is as it shipped afterwards.
  async function remove(syntax: SyntaxInfo) {
    try {
      await api.syntaxDelete(syntax.id);
    } catch (error) {
      app.fail(error);
    }
  }

  async function saveAssociations(list: Association[]) {
    associations = list;
    try {
      await api.syntaxAssociationsSet(list);
    } catch (error) {
      app.fail(error);
    }
  }

  // The line the user is adding to the list of associations.
  let pattern = $state('');
  let chosen = $state('');
  function add() {
    const named = pattern.trim();
    if (!named || !chosen) return;
    void saveAssociations([
      ...associations.filter((one) => one.pattern !== named),
      { pattern: named, syntax: chosen, force: false },
    ]);
    pattern = '';
  }

  const nameOf = (id: string) =>
    id === ''
      ? 'No syntax'
      : (app.syntaxes.find((one) => one.id === id)?.name ?? id);
</script>

{#if editing}
  <LogSyntaxEditor {...editing} onclose={() => (editing = null)} />
{/if}

<section class="syntax-area" aria-labelledby="syntax-area-syntaxes">
  <div class="syntax-area-head">
    <h4 id="syntax-area-syntaxes">Syntaxes</h4>
    <button class="btn small" onclick={startNew}>New syntax</button>
  </div>
  <p class="why">
    A syntax colours the lines of a file you treat as a log, and divides them
    into the columns of the table. A syntax you make or change is saved as a
    file of yours, outside of your folders.
  </p>
  <div class="syntax-list">
    {#each app.syntaxes as syntax (syntax.id)}
      <div class="syntax-row">
        <div class="syntax-about">
          <span class="syntax-name">{syntax.name}</span>
          <span class="syntax-kind"
            >{syntax.builtin ? 'ships with the app' : 'yours'}</span
          >
          <div class="syntax-rules">
            {#each syntax.paints as paint, at (at)}
              {@const look = paintLook(paint, 'span')}
              <span class="syntax-rule {look.classes}" style={look.style}
                >{paint.name}</span
              >
            {/each}
          </div>
          {#each syntax.problems as problem (problem)}
            <div class="syntax-problem">{problem}</div>
          {/each}
        </div>
        <button
          class="btn small"
          aria-label="Edit the syntax {syntax.name}"
          onclick={() => edit(syntax)}>Edit</button
        >
        {#if !syntax.builtin}
          <button
            class="btn small"
            aria-label="{syntax.ships
              ? 'Reset'
              : 'Remove'} the syntax {syntax.name}"
            onclick={() => remove(syntax)}
            >{syntax.ships ? 'Reset' : 'Remove'}</button
          >
        {/if}
      </div>
    {/each}
  </div>
</section>

<section class="syntax-area" aria-labelledby="syntax-area-files">
  <div class="syntax-area-head">
    <h4 id="syntax-area-files">File associations</h4>
  </div>
  <p class="why">
    Which syntax a file gets by its name. <code>*.log</code> names every file whose
    name ends with ".log". A pattern with a "/" is compared with the path of a file
    inside its folder. A file gets a syntax only while you treat it as a log.
  </p>
  <div class="syntax-list syntax-files">
    {#each associations as one (one.pattern)}
      <!-- Where the last part of the pattern starts: at its last "/", or
           at its start when it has none. -->
      {@const cut = Math.max(0, one.pattern.lastIndexOf('/'))}
      <div class="syntax-row">
        <code class="syntax-pattern" title={one.pattern}
          ><span class="syntax-pattern-start">{one.pattern.slice(0, cut)}</span
          ><span class="syntax-pattern-end">{one.pattern.slice(cut)}</span
          ></code
        >
        <span class="syntax-arrow" aria-hidden="true">→</span>
        <span class="syntax-gets"
          >{nameOf(one.syntax)}{#if one.force}<span class="syntax-kind"
              >replaces the colours of the language</span
            >{/if}</span
        >
        <button
          class="btn small"
          aria-label="Remove the line for {one.pattern}"
          onclick={() =>
            saveAssociations(
              associations.filter((other) => other.pattern !== one.pattern),
            )}>Remove</button
        >
      </div>
    {:else}
      <div class="why">No file gets a syntax by its name yet.</div>
    {/each}
    <div class="syntax-row syntax-add">
      <input
        class="input"
        aria-label="A name or a pattern for files"
        placeholder="*.log"
        spellcheck="false"
        bind:value={pattern}
        onkeydown={(event) => event.key === 'Enter' && add()}
      />
      <span class="syntax-arrow" aria-hidden="true">→</span>
      <select class="input" aria-label="The syntax" bind:value={chosen}>
        <option value="" disabled>Syntax…</option>
        {#each app.syntaxes as syntax (syntax.id)}
          <option value={syntax.id}>{syntax.name}</option>
        {/each}
      </select>
      <button
        class="btn small"
        disabled={!pattern.trim() || !chosen}
        onclick={add}>Add</button
      >
    </div>
  </div>
  <p class="why">
    A file whose language the app colours by itself keeps those colours, unless
    you chose a syntax for that file with the syntax button above its lines.
  </p>
</section>
