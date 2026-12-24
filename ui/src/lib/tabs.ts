// Pure helpers for the row of file tabs above the toolbar, kept apart from
// the interface state so they can be tested.
//
// The words in this file: a "file tab" stands for one thing the user has
// open. That thing is a file, a folder, a pipeline, or what a change did to
// one file (a "change tab", see changes.ts). Its `path` is what
// `app.selected` holds while it is on screen: a file's path, a folder's path
// with a slash at its end, a pipeline's id after `PIPELINE_PREFIX`, or the
// name of a change tab, which starts with `CHANGE_PREFIX`.

import { isView, PIPELINE_PREFIX } from './artifacts';
import {
  branchesOfChangeKey,
  comparedLabel,
  isChangeTab,
  partsOfChangeKey,
  shortHash,
} from './changes';
import type { SessionTab } from './ipc';
import type { DiffPlace, ViewTab } from './state/app.svelte';

// One file tab. Besides the path it keeps how the user last looked at the
// thing, so that coming back to the tab shows the same view.
//   - `view` is which of Blueprint, Film and Source was showing.
//   - `line` is the line the source view was at, or null when the source view
//     was not showing or was not at a particular line.
//   - `colour` is the colour the user gave the tab, so that they find it
//     again among many tabs. A tab the user gave no colour has no `colour`.
//   - `side` is 1 for a tab of the second side of a split editor area. Every
//     other tab has no `side`.
//   - `top` is the first line that was in view in the text of the file when
//     the user last left it. A file whose text was not on screen yet has no
//     `top`.
//   - `diff` says where the diff view was scrolled to when the user last left
//     the changes of the file. It is not kept between runs of the app.
export type OpenFile = {
  path: string;
  view: ViewTab;
  line: number | null;
  colour?: TabColour;
  side?: 1;
  top?: number;
  diff?: DiffPlace;
};

// The two sides of a split editor area: 0 is the left or upper one, and 1 the
// right or lower one. While the editor area is not split, it is side 0.
export type Side = 0 | 1;

// The side the tab `file` belongs to.
export const sideOf = (file: OpenFile): Side => file.side ?? 0;

// True when what the tab with the path `path` stands for has a source view:
// a file of the workspace. A folder, a pipeline and a change tab have none.
// Only a tab with a source view can be beside another one in a split.
export function hasSourceView(path: string): boolean {
  if (path.endsWith('/') || path.startsWith(PIPELINE_PREFIX)) return false;
  return !isChangeTab(path);
}

// The colours the user can give a file tab, in the order the context menu
// of a tab shows them. For each name the stylesheet has a shade for the dark
// theme and a shade for the light theme, in `--tab-<name>`.
export const TAB_COLOURS = ['red', 'green', 'blue', 'purple', 'pink'] as const;
export type TabColour = (typeof TAB_COLOURS)[number];

// `value` as one of `TAB_COLOURS`, or undefined when it is not one of them.
function tabColourOf(value: unknown): TabColour | undefined {
  return TAB_COLOURS.find((colour) => colour === value);
}

// The file tabs of a workspace as they were remembered when the workspace
// was last used, in the form the interface keeps them.
//
// What was remembered comes from a file on disk, so it is not trusted. A tab
// is left out when its `view` is not a view the interface has, and when a tab
// with the same path came before it. A change tab is left out as well,
// because what it shows is not remembered. A colour that is not one of
// `TAB_COLOURS` is dropped, and its tab is kept without a colour. A `top`
// that is not a line number is dropped in the same way.
export function tabsOfSession(remembered: SessionTab[]): OpenFile[] {
  const files: OpenFile[] = [];
  for (const tab of remembered) {
    const view = tab.view;
    const known =
      view === 'visual' ||
      view === 'film' ||
      view === 'steps' ||
      view === 'source' ||
      isView(view);
    if (!known || isChangeTab(tab.path)) continue;
    if (files.some((file) => file.path === tab.path)) continue;
    const file: OpenFile = { path: tab.path, view, line: tab.line ?? null };
    const colour = tabColourOf(tab.colour);
    if (colour) file.colour = colour;
    if (tab.side === 1) file.side = 1;
    const { top } = tab;
    if (top != null && Number.isInteger(top) && top > 0) file.top = top;
    files.push(file);
  }
  return files;
}

