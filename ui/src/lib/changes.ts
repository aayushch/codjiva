// How the app lists the files of a commit, or the files with changes that
// are not committed, and how it names the tab that shows one of them. Kept
// apart from the components so it can be tested.
//
// The words in this file. A "change set" is what git gives for one commit
// or for the changes that are not committed: `GitChangeSet`. A "change tab"
// is a file tab that shows one file of a change set as the lines the change
// removed and added. It is not a file of the workspace, so it can show a
// file that was deleted or that is outside the workspace folder.
//
// A change tab can also show one file of a "comparison": the files that
// differ between two branches, `GitComparison`, which the Branches tab of
// the sidebar lists. The end of this file has what that tab needs to cut
// its list of branches down to words.

import { ORDER } from './gitStatus';
import type {
  ChangeHit,
  ChangeRef,
  GitBranch,
  GitBranchTip,
  GitChange,
  GitChangedFile,
  GitChangeSet,
  GitComparison,
  GitLogEntry,
  GitSide,
  GitStatus,
} from './ipc';

// What `app.selected` and the `path` of a file tab start with for a change
// tab. The hash of the commit follows, then a colon, then the path of the
// file as the change set gives it. The hash is empty for a change that is
// not committed.
//
// A change tab can also show one file of a comparison of two branches
// (`GitComparison`). In place of the hash, its name then has the full
// names of the two branches, the branch the files are compared from
// first. Between the two names are two dots (`BETWEEN`) when the newest
// commits of the branches are compared, and three dots (`SINCE_SPLIT`)
// when only what the second branch changed since the two parted is shown.
// That is how git writes the two kinds of comparison. Git allows neither
// a colon nor two dots in the name of a branch, so the parts can be told
// apart.
export const CHANGE_PREFIX = 'change:';
const BETWEEN = '..';
const SINCE_SPLIT = '...';

export const isChangeTab = (path: string) => path.startsWith(CHANGE_PREFIX);

// What a change tab shows.
//   - `key` is the `path` of its file tab (see `CHANGE_PREFIX`).
//   - `commit`, `author`, `time`, `summary` and `body` describe the commit,
//     as in `GitChangeSet`. `commit` is null for a change that is not
//     committed.
//   - `file` is the file, with the two versions that are compared.
//   - `compare` is set for a tab that shows a file of a comparison of two
//     branches: the branch the file is compared from, `base`, the branch
//     it is compared to, `head`, and `sinceSplit` as in `GitComparison`.
//     `commit` is then null and `author`, `summary` and `body` are empty,
//     because the difference between two branches is not the change of
//     one commit.
export type ChangeTab = {
  key: string;
  commit: string | null;
  author: string;
  time: number;
  summary: string;
  body: string;
  file: GitChangedFile;
  compare?: { base: GitBranchTip; head: GitBranchTip; sinceSplit: boolean };
};

export const changeKey = (commit: string | null, path: string) =>
  `${CHANGE_PREFIX}${commit ?? ''}:${path}`;

// The `path` of the change tab that shows the file at `path` of a
// comparison of the branches with the full names `base` and `head`.
// `sinceSplit` is as in `GitComparison`.
export function compareKey(
  base: string,
  head: string,
  path: string,
  sinceSplit = false,
): string {
  const between = sinceSplit ? SINCE_SPLIT : BETWEEN;
  return `${CHANGE_PREFIX}${base}${between}${head}:${path}`;
}

// The change tab for the file `file` of the comparison `compared`.
export const compareTabOf = (
  compared: GitComparison,
  file: GitChangedFile,
): ChangeTab => ({
  key: compareKey(
    compared.base.refname,
    compared.head.refname,
    file.path,
    compared.sinceSplit,
  ),
  commit: null,
  author: '',
  time: 0,
  summary: '',
  body: '',
  file,
  compare: {
    base: compared.base,
    head: compared.head,
    sinceSplit: compared.sinceSplit,
  },
});

