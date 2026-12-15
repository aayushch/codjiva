// The state of the Branches tab of the sidebar. One instance, `branches`,
// is shared by the components that need it. The Rust side is
// `git_branches.rs`.
//
// The tab holds one of two lists.
//   - While `compared` is null, it is the list of the branches of the
//     repository (BranchList.svelte): `list`.
//   - While `compared` is set, it is the list of the files that differ
//     between two branches (BranchChanges.svelte): `set`.
//
// Comparing takes two steps. The user first chooses "Select for compare"
// in the menu of one branch, which is then `picked`. The menu of every
// other branch then has a command that compares the picked branch with
// that branch (`compare`). The picked branch stays picked until the user
// picks another one or takes the choice back (`unpick`).
//
// The two branches of a comparison are named as in a pull request. `head`
// is the branch whose changes are shown, which is the picked branch.
// `base` is the branch it is compared with, which a pull request would
// merge it into. The interface writes them as "head → base".
//
// A comparison shows one of two things (`sinceSplit`).
//   - Without it, every difference between the two branches as they are
//     now. This is what a comparison starts with.
//   - With it, only what `head` changed since the two branches parted,
//     which is what a pull request of `head` into `base` shows.
// `setSinceSplit` changes between the two, and `swap` exchanges the two
// branches.
//
// `app.switchBranch` (app.svelte.ts) checks out a branch. It is there and
// not here because it first asks about the changes that are not saved.

import { api, type GitBranch, type GitComparison } from '$lib/ipc';

class BranchesState {
  // The branches of the repository, in the order git_branches.rs gives
  // them: the branch that is checked out, the other local branches, and
  // then the remote-tracking branches.
  list = $state.raw<GitBranch[]>([]);
  // False until the list was read for the first time.
  loaded = $state(false);
  // True while git is being asked for the list.
  private reading = false;
  // True when `load` was called while git was being asked. Git is then
  // asked once more when the answer arrives, because a branch may have
  // changed after git read the list.
  private readAgain = false;
  // Counts the times everything was forgotten (`reset`), so that an answer
  // for the folder that was open before is dropped.
  private folder = 0;
  // How far the list of branches was scrolled, in pixels, when the user
  // left it. The list is scrolled there again when it is shown again.
  top = 0;

  // True while the search box of the Branches tab is open. The box takes
  // the place of the tabs in the head of the sidebar, and holds
  // `branchQuery` for the list of branches and `fileQuery` for the list of
  // the files that differ.
  searching = $state(false);
  // The words the list of branches is cut down to, or an empty text. A
  // branch stays in the list when its name or the name of the author of
  // its newest commit holds every word.
  branchQuery = $state('');
  // The words the list of the files that differ is cut down to, or an
  // empty text. A file stays in the list when its path holds every word.
  fileQuery = $state('');

  // The full name of the branch the user selected to compare another
  // branch with, or null.
  picked = $state<string | null>(null);

  // The tab shows the files that differ between these two branches in
  // place of the list of branches, or with null the list of branches.
  // `base` and `head` are full names. `head` is the branch whose changes
  // are shown and `base` the branch it is compared with. `sinceSplit` is
  // true when only what `head` changed since the two parted is shown.
  compared = $state<{
    base: string;
    head: string;
    sinceSplit: boolean;
  } | null>(null);
  // The comparison that `compared` names, once git has answered.
  set = $state.raw<GitComparison | null>(null);
  // False from the moment a comparison is asked for until git has
  // answered.
  setLoaded = $state(false);
  // Why the comparison could not be read, or null.
  problem = $state<string | null>(null);
  // The folders of the list of files that the user closed, by their path.
  closed = $state<Record<string, boolean>>({});
  // Counts the calls of `loadCompared`, so that an answer for an earlier
  // call is dropped.
  private asked = 0;

  // The full name of the branch git is switching to, or null while no
  // switch is running (see `app.switchBranch`).
  switching = $state<string | null>(null);

  // The branch `picked` names, or null when none is picked or git no
  // longer has that branch.
  pickedBranch = $derived(
    this.list.find((branch) => branch.refname === this.picked) ?? null,
  );

