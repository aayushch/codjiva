// The state of discussions: the questions the user asks about code or about
// a visual of it, and the answers. One instance, `discuss`, is shared by
// every component. The Rust side is `threads.rs`.
//
// A discussion belongs to a target (see `Target` in $lib/discuss): a part
// of a file, a whole file, a change, or a visual. A target can have several
// discussions. One of them is on show, and the user can start another.
//
// Pinned discussions. The user can pin a discussion about code. A pinned
// discussion stays open in the panel beside the source view when the user
// goes to another file, and the panel lists it beside every file. The ids
// of the pinned discussions are `app.pinnedThreads`, where the comment says
// what pinning does. This module has the functions that pin, open and list
// them: `togglePin`, `followRef`, `open` and `pinned`.
//
// Finding a discussion. The dialog that lists every discussion
// (DiscussionsDialog.svelte) reads `entries` and calls `goTo` for the one
// the user chooses.
//
// Notes. An answer can put notes on the visual that was on screen. The
// frame that shows a visual asks `notesFor` for the notes of its artifact and
// sends them to the visual, which draws them (see VisualFrame.svelte and
// FilmPlayer.svelte). `notesOn` switches all of them on and off.

import {
  api,
  type AnswerRef,
  type AppError,
  type ArtifactSummary,
  type AskAbout,
  type AskRequest,
  type ChangeRef,
  type GitChangeSet,
  type Scope,
  type ScopeCandidates,
  type ScopeNow,
  type Thread,
} from '$lib/ipc';
import { kindWord, PIPELINE_PREFIX } from '$lib/artifacts';
import { changeTabOf } from '$lib/changes';
import { discussionEntries, discussionKind } from '$lib/discussions';
import type { BarPlace } from '$lib/select-bar';
import {
  asMade,
  isCodeThread,
  notesOf,
  sameScope,
  scopesOf,
  targetKey,
  targetOfThread,
  threadsOf,
  type FileScope,
  type ShownNote,
  type Target,
} from '$lib/discuss';
import { app } from './app.svelte';

// The question that is waiting for its answer.
//   - `key` is the `targetKey` of the target it was asked about.
//   - `text` is the question.
//   - `agent` is the name of the agent, once it is known, and `continues`
//     whether it continues an earlier conversation.
//   - `activity` is the last thing the agent did, such as reading a file.
//   - `said` is what the agent has written since then.
//   - `notice` is something the user should know, or null.
export type PendingAsk = {
  askId: string;
  key: string;
  text: string;
  agent: string | null;
  continues: boolean;
  activity: string;
  said: string;
  notice: string | null;
};

// Lines the user selected in the source view, with what they can stand for
// and where the bar that offers to discuss or visualise them belongs.
//   - `candidates` holds the selected lines as a scope, and the definition
//     around them when there is one.
//   - `useSymbol` is true while the bar acts on that definition and not on
//     the lines.
//   - `place` is where the bar is in the window (see `BarPlace` in
//     $lib/select-bar).
export type SourceSelection = {
  path: string;
  candidates: ScopeCandidates;
  useSymbol: boolean;
  place: BarPlace;
};

// Stands for "a discussion that has not been started yet" where the id of a
// discussion is expected.
const NEW = 'new';

class DiscussState {
  // Every discussion of the open workspace, the one that was added to last
  // first.
  threads = $state<Thread[]>([]);
  // The question that is waiting for its answer, or null. One question is
  // asked at a time.
  pending = $state<PendingAsk | null>(null);
  // Whether visuals show the notes that answers put on them.
  notesOn = $state(true);
  // The id of the note the user clicked last, on a visual or in a list, or
  // null. The list of an answer draws that note as chosen.
  focusNote = $state<string | null>(null);
  // What the user has typed and not yet asked, by `targetKey`.
  drafts = $state<Record<string, string>>({});
  // The lines selected in the source view, or null.
  selection = $state<SourceSelection | null>(null);
  // The id of the artifact that is being built again with the current
  // runtime, or null.
  updating = $state<string | null>(null);
  // Which discussion each target shows, by `targetKey`: the id of a
  // discussion, or `NEW`. A target that is not listed shows its newest
  // discussion.
  private chosen = $state<Record<string, string>>({});
  // Counts the questions asked, to give each an id of its own.
  private asked = 0;
  // Counts the selections made, so that a slow answer about an old selection
  // cannot replace the answer about a newer one.
  private selections = 0;
  // `reloading` is true while `reload` waits for the discussions.
  // `reloadAgain` is true when they have to be read once more after that.
  private reloading = false;
  private reloadAgain = false;

