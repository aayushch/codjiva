// How the app lists the files of a commit, or the files with changes that
// are not committed, and how it names the tab that shows one of them. Kept
// apart from the components so it can be tested.
//
// The words in this file. A "change set" is what git gives for one commit
// or for the changes that are not committed: `GitChangeSet`. A "change tab"
// is a file tab that shows one file of a change set as the lines the change
// removed and added. It is not a file of the workspace, so it can show a
// file that was deleted or that is outside the workspace folder.

import { ORDER } from './gitStatus';
import type {
  ChangeRef,
  GitChange,
  GitChangedFile,
  GitChangeSet,
  GitLogEntry,
  GitSide,
  GitStatus,
} from './ipc';

// What `app.selected` and the `path` of a file tab start with for a change
// tab. The hash of the commit follows, then a colon, then the path of the
// file as the change set gives it. The hash is empty for a change that is
// not committed.
export const CHANGE_PREFIX = 'change:';

export const isChangeTab = (path: string) => path.startsWith(CHANGE_PREFIX);

// What a change tab shows.
//   - `key` is the `path` of its file tab (see `CHANGE_PREFIX`).
//   - `commit`, `author`, `time`, `summary` and `body` describe the commit,
//     as in `GitChangeSet`. `commit` is null for a change that is not
//     committed.
//   - `file` is the file, with the two versions that are compared.
export type ChangeTab = {
  key: string;
  commit: string | null;
  author: string;
  time: number;
  summary: string;
  body: string;
  file: GitChangedFile;
};

export const changeKey = (commit: string | null, path: string) =>
  `${CHANGE_PREFIX}${commit ?? ''}:${path}`;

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
// null for a change that is not committed, and the path of the file.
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
// file tree. `closed` holds the paths of the folders the user closed.
//
// A folder above files with different statuses shows the one that comes
// first in `ORDER` of gitStatus.ts.
export function changeRows(
  files: GitChangedFile[],
  closed: ReadonlySet<string>,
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
    for (const file of sorted)
      rows.push({
        kind: 'file',
        path: file.path,
        name: file.path.split('/').pop()!,
        depth,
        file,
      });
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

// The change a change tab shows.
export const shownChangeOfTab = (tab: ChangeTab): ShownChange => ({
  file: {
    commit: tab.commit ?? undefined,
    path: tab.file.path,
    old: tab.file.old ?? undefined,
    new: tab.file.new ?? undefined,
  },
  whole: { commit: tab.commit ?? undefined },
});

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