// The name the interface shows for the branch with the full name
// `refname`: the name without `refs/heads/` or `refs/remotes/`.
export const branchName = (refname: string) =>
  refname.replace(/^refs\/(heads|remotes)\//, '');

// The two branches a change tab compares, as the names the interface
// shows, and whether it shows only what `head` changed since the two
// parted, when `key` is the `path` of a tab that shows a file of a
// comparison of two branches. Null for any other change tab.
export function branchesOfChangeKey(
  key: string,
): { base: string; head: string; sinceSplit: boolean } | null {
  const named = partsOfChangeKey(key).commit ?? '';
  const at = named.indexOf(BETWEEN);
  if (at < 0) return null;
  const sinceSplit = named.startsWith(SINCE_SPLIT, at);
  const dots = sinceSplit ? SINCE_SPLIT : BETWEEN;
  return {
    base: branchName(named.slice(0, at)),
    head: branchName(named.slice(at + dots.length)),
    sinceSplit,
  };
}

// How the interface writes the two branches of a comparison where there is
// one line for them, in the order a pull request is written: the branch
// whose changes are shown (`head`), an arrow, and the branch it is compared
// with (`base`), which a pull request would merge it into. For a pull
// request of `feature` into `main` that is "feature → main".
export const comparedLabel = (head: string, base: string) =>
  `${head} → ${base}`;

// The change tab for the file `file` of the change set `set`.
export const changeTabOf = (
  set: GitChangeSet,
  file: GitChangedFile,
): ChangeTab => ({
  key: changeKey(set.commit, file.path),
  commit: set.commit,
  author: set.author,
  time: set.time,
  summary: set.summary,
  body: set.body,
  file,
});

// The two parts of the `path` of a change tab: the hash of the commit, or
// null for a change that is not committed, and the path of the file. For a
// tab that shows a file of a comparison of two branches, `commit` holds
// the two names of the branches instead (see `branchesOfChangeKey`).
export function partsOfChangeKey(key: string): {
  commit: string | null;
  path: string;
} {
  const rest = key.slice(CHANGE_PREFIX.length);
  const colon = rest.indexOf(':');
  return {
    commit: rest.slice(0, colon) || null,
    path: rest.slice(colon + 1),
  };
}

// The first seven characters of the hash of a commit, which is how the app
// shows a commit where there is little room.
export const shortHash = (commit: string) => commit.slice(0, 7);

// One row of the list of changed files.
//   - `dir`: a folder that has changed files somewhere inside it. `path` is
//     its path and `name` what the row shows. Folders that hold nothing but
//     one other folder are shown as one row, and `name` is then several
//     names with slashes between them, such as `internal/orders`. `open` is
//     false when the user closed the folder, and its rows are then left out.
//     `status` is the status the folder shows for the files inside it.
//   - `file`: a changed file. `name` is the last part of its path.
//   - `hit`: a line of the file above it that holds the text the user
//     searches for. `path` names the place and is different for every row,
//     and `name` is the line of code without the spaces around it.
// `depth` is how many folder rows the row is inside.
export type ChangeRow =
  | {
      kind: 'dir';
      path: string;
      name: string;
      depth: number;
      open: boolean;
      status: GitStatus;
    }
  | {
      kind: 'file';
      path: string;
      name: string;
      depth: number;
      file: GitChangedFile;
    }
  | {
      kind: 'hit';
      path: string;
      name: string;
      depth: number;
      file: GitChangedFile;
      hit: ChangeHit;
    };

// A folder while the rows are worked out: its path, the folders and the
// files directly inside it, and the status it shows.
type Folder = {
  path: string;
  dirs: Map<string, Folder>;
  files: GitChangedFile[];
  status: GitStatus | null;
};

const byName = (a: string, b: string) =>
  a.toLowerCase().localeCompare(b.toLowerCase()) ||
  (a < b ? -1 : a > b ? 1 : 0);

// The rows of the list for `files`, from the top down. Inside a folder the
// folders come first and then the files, each ordered by name, as in the
// file tree. `closed` holds the paths of the folders the user closed. `hits`
// holds the places a search found, by the path of their file. They are listed
// below the row of the file.
//
// A folder above files with different statuses shows the one that comes
// first in `ORDER` of gitStatus.ts.
export function changeRows(
  files: GitChangedFile[],
  closed: ReadonlySet<string>,
  hits?: ReadonlyMap<string, ChangeHit[]>,
): ChangeRow[] {
  const root: Folder = { path: '', dirs: new Map(), files: [], status: null };
  for (const file of files) {
    const parts = file.path.split('/');
    let folder = root;
    for (const name of parts.slice(0, -1)) {
      let next = folder.dirs.get(name);
      if (!next) {
        next = {
          path: folder.path ? `${folder.path}/${name}` : name,
          dirs: new Map(),
          files: [],
          status: null,
        };
        folder.dirs.set(name, next);
      }
      folder = next;
      if (
        !folder.status ||
        ORDER.indexOf(file.status) < ORDER.indexOf(folder.status)
      )
        folder.status = file.status;
    }
    folder.files.push(file);
  }

  const rows: ChangeRow[] = [];
  const add = (folder: Folder, depth: number) => {
    const names = [...folder.dirs.keys()].sort(byName);
    for (const first of names) {
      // A folder that holds nothing but one other folder shares its row
      // with that folder.
      let shown = folder.dirs.get(first)!;
      let name = first;
      while (shown.files.length === 0 && shown.dirs.size === 1) {
        const [inner, next] = [...shown.dirs.entries()][0];
        name += `/${inner}`;
        shown = next;
      }
      const open = !closed.has(shown.path);
      rows.push({
        kind: 'dir',
        path: shown.path,
        name,
        depth,
        open,
        status: shown.status ?? 'modified',
      });
      if (open) add(shown, depth + 1);
    }
    const sorted = [...folder.files].sort((a, b) =>
      byName(a.path.split('/').pop()!, b.path.split('/').pop()!),
    );
    for (const file of sorted) {
      rows.push({
        kind: 'file',
        path: file.path,
        name: file.path.split('/').pop()!,
        depth,
        file,
      });
      for (const hit of hits?.get(file.path) ?? []) {
        const sign = hit.removed ? '-' : '+';
        const path = `${file.path}:${sign}${hit.line}:${hit.column}`;
        const name = hit.text.trim();
        rows.push({ kind: 'hit', path, name, depth: depth + 1, file, hit });
      }
    }
  };
  add(root, 0);
  return rows;
}

// What the diff view says about a file of a change set besides its status
// letter, or an empty text for a file whose text changed and nothing else.
export function changeNote(file: GitChangedFile): string {
  if (file.status === 'deleted') return 'deleted this file';
  if (file.from) return `renamed from ${file.from}`;
  if (!file.old)
    return file.status === 'untracked'
      ? 'a new file that git does not track'
      : 'created the file';
  return '';
}

// The change on screen, as a discussion names it (see `ChangeRef`).
//   - `file` is the change of the one file on screen.
//   - `whole` is the change that file belongs to: the whole commit, or
//     every change that is not committed. It is null for a comparison of
//     two versions the user chose, which belongs to no single change.
export type ShownChange = { file: ChangeRef; whole: ChangeRef | null };

// The change a change tab shows. A tab that shows a file of a comparison
// of two branches belongs to no single change, so its `whole` is null, as
// for two versions the user chose.
export function shownChangeOfTab(tab: ChangeTab): ShownChange {
  const file: ChangeRef = {
    commit: tab.commit ?? undefined,
    path: tab.file.path,
    old: tab.file.old ?? undefined,
    new: tab.file.new ?? undefined,
  };
  if (tab.compare) return { file, whole: null };
  return { file, whole: { commit: tab.commit ?? undefined } };
}

// The change the diff view shows for the file at `path` of the workspace.
// `change` is the change on screen and `sides` the two versions that are
// compared. `compared` is true when the user chose the older version, so
// that the two versions are not those of one change.
export const shownChangeOfFile = (
  path: string,
  change: GitChange,
  sides: { old: GitSide | null; new: GitSide },
  compared: boolean,
): ShownChange => ({
  file: {
    commit: compared ? undefined : (change.commit ?? undefined),
    path,
    old: sides.old ?? undefined,
    new: sides.new,
  },
  whole: compared ? null : { commit: change.commit ?? undefined },
});

// The words of what the user typed into a search box: the text split at
// white space, in small letters.
const wordsOf = (query: string) =>
  query.toLowerCase().split(/\s+/).filter(Boolean);

// The commits of `commits` that hold every word of `query`: in the first
// line of the message, in the hash or in the name of the author. Capital
// and small letters count as the same. An empty `query` keeps every commit.
export function matchingCommits(
  commits: GitLogEntry[],
  query: string,
): GitLogEntry[] {
  const words = wordsOf(query);
  if (!words.length) return commits;
  return commits.filter((one) => {
    const text = `${one.summary}\n${one.commit}\n${one.author}`.toLowerCase();
    return words.every((word) => text.includes(word));
  });
}

// The files of `files` whose path, or earlier path, holds every word of
// `query`. Capital and small letters count as the same. An empty `query`
// keeps every file.
export function matchingFiles(
  files: GitChangedFile[],
  query: string,
): GitChangedFile[] {
  const words = wordsOf(query);
  if (!words.length) return files;
  return files.filter((file) => {
    const text = `${file.path}\n${file.from ?? ''}`.toLowerCase();
    return words.every((word) => text.includes(word));
  });
}

// The branches of `branches` that hold every word of `query`: in the name
// of the branch or in the name of the author of its newest commit. Capital
// and small letters count as the same. An empty `query` keeps every branch.
export function matchingBranches(
  branches: GitBranch[],
  query: string,
): GitBranch[] {
  const words = wordsOf(query);
  if (!words.length) return branches;
  return branches.filter((one) => {
    const text = `${one.name}\n${one.author}`.toLowerCase();
    return words.every((word) => text.includes(word));
  });
}