  // Reads the discussions of the open workspace again. App.svelte calls it
  // when a workspace is opened or closed.
  //
  // One request runs at a time. When `reload` is called while a request is
  // running, no second request is started: the discussions are read once
  // more when the running request has answered. An answer is dropped when
  // another workspace is open by then than the one it was asked for.
  async reload() {
    if (!app.workspace) {
      this.threads = [];
      this.pending = null;
      this.selection = null;
      return;
    }
    if (this.reloading) {
      this.reloadAgain = true;
      return;
    }
    this.reloading = true;
    try {
      do {
        this.reloadAgain = false;
        const root: string | undefined = app.workspace?.root;
        if (!root) break;
        const threads = await api.threadList();
        if (app.workspace?.root === root) this.threads = threads;
      } while (this.reloadAgain);
    } catch (error) {
      app.fail(error);
    } finally {
      this.reloading = false;
    }
  }

  // Called by App.svelte when a file on screen changed on disk. `paths`
  // are the paths of the files on screen. The discussions are read again
  // when one of them is about a part of one of these files, because such a
  // discussion says where that part is in the file now (`Thread.scopeNow`).
  // Any other discussion says nothing that depends on the text of a file,
  // so nothing is read for it.
  //
  // While a request of `reload` is running, the discussions it will give
  // are not known yet, so they are read once more after it.
  filesChanged(paths: (string | null | undefined)[]) {
    if (this.reloading) return void (this.reloadAgain = true);
    const about = this.threads.some(
      (thread) => thread.scope && paths.includes(thread.path),
    );
    if (about) void this.reload();
  }

  threadsFor(target: Target): Thread[] {
    return threadsOf(this.threads, target);
  }

  // The discussion that `target` shows: the one the user chose, or its
  // newest one. Null while the user is starting a new one, and for a target
  // without a discussion.
  shown(target: Target): Thread | null {
    const all = this.threadsFor(target);
    const pick = this.chosen[targetKey(target)];
    if (pick === NEW) return null;
    return all.find((one) => one.id === pick) ?? all[0] ?? null;
  }

  choose(target: Target, id: string) {
    this.chosen[targetKey(target)] = id;
  }

  // Makes the next question about `target` start a new discussion.
  startNew(target: Target) {
    this.chosen[targetKey(target)] = NEW;
  }

  // The notes on the artifact with the id `artifactId`, numbered.
  notesFor(artifactId: string): ShownNote[] {
    return notesOf(this.threads, artifactId);
  }

  // The parts of the file at `path` that have a discussion or a visual.
  scopesIn(path: string): FileScope[] {
    return scopesOf(this.threads, app.artifacts, path);
  }

  // Where the part `scope` is in its file now. A part that no discussion
  // and no visual has located yet is taken to be on the lines it was made
  // on.
  nowOf(scope: Scope): ScopeNow {
    return (
      this.scopesIn(scope.path).find((one) => sameScope(one.scope, scope))
        ?.now ?? asMade(scope)
    );
  }

  // What is open in the panel beside the source view, as a target: the
  // open part of a file (`app.scope`), or the whole file `app.talkFile`.
  // Null while the panel lists what the file on screen has.
  openTarget = $derived<Target | null>(
    app.scope
      ? { path: app.scope.path, scope: app.scope }
      : app.talkFile
        ? { path: app.talkFile, file: true }
        : null,
  );

  // What is open in the panel beside the code, as the panel shows it now:
  // a part of a file or a whole file, as a target, or null.
  //   - Beside the text of a file it is `openTarget`.
  //   - Beside a diff it is `openTarget` only while the discussion on show
  //     is pinned, because a pinned discussion is shown everywhere. Any
  //     other open discussion belongs to the text of its file. The panel
  //     shows the discussion about the change instead, and the open
  //     discussion is on show again when the text is.
  codeTarget = $derived.by<Target | null>(() => {
    if (app.changeShown && !this.openIsPinned()) return null;
    return this.openTarget;
  });