  // Reads the list of branches from git. One call asks git at a time. A
  // call that arrives meanwhile makes git be asked once more afterwards.
  //
  // When the comparison on screen is of a branch whose newest commit is
  // another one now, the comparison is read again as well.
  async load() {
    if (this.reading) {
      this.readAgain = true;
      return;
    }
    this.reading = true;
    const folder = this.folder;
    try {
      const list = await api.gitBranches();
      if (folder === this.folder) {
        this.list = list ?? [];
        this.loaded = true;
        if (this.movedOn()) void this.loadCompared();
      }
    } catch {
      // Without an answer the list on screen stays.
      if (folder === this.folder) this.loaded = true;
    }
    this.reading = false;
    if (this.readAgain) {
      this.readAgain = false;
      void this.load();
    }
  }

  // True when the comparison on screen was made of a commit that is no
  // longer the newest commit of its branch. A branch that git no longer
  // has does not count, because there is nothing newer to compare.
  private movedOn(): boolean {
    const set = this.set;
    if (!this.compared || !set) return false;
    return [set.base, set.head].some((tip) => {
      const now = this.list.find((branch) => branch.refname === tip.refname);
      return now != null && now.commit !== tip.commit;
    });
  }

  // Selects the branch with the full name `refname` to compare another
  // branch with.
  pick(refname: string) {
    this.picked = refname;
  }

  // Takes back `pick`: no branch is selected for compare afterwards. A
  // comparison that is on screen stays as it is.
  unpick() {
    this.picked = null;
  }

  // Shows the files that differ between the branches with the full names
  // `base` and `head` in place of the list of branches (see `compared`).
  //
  // When the two branches are the ones on screen, in either order, the
  // list on screen stays until the new one arrives, and the closed folders
  // and the words of the search box are kept. For two other branches the
  // list starts empty.
  compare(base: string, head: string, sinceSplit = false) {
    const now = this.compared;
    const sameOrder = now?.base === base && now?.head === head;
    const swapped = now?.base === head && now?.head === base;
    this.compared = { base, head, sinceSplit };
    if (!sameOrder && !swapped) {
      this.set = null;
      this.closed = {};
      this.fileQuery = '';
    }
    return this.loadCompared();
  }

  // Exchanges the two branches of the comparison on screen: the branch
  // whose changes were shown becomes the branch the other one is compared
  // with.
  swap() {
    const now = this.compared;
    if (!now) return;
    return this.compare(now.head, now.base, now.sinceSplit);
  }

  // Changes what the comparison on screen shows. With `on` true it shows
  // only what `head` changed since the two branches parted, as a pull
  // request would. With false it shows every difference between the two
  // branches as they are now.
  setSinceSplit(on: boolean) {
    const now = this.compared;
    if (!now) return;
    return this.compare(now.base, now.head, on);
  }

  // Reads the comparison that `compared` names from git. The list that is
  // on screen stays until the new one arrives.
  async loadCompared() {
    const compared = this.compared;
    if (!compared) return;
    const ticket = ++this.asked;
    if (!this.set) this.setLoaded = false;
    this.problem = null;
    try {
      const set = await api.gitCompareBranches(
        compared.base,
        compared.head,
        compared.sinceSplit,
      );
      if (ticket !== this.asked) return;
      this.set = set;
    } catch (error: any) {
      if (ticket !== this.asked) return;
      this.set = null;
      this.problem = error?.message ?? String(error);
    }
    this.setLoaded = true;
  }

  // Shows the list of branches again, in place of the files that differ.
  back() {
    this.asked++;
    this.compared = null;
    this.set = null;
    this.setLoaded = false;
    this.problem = null;
  }

  // Opens or closes the folder at `path` of the list of files.
  toggle(path: string) {
    if (this.closed[path]) delete this.closed[path];
    else this.closed[path] = true;
  }

  // Opens the search box of the Branches tab, or closes it. Closing it
  // empties the words of the list that is on screen, so that the whole
  // list is shown again.
  toggleSearch() {
    this.searching = !this.searching;
    if (this.searching) return;
    if (this.compared) this.fileQuery = '';
    else this.branchQuery = '';
  }

  // Forgets everything. Called when another folder is opened.
  reset() {
    this.back();
    this.folder++;
    this.list = [];
    this.loaded = false;
    this.top = 0;
    this.searching = false;
    this.branchQuery = '';
    this.fileQuery = '';
    this.picked = null;
    this.closed = {};
    this.switching = null;
  }
}

export const branches = new BranchesState();
