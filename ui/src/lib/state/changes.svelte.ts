// The state of the Commits tab of the sidebar and of the change tabs. One
// instance, `changes`, is shared by the components that need it. The Rust
// side is `git_changes.rs`.
//
// `tab` says which tab of the sidebar is open. "Files" holds the file tree,
// "Search" finds text in the files (lib/state/search.svelte.ts), "Trail"
// holds the code trail and the pinned lines (TrailPanel.svelte), "Branches"
// holds the branches of the repository (lib/state/branches.svelte.ts), and
// "Commits" holds one of two lists.
//   - While `listed` is null, it is the list of the commits of the current
//     branch (CommitList.svelte): `commits`, read from git in parts of
//     `LOG_PAGE` commits as the user scrolls down.
//   - While `listed` is set, it is the list of the files of one commit, or
//     of the files with changes that are not committed (ChangesPanel.svelte):
//     `set`.
//
// The change tabs. A click on a file of the list opens a file tab that
// shows what the change did to that file (see `ChangeTab` in $lib/changes).
// `tabs` keeps what each of these tabs shows, by the `path` of the tab.

import { api, type GitChangeSet, type GitLogEntry } from '$lib/ipc';
import type { ChangeTab } from '$lib/changes';

// The tabs of the sidebar.
export type SideTab = 'files' | 'search' | 'trail' | 'commits' | 'branches';

// How many commits are read from git at a time.
export const LOG_PAGE = 200;

class ChangesState {
  // Which tab of the sidebar is open. The Commits tab and the Branches tab
  // exist only in a git repository. App.svelte shows the file tree when
  // `tab` is `commits` or `branches` and the open folder is not inside one.
  tab = $state<SideTab>('files');
  // The commits of the current branch that were read so far, newest first.
  commits = $state.raw<GitLogEntry[]>([]);
  // True when the branch has older commits than the last one of `commits`.
  moreCommits = $state(false);
  // True while a part of the list of commits is being read.
  readingCommits = $state(false);
  // False until the list of commits was read for the first time.
  commitsLoaded = $state(false);
  // How far the list of commits was scrolled, in pixels, when the user
  // left it. The list is scrolled there again when it is shown again.
  commitsTop = 0;
  // The change whose files the user was looking at when they went back to
  // the list of commits: the full hash of the commit, or an empty text for
  // the changes that are not committed. It is null when the user did not
  // come back from a change. The list of commits takes it when it appears,
  // sets it to null, and marks the row of that change for a moment
  // (CommitList.svelte).
  leftChange: string | null = null;
  // How many times the list of commits on screen was replaced by another
  // one, because the newest commit of the branch is another one now. The
  // list is scrolled to its top whenever this number changes.
  commitsReplaced = $state(0);
  // Counts the times the list of commits was read from its start, so that
  // an answer for an earlier reading is dropped.
  private logAsked = 0;

  // True while the search box of the Commits tab is open. The box takes the
  // place of the tabs in the head of the sidebar, and holds
  // `commitQuery` for the list of commits and `fileQuery` for the list of
  // the files of a change.
  searching = $state(false);
  // The words the list of commits is cut down to, or an empty text. A
  // commit stays in the list when its message, its hash or its author
  // holds every word.
  commitQuery = $state('');
  // The words the list of the files of a change is cut down to, or an empty
  // text. A file stays in the list when its path holds every word.
  fileQuery = $state('');

  // The Commits tab shows the files of this change in place of the list of
  // commits, or with null the list of commits. `commit` is the full hash of
  // a commit, or null for the changes that are not committed.
  listed = $state<{ commit: string | null } | null>(null);
  // The change set that `listed` names, once git has answered.
  set = $state.raw<GitChangeSet | null>(null);
  // False from the moment a change set is asked for until git has answered.
  loaded = $state(false);
  // Why the change set could not be read, or null.
  problem = $state<string | null>(null);
  // The folders of the list that the user closed, by their path.
  closed = $state<Record<string, boolean>>({});
  // What every change tab shows, by the `path` of the tab. An entry stays
  // after its tab is closed, so that Back can show the tab again.
  tabs = $state<Record<string, ChangeTab>>({});