  // What the discussion about the change on screen is about, as a target,
  // or null while no diff with two versions is on screen
  // (`app.shownChange`). It is the change of the one file on screen. While
  // `app.changeTalkWhole` is true it is the whole change that file belongs
  // to: the commit, or everything that is not committed.
  changeTarget = $derived.by<Target | null>(() => {
    const shown = app.shownChange;
    if (!shown) return null;
    if (app.changeTalkWhole && shown.whole)
      return { path: '', change: shown.whole };
    return { path: '', change: shown.file };
  });

  // The pinned discussions that exist, in the order of `threads`.
  pinned = $derived(
    this.threads.filter((one) => app.pinnedThreads.includes(one.id)),
  );

  isPinned(id: string): boolean {
    return app.pinnedThreads.includes(id);
  }

  // Pins the discussion with the id `id`, or takes its pin away when it is
  // pinned.
  togglePin(id: string) {
    if (this.isPinned(id)) app.unpinThread(id);
    else app.pinThread(id);
  }

  // True when the discussion on show in the panel beside the source view
  // is pinned. `app.openTalkPinned` is this function (see the end of this
  // file).
  openIsPinned(): boolean {
    const thread = this.openTarget ? this.shown(this.openTarget) : null;
    return !!thread && this.isPinned(thread.id);
  }

  // Shows the discussion `thread` in the panel beside the code, whatever
  // file or diff is on screen: the panel opens the part of the file, or
  // the whole file, that the discussion is about, with this discussion on
  // show. What is on screen stays the same. Nothing happens for a
  // discussion about a visual or about a change: the first belongs to the
  // panel beside its visual, and the second is shown only beside its own
  // diff.
  open(thread: Thread) {
    if (!isCodeThread(thread)) return;
    if (thread.scope) app.openScope(thread.scope);
    else app.openFileTalk(thread.path, false);
    this.choose(targetOfThread(thread), thread.id);
  }

  // The rows of the list of every discussion, the one that was added to
  // last first (see $lib/discussions). They are worked out when the
  // discussions or the visuals change, and only while something reads
  // them, which is while the dialog that lists them is open.
  entries = $derived.by(() => {
    const titles = new Map(app.artifacts.map((one) => [one.id, one.title]));
    return discussionEntries(this.threads, (id) => titles.get(id) ?? null);
  });

  // Shows the discussion `thread` where the app shows discussions of its
  // kind, with this discussion on show.
  //   - A discussion about a file or a part of a file: the file is
  //     selected and its text is shown, at the first line of the part, and
  //     the panel beside it opens the discussion.
  //   - A discussion about a visual or a film: the visual is shown, and the
  //     panel beside it opens its "Ask" tab.
  //   - A discussion about a commit, or about the changes that are not
  //     committed: a change tab is opened for the file the discussion is
  //     about, or for the first file of the change when it is about the
  //     whole change, and the panel beside the diff opens the discussion.
  //   - A discussion about two versions the user chose to compare is not
  //     opened. It does not record how the user got to those two versions,
  //     so the diff cannot be shown again. A message says so.
  async goTo(thread: Thread): Promise<void> {
    const kind = discussionKind(thread);
    if (kind === 'visual') return this.goToVisual(thread);
    if (kind === 'change') return this.goToChange(thread);
    const path = thread.scope?.path ?? thread.path;
    let line: number | undefined;
    if (thread.scope) line = this.nowOf(thread.scope).startLine;
    await app.selectFile(path, line);
    if (app.selected !== path) return;
    if (app.tab !== 'source') await app.setTab('source');
    // The lines of the discussion are lines of the text of the file, so
    // the text is shown, and not the changes of the file.
    if (app.diffing) app.toggleDiff();
    this.open(thread);
  }

  // `goTo` for a discussion about a visual or a film.
  private async goToVisual(thread: Thread) {
    const artifact = app.artifacts.find((one) => one.id === thread.artifactId);
    if (!artifact) {
      app.notify('The visual of that discussion is no longer there.', 'error');
      return;
    }
    await app.openArtifact(artifact);
    app.inspectorOpen = true;
    app.inspectorTab = 'ask';
    this.choose({ path: thread.path, artifact }, thread.id);
  }