// Returns `files` with `entry` in it.
//
// If a tab with the same path is in the list, `entry` replaces it and the
// order stays the same. The colour, the side and the scroll positions of that
// tab are kept, because `entry` says only which view and line are on screen.
// Otherwise `entry` is a new tab. It is put directly after the tab whose path
// is `after`, which is the tab the user came from. If `after` is null or is
// not in the list, the new tab goes to the end.
export function withOpened(
  files: OpenFile[],
  entry: OpenFile,
  after: string | null,
): OpenFile[] {
  const at = files.findIndex((file) => file.path === entry.path);
  if (at >= 0) {
    const { colour, side, top, diff } = files[at];
    const replaced: OpenFile = { ...entry };
    delete replaced.side;
    if (colour) replaced.colour = colour;
    if (side) replaced.side = side;
    if (top != null) replaced.top = top;
    if (diff) replaced.diff = diff;
    return files.map((file, i) => (i === at ? replaced : file));
  }
  const from = files.findIndex((file) => file.path === after);
  const index = from < 0 ? files.length : from + 1;
  return [...files.slice(0, index), entry, ...files.slice(index)];
}

// Returns `files` with the scroll positions of the tab whose path is `path`
// set to `top` and `diff` (see `OpenFile`). A position that is null is not
// known, and the tab then keeps the one it has. The same list is returned
// when nothing changes, and when no tab has the path.
export function withScroll(
  files: OpenFile[],
  path: string,
  top: number | null,
  diff: DiffPlace | null,
): OpenFile[] {
  const file = files.find((one) => one.path === path);
  if (!file) return files;
  const topIsNew = top != null && top !== file.top;
  if (!topIsNew && !diff) return files;
  const scrolled: OpenFile = { ...file };
  if (top != null) scrolled.top = top;
  if (diff) scrolled.diff = diff;
  return files.map((one) => (one === file ? scrolled : one));
}

// Returns `files` without the tab whose path is `path`, as `files`, and the
// tab to show in its place, as `next`.
//
// `next` is the tab that was to the right of the closed one on the same side.
// If the closed tab was the last of its side, `next` is the tab to its left.
// `next` is null when the side has no tab left, or when `path` was not in the
// list.
export function withoutClosed(
  files: OpenFile[],
  path: string,
): { files: OpenFile[]; next: OpenFile | null } {
  const at = files.findIndex((file) => file.path === path);
  if (at < 0) return { files, next: null };
  const left = files.filter((_, i) => i !== at);
  const side = sideOf(files[at]);
  const right = files.slice(at + 1).find((file) => sideOf(file) === side);
  const before = files.slice(0, at).filter((file) => sideOf(file) === side);
  return { files: left, next: right ?? before.at(-1) ?? null };
}

// Returns `files` with the tab whose path is `path` on the side `side`. `to`
// is the index, among the tabs that side has already, of the tab it is put in
// front of. Without `to`, and when the side has no tab at that index, it is
// put after the other tabs of the side.
export function withSide(
  files: OpenFile[],
  path: string,
  side: Side,
  to?: number,
): OpenFile[] {
  const file = files.find((one) => one.path === path);
  if (!file) return files;
  const { side: _before, ...plain } = file;
  const moved: OpenFile = plain;
  if (side === 1) moved.side = 1;
  const others = files.filter((one) => one !== file);
  const row = others.filter((one) => sideOf(one) === side);
  const next = to == null ? undefined : row[to];
  if (!next) return [...others, moved];
  const at = others.indexOf(next);
  return [...others.slice(0, at), moved, ...others.slice(at)];
}

// Returns `files` with every tab on side 0: first the tabs that were on side
// 0 and then those that were on side 1, each in their order.
export function withoutSides(files: OpenFile[]): OpenFile[] {
  const first = files.filter((file) => sideOf(file) === 0);
  const second = files.filter((file) => sideOf(file) === 1);
  return [...first, ...second].map(({ side: _side, ...plain }) => plain);
}

// Returns `files` with the tab whose path is `path` moved to another place in
// the row. `to` is the index of the tab it is put in front of, counted before
// the move. When `to` is the number of tabs, the tab is put at the end.
//
// The same list is returned when the tab would stay where it is, and when no
// tab has the path.
export function withMoved(
  files: OpenFile[],
  path: string,
  to: number,
): OpenFile[] {
  const from = files.findIndex((file) => file.path === path);
  const staysThere = to === from || to === from + 1;
  if (from < 0 || staysThere) return files;
  const before = files.slice(0, to).filter((file) => file.path !== path);
  const after = files.slice(to).filter((file) => file.path !== path);
  return [...before, files[from], ...after];
}

// Returns `files` with the colour of the tab whose path is `path` set to
// `colour`. With `colour` null the tab has no colour afterwards.
export function withColour(
  files: OpenFile[],
  path: string,
  colour: TabColour | null,
): OpenFile[] {
  return files.map((file) => {
    if (file.path !== path) return file;
    const { colour: _before, ...plain } = file;
    if (!colour) return plain;
    return { ...plain, colour };
  });
}