  // Counts the calls of `load`, so that an answer for an earlier call is
  // dropped.
  private asked = 0;

  // Reads the newest commits of the branch from git. The list that is on
  // screen is kept when its newest commit is still the newest one, so that
  // a list the user has scrolled down does not lose the parts that were
  // read. Otherwise the list is replaced by its first part.
  async loadCommits() {
    const ticket = ++this.logAsked;
    this.readingCommits = true;
    try {
      const log = await api.gitLog(0, LOG_PAGE);
      if (ticket !== this.logAsked) return;
      const first = log?.commits ?? [];
      const same =
        first.length > 0 &&
        this.commits.length >= first.length &&
        first[0].commit === this.commits[0].commit;
      if (!same) {
        if (this.commits.length) this.commitsReplaced++;
        this.commits = first;
        this.moreCommits = log?.more ?? false;
      }
    } catch {
      if (ticket !== this.logAsked) return;
      this.commits = [];
      this.moreCommits = false;
    }
    this.commitsLoaded = true;
    this.readingCommits = false;
  }

  // Reads the next part of the list of commits, when there is one and no
  // part is being read.
  async loadMoreCommits() {
    if (!this.moreCommits || this.readingCommits) return;
    const ticket = this.logAsked;
    this.readingCommits = true;
    try {
      const log = await api.gitLog(this.commits.length, LOG_PAGE);
      if (ticket !== this.logAsked) return;
      this.commits = [...this.commits, ...(log?.commits ?? [])];
      this.moreCommits = log?.more ?? false;
    } catch {
      if (ticket !== this.logAsked) return;
      this.moreCommits = false;
    }
    this.readingCommits = false;
  }

  // Opens the Commits tab on the files of the commit with the full hash
  // `commit`, or with null on the files with changes that are not
  // committed.
  show(commit: string | null) {
    const same = this.listed && this.listed.commit === commit;
    this.tab = 'commits';
    this.listed = { commit };
    if (!same) {
      this.set = null;
      this.closed = {};
      this.fileQuery = '';
    }
    return this.load();
  }

  // Reads the change set that `listed` names from git. The list that is on
  // screen stays until the new one arrives.
  async load() {
    const listed = this.listed;
    if (!listed) return;
    const ticket = ++this.asked;
    if (!this.set) this.loaded = false;
    this.problem = null;
    try {
      const set =
        listed.commit == null
          ? await api.gitUncommittedChanges()
          : await api.gitCommitChanges(listed.commit);
      if (ticket !== this.asked) return;
      this.set = set;
      if (!set) this.problem = 'Git has no changes to list for this folder.';
    } catch (error: any) {
      if (ticket !== this.asked) return;
      this.set = null;
      this.problem = error?.message ?? String(error);
    }
    this.loaded = true;
  }

  // Shows the list of commits again, in place of the files of a change.
  hide() {
    this.asked++;
    if (this.listed) this.leftChange = this.listed.commit ?? '';
    this.listed = null;
    this.set = null;
    this.loaded = false;
    this.problem = null;
  }

  // Opens or closes the folder at `path` of the list.
  toggle(path: string) {
    if (this.closed[path]) delete this.closed[path];
    else this.closed[path] = true;
  }

  // Forgets everything. Called when another folder is opened.
  reset() {
    this.hide();
    this.leftChange = null;
    this.closed = {};
    this.tabs = {};
    this.tab = 'files';
    this.logAsked++;
    this.commits = [];
    this.moreCommits = false;
    this.readingCommits = false;
    this.commitsLoaded = false;
    this.commitsTop = 0;
    this.searching = false;
    this.commitQuery = '';
    this.fileQuery = '';
  }

  // Opens the search box of the Commits tab, or closes it. Closing it
  // empties the words of the list that is on screen, so that the whole list
  // is shown again.
  toggleSearch() {
    this.searching = !this.searching;
    if (this.searching) return;
    if (this.listed) this.fileQuery = '';
    else this.commitQuery = '';
  }
}

export const changes = new ChangesState();