  // `goTo` for a discussion about a change.
  private async goToChange(thread: Thread) {
    const change = thread.change;
    if (!change) return;
    const onDisk = change.new != null && change.new.commit == null;
    const uncommitted = !change.commit && (onDisk || !change.path);
    if (!change.commit && !uncommitted) {
      app.notify(
        'That discussion is about two versions that were compared. The ' +
          'comparison cannot be opened again from this list.',
        'error',
      );
      return;
    }
    let set: GitChangeSet | null;
    try {
      if (change.commit) set = await api.gitCommitChanges(change.commit);
      else set = await api.gitUncommittedChanges();
    } catch (error) {
      app.fail(error);
      return;
    }
    let file = set?.files[0];
    if (change.path) file = set?.files.find((one) => one.path === change.path);
    if (!set || !file) {
      app.notify('The change of that discussion is no longer there.', 'error');
      return;
    }
    await app.openChange(changeTabOf(set, file));
    // A pinned discussion that is open is shown beside a diff too, in the
    // place of the discussion about the change. It is closed, and stays
    // pinned.
    if (this.openIsPinned()) app.closeScope();
    app.changeTalkWhole = !change.path;
    app.inspectorOpen = true;
    this.choose({ path: '', change }, thread.id);
  }

  // Goes to the place `ref` that an answer of the discussion `thread`
  // names: selects its file and shows its line.
  //
  // Pinning. The discussion is pinned first when it is about code and the
  // place is in another file than the one the discussion is about. It is
  // then also opened in the panel beside the source view. Both together
  // keep the discussion on screen beside the file the user goes to. A place
  // in the discussion's own file pins nothing.
  //
  // The code trail. For a discussion about code, the place becomes a stop
  // of the trail under the file the discussion is about (see `TrailVia` in
  // app.svelte.ts). The stop has the title of the discussion as its name.
  //
  // A discussion about a visual or about a change is not pinned, and its
  // links add no such stop. The file is then selected as if the user had
  // opened it. The same holds for an answer that is still being written
  // (`thread` is null).
  followRef(thread: Thread | null, ref: AnswerRef) {
    if (!thread || !isCodeThread(thread))
      return app.openLine(ref.path, ref.line);
    if (ref.path !== thread.path) {
      app.pinThread(thread.id);
      this.open(thread);
    }
    return app.openLine(ref.path, ref.line, {
      kind: 'discussion',
      from: thread.path,
      to: {
        path: ref.path,
        line: ref.line,
        text: '',
        name: thread.title,
        how: 'discussion',
        fromLine: thread.scope ? this.nowOf(thread.scope).startLine : null,
      },
    });
  }

  // Asks `text` about `target`, in the discussion the target shows or in a
  // new one. `about` says what the user was looking at: the part that was
  // selected, or the moment of a film.
  //
  // The question is asked once the workspace's .codjiva folder is ready,
  // which can mean that the .gitignore question is answered first. The text
  // is taken out of the target's draft when the question starts, and put
  // back if the question fails, so that the user can ask again.
  ask(target: Target, text: string, about: AskAbout = {}) {
    const words = text.trim();
    if (!words || this.pending) return;
    app.withStore(() => this.run(target, words, about));
  }

  private async run(target: Target, words: string, about: AskAbout) {
    if (this.pending) return;
    const key = targetKey(target);
    const thread = this.shown(target);
    const askId = `ask-${Date.now()}-${++this.asked}`;
    const request: AskRequest = {
      threadId: thread?.id,
      path: target.path,
      scope: thread
        ? undefined
        : (target.scope ?? target.artifact?.scope ?? undefined),
      change: thread ? undefined : (target.change ?? undefined),
      file: !thread && !!target.file,
      text: words,
      about: {
        ...about,
        artifactId: target.artifact?.id,
        version: target.version ?? undefined,
      },
    };
    this.pending = {
      askId,
      key,
      text: words,
      agent: null,
      continues: false,
      activity: '',
      said: '',
      notice: null,
    };
    this.drafts[key] = '';
    const mine = () => (this.pending?.askId === askId ? this.pending : null);
    try {
      const made = await api.threadAsk(request, askId, (event) => {
        const pending = mine();
        if (!pending) return;
        if (event.type === 'started') {
          pending.agent = event.agent;
          pending.continues = event.continues;
        } else if (event.type === 'tool') {
          pending.activity = `${event.name} ${event.summary}`.trim();
          pending.said = '';
        } else if (event.type === 'text') pending.said = event.text;
        else pending.notice = event.text;
      });
      this.threads = [
        made,
        ...this.threads.filter((one) => one.id !== made.id),
      ];
      this.chosen[key] = made.id;
      // An answer that adds notes is of no use while notes are hidden.
      if (made.messages.at(-1)?.notes?.length) this.notesOn = true;
    } catch (error) {
      if ((error as AppError).code !== 'cancelled') app.fail(error);
      if (!this.drafts[key]) this.drafts[key] = words;
    } finally {
      if (mine()) this.pending = null;
    }
  }