// Returns `files` with the colour of every tab whose path is in `paths` set
// to `colour`. With `colour` null those tabs have no colour afterwards. A
// path in `paths` that has no tab is ignored.
export function withColours(
  files: OpenFile[],
  paths: ReadonlySet<string>,
  colour: TabColour | null,
): OpenFile[] {
  return files.map((file) => {
    if (!paths.has(file.path)) return file;
    const { colour: _before, ...plain } = file;
    if (!colour) return plain;
    return { ...plain, colour };
  });
}

// The colour that the tabs with a path in `paths` have in common.
//   - A colour of `TAB_COLOURS` when every one of those tabs has it.
//   - Null when none of those tabs has a colour.
//   - Undefined when those tabs differ, and when no tab has a path in
//     `paths`.
export function sharedColour(
  files: OpenFile[],
  paths: ReadonlySet<string>,
): TabColour | null | undefined {
  const tabs = files.filter((file) => paths.has(file.path));
  if (!tabs.length) return undefined;
  const first = tabs[0].colour ?? null;
  const allAlike = tabs.every((file) => (file.colour ?? null) === first);
  if (!allAlike) return undefined;
  return first;
}

// The path a file tab has once the artifacts in `ids` have other ids. `ids`
// gives the new id of each of them by the id it had. Only the path of a
// pipeline's tab holds an id, so every other path is returned as it is.
export function withArtifactIds(
  path: string,
  ids: Record<string, string>,
): string {
  if (!path.startsWith(PIPELINE_PREFIX)) return path;
  const now = ids[path.slice(PIPELINE_PREFIX.length)];
  if (!now) return path;
  return PIPELINE_PREFIX + now;
}

// What a file tab shows: `name`, and `where`, which is empty unless two tabs
// would otherwise show the same name.
export type TabLabel = { name: string; where: string };

// The labels of the tabs with the given paths, in the same order.
//
// A file's name is the last part of its path. A folder's name is the last
// part of its path with a slash after it. A pipeline's name is its title,
// looked up in `pipelineTitles` by the pipeline's id, or "Pipeline" when the
// id is not there.
//
// When two or more files or folders have the same name, each of them gets
// the folder that contains it as `where`, so that the user can tell them
// apart: "orders" for "internal/orders/handler.go". A file at the workspace
// root gets "/" as `where` in that case.
//
// A change tab has the name of its file, and as `where` the start of the
// hash of its commit, or "uncommitted" for a change that is not committed.
// So it can be told from the tab of the file itself. A change tab that
// shows a file of a comparison of two branches has the names of the two
// branches as `where`, in the order of a pull request (`comparedLabel`).
export function labelsOf(
  paths: string[],
  pipelineTitles: Record<string, string> = {},
): TabLabel[] {
  const names = paths.map((path) => {
    if (isChangeTab(path))
      return partsOfChangeKey(path).path.split('/').pop() ?? '';
    if (path.startsWith(PIPELINE_PREFIX))
      return pipelineTitles[path.slice(PIPELINE_PREFIX.length)] ?? 'Pipeline';
    const folder = path.endsWith('/');
    const parts = path.replace(/\/$/, '').split('/');
    return parts[parts.length - 1] + (folder ? '/' : '');
  });
  const count = new Map<string, number>();
  paths.forEach((path, i) => {
    if (!isChangeTab(path)) count.set(names[i], (count.get(names[i]) ?? 0) + 1);
  });
  return paths.map((path, i) => {
    const name = names[i];
    if (isChangeTab(path)) {
      const compared = branchesOfChangeKey(path);
      if (compared)
        return { name, where: comparedLabel(compared.head, compared.base) };
      const commit = partsOfChangeKey(path).commit;
      return { name, where: commit ? shortHash(commit) : 'uncommitted' };
    }
    if (path.startsWith(PIPELINE_PREFIX) || (count.get(name) ?? 0) < 2)
      return { name, where: '' };
    const parts = path.replace(/\/$/, '').split('/');
    return { name, where: parts[parts.length - 2] ?? '/' };
  });
}

// The full path of a file or folder of the workspace, as the operating system
// writes it. `root` is the workspace folder and `relPath` the path inside it,
// which the app always writes with forward slashes. A slash at the end of
// `relPath`, which marks a folder, is left out.
//
// A `root` that holds a backslash is a Windows path, and the result then uses
// backslashes throughout.
export function absolutePath(root: string, relPath: string): string {
  const windows = root.includes('\\');
  const separator = windows ? '\\' : '/';
  const inside = relPath.replace(/\/$/, '');
  const base = root.endsWith(separator) ? root.slice(0, -1) : root;
  return base + separator + (windows ? inside.replaceAll('/', '\\') : inside);
}