  // Opens the discussions about the whole change `change` (a commit, or
  // every change that is not committed) in the panel beside the diff view.
  // When the change has no discussion yet, the agent is asked at once to
  // explain it. When it has one, that discussion is shown and nothing is
  // asked again.
  explain(change: ChangeRef) {
    app.discussChange(true);
    const target: Target = { path: '', change };
    if (this.pending || this.threadsFor(target).length) return;
    this.ask(
      target,
      change.commit
        ? 'Explain this commit: what it changes and why.'
        : 'Explain these uncommitted changes: what they do and why.',
    );
  }

  // Stops the question that is waiting for its answer.
  cancel() {
    if (this.pending) api.jobCancel(this.pending.askId).catch(() => {});
  }

  // Deletes a discussion, and with it the notes its answers put on visuals
  // and its pin.
  async deleteThread(id: string) {
    try {
      await api.threadDelete(id);
      this.threads = this.threads.filter((one) => one.id !== id);
      app.unpinThread(id);
    } catch (error) {
      app.fail(error);
    }
  }

  // Builds the version `version` of `artifact` again with the runtime of
  // this app. A version that an older runtime built cannot show notes, and
  // has no legend strip. The new version is then the one on show. Nothing
  // changes when the new page does not pass its checks, and the user is
  // told why.
  async update(artifact: ArtifactSummary, version: number) {
    if (this.updating) return;
    this.updating = artifact.id;
    try {
      const made = await api.artifactRebuild(artifact.id, version);
      await app.reloadArtifacts();
      if (app.currentArtifact?.id === artifact.id) {
        app.pickedVersion = null;
        await app.loadDetail();
      }
      app.notify(`Updated the ${kindWord(artifact)} to version ${made}.`);
    } catch (error) {
      app.fail(error);
    } finally {
      this.updating = null;
    }
  }

  // Starts a job that changes `artifact` according to the discussion
  // `thread`: a new version is made from the version `version`, by an agent
  // that knows what was said.
  apply(artifact: ArtifactSummary, version: number, thread: Thread) {
    const question =
      [...thread.messages].reverse().find((one) => one.role === 'user')?.text ??
      '';
    return app.startJob(
      {
        kind: 'feedback',
        subject: [],
        artifactId: artifact.id,
        baseVersion: version,
        feedback: {
          text:
            `Change the ${kindWord(artifact)} so that it shows what our ` +
            `discussion found about this question: ${question}`,
        },
        thread: thread.id,
      },
      artifact.kind === 'pipeline'
        ? PIPELINE_PREFIX + artifact.id
        : artifact.subject[0],
    );
  }

  // Works out what lines `startLine` to `endLine` of the file at `path` can
  // stand for, and makes them the selection, so that the source view shows
  // the bar that offers to discuss or visualise them. `place` is where that
  // bar belongs. A selection of blank lines is no selection.
  async select(
    path: string,
    startLine: number,
    endLine: number,
    place: BarPlace,
  ) {
    const mine = ++this.selections;
    try {
      const candidates = await api.scopeForSelection(path, startLine, endLine);
      if (mine !== this.selections) return;
      this.selection = {
        path,
        candidates,
        useSymbol: candidates.exact,
        place,
      };
    } catch {
      if (mine === this.selections) this.selection = null;
    }
  }

  clearSelection() {
    this.selections++;
    this.selection = null;
  }
}

export const discuss = new DiscussState();

// `app` asks this when the user goes to another file, to know whether the
// open discussion stays (see `openTalkPinned` in app.svelte.ts).
app.openTalkPinned = () => discuss.openIsPinned();
app.reloadThreads = () => void discuss.reload();
