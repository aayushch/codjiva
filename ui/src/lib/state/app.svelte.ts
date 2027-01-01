// The interface's state: what is open, what is selected and which panels are
// showing. One instance, `app`, is shared by every component.

import { tick } from 'svelte';
import {
  api,
  type AgentInfo,
  type ApiProvider,
  type AppError,
  type AppInfo,
  type ArtifactDetail,
  type ArtifactSummary,
  type Bookmark,
  type ChangeHit,
  type Changes,
  type GitBranch,
  type GitEntry,
  type Feedback,
  type FileInfo,
  type FileKind,
  type FolderInfo,
  type Join,
  type JobRequest,
  type Layout,
  type GitSide,
  type NavLookup,
  type NavReference,
  type NavRefsEvent,
  type NavSpan,
  type Outline,
  type PickedElement,
  type Moved,
  type RecentWorkspace,
  type Relocated,
  type ChangeLines,
  type Scope,
  type SessionSplit,
  type Settings,
  type SyntaxInfo,
  type TreeEntry,
  type ViewName,
  type ViewSuggestion,
  type UnsavedAsk,
  type ValidateRequest,
  type WorkspaceInfo,
} from '$lib/ipc';
import { FILE_KINDS, isView, PIPELINE_PREFIX, showsFilm } from '$lib/artifacts';
import { listedPins, retexted, toggled, withoutLine } from '$lib/bookmarks';
import {
  bestCounterpart,
  counterpartNames,
  counterpartWord,
} from '$lib/counterpart';
import {
  currentStop,
  emptyTrail,
  fileAfter,
  fileBefore,
  followed,
  opened,
  removed,
  stopBack,
  stopById,
  stopForward,
  trailFromSaved,
  visited,
  withoutTree,
  type Followed,
  type Trail,
  type TrailStop,
} from '$lib/trail';
import { isPicture, previewKindOf, type PreviewKind } from '$lib/preview';
import { GitPace } from '$lib/git-pace';
import { linesOf } from '$lib/highlight-core';
import { gitMarks, NO_MARKS } from '$lib/gitStatus';
import {
  isChangeTab,
  shownChangeOfFile,
  shownChangeOfTab,
  type ChangeTab,
  type ShownChange,
} from '$lib/changes';
import { branches } from './branches.svelte';
import { changes } from './changes.svelte';
import { diffs } from './diffs.svelte';
import { edits, type EditFile } from './edits.svelte';
import { formats } from './format.svelte';
import { lsp } from './lsp.svelte';
import type { LargeEdit } from './large-edit.svelte';
import { Pane, type Origin } from './pane.svelte';
import { remote } from './remote.svelte';
import { search } from './search.svelte';
import { terminals } from './terminals.svelte';
import { watches } from './watches.svelte';
import {
  newJob,
  reduceJob,
  targetOf,
  targetOfArtifact,
  type JobView,
} from '$lib/jobs';
import {
  absolutePath,
  hasSourceView,
  sideOf,
  tabsOfSession,
  withArtifactIds,
  withColour,
  withColours,
  withMoved,
  withOpened,
  withScroll,
  withoutClosed,
  withoutSides,
  withSide,
  type OpenFile,
  type Side,
  type TabColour,
} from '$lib/tabs';
import {
  ancestorsOf,
  flattenTree,
  isAt,
  movedPath,
  nameOf,
  parentOf,
} from '$lib/tree';

// What the editor area can show for a file or a folder: its visual, its
// film, its step-through, one of the four views, or its source.
export type ViewTab = 'visual' | 'film' | 'steps' | ViewName | 'source';
// Where the second side of a split editor area is: to the right of the first
// one, or below it.
export type SplitWay = 'right' | 'down';
export type Dialog =
  | null
  | 'quickopen'
  | 'trail'
  | 'discussions'
  | 'settings'
  | 'gitignore'
  | 'instructions'
  | 'animate'
  | 'outline'
  | 'compose'
  | 'newfile'
  | 'remote'
  | 'prompt';
// A question with a few answers, which PromptDialog.svelte shows (see
// `AppState.choose`). `id` of the answer the user picked is what `choose`
// returns. The answer with `primary` is the one Enter picks. `output` is
// what a program printed, such as the reason git gives for refusing. The
// dialog shows it below `text` with its line breaks kept.
export type Prompt = {
  title: string;
  text: string;
  output?: string;
  answers: { id: string; label: string; primary?: boolean }[];
};
export type Toast = { id: number; kind: 'info' | 'error'; text: string };

// One line of a context menu: a command with its label, or a dividing line
// between two groups of commands. A disabled command is shown greyed out and
// does nothing. `detail` is a sentence that explains the command. The menu
// shows it beside the command while the pointer is on the command. `mark` is
// a short word shown at the right end of the label, such as "made".
export type MenuItem =
  | {
      label: string;
      action: () => void;
      disabled?: boolean;
      detail?: string;
      mark?: string;
      // Set for a command that turns a setting on and off. True draws a
      // tick in front of the label, and false leaves room for one.
      checked?: boolean;
    }
  | 'separator';
// One round button in the row of colours that a menu can have under its
// commands. `colour` is the CSS colour the button is filled with. It is
// null for the button that takes the colour away, which is drawn empty with
// a line through it. `label` says what a click does, for the tooltip and for
// a screen reader. `chosen` is true for the button of the colour that is set
// now, which is drawn with a ring around it.
export type MenuSwatch = {
  colour: string | null;
  label: string;
  chosen: boolean;
  action: () => void;
};
// The row of colours of a menu: the word shown in front of the buttons, and
// the buttons from left to right.
export type MenuSwatches = { label: string; choices: MenuSwatch[] };
// The menu on screen: its commands, and the point of the window, in pixels
// from the top-left corner, where its top-left corner belongs. For a context
// menu that is the point where the user right-clicked. For the menu of a
// button it is the point under the button's left end. A menu with `swatches`
// has that row of colours under its commands.
export type Menu = {
  x: number;
  y: number;
  items: MenuItem[];
  swatches?: MenuSwatches;
};

// Limits for the panels the user can resize, in pixels.
export const SIDEBAR_MIN = 200;
export const SIDEBAR_MAX = 480;
export const INSPECTOR_WIDTH = 320;
export const INSPECTOR_MIN = 240;
export const INSPECTOR_MAX = 560;
// The width the panel beside the source view starts with. That panel can hold
// a visual, so it has no greatest width of its own: App.svelte lets it grow
// until EDITOR_MIN pixels are left for the code.
export const SOURCE_PANEL_WIDTH = 380;
// The least and the greatest share of the height of that panel that its upper
// section can have, in percent.
export const SOURCE_SPLIT_MIN = 15;
export const SOURCE_SPLIT_MAX = 85;
// The list `bookmarksOf` returns for a file that has no bookmark.
const NO_BOOKMARKS: Bookmark[] = [];
// The text sizes Settings offers, smallest first. `code` is the size of the
// code in the source view and the diff view, in pixels, and is what the
// setting `codeFontSize` stores. The sidebar and the panel on the right draw
// their text `code / CODE_FONT_DEFAULT` times as large as at the default
// size (see `textScale`).
export const TEXT_SIZES = [
  { name: 'Smallest', code: 11 },
  { name: 'Smaller', code: 12 },
  { name: 'Medium', code: 13 },
  { name: 'Larger', code: 15 },
  { name: 'Largest', code: 17 },
] as const;
// The size of the code at the text size the app starts with, "Medium".
export const CODE_FONT_DEFAULT = 13;
// The size to draw code at for the value of the setting `codeFontSize`. A
// missing value gives CODE_FONT_DEFAULT. Any other value gives the `code` of
// the entry of TEXT_SIZES nearest to it, so that a size saved by a version
// of the app that offered other sizes still works.
export const codeFontSize = (setting: number | undefined) => {
  if (setting === undefined) return CODE_FONT_DEFAULT;
  let best: number = TEXT_SIZES[0].code;
  for (const size of TEXT_SIZES)
    if (Math.abs(size.code - setting) < Math.abs(best - setting))
      best = size.code;
  return best;
};
// How many times larger than at the default size the sidebar and the panel
// on the right draw their text, for the value of the setting `codeFontSize`.
export const textScale = (setting: number | undefined) =>
  codeFontSize(setting) / CODE_FONT_DEFAULT;
// The height in whole pixels of a row of a list in the sidebar that is
// `height` pixels tall at the default text size. FileTree, ChangesPanel and
// CommitList place their rows by this height, so it is whole pixels.
export const rowHeight = (height: number, setting: number | undefined) =>
  Math.round(height * textScale(setting));
// The least height of the library while its list is showing, and the height
// that is always left for the file tree above it.
export const LIBRARY_MIN = 96;
export const TREE_MIN = 160;
// The height of the row of tabs at the top of the panel at the bottom of
// the window ("Jobs" and "Terminal").
export const DOCK_TABS_HEIGHT = 33;
// The height of the panel at the bottom of the window until the user drags
// it: the row of tabs and 244 pixels for what the tab shows.
export const DOCK_HEIGHT = 244 + DOCK_TABS_HEIGHT;
// A film job lists more steps than the other kinds, so its panel is taller.
export const DOCK_HEIGHT_FILM = 272 + DOCK_TABS_HEIGHT;
// The least height the user can drag the job panel to, and the height that is
// always left for the editor area above it.
export const DOCK_MIN = 120;
export const EDITOR_MIN = 160;
// The least share each side of a split editor area has, in percent. A side
// then keeps room for its line numbers and some code in a window of the usual
// width.
const SPLIT_LEAST = 20;

// What the instructions dialog is asking about: which kind of job, which
// file, and the text to start from.
export type InstructionsAsk = {
  kind: 'visualise' | 'stepthrough' | 'view';
  // For a view job: which view.
  view?: ViewName;
  subject: string;
  initial: string;
  regenerate: boolean;
  // The part of the file the job is about, for a visual of a selection, and
  // the id of the discussion the job was started from.
  scope?: Scope;
  thread?: string;
};

// What the Animate dialog starts from: the file, and for a regeneration the
// instructions and companions of the film on screen.
export type AnimateAsk = {
  subject: string;
  initial: string;
  companions: string[];
  regenerate: boolean;
  // The part of the file the film is about, for a film of a selection, and
  // the id of the discussion the job was started from.
  scope?: Scope;
  thread?: string;
};

// Where the film on screen is: the time in real seconds, the chapter's index
// and title, and the same moment as the id and animation time of the scene.
export type FilmMoment = {
  t: number;
  chapter: number;
  chapterTitle: string;
  scene: string;
  sceneT: number;
};

// Where the user is in the diff view (DiffView.svelte).
//   - `sides` names the two versions that are compared, as the text
//     DiffView.svelte makes of them. The rest counts only for these two
//     versions.
//   - `line` is the number of the first line of code in view. It is a line
//     of the new version when `fromNew` is true, and otherwise of the old
//     version. A line is kept and not a scroll position, because the
//     position of a line changes with the layout of the view.
//   - `offset` is how many pixels the view is scrolled past the top edge of
//     that line. It is negative when the line starts below the top edge of
//     the view.
//   - `lefts` is how far each column is scrolled sideways, in pixels.
//   - `opened` are the folded stretches of unchanged lines the user opened.
export type DiffPlace = {
  sides: string;
  line: number;
  fromNew: boolean;
  offset: number;
  lefts: number[];
  opened: number[];
};

// One place the user has been, for the Back and Forward buttons: what was
// selected and the tab. For the source view it also holds `line`, the line
// that was marked there, and `top`, the first line that was in view when the
// user left, so that Back shows the file scrolled as it was. A file tab
// keeps a position too (`OpenFile` in lib/tabs.ts), but only the last one.
// The same file can be several places with different positions, for example
// after going to a definition inside the file. `origin` is the line from
// which the user followed a name, an import or a link when they left the
// place, or null when they left it in another way. Back highlights that line
// for a moment. For a film the place holds how far the film had played when
// the user left. `stop` is the `id` of the stop of the code trail that was
// current at this place, or null when the trail was empty (see
// lib/trail.ts). `diff` says where the diff view was scrolled to when the
// user left, or is null when the place did not show the diff view.
export type Place = {
  selected: string;
  tab: ViewTab;
  line: number | null;
  top: number | null;
  diff: DiffPlace | null;
  filmTime: number | null;
  stop: number | null;
  origin: Origin | null;
};

// Why a change of place happens, for the code trail (see lib/trail.ts).
// `selectFile` and `openSpan` take one. A change of place without one
// counts as opening a file.
//   - `follow`: the user followed a name. `to` is the place the name led
//     to, which becomes a stop of the trail. `from` is the path of the file
//     the name was followed in. `parent` is the `id` of the stop the name
//     was followed from, when the caller knows it. Without `parent`, the
//     name was followed from the current stop. `version` is the version of
//     the file the name was followed in, when that was in the diff view.
//   - `import`: the user opened the file that an import names. `from` is the
//     path of the file with the import, and `line` is the line of the import.
//     `version` is as for `follow`. For the trail this counts as opening a
//     file.
//   - `stop`: the user goes to the stop `id`, which the trail already has.
//   - `discussion`: the user clicked a link in an answer of a discussion
//     about code. `to` is the place the link names, which becomes a stop of
//     the trail. `from` is the path of the file the discussion is about.
export type TrailVia =
  | {
      kind: 'follow';
      from: string;
      to: Followed;
      parent?: number | null;
      version?: GitSide | null;
    }
  | { kind: 'import'; from: string; line: number; version: GitSide | null }
  | { kind: 'stop'; id: number }
  | { kind: 'discussion'; from: string; to: Followed };

// How long no source file of a shown artifact must have changed before the
// artifact is checked again for being stale.
const STALE_QUIET_MS = 1000;

// The name the user selected in the source view, with what navigation knows
// about it.
//   - `path` is the file the name was selected in.
//   - `version` is the version of that file the name was selected in, when
//     it was selected in the diff view (see `selectSymbolIn`). It is null
//     for a name selected in the text of the file.
//   - `lookup` is what the name is and where it is defined.
//   - `references` are its uses as far as the search has found them.
//   - `search` says how far that search is: not started, running or ended.
//   - `outcome` is the search's last report, once it has ended.
export type NavSymbol = {
  path: string;
  version: GitSide | null;
  lookup: NavLookup;
  references: NavReference[];
  search: 'idle' | 'running' | 'done';
  outcome: {
    total: number;
    files: number;
    exact: boolean;
    truncated: boolean;
    server: boolean;
  } | null;
};

// The file, the line and the version of the file in which the user followed
// a name, an import or a link, or null when `via` is no such change of
// place, and when the line is not known. For a link in an answer of a
// discussion it is the first line of the code the discussion is about.
function followedFrom(via: TrailVia | null) {
  if (!via || via.kind === 'stop') return null;
  const { from } = via;
  if (via.kind === 'import')
    return { from, line: via.line, version: via.version };
  const line = via.to.fromLine;
  if (line == null) return null;
  if (via.kind === 'discussion') return { from, line, version: null };
  return { from, line, version: via.version ?? null };
}

// How long the source view must not have scrolled before its position is
// saved with the file tabs, in milliseconds. A save writes the session file,
// so it is not done while the user is still scrolling. When the app is
// closed sooner, only the scrolling of this last moment is lost.
const SCROLL_SAVE_MS = 1000;

// How many places are remembered. The oldest are dropped first.
const PLACES_KEPT = 100;

// The length of a film in real seconds for each choice in Settings.
export const FILM_SECONDS = { short: 60, standard: 180, deep: 300 } as const;

// The view that shows an artifact of the given kind. A pipeline is shown on
// the Blueprint tab.
const tabOf = (kind: ArtifactSummary['kind'] | undefined): ViewTab =>
  kind === 'film'
    ? 'film'
    : kind === 'stepthrough'
      ? 'steps'
      : isView(kind)
        ? kind
        : 'visual';

const messageOf = (error: unknown): string => {
  if (error && typeof error === 'object' && 'message' in error)
    return String((error as AppError).message);
  return String(error);
};

class AppState {
  info = $state<AppInfo | null>(null);
  workspace = $state<WorkspaceInfo | null>(null);
  recents = $state<RecentWorkspace[]>([]);
  settings = $state<Settings | null>(null);
  // The theme the window is drawn in. It follows the `theme` setting;
  // App.svelte sets it.
  theme = $state<'light' | 'dark'>(
    document.documentElement.dataset.theme === 'light' ? 'light' : 'dark',
  );

  // The entries of every folder loaded so far, by folder path. "" is the
  // workspace root.
  children = $state<Record<string, TreeEntry[]>>({});
  expanded = $state<Record<string, boolean>>({});
  rows = $derived(flattenTree(this.children, this.expanded));

  // The sides of the editor area. It has one side until the user splits it
  // with the context menu of a file tab, and two from then on.
  //
  //   - `split` says where the second side is, or is null while there is
  //     one side.
  //   - `panes` holds what each side shows (see pane.svelte.ts). The second
  //     one is empty while there is one side.
  //   - `focusedSide` is the side the user works in. The toolbar, the panel
  //     on the right and every command are about the file of that side. A
  //     click in a side or on one of its tabs gives it the focus.
  //   - `splitShare` is the share of the first side, in percent.
  //
  // Every file tab belongs to one side (`OpenFile.side`), so a file is never
  // on both. When a side has lost its last tab, the split ends.
  //
  // Only the text of files, and their preview, can be beside each other.
  // While the focused side shows anything else, such as a blueprint, a film,
  // the changes of a file or a folder, it fills the editor area
  // (`splitShown` is false). The other side is back on screen when the
  // focused side shows text again or when the other side gets the focus.
  split = $state<SplitWay | null>(null);
  panes = $state.raw<[Pane, Pane]>([new Pane(), new Pane()]);
  focusedSide = $state<Side>(0);
  splitShare = $state(50);
  get pane(): Pane {
    return this.panes[this.focusedSide];
  }
  splitShown = $derived(!!this.split && this.showsText(this.pane));

  // True while the side `pane` shows the text of a file or its preview.
  showsText(pane: Pane): boolean {
    const path = pane.selected;
    if (!path || pane.tab !== 'source' || !hasSourceView(path)) return false;
    if (pane === this.pane && this.spotlight) return false;
    const showsChanges = this.gitRepo && !!this.diffs[path] && !isPicture(path);
    return !showsChanges;
  }

  // What the focused side shows and where the user is in it. The fields are
  // described in pane.svelte.ts.
  get selected() {
    return this.pane.selected;
  }
  set selected(path: string | null) {
    this.pane.selected = path;
  }
  get fileInfo() {
    return this.pane.fileInfo;
  }
  set fileInfo(info: FileInfo | null) {
    this.pane.fileInfo = info;
  }
  get folderInfo() {
    return this.pane.folderInfo;
  }
  set folderInfo(info: FolderInfo | null) {
    this.pane.folderInfo = info;
  }
  get tab() {
    return this.pane.tab;
  }
  set tab(tab: ViewTab) {
    this.pane.tab = tab;
  }
  get sourceLine() {
    return this.pane.sourceLine;
  }
  set sourceLine(line: number | null) {
    this.pane.sourceLine = line;
  }
  get sourceSpan() {
    return this.pane.sourceSpan;
  }
  set sourceSpan(span: NavSpan | null) {
    this.pane.sourceSpan = span;
  }
  get sourceReveal() {
    return this.pane.sourceReveal;
  }
  set sourceReveal(count: number) {
    this.pane.sourceReveal = count;
  }
  get sourceFocus() {
    return this.pane.sourceFocus;
  }
  get sourceRefresh() {
    return this.pane.sourceRefresh;
  }
  set sourceRefresh(count: number) {
    this.pane.sourceRefresh = count;
  }
  get resumeSourceAt() {
    return this.pane.resumeSourceAt;
  }
  set resumeSourceAt(line: number | null) {
    this.pane.resumeSourceAt = line;
  }
  selectedIsFolder = $derived(!!this.selected?.endsWith('/'));

  // The name selected in the source view, or null. `selectSymbol` sets it.
  symbol = $state<NavSymbol | null>(null);
  // Counts the lookups that were started, so that a slow answer to an old
  // click cannot replace the answer to a newer one.
  private lookups = 0;
  // The time, in milliseconds, of the last request to look for changed files
  // because the window came to the front.
  private lastNavRefresh = 0;
  // The text the quick-open dialog starts with. "#" makes it search for
  // definitions by name.
  quickOpenStart = $state('');

  // The file tabs above the toolbar, from left to right. Every file, folder
  // and pipeline the user selects gets a tab, and keeps it until the user
  // closes it. The tab of what is on screen is the one whose `path` equals
  // `selected`. While the editor area is split, the list holds the tabs of
  // both sides.
  openFiles = $state<OpenFile[]>([]);

  // The context menu on screen, or null. `openMenu` shows one and `closeMenu`
  // removes it.
  menu = $state<Menu | null>(null);

  // The text whose readings InspectPopover.svelte shows, and the point of
  // the window its box opens at. Null while that box is closed.
  // `openInspect` shows the box and `closeInspect` removes it.
  inspecting = $state<{ x: number; y: number; text: string } | null>(null);

  dialog = $state<Dialog>(null);
  // The question PromptDialog.svelte shows, or null. `promptDone` is
  // called with the answer.
  prompt = $state.raw<Prompt | null>(null);
  private promptDone: ((id: string) => void) | null = null;
  // What to do after the user has answered the .gitignore question.
  private afterGitignore: (() => void) | null = null;
  toasts = $state<Toast[]>([]);
  private nextToast = 1;

  // The agents found on this machine. `agentsLoaded` turns true after the first
  // look.
  agents = $state<AgentInfo[]>([]);
  agentsLoaded = $state(false);
  // The agent that will run the next job: the one chosen in Settings when it is
  // usable, otherwise the first usable one.
  activeAgent = $derived(
    this.agents.find((a) => a.ok && a.id === this.settings?.agent) ??
      this.agents.find((a) => a.ok) ??
      null,
  );

  // The API providers and what each still needs. Settings loads the list when
  // it opens.
  apiProviders = $state<ApiProvider[]>([]);

  // Every artifact of the open workspace.
  // The list is replaced as a whole and is never changed in place, so it
  // is kept without the tracking of each artifact's fields. A folder can
  // have thousands of artifacts.
  artifacts = $state.raw<ArtifactSummary[]>([]);
  // The visual and the film of the selected file, where they have been made.
  // An artifact with a `scope` is about a part of a file and is none of
  // these. It is shown in the panel beside the source view (see `scope`).
  visualArtifact = $derived(
    this.selected
      ? (this.artifacts.find(
          (a) =>
            a.kind === 'visual' && a.subject[0] === this.selected && !a.scope,
        ) ?? null)
      : null,
  );
  filmArtifact = $derived(
    this.selected
      ? (this.artifacts.find(
          (a) =>
            a.kind === 'film' && a.subject[0] === this.selected && !a.scope,
        ) ?? null)
      : null,
  );
  stepsArtifact = $derived(
    this.selected
      ? (this.artifacts.find(
          (a) =>
            a.kind === 'stepthrough' &&
            a.subject[0] === this.selected &&
            !a.scope,
        ) ?? null)
      : null,
  );
  // The view of the given name that was made of the selected file or folder,
  // or null.
  viewArtifact(view: ViewName): ArtifactSummary | null {
    return (
      this.artifacts.find(
        (a) => a.kind === view && a.subject[0] === this.selected && !a.scope,
      ) ?? null
    );
  }
  // The artifact of the given kind that was made of the selected file, or
  // null.
  artifactOfKind(kind: FileKind): ArtifactSummary | null {
    return (
      this.artifacts.find(
        (a) => a.kind === kind && a.subject[0] === this.selected && !a.scope,
      ) ?? null
    );
  }

  // The last answer an agent gave to which kind of artifact suits a file.
  // It can be about a file other than the selected one, for example after
  // the user selected another file while the agent was still answering.
  private lastSuggestion = $state<ViewSuggestion | null>(null);
  // The agent's answer for the selected file, or null when there is none.
  suggestion = $derived(
    this.lastSuggestion?.path === this.selected ? this.lastSuggestion : null,
  );
  // The path of the file the agent is being asked about, or null while no
  // question is running.
  private suggestingFor = $state<string | null>(null);
  // True while the agent is being asked about the selected file.
  suggesting = $derived(
    this.suggestingFor !== null && this.suggestingFor === this.selected,
  );
  // The kind the agent ranked first for the selected file, or null.
  suggestedKind = $derived(this.suggestion?.ranked[0]?.kind ?? null);

  // Reads the kept answer for the file at `relPath`, if the agent was asked
  // about the file as it is now. A file that changed since has no answer.
  private async loadSuggestion(relPath: string) {
    try {
      const kept = await api.suggestCached(relPath);
      if (this.selected !== relPath) return;
      this.lastSuggestion = kept;
    } catch {
      // A suggestion is a convenience. A file without one is shown as usual.
    }
  }

  // Asks the agent which kind of artifact suits the selected file. Only one
  // question runs at a time.
  //
  // The answer is shown where the selected file's views are listed. With
  // `announce`, a message also names the first kind and its reason, for when
  // the question was asked from a menu and that list is not on screen.
  async askSuggestion(announce = false) {
    const path = this.selected;
    if (!path || this.selectedIsFolder || this.selectedPipelineId) return;
    if (this.selectedChange || this.suggestingFor) return;
    this.suggestingFor = path;
    try {
      const made = await api.suggestViews(path);
      this.lastSuggestion = made;
      const first = made.ranked[0];
      const kind = FILE_KINDS.find((one) => one.kind === first?.kind);
      if (announce && kind)
        this.notify(
          `Suggested for ${path.split('/').pop()}: ${kind.label}. ${first.reason}`,
        );
    } catch (error) {
      this.fail(error);
    } finally {
      this.suggestingFor = null;
    }
  }

  // The id of the selected pipeline. A pipeline is selected in place of a file,
  // and then `selected` holds its id after a prefix.
  selectedPipelineId = $derived(
    this.selected?.startsWith(PIPELINE_PREFIX)
      ? this.selected.slice(PIPELINE_PREFIX.length)
      : null,
  );
  // What the change tab on screen shows, or null while another kind of
  // file tab is on screen. A change tab is selected in place of a file, and
  // then `selected` holds its name, which starts with `CHANGE_PREFIX` (see
  // $lib/changes). The editor area shows the diff view for it.
  selectedChange = $derived(
    this.selected && isChangeTab(this.selected)
      ? (changes.tabs[this.selected] ?? null)
      : null,
  );
  // The change the diff view shows, as a discussion names it, or null while
  // the diff view is not on screen or has nothing to show. The diff view is
  // on screen for a change tab, and for a file whose Changes button is on.
  shownChange = $derived.by((): ShownChange | null => {
    const tab = this.selectedChange;
    if (tab) return shownChangeOfTab(tab);
    const path = this.selected;
    if (!path || !this.diffing || diffs.path !== path) return null;
    const change = diffs.change;
    const sides = diffs.sides;
    if (!change || !sides) return null;
    return shownChangeOfFile(path, change, sides, !!diffs.baseChange);
  });
  // True while the diff view is on screen. The panel on the right then
  // holds the discussions about the change (see SourcePanel.svelte).
  changeShown = $derived.by(() => this.diffing || !!this.selectedChange);
  // Which discussions that panel shows. With false they are about the one
  // file on screen, and with true about the whole change the file belongs
  // to (`shownChange.whole`).
  changeTalkWhole = $state(false);
  // The lines of the change that the user selected to ask about, or null.
  // They are sent with the next question.
  changeLines = $state<ChangeLines | null>(null);
  // How many times that panel was asked to put the keyboard focus in its
  // question box. The box takes the focus whenever this number changes.
  changeFocus = $state(0);

  // Opens the panel with the discussions about the change on screen, with
  // the keyboard focus in its question box. With `whole` it shows the
  // discussions about the whole change. `lines` are the lines the user
  // selected to ask about.
  discussChange(whole = false, lines: ChangeLines | null = null) {
    // A pinned discussion about code that is open in the panel is shown
    // beside a diff too, in the place of the discussion about the change.
    // It is closed, so that the discussion about the change is on show. It
    // stays pinned, and the panel still lists it.
    if (this.openTalkPinned()) this.closeScope();
    this.changeTalkWhole = whole && !!this.shownChange?.whole;
    this.changeLines = lines;
    this.inspectorOpen = true;
    this.changeFocus++;
  }

  // The path of the file whose whole-file discussions the panel beside the
  // source view shows, or null while it shows none. It is the selected file,
  // except while a pinned discussion is open (see `pinnedThreads`). A pinned
  // discussion stays open when the user goes to another file, so this can
  // then be a file that is not on screen.
  talkFile = $state<string | null>(null);

  // Opens the discussions about the whole file at `path` in the panel beside
  // the source view. Without `path` it is the selected file. With `focus`,
  // the question box of the panel takes the keyboard focus.
  openFileTalk(path: string | null = this.selected, focus = true) {
    if (!path) return;
    this.scope = null;
    this.scopeArtifactId = null;
    this.talkFile = path;
    this.inspectorOpen = true;
    if (focus) this.scopeFocus++;
  }

  // The part of a file that is open in the panel beside the source view, or
  // null. The panel shows the discussion about that part and the visuals
  // that were made of it. `openScope` sets it. It is a part of the selected
  // file, except while a pinned discussion is open (see `pinnedThreads`). A
  // pinned discussion stays open when the user goes to another file, so
  // this can then be a part of a file that is not on screen.
  scope = $state<Scope | null>(null);

  // The ids of the discussions the user pinned in the open workspace, the
  // one that was pinned last at the end.
  //
  // A pinned discussion is about a part of a file or about a whole file.
  // Pinning changes two things.
  //   - While a pinned discussion is open in the panel beside the source
  //     view, it stays open when the user goes to another file. A
  //     discussion that is not pinned is closed then.
  //   - The panel lists the pinned discussions beside every file, above
  //     what the file on screen has (ScopePanel.svelte).
  // The button with the pin in the heading of the panel pins the discussion
  // on show and takes the pin away again. A click on a link in an answer
  // pins the discussion when the link leads to another file than the one
  // the discussion is about (`followRef` in state/discuss.svelte.ts).
  //
  // The list is kept with the file tabs on this computer, and is not
  // written into the workspace. An id whose discussion no longer exists
  // stays in the list and is not shown.
  pinnedThreads = $state<string[]>([]);

  // Pins the discussion with the id `id`, and keeps that for the next time
  // the folder is opened. Nothing happens when it is pinned already.
  pinThread(id: string) {
    if (this.pinnedThreads.includes(id)) return;
    this.pinnedThreads.push(id);
    this.saveSession();
  }

  // Takes the pin away from the discussion with the id `id`. Nothing
  // happens when it is not pinned.
  unpinThread(id: string) {
    if (!this.pinnedThreads.includes(id)) return;
    this.pinnedThreads = this.pinnedThreads.filter((one) => one !== id);
    this.saveSession();
  }

  // Returns true when the discussion that is on show in the panel beside
  // the source view is pinned. state/discuss.svelte.ts sets this function
  // when it is loaded, because that module knows which discussion of the
  // open part is on show, and it imports this module. This module cannot
  // import it back.
  openTalkPinned: () => boolean = () => false;
  // Reads the discussions of the workspace again. state/discuss.svelte.ts
  // sets this function when it is loaded, for the same reason.
  reloadThreads: () => void = () => {};
  // The id of the visual of `scope` that the panel shows, or null while it
  // shows none.
  scopeArtifactId = $state<string | null>(null);
  // How many times the panel was asked to put the keyboard focus in its
  // question box. The box takes the focus whenever this number changes.
  scopeFocus = $state(0);
  // The id of a visual of a part of a file that fills the editor area in
  // place of the source view, or null. The panel beside the source view has
  // a button that sets it, for a visual that is too large for the panel.
  // While it is set, the visual is shown as the visual of a file is: with
  // the inspector on its right and its controls in the toolbar.
  spotlight = $state<string | null>(null);
  // The artifact on screen: the visual in `spotlight`, the selected pipeline,
  // or for a file its film on the Film tab, its step-through on the
  // Step-through tab and its visual otherwise.
  currentArtifact = $derived(
    this.spotlight
      ? (this.artifacts.find((a) => a.id === this.spotlight) ?? null)
      : this.selectedPipelineId
        ? (this.artifacts.find((a) => a.id === this.selectedPipelineId) ?? null)
        : this.tab === 'film'
          ? this.filmArtifact
          : this.tab === 'steps'
            ? this.stepsArtifact
            : isView(this.tab)
              ? this.viewArtifact(this.tab)
              : this.visualArtifact,
  );
  // The artifacts ticked in the library for a pipeline, in the order they were
  // ticked.
  composeSelection = $state<string[]>([]);
  // The artifacts the compose dialog is open for.
  composeAsk = $state<string[] | null>(null);
  // Every join the app can propose between two artifacts of the workspace. The
  // inspector uses it to say what an artifact connects to.
  connections = $state<Join[]>([]);
  // The version of `currentArtifact` on screen, when it is not the current one.
  pickedVersion = $state<number | null>(null);
  shownVersion = $derived(
    this.currentArtifact
      ? (this.pickedVersion ?? this.currentArtifact.currentVersion)
      : null,
  );
  // The details of the version on screen: its manifest, its nodes, the analysis
  // behind it.
  detail = $state<ArtifactDetail | null>(null);
  // The node of the visual the user clicked, and which layers are switched on.
  selectedNode = $state<string | null>(null);
  // For a step-through: the node of the state that the step on screen is in.
  // The inspector describes it while the user has clicked no node.
  stepNode = $state<string | null>(null);
  layers = $state<Record<string, boolean>>({});
  // True while the visual on screen shows the "?" markers of the parts that
  // have a rationale.
  rationaleOn = $state(false);
  // Sends a message to the artifact on screen. The frame that shows it sets
  // this.
  frameSend: ((message: Record<string, unknown>) => void) | null = null;
  // Returns where the artifact's frame is in the window, for a picture of it.
  // The frame that shows the artifact sets this.
  frameRect: (() => DOMRect | null) | null = null;
  // Where the film on screen is. The film player keeps this up to date.
  filmMoment = $state<FilmMoment | null>(null);
  // A moment of the film the user pinned for their feedback, in real seconds.
  pinnedTime = $state<number | null>(null);
  // True while the artifact waits for the user to click the element their
  // feedback is about, and the element they clicked.
  picking = $state(false);
  picked = $state<PickedElement | null>(null);

  // Every job that was started since this folder was opened and that the user
  // has not removed from the job panel, oldest first. Any number of them can
  // be running at the same time.
  jobs = $state<JobView[]>([]);
  // The `key` of the job that the job panel shows. Null while `jobs` is empty.
  shownJobKey = $state<number | null>(null);
  // The job that the job panel shows.
  job = $derived(this.jobs.find((job) => job.key === this.shownJobKey) ?? null);
  // How many jobs are running now.
  runningJobs = $derived(
    this.jobs.filter((job) => job.status === 'running').length,
  );
  // The `key` the next job gets.
  private nextJobKey = 1;
  // Whether the panel at the bottom of the window is open.
  dockOpen = $state(false);
  // The tab of that panel that is shown: the jobs (JobPanel.svelte) or the
  // terminals (TerminalPanel.svelte).
  dockTab = $state<'jobs' | 'terminal'>('jobs');
  // The height the user dragged the job panel to. Null until they drag it; the
  // panel then has the height that suits the kind of job.
  dockHeight = $state<number | null>(null);
  instructionsAsk = $state<InstructionsAsk | null>(null);
  animateAsk = $state<AnimateAsk | null>(null);
  // Versions the window has been asked to self-test for running jobs, oldest
  // first.
  validateQueue = $state<ValidateRequest[]>([]);

  // The places the user has been in this workspace, oldest first, and which of
  // them is on screen. Back and Forward move `placeIndex` through `places`.
  // Going somewhere new from the middle of the list drops the places after
  // `placeIndex`.
  places = $state<Place[]>([]);
  placeIndex = $state(-1);
  // While nothing is selected, because the user closed the last file tab,
  // Back shows the place at `placeIndex` again. That place is the last one
  // the user saw.
  canGoBack = $derived(
    this.placeIndex > 0 || (!this.selected && this.placeIndex >= 0),
  );
  canGoForward = $derived(this.placeIndex < this.places.length - 1);
  // The time, in real seconds, the film player seeks to when its film is ready.
  // Back and Forward set it so that a film continues where the user left it.
  resumeFilmAt = $state<number | null>(null);
  // The time each film on screen has reached, by the address of its page. A
  // film that is shown again, for example after a look at the Source tab,
  // continues from this time. A new version of a film has a new address and
  // starts at the beginning.
  filmTimes = new Map<string, number>();
  // How many changes of place are under way. A change can be made of others:
  // opening an artifact selects its file and then switches the tab. The place
  // is recorded once, when the outermost change has finished.
  private moves = 0;
  // Why the outermost change of place that is under way happens, for the
  // code trail. Null when it counts as opening a file.
  private moveVia: TrailVia | null = null;

  // The code trail of this workspace: how the user went from one place in
  // the code to another (see lib/trail.ts). The Trail tab of the sidebar
  // lists it. It is kept with the folder: `saveSession` saves it, and
  // `restoreSession` reads it when the user opens the folder again.
  trail = $state.raw<Trail>(emptyTrail());
  // The `id` of the stop of the trail that was current when the selected
  // name (`symbol`) was selected, or null. The places the user opens from
  // the lists of that name become stops under this stop, also after the
  // user has gone through some of them.
  private symbolStop: number | null = null;
  // Whether the trail has a stop for the toolbar's "back in the trail" and
  // "forward in the trail" to go to.
  canTrailBack = $derived(stopBack(this.trail) != null);
  canTrailForward = $derived(stopForward(this.trail) != null);

  sidebarWidth = $state(280);
  // Whether the user has the sidebar and the inspector showing. Each can be
  // closed with its button in the title bar or by dragging its edge to the side
  // of the window.
  sidebarOpen = $state(true);
  inspectorOpen = $state(true);
  inspectorWidth = $state(INSPECTOR_WIDTH);
  // Which of the inspector's two tabs is showing beside a visual: what the
  // visual and its parts are, or the discussion about it.
  inspectorTab = $state<'about' | 'ask'>('about');
  // The panel beside the source view: its width, the share of its height
  // that its upper section has, in percent, and whether the discussion is
  // the upper section in place of the references.
  sourcePanelWidth = $state(SOURCE_PANEL_WIDTH);
  sourceSplit = $state(40);
  sourceSwapped = $state(false);
  // What the first of the two sections of that panel shows: where the
  // selected name is defined and used, or the outline of the file. The
  // button at the right end of the section's heading changes it.
  sourceTab = $state<'refs' | 'outline'>('refs');
  // An artifact of the selected file is on screen: the open tab is Blueprint
  // or Film, the file has an artifact of that kind, and its details are loaded.
  // The inspector describes that artifact, so it can only show while this is
  // true.
  artifactShown = $derived(
    !!this.currentArtifact &&
      !!this.detail &&
      (this.tab !== 'source' || !!this.spotlight) &&
      this.shownVersion != null &&
      this.detail.manifest.artifactId === this.currentArtifact.id,
  );
  // The source view of a file, or the diff view, is on screen. The panel
  // on the right is then not the inspector. It is SourcePanel.svelte, which
  // lists where the selected name (`symbol`) is defined and used, and holds
  // the discussions.
  //   - Beside the text of a file the discussions are about the file and
  //     its parts.
  //   - Beside the diff view (`changeShown`) they are about the change.
  //   - A pinned discussion about code is shown beside both.
  sourceShown = $derived(
    !this.spotlight &&
      this.tab === 'source' &&
      !!this.selected &&
      !this.selectedIsFolder &&
      !this.selectedPipelineId,
  );
  // The library at the bottom of the sidebar: whether its list is showing, and
  // its height in pixels once the user has dragged its top edge. Until then the
  // library is as tall as its list, up to a share of the sidebar.
  libraryOpen = $state(true);
  libraryHeight = $state<number | null>(null);
  // The height, in pixels, the user dragged the strip of panels under a
  // step-through to. It is null until they drag it. VisualFrame sends it to
  // every step-through it opens, so all step-throughs have the same height.
  stepPanelHeight = $state<number | null>(null);
  // True while a film or visual fills the window and the panels around it are
  // hidden.
  theater = $state(false);

  private stopWatching: (() => void) | null = null;
  private stopValidating: (() => void) | null = null;

  // True from the start of the app until `init` has opened the folder that
  // was open when the app last stopped, or has found that there is none.
  // The welcome screen is not shown during that time, so that it does not
  // appear for a moment before the folder does.
  starting = $state(true);

  async init() {
    try {
      this.info = await api.appInfo();
      this.settings = await api.settingsGet();
      this.applyLayout(this.settings.layout);
      this.recents = await api.workspaceRecent();
      this.stopWatching = await api.onFsChanged((changes) =>
        this.onFsChanged(changes),
      );
      this.stopValidating = await api.onValidateRequest((request) => {
        this.validateQueue.push(request);
      });
      await api.onMenuOpenFolder(() => this.pickAndOpen());
      await api.onMenuOpenRemote(() => (this.dialog = 'remote'));
      await api.onMenuReload(() => void this.reloadWindow());
      await remote.init();
      await api.onUnsavedAsked((ask) => void this.unsavedAsked(ask));
      await api.onSettingsChanged((next) => void this.settingsChanged(next));
      await api.onSyntaxChanged(() => void this.loadSyntaxes());
      await lsp.init();
      await api.onLogCommandEnded((ended) => {
        this.commandsEnded++;
        const name = ended.relPath.split('/').pop();
        this.notify(
          ended.code == null
            ? `The command of ${name} was stopped`
            : `The command of ${name} ended with exit code ${ended.code}`,
        );
      });
      void this.loadSyntaxes();
      // The app opens a window for each folder that was open when it last
      // stopped. The folder of this window is opened, with the tabs it had
      // then (see `restoreSession`).
      const last = await api.workspaceLast();
      if (last) await this.openWorkspace(last);
    } catch (error) {
      this.fail(error);
    }
    this.starting = false;
    // Looking for agents starts programs and can take a few seconds, so the
    // window does not wait for it.
    this.loadAgents();
  }

  async loadAgents(refresh = false) {
    try {
      this.agents = await api.agentsDetect(refresh);
    } catch (error) {
      this.fail(error);
    }
    this.agentsLoaded = true;
  }

  // Forgets the agents of the machine that had the folder before, and looks
  // for the ones of the machine that has the folder now.
  private lookForAgentsAnew(): Promise<void> {
    this.agents = [];
    this.agentsLoaded = false;
    return this.loadAgents();
  }

  // Reads everything again that can have changed on a remote machine while
  // there was no connection to it: the folders of the file tree, the files
  // on screen, git, the artifacts and the watches of logs.
  lookAgain() {
    if (!this.workspace) return;
    const paths = this.openFiles.map((file) => file.path);
    for (const pane of this.panes) if (pane.selected) paths.push(pane.selected);
    this.onFsChanged({
      dirs: Object.keys(this.children),
      paths,
      entriesChanged: true,
      git: true,
    });
    void this.reloadArtifacts();
    void watches.load();
  }

  // Opens the folder of the remote machine again after what ran there is
  // gone. The file tabs stay, and so do the changes that are not saved. The
  // terminals are gone with the machine's side of them.
  async openRemoteAgain() {
    const address = this.workspace?.address;
    if (!address) return;
    this.workspace = await api.workspaceOpen(address);
    remote.opened(this.workspace);
    terminals.reset();
    void lsp.reset(true);
    void formats.reset(true);
    await api.logFilesSet(Object.keys(this.logFiles)).catch(() => {});
    await this.syncWatched();
    this.lookAgain();
  }

  // The read of the artifacts that is under way, or null when none is.
  private artifactsReading: Promise<void> | null = null;
  // True when `reloadArtifacts` was called while a read was under way.
  private artifactsAgain = false;

  // Reads the artifacts of the open workspace again, with whether each is
  // stale. The core takes a moment for this in a folder with many
  // artifacts, so it is asked by one call at a time.
  //   - When no read is under way, one is started.
  //   - When a read is under way, no second one is started beside it. The
  //     artifacts are read once more when that read is done, because they
  //     may have changed after the core read them.
  // The promise that is returned is settled when a read that began after
  // the call is done, so the caller can use `artifacts` after it.
  reloadArtifacts(): Promise<void> {
    if (this.artifactsReading) {
      this.artifactsAgain = true;
      return this.artifactsReading;
    }
    this.artifactsReading = (async () => {
      try {
        do {
          this.artifactsAgain = false;
          await this.readArtifacts();
        } while (this.artifactsAgain);
      } finally {
        this.artifactsReading = null;
      }
    })();
    return this.artifactsReading;
  }

  // The ids of the artifacts whose staleness the window shows as it is
  // now, joined by line breaks:
  //   - every artifact of the selected file or folder, and of a part of
  //     the selected file,
  //   - the artifact on screen (`currentArtifact`), which can be a pipeline,
  //   - the visual in the panel beside the source view (`scopeArtifactId`).
  // Whether any other artifact is stale is what its last check found. The
  // value is one text, so that what reads it runs again only when the set
  // of ids is another one.
  shownArtifactKey = $derived.by(() => {
    const ids = new Set<string>();
    const selected = this.selected;
    if (selected)
      for (const artifact of this.artifacts)
        if (
          artifact.kind !== 'pipeline' &&
          (artifact.subject.includes(selected) ||
            artifact.scope?.path === selected)
        )
          ids.add(artifact.id);
    if (this.currentArtifact) ids.add(this.currentArtifact.id);
    if (this.scopeArtifactId) ids.add(this.scopeArtifactId);
    return [...ids].sort().join('\n');
  });

  // The artifacts of `shownArtifactKey`.
  private shownArtifacts(): ArtifactSummary[] {
    const ids = new Set(this.shownArtifactKey.split('\n'));
    return this.artifacts.filter((artifact) => ids.has(artifact.id));
  }

  // Called by App.svelte when `shownArtifactKey` has changed: each shown
  // artifact is checked for being stale, and the folders of its source
  // files are watched from now on.
  artifactsShown() {
    for (const artifact of this.shownArtifacts())
      void this.checkArtifact(artifact.id);
    void this.syncWatched();
  }

  // Asks the core whether the artifact `id` is stale now and puts the
  // answer in `artifacts`. Nothing changes when the artifact is as the
  // list has it, and when it has been deleted meanwhile.
  async checkArtifact(id: string) {
    const root = this.workspace?.root;
    try {
      const now = await api.artifactCheck(id);
      if (this.workspace?.root !== root) return;
      const at = this.artifacts.findIndex((one) => one.id === id);
      if (at < 0) return;
      if (JSON.stringify(this.artifacts[at]) === JSON.stringify(now)) return;
      this.artifacts = this.artifacts.map((one, i) => (i === at ? now : one));
    } catch {
      // An artifact that was deleted meanwhile cannot be checked. The next
      // read of the artifacts leaves it out.
    }
  }

  // The ids of the shown artifacts of which a source file has changed on
  // disk and that have not been checked since.
  private staleDue = new Set<string>();
  private staleTimer: ReturnType<typeof setTimeout> | null = null;

  // Called with the files of a report of changes on disk. A shown artifact
  // that was made from one of them is checked again once no such file has
  // changed for STALE_QUIET_MS. A file that is written to all the time is
  // then not read again for every write.
  private sourcesChanged(paths: Set<string>) {
    for (const artifact of this.shownArtifacts())
      if (artifact.sources.some((source) => paths.has(source)))
        this.staleDue.add(artifact.id);
    if (!this.staleDue.size) return;
    if (this.staleTimer) clearTimeout(this.staleTimer);
    this.staleTimer = setTimeout(() => {
      this.staleTimer = null;
      const due = [...this.staleDue];
      this.staleDue.clear();
      for (const id of due) void this.checkArtifact(id);
    }, STALE_QUIET_MS);
  }

  // The work of `reloadArtifacts`: one read of the artifacts.
  private async readArtifacts() {
    if (!this.workspace) return;
    try {
      this.artifacts = await api.artifactList();
      // A ticked artifact that no longer exists cannot be composed.
      this.composeSelection = this.composeSelection.filter((id) =>
        this.artifacts.some((a) => a.id === id),
      );
      // The file tab of a pipeline that no longer exists is removed, unless
      // a side of the editor area shows that pipeline.
      this.openFiles = this.openFiles.filter(
        (file) =>
          !file.path.startsWith(PIPELINE_PREFIX) ||
          this.panes.some((pane) => pane.selected === file.path) ||
          this.artifacts.some(
            (a) => a.id === file.path.slice(PIPELINE_PREFIX.length),
          ),
      );
      // A visual of a part of a file is shown beside its code and is not
      // composed, so it is left out of the joins.
      const withPorts = this.artifacts
        .filter((a) => a.kind !== 'pipeline' && a.ports.length > 0 && !a.scope)
        .map((a) => a.id);
      // The visual in the panel beside the source view, or in the editor
      // area in its place, may have been deleted.
      const there = (id: string | null) =>
        this.artifacts.some((a) => a.id === id);
      if (this.scopeArtifactId && !there(this.scopeArtifactId))
        this.scopeArtifactId = null;
      if (this.spotlight && !there(this.spotlight)) this.spotlight = null;
      this.connections =
        withPorts.length >= 2
          ? (await api.composePropose(withPorts)).joins
          : [];
    } catch (error) {
      this.fail(error);
    }
  }

  // The view other than the source view that was on screen last. `move`
  // writes it before every change of place, and `toggleSource` goes back to
  // it from the source view.
  private viewBeforeSource: ViewTab = 'visual';

  // Switches the selected file between its source and its visuals.
  //   - From a visual, a film, a step-through or a view, the source view is
  //     shown.
  //   - From the source view, the view that was on screen last before the
  //     source view is shown (`viewBeforeSource`). When the file has no
  //     artifact of that kind and has one of another kind, the first kind
  //     of FILE_KINDS that the file has an artifact of is shown instead.
  //   - While a visual of a part of the file fills the editor area
  //     (`spotlight`), the source view is shown again.
  //   - Nothing happens for a folder, a pipeline and a change tab, which
  //     have no source view.
  async toggleSource() {
    if (!this.selected || this.selectedIsFolder) return;
    if (this.selectedPipelineId || this.selectedChange) return;
    if (this.spotlight) return this.closeSpotlight();
    if (this.tab !== 'source') return this.setTab('source');
    // The view of a folder, such as its map, is no view of a file.
    const before = FILE_KINDS.find((one) => one.tab === this.viewBeforeSource);
    const made = (kind: (typeof FILE_KINDS)[number]) =>
      this.artifactOfKind(kind.kind) != null;
    const target =
      before && made(before) ? before : (FILE_KINDS.find(made) ?? before);
    await this.setTab(target?.tab ?? 'visual');
  }

  // Switches the tab. Going from the visual to the film, or back, shows the
  // other artifact, so its details are loaded. The source view starts where
  // the user left it.
  async setTab(tab: ViewTab) {
    await this.move(async () => {
      const before = this.currentArtifact?.id;
      if (tab === 'source' && this.selected) this.startWhereLeft(this.selected);
      this.tab = tab;
      if (this.currentArtifact?.id !== before) {
        this.pickedVersion = null;
        await this.loadDetail();
      }
    });
  }

  // Runs a change of what is on screen, and records the place it leads to for
  // the Back and Forward buttons and for the code trail. Every method that
  // selects something or switches the tab goes through here. `via` says why
  // the place changes, for the trail. It counts only on the outermost
  // change, when a change is made of others.
  private async move(change: () => Promise<void>, via: TrailVia | null = null) {
    if (this.moves === 0) {
      if (this.tab !== 'source') this.viewBeforeSource = this.tab;
      this.leavePlace();
      this.noteOrigin(via);
      this.cameFrom = this.selected;
      this.moveVia = via;
      // Going anywhere else ends the showing of a visual of a part of a file
      // in the editor area.
      this.spotlight = null;
    }
    this.moves++;
    try {
      await change();
    } finally {
      this.moves--;
      if (this.moves === 0) {
        // The trail comes first, because the place that is recorded holds
        // the stop that is current now.
        this.noteTrail(this.moveVia);
        this.recordPlace();
        this.noteOpenFile();
        this.saveSession();
      }
    }
  }

  // Brings the code trail in line with what is on screen. It is called at
  // the end of every change of place, and `via` says why the place changed.
  // The trail holds files only, so nothing changes while a folder, a
  // pipeline or a change tab is selected.
  //   - `via` names a stop, and the file of that stop is on screen. That
  //     stop becomes the current one.
  //   - `via` says the user followed a name to its definition or its
  //     declaration. The place becomes a stop under the stop the name was
  //     followed from.
  //   - `via` says the user followed a name to one of its references. The
  //     same happens, unless the reference is in the file that was on
  //     screen already. Such a move inside a file adds no stop.
  //   - `via` says the user clicked a link in an answer of a discussion.
  //     The place becomes a stop under the stop of the file the discussion
  //     is about. That file gets a stop first if it has none. The stop the
  //     user was at does not matter, so every place one discussion led to
  //     is under the same stop. A link to another line of the discussion's
  //     own file adds a stop too. Only a link to the first line of the code
  //     the discussion is about adds none.
  //   - Otherwise the user opened a file. If the current stop is in that
  //     file, nothing changes. If not, the stop of that file becomes the
  //     current one, and the file gets a stop if it has none.
  private noteTrail(via: TrailVia | null) {
    const path = this.selected;
    if (!path || path.endsWith('/')) return;
    if (path.startsWith(PIPELINE_PREFIX) || isChangeTab(path)) return;
    if (via?.kind === 'stop' && stopById(this.trail, via.id)?.path === path) {
      this.trail = visited(this.trail, via.id);
      return;
    }
    if (via?.kind === 'follow' && via.to.path === path) {
      if (via.to.how === 'reference' && this.cameFrom === path) return;
      // The place the name was followed at is no new stop either. It is
      // listed among the definitions of a name that was selected at its
      // own definition.
      if (via.from === path && via.to.line === via.to.fromLine) return;
      // The stop the name was followed from. When the trail has no stop in
      // the file the name was followed in, that file gets one first.
      let trail = this.trail;
      let parent = stopById(trail, via.parent ?? null) ?? currentStop(trail);
      if (!parent || parent.path !== via.from) {
        trail = opened(trail, via.from);
        parent = currentStop(trail);
      }
      if (parent) this.trail = followed(trail, parent.id, via.to);
      return;
    }
    if (via?.kind === 'discussion' && via.to.path === path) {
      if (via.from === path && via.to.line === via.to.fromLine) return;
      const trail = opened(this.trail, via.from);
      const home = currentStop(trail);
      if (home) this.trail = followed(trail, home.id, via.to);
      return;
    }
    if (currentStop(this.trail)?.path !== path)
      this.trail = opened(this.trail, path);
  }

  // Goes to the stop `id` of the code trail and makes it the current stop.
  //   - A stop the user came to by following a name is shown at its line.
  //     With `line`, that line of the stop's file is shown in its place.
  //   - A file the user opened is shown in the source view, at the line its
  //     file tab was at when it has one.
  // A stop whose file is no longer there is taken out of the trail, and the
  // user is told.
  async goToStop(id: number, line?: number | null) {
    const stop = stopById(this.trail, id);
    if (!stop) return;
    if (!(await this.fileOrPipelineExists(stop.path))) {
      this.trail = removed(this.trail, id);
      this.saveSession();
      this.notify(`${stop.path} is no longer there.`);
      return;
    }
    const via: TrailVia = { kind: 'stop', id };
    const at = line ?? stop.line;
    if (at != null) return this.selectFile(stop.path, at, undefined, via);
    await this.move(async () => {
      if (this.selected !== stop.path) {
        const tab = this.openFiles.find((one) => one.path === stop.path);
        await this.selectFileAgain(
          stop.path,
          tab?.view === 'source' && tab.line != null ? tab.line : undefined,
        );
      }
      if (this.tab !== 'source') await this.setTab('source');
    }, via);
  }

  // Goes to the stop the current stop was reached from, at the line on
  // which the user followed the name. Does nothing when the current stop is
  // a file the user opened.
  async trailBack() {
    const here = currentStop(this.trail);
    const back = stopBack(this.trail);
    if (here && back) await this.goToStop(back.id, here.fromLine);
  }

  // Goes to the stop under the current stop that the user was at last. Does
  // nothing when the current stop has no stop under it.
  async trailForward() {
    const next = stopForward(this.trail);
    if (next) await this.goToStop(next.id);
  }

  // Goes to the file the user opened that the Trail tab lists directly
  // above the file that holds the current stop. Does nothing when that
  // file is the first file of the list.
  async trailPreviousFile() {
    const file = fileBefore(this.trail);
    if (file) await this.goToStop(file.id);
  }

  // Goes to the file the user opened that the Trail tab lists directly
  // below the file that holds the current stop. Does nothing when that
  // file is the last file of the list.
  async trailNextFile() {
    const file = fileAfter(this.trail);
    if (file) await this.goToStop(file.id);
  }

  // Empties the code trail of the open workspace, also for the next time
  // the folder is opened. The button in the heading of the Trail tab calls
  // it.
  clearTrail() {
    this.forgetTrail();
    this.saveSession();
  }

  // Takes the stop `id` out of the code trail of the open workspace, also
  // for the next time the folder is opened.
  //   - A file the user opened is taken out with every stop under it.
  //   - Any other stop is taken out alone. The stops under it are then
  //     listed under the stop it was followed from.
  removeFromTrail(id: number) {
    const stop = stopById(this.trail, id);
    if (!stop) return;
    if (stop.parent == null) this.trail = withoutTree(this.trail, id);
    else this.trail = removed(this.trail, id);
    this.saveSession();
  }

  // Empties the code trail in the app and leaves the saved trail of the
  // folder as it is. `openWorkspace` and `closeWorkspace` call it when the
  // app goes from one folder to another.
  private forgetTrail() {
    this.trail = emptyTrail();
    this.symbolStop = null;
  }

  // Keeps the file tabs of the open workspace, and which of them is on
  // screen, for the next time the same folder is opened (see
  // `restoreSession`). The bookmarks, the pinned lines, the pinned
  // discussions and the code trail are kept with them. It is called after
  // every change to the tabs, and after every change to the trail.
  //
  // The tabs are a convenience, so a failure to keep them is not reported to
  // the user.
  //
  // A change tab is not saved, because what it shows is not kept between
  // runs of the app. Neither is the scroll position in the diff view.
  private saveSession() {
    if (!this.workspace) return;
    const selected = this.selected;
    api
      .workspaceSessionSet({
        openFiles: $state
          .snapshot(this.openFiles)
          .filter((file) => !isChangeTab(file.path))
          .map(({ diff: _diff, ...tab }) => tab),
        selected: selected && isChangeTab(selected) ? null : selected,
        split: this.split && {
          way: this.split,
          share: this.splitShare,
          beside: this.panes[this.otherSide].selected,
        },
        bookmarks: $state.snapshot(this.bookmarks),
        pins: $state.snapshot(this.pins),
        pinnedThreads: $state.snapshot(this.pinnedThreads),
        logFiles: Object.keys(this.logFiles),
        trail: this.trail,
      })
      .catch(() => {});
  }

  // The files the user asked to see rendered, by their path inside the
  // workspace. The Source view of such a file shows the picture or the page
  // the file describes in place of its text (see lib/preview.ts). It is not
  // kept between runs of the app.
  previews = $state<Record<string, boolean>>({});

  // What the Source view of the selected file shows in place of its text, or
  // null when it shows the text or another view is on screen.
  //   - An image file that is not text is always shown as its picture.
  //   - A file in `previews` is shown in the way `previewKindOf` says.
  rendered = $derived.by((): PreviewKind | null => {
    const path = this.selected;
    if (this.tab !== 'source' || !path || this.spotlight) return null;
    return this.previewOf(path);
  });

  // What the Source view of the file at `path` shows in place of its text,
  // or null when it shows the text.
  previewOf(path: string): PreviewKind | null {
    if (!hasSourceView(path)) return null;
    if (isPicture(path)) return 'image';
    return this.previews[path] ? previewKindOf(path) : null;
  }

  // Shows the file at `path` rendered, in the Source view.
  async openPreview(path: string) {
    this.previews[path] = true;
    delete this.diffs[path];
    await this.selectFile(path);
    if (this.tab !== 'source') await this.setTab('source');
  }

  // Switches the selected file between its text and its rendered form.
  togglePreview() {
    const path = this.selected;
    if (!path || isChangeTab(path)) return;
    if (this.previews[path]) delete this.previews[path];
    else {
      this.previews[path] = true;
      delete this.diffs[path];
    }
  }

  // The files whose Source view shows their changes in place of their text
  // (see DiffView.svelte), by their path inside the workspace. A file is in
  // at most one of `diffs` and `previews`. It is not kept between runs of
  // the app.
  diffs = $state<Record<string, boolean>>({});

  // True while the Source view of the selected file shows its changes.
  // An image file has no text to compare, and a folder that is not inside
  // a git repository has no changes to show.
  diffing = $derived.by((): boolean => {
    const path = this.selected;
    if (this.tab !== 'source' || !path || this.selectedPipelineId) return false;
    if (path.endsWith('/') || this.spotlight || isPicture(path)) return false;
    if (isChangeTab(path)) return false;
    return this.gitRepo && !!this.diffs[path];
  });

  // How the diff view is laid out, kept with the layout of the panels (see
  // `saveLayout`). With `diffSplit`, the old version is on the left and the
  // new version on the right. With `diffWholeFile`, every line is shown and
  // nothing is folded away. With `diffIgnoreWhitespace`, a line whose only
  // changes are in its spaces, tabs or line ending counts as unchanged.
  // With `diffWords`, the parts of a changed line that differ between the
  // two versions are drawn in a stronger colour than the rest of the line.
  diffSplit = $state(false);
  diffWholeFile = $state(false);
  diffIgnoreWhitespace = $state(false);
  diffWords = $state(true);

  // The two versions the diff view has on screen, or null while the diff
  // view is not on screen or has read no versions yet. DiffView.svelte
  // sets it with `setDiffSides`. One of the two is null for a file the
  // change created or deleted.
  diffSides = $state.raw<{ old: GitSide | null; new: GitSide | null } | null>(
    null,
  );
  // A place the diff view is asked to scroll to and to show: a line of one
  // of its two versions, with the characters to mark. `n` is another
  // number for every request, so that asking for the same place twice
  // scrolls twice. Null while nothing was asked for.
  //   - `tab` is the key of the change tab the request is for, when that tab
  //     is being opened for it (`openChangeAt`). The diff view of that tab
  //     sets it to null when it has shown the place. It is null for a request
  //     to the diff view that is on screen.
  //   - `mark` is true when the characters are to be marked, and false when
  //     only the row is highlighted for a moment.
  diffReveal = $state.raw<{
    version: GitSide;
    line: number;
    column: number;
    endColumn: number;
    n: number;
    tab: string | null;
    mark: boolean;
  } | null>(null);
  // Says where the user is in the diff view. DiffView.svelte sets it while
  // it is on screen, and it is null otherwise. `leavePlace` calls it.
  readDiffPlace: (() => DiffPlace | null) | null = null;
  // Where the diff view starts when it shows its next two versions. Back
  // and Forward set it, so that the changes are scrolled as the user left
  // them. With null the diff view starts at the first change.
  resumeDiffAt: DiffPlace | null = null;
  // Whether the source view and the diff view draw a mark on each space and
  // tab (`showWhitespace`) and at the end of each line (`showLineEndings`).
  // The toolbar's whitespace menu changes them. They are kept with the
  // layout of the panels.
  showWhitespace = $state(false);
  showLineEndings = $state(false);
  // Whether the view of a file the user treats as a log wraps a line that
  // is wider than the view (see "Wrapped lines" in LargeSourceView.svelte).
  // The Wrap button of the log bar changes it. It is one setting for all
  // logs, and it is kept with the layout of the panels.
  wrapLogLines = $state(false);

  // Shows the changes of the file at `path`, in the Source view. `commit`
  // is the hash of the commit to start on. Without it, the view starts on
  // the change that was last on screen for the file, or on the newest one.
  async openDiff(path: string, commit?: string) {
    this.diffs[path] = true;
    delete this.previews[path];
    if (commit) diffs.want(path, commit);
    await this.selectFile(path);
    if (this.tab !== 'source') await this.setTab('source');
  }

  // Lists the files of the commit with the full hash `commit` in the
  // sidebar, in place of the file tree, and opens the sidebar.
  showCommit(commit: string) {
    this.sidebarOpen = true;
    void changes.show(commit);
  }

  // Lists the files with changes that are not committed in the sidebar, in
  // place of the file tree, and opens the sidebar.
  showUncommitted() {
    this.sidebarOpen = true;
    void changes.show(null);
  }

  // Lists the files that differ between the branches with the full names
  // `base` and `head` in the Branches tab of the sidebar, and opens the
  // sidebar. `sinceSplit` is as in `GitComparison`.
  showComparison(base: string, head: string, sinceSplit: boolean) {
    this.sidebarOpen = true;
    changes.tab = 'branches';
    void branches.compare(base, head, sinceSplit);
  }

  // Checks out `branch` with `git switch`, which changes the files of the
  // repository on disk. One switch runs at a time.
  //
  // Changes that are not saved. The user is first asked what to do with
  // them (see `settleUnsaved`). "Save" writes the files before git
  // switches. With "Do not save" the changes stay in the source view, and
  // a file that the switch changed on disk then has the bar that says so
  // (`EditFile.diskChanged`). "Cancel" leaves the branch as it is.
  //
  // Git decides whether the switch can be made. When it refuses, a dialog
  // shows what git printed, for example the files with changes that are
  // not committed and would be overwritten.
  //
  // Afterwards git is asked for the changed files and the branch again
  // (`refreshGit`), so that the title bar and the list of branches show
  // the branch that is checked out now.
  async switchBranch(branch: GitBranch) {
    if (branches.switching) return;
    const settled = await this.settleUnsaved(
      [...edits.unsaved],
      `Switching to ${branch.name} changes files on disk. ` +
        'Changes that are not saved stay in the editor.',
    );
    if (!settled) return;
    branches.switching = branch.refname;
    let refused: unknown = null;
    try {
      await api.gitSwitchBranch(branch.refname);
    } catch (error) {
      refused = error;
    }
    branches.switching = null;
    void this.refreshGit();
    if (!refused) {
      if (branch.remote)
        this.notify(`Switched to a local branch that follows ${branch.name}`);
      else this.notify(`Switched to ${branch.name}`);
      return;
    }
    const said = (refused as AppError)?.detail;
    if (!said) {
      this.fail(refused);
      return;
    }
    await this.choose({
      title: messageOf(refused),
      text: 'Git reported:',
      output: said,
      answers: [{ id: 'cancel', label: 'OK', primary: true }],
    });
  }

  // Shows the change tab `entry`: what a change did to one file. The tab
  // takes the place of a file in the selection, because its file need not
  // be in the workspace.
  async openChange(entry: ChangeTab) {
    await this.move(async () => {
      this.toSideOf(entry.key);
      this.leaveScope();
      this.clearSymbol();
      changes.tabs[entry.key] = entry;
      this.selected = entry.key;
      this.tab = 'source';
      this.sourceLine = null;
      this.sourceSpan = null;
      this.pickedVersion = null;
      this.detail = null;
      this.fileInfo = null;
      this.folderInfo = null;
      this.startWhereLeft(entry.key);
    });
  }

  // Shows the change tab `entry` at a place the search in the changed lines
  // found.
  async openChangeAt(entry: ChangeTab, hit: ChangeHit) {
    const version = hit.removed ? entry.file.old : entry.file.new;
    // The request is made before the tab is shown, so that the tab goes to
    // the place and not to its first change.
    if (version) this.revealInDiff(version, hit, entry.key, true);
    await this.openChange(entry);
  }

  // Switches the selected file between its text and its changes.
  //
  // The text is shown where the user left it: the source view starts at the
  // line that was first in view when the changes took its place.
  toggleDiff() {
    const path = this.selected;
    if (!path || isChangeTab(path)) return;
    this.keepScroll();
    if (this.diffs[path]) {
      delete this.diffs[path];
      this.resumeSourceAt = this.tabOf(path)?.top ?? null;
    } else {
      this.diffs[path] = true;
      delete this.previews[path];
    }
  }

  // The file tab with the path `path`, if there is one.
  private tabOf(path: string): OpenFile | undefined {
    return this.openFiles.find((file) => file.path === path);
  }

  // Writes where the user is scrolled to into the file tabs: the text of the
  // file on each side of the editor area, and the changes of a file when the
  // diff view is on screen. The app calls it before every change of place,
  // and when the user has stopped scrolling. Every way back to a file reads
  // the position with `startWhereLeft`.
  private keepScroll() {
    let files = this.openFiles;
    for (const pane of this.panes) {
      const path = pane.selected;
      if (!path) continue;
      let diff: DiffPlace | null = null;
      if (pane === this.pane) diff = this.readDiffPlace?.() ?? null;
      files = withScroll(files, path, pane.topOf(path), diff);
    }
    if (files !== this.openFiles) this.openFiles = files;
  }

  private scrollSaving: ReturnType<typeof setTimeout> | undefined;

  // Keeps the scroll positions and saves them with the file tabs once the
  // user has not scrolled for `SCROLL_SAVE_MS`. The source views call it when
  // they have scrolled.
  saveScrollSoon() {
    clearTimeout(this.scrollSaving);
    this.scrollSaving = setTimeout(() => {
      this.keepScroll();
      this.saveSession();
    }, SCROLL_SAVE_MS);
  }

  // Makes the focused side start where the user last left what is selected
  // as `path`. A position that is set already stays: Back and Forward set
  // the position of the place they go to.
  private startWhereLeft(path: string) {
    const tab = this.tabOf(path);
    this.resumeSourceAt ??= tab?.top ?? null;
    if (this.diffs[path] || isChangeTab(path))
      this.resumeDiffAt ??= tab?.diff ?? null;
  }

  // The bookmarks of the open workspace: for each file that has any, by its
  // path inside the workspace, the lines the user bookmarked in the source
  // view, ordered by line (see lib/bookmarks.ts). They are kept with the
  // file tabs on this computer, and are not written into the workspace.
  bookmarks = $state<Record<string, Bookmark[]>>({});

  // The bookmarks of the file at `path`. A file without bookmarks gives the
  // same empty list every time.
  bookmarksOf(path: string): Bookmark[] {
    return this.bookmarks[path] ?? NO_BOOKMARKS;
  }

  // Makes `list` the bookmarks of the file at `path` and keeps them for the
  // next time the folder is opened. An empty list removes the file's entry.
  setBookmarks(path: string, list: Bookmark[]) {
    if (list.length) this.bookmarks[path] = list;
    else delete this.bookmarks[path];
    this.saveSession();
  }

  // Adds a bookmark on `line` of the file at `path`, or removes the one that
  // is there. `text` is the code of that line. A pin on the same line is
  // left as it is, because a line can be bookmarked and pinned together.
  toggleBookmark(path: string, line: number, text: string) {
    const before = this.bookmarksOf(path);
    const after = toggled(before, line, text);
    this.setBookmarks(path, after);
    if (after.length < before.length) this.unmarkLine(path, [line]);
  }

  // The pinned lines of the open workspace: for each file that has any, by
  // its path inside the workspace, the lines the user pinned in the source
  // view, ordered by line. A pinned line is kept like a bookmark (see
  // lib/bookmarks.ts) and has its own colour in the source view. The Trail
  // tab of the sidebar lists the pinned lines of every file together
  // (`allPins`). They are kept with the file tabs on this computer, and
  // are not written into the workspace.
  pins = $state<Record<string, Bookmark[]>>({});
  allPins = $derived(listedPins(this.pins));

  // The files of the open workspace that the user told the app to treat
  // as logs, by their path inside the workspace. The user turns this on
  // and off for a file with the log button of the toolbar. The app never
  // decides by itself that a file is a log.
  //
  // What it changes for a file:
  //   - Its Source view is LargeSourceView.svelte whatever its size, with
  //     the bar of the log view above the code.
  //   - That view follows the file while it is on screen: lines that are
  //     added to the file on disk appear in the view (`api.fileWatch`).
  //   - The core leaves the changes of the file out of what
  //     `api.onFsChanged` reports, so `onFsChanged` does not run for it
  //     (`api.logFilesSet`).
  //
  // The list is kept with the file tabs on this computer, and is not
  // written into the workspace.
  logFiles = $state<Record<string, true>>({});

  // The line syntaxes: the ones that ship with the app and the files of
  // the user (see `SyntaxInfo` in ipc/types.ts). `loadSyntaxes` reads them.
  syntaxes = $state.raw<SyntaxInfo[]>([]);
  // Goes up whenever a syntax file or the list that says which file gets
  // which syntax changed. The log view then asks again which syntax its
  // file gets.
  syntaxTick = $state(0);
  // The section the Settings dialog shows when it is opened next, or null
  // for its first section. Settings.svelte reads it once and clears it.
  settingsSection = $state<string | null>(null);

  // Reads the line syntaxes from the core again.
  async loadSyntaxes() {
    try {
      this.syntaxes = await api.syntaxList();
    } catch {
      // The log view shows its lines without the colours of a syntax.
    }
    this.syntaxTick++;
  }

  // Opens the Settings dialog on the section with the id `section` (see
  // SECTIONS in Settings.svelte).
  openSettings(section: string) {
    this.settingsSection = section;
    this.dialog = 'settings';
  }

  // True when the user treats the file at `path` as a log.
  isLog(path: string | null): boolean {
    return !!path && !!this.logFiles[path];
  }

  // The dialog of the log view that is open, or null.
  //   - `command`: LogCommandDialog.svelte, in which the user types a
  //     command that runs in the folder `dir`.
  //   - `merge`: LogMergeDialog.svelte, in which the user chooses the
  //     logs that are merged with the log at `path`.
  logDialog = $state<
    { kind: 'command'; dir: string } | { kind: 'merge'; path: string } | null
  >(null);
  // The file whose log view keeps to the end of the file from the moment
  // it is shown, or null. LargeSourceView.svelte sets it to null when it
  // has shown that file.
  followOnOpen: string | null = null;
  // Counts the commands that ended whose output the log view follows.
  // LargeSourceView.svelte reads the state of its command again when the
  // count changes.
  commandsEnded = $state(0);

  // Shows the file at `path`, which the app wrote in `.codjiva/logs`, in
  // the log view. With `follow`, the view keeps to the end of the file.
  openSpool(path: string, follow = false) {
    if (!this.logFiles[path]) this.toggleLog(path);
    this.followOnOpen = follow ? path : null;
    void this.selectFile(path);
  }

  // Unpacks the gzip file at `path` and shows its content in the log
  // view.
  async unpackLog(path: string) {
    this.notify(`Unpacking ${path.split('/').pop()}…`);
    try {
      this.openSpool(await api.logUnpack(path));
    } catch (error) {
      this.fail(error);
    }
  }

  // Turns the log view of the file at `path` on, or off when it is on.
  toggleLog(path: string) {
    if (this.logFiles[path]) delete this.logFiles[path];
    else this.logFiles[path] = true;
    void api.logFilesSet(Object.keys(this.logFiles)).catch(() => {});
    this.saveSession();
  }

  // The pinned lines of the file at `path`. A file without any gives the
  // same empty list every time.
  pinsOf(path: string): Bookmark[] {
    return this.pins[path] ?? NO_BOOKMARKS;
  }

  // Makes `list` the pinned lines of the file at `path` and keeps them for
  // the next time the folder is opened. An empty list removes the file's
  // entry. Nothing happens when `list` is the list the file already has.
  setPins(path: string, list: Bookmark[]) {
    if (list === this.pinsOf(path)) return;
    if (list.length) this.pins[path] = list;
    else delete this.pins[path];
    this.saveSession();
  }

  // Pins `line` of the file at `path`, or removes the pin that is there.
  // `text` is the code of that line. A bookmark on the same line is left as
  // it is, because a line can be bookmarked and pinned together.
  togglePin(path: string, line: number, text: string) {
    const before = this.pinsOf(path);
    const after = toggled(before, line, text);
    this.setPins(path, after);
    if (after.length < before.length) this.unmarkLine(path, [line]);
  }

  // Removes the pin on `line` of the file at `path`, if there is one.
  removePin(path: string, line: number) {
    const before = this.pinsOf(path);
    const after = withoutLine(before, line);
    if (after === before) return;
    this.setPins(path, after);
    this.unmarkLine(path, [line]);
  }

  // Pins the line of a stop of the code trail. Does nothing for a file the
  // user opened, which has no line, and for a line that is pinned already.
  //
  // A pinned line keeps the code of its line. A stop the user came to
  // through a link of a discussion does not have that code (`text` is
  // empty), so the file is read here to get it. When the file cannot be
  // read, or does not have the line in the part that was read, the line is
  // pinned without its code. The source view gives such a pin the code of
  // its line the next time it loads the file.
  async pinStop(stop: TrailStop) {
    const line = stop.line;
    if (line == null) return;
    const pinned = () =>
      this.pinsOf(stop.path).some((pin) => pin.line === line);
    if (pinned()) return;
    let text = stop.text;
    if (!text && stop.how === 'discussion') {
      const file = await api.fileRead(stop.path).catch(() => null);
      text = (file && linesOf(file.text)[line - 1]) ?? '';
      // The user may have pinned the line while the file was read.
      if (pinned()) return;
    }
    this.togglePin(stop.path, line, text);
  }

  // Removes every bookmark of the file at `path`.
  clearBookmarks(path: string) {
    const lines = this.bookmarksOf(path).map((mark) => mark.line);
    this.setBookmarks(path, []);
    this.unmarkLine(path, lines);
  }

  // Going to a bookmark or to a pinned line highlights its line in the source
  // view, as every jump to a line does (`sourceLine`). When the bookmark or the
  // pin is removed, that highlight is removed with it. `lines` are the lines of
  // the file at `path` that lost theirs. The highlight stays when it is on
  // another line or the file is not the one on screen.
  private unmarkLine(path: string, lines: number[]) {
    if (path !== this.selected || this.sourceLine == null) return;
    if (!lines.includes(this.sourceLine)) return;
    this.sourceLine = null;
    this.sourceSpan = null;
  }

  // Shows the file tabs the workspace had when it was last used, and in them
  // the tab that was on screen then. `openWorkspace` calls it once the folder
  // and its artifacts are loaded.
  //
  // A tab is left out when its file, folder or pipeline is no longer there.
  // If the tab that was on screen is one of those, the first of the remaining
  // tabs is shown. With no remaining tab, nothing is selected, as in a folder
  // that is opened for the first time.
  //
  // The bookmarks, the pinned lines, the pinned discussions and the code
  // trail of the workspace are read with the tabs. The trail is not checked
  // against the files here. `goToStop` takes a stop out of the trail when the
  // user goes to it and its file is no longer there.
  private async restoreSession() {
    let remembered: OpenFile[];
    let selected: string | null;
    let split: SessionSplit | null;
    try {
      const session = await api.workspaceSessionGet();
      remembered = tabsOfSession(session.openFiles);
      selected = session.selected;
      split = session.split ?? null;
      this.bookmarks = session.bookmarks ?? {};
      this.pins = session.pins ?? {};
      this.pinnedThreads = session.pinnedThreads ?? [];
      this.logFiles = Object.fromEntries(
        (session.logFiles ?? []).map((path) => [path, true as const]),
      );
      void api.logFilesSet(Object.keys(this.logFiles)).catch(() => {});
      this.trail = trailFromSaved(session.trail);
    } catch {
      return;
    }
    const files: OpenFile[] = [];
    for (const file of remembered)
      if (await this.tabExists(file.path)) files.push(file);
    if (!files.length) return;
    const shown = files.find((file) => file.path === selected) ?? files[0];
    const beside = files.filter((file) => sideOf(file) !== sideOf(shown));
    if (split && beside.length) {
      this.openFiles = files;
      this.split = split.way === 'down' ? 'down' : 'right';
      this.setSplitShare(split.share);
      this.focusedSide = sideOf(shown);
      const other = beside.find((file) => file.path === split.beside);
      this.fillSide(this.panes[this.otherSide], (other ?? beside[0]).path);
    } else this.openFiles = withoutSides(files);
    await this.showOpenFile(shown.path);
  }

  // Whether what a file tab stands for is still there: the file, the folder,
  // or the pipeline.
  private async tabExists(path: string) {
    if (!path.endsWith('/')) return this.fileOrPipelineExists(path);
    try {
      await api.treeChildren(path.slice(0, -1), false);
      return true;
    } catch {
      return false;
    }
  }

  // What was selected when the change of place that is under way began. A
  // new file tab is put directly after the tab of this path.
  private cameFrom: string | null = null;

  // Brings the file tabs in line with what is on screen. It is called at the
  // end of every change of place.
  //   - If the selected file, folder or pipeline has no tab yet, it gets one.
  //   - If it has a tab, the tab takes over the view that is showing now:
  //     Blueprint, Film or Source, and the line of the source view.
  private noteOpenFile() {
    if (!this.selected) return;
    const entry: OpenFile = {
      path: this.selected,
      view: this.tab,
      line: this.tab === 'source' ? this.sourceLine : null,
    };
    if (this.focusedSide === 1) entry.side = 1;
    this.openFiles = withOpened(this.openFiles, entry, this.cameFrom);
  }

  // Shows what the file tab with the given path stands for, in the view the
  // tab was last looked at in. The side of the tab gets the focus. Does
  // nothing for a path that has no tab, and for the tab that is already on
  // screen on the focused side.
  async showOpenFile(path: string) {
    const file = this.openFiles.find((one) => one.path === path);
    if (!file) return;
    const side = this.split ? sideOf(file) : 0;
    const onItsSide = path === this.panes[side].selected;
    if (onItsSide && side === this.focusedSide) return;
    await this.move(async () => {
      // The other side shows the text of this file already, so the file is
      // not read again.
      if (onItsSide && hasSourceView(path)) {
        this.toSideOf(path);
        await this.sideFocused();
        if (this.tab !== file.view) await this.setTab(file.view);
      } else await this.showTab(file);
    });
  }

  // The work of `showOpenFile` for a tab that its side does not show yet.
  private async showTab({ path, view, line }: OpenFile) {
    if (isChangeTab(path)) {
      if (changes.tabs[path]) await this.openChange(changes.tabs[path]);
    } else if (path.startsWith(PIPELINE_PREFIX))
      await this.selectPipeline(path.slice(PIPELINE_PREFIX.length));
    else if (path.endsWith('/')) {
      await this.selectFolder(path);
      if (view === 'map') await this.setTab('map');
    } else {
      await this.selectFileAgain(
        path,
        view === 'source' && line != null ? line : undefined,
      );
      if (this.tab !== view) await this.setTab(view);
    }
  }

  // The side of a split editor area that does not have the focus.
  private get otherSide(): Side {
    return this.focusedSide === 0 ? 1 : 0;
  }

  // Leaves the editor area with one empty side. A save of the scroll positions
  // that is waiting is dropped, because the sides it is about are gone.
  private resetSides() {
    clearTimeout(this.scrollSaving);
    this.split = null;
    this.panes = [new Pane(), new Pane()];
    this.focusedSide = 0;
  }

  // Gives the focus to the side that has the tab of `path`. Returns true when
  // another side has the focus afterwards. Nothing happens while the editor
  // area is not split, and for a path without a tab, which is opened on the
  // focused side.
  private toSideOf(path: string): boolean {
    const file = this.openFiles.find((one) => one.path === path);
    if (!this.split || !file || sideOf(file) === this.focusedSide) return false;
    this.leaveSide();
    this.focusedSide = sideOf(file);
    return true;
  }

  // Makes the focused side show the text of its file, because the other side
  // is about to get the focus and only text can be beside it. A side with a
  // folder, a pipeline or a change keeps it. EditorPane.svelte shows a note
  // in its place.
  private leaveSide() {
    const { pane } = this;
    const path = pane.selected;
    this.spotlight = null;
    if (!path || !hasSourceView(path)) return;
    if (!this.showsText(pane))
      pane.resumeSourceAt = this.tabOf(path)?.top ?? null;
    delete this.diffs[path];
    pane.tab = 'source';
  }

  // Gives the side `side` of a split editor area the focus.
  async focusSide(side: Side) {
    if (!this.split || side === this.focusedSide) return;
    await this.move(async () => {
      this.leaveSide();
      this.focusedSide = side;
      await this.sideFocused();
    });
  }

  // Loads what the toolbar and the panel on the right show about the file of
  // the side that has just got the focus.
  private async sideFocused() {
    const path = this.selected;
    const file = this.openFiles.find((one) => one.path === path);
    if (!path || !file) return;
    if (!hasSourceView(path)) return this.showTab(file);
    const open = this.scope?.path ?? this.talkFile;
    if (open && open !== path) this.leaveScope();
    this.pickedVersion = null;
    this.detail = null;
    void this.loadSuggestion(path);
    await this.loadDetail();
    await this.syncWatched();
  }

  // Makes `pane`, which does not have the focus, show the text of the file
  // with the tab of `path`.
  private fillSide(pane: Pane, path: string) {
    const file = this.openFiles.find((one) => one.path === path);
    pane.selected = path;
    pane.tab = 'source';
    pane.fileInfo = null;
    pane.folderInfo = null;
    pane.forgetTop();
    pane.resumeSourceAt = file?.top ?? null;
    pane.sourceSpan = null;
    pane.sourceLine = file?.view === 'source' ? file.line : null;
    pane.sourceReveal++;
    pane.forgetJump();
    if (!hasSourceView(path)) return;
    api
      .fileInfo(path)
      .then((info) => {
        if (pane.selected === path) pane.fileInfo = info;
      })
      .catch(() => {
        // The source view says why the file cannot be read.
      });
  }

  // Splits the editor area and moves the file tab with the given path to the
  // new second side, which gets the focus. `way` says where that side is.
  // Nothing happens for the only tab, and for a tab without a source view.
  async splitOpenFile(path: string, way: SplitWay) {
    if (this.split || this.openFiles.length < 2) return;
    if (!hasSourceView(path)) return;
    this.split = way;
    await this.toOtherSide(path);
  }

  // Moves the file tab with the given path to the other side of the split
  // editor area and shows its text there. That side gets the focus. The text
  // stays scrolled as it was. When the tab was the only one of its side, the
  // split ends.
  //
  // `at` is the index, in the row of the other side, of the tab it is put in
  // front of. Without `at` it is put at the end of that row.
  async toOtherSide(path: string, at?: number) {
    const file = this.openFiles.find((one) => one.path === path);
    if (!this.split || !file || !hasSourceView(path)) return;
    const from = sideOf(file);
    const to: Side = from === 0 ? 1 : 0;
    const row = this.openFiles.filter((one) => sideOf(one) === from);
    if (row.length < 2) {
      if (at != null) this.openFiles = withSide(this.openFiles, path, to, at);
      return this.joinSides(from);
    }
    await this.move(async () => {
      const pane = this.panes[from];
      const wasShown = pane.selected === path;
      if (this.focusedSide === from) this.leaveSide();
      const { next } = withoutClosed(this.openFiles, path);
      const text = row.find((one) => one !== file && hasSourceView(one.path));
      let line = file.view === 'source' ? file.line : null;
      if (wasShown) {
        line = pane.sourceLine;
        // The side goes on with the tab beside the moved one, or with the
        // first tab that has a text when that one has none.
        let shown = next;
        if (next && !hasSourceView(next.path)) shown = text ?? next;
        if (shown) this.fillSide(pane, shown.path);
      }
      this.openFiles = withSide(this.openFiles, path, to, at);
      // The view that showed the file lets go of it before the other side
      // shows it. Otherwise the language server would be told last that the
      // file is no longer on screen.
      await tick();
      if (this.focusedSide !== to) this.leaveSide();
      this.focusedSide = to;
      this.tab = 'source';
      this.resumeSourceAt = this.tabOf(path)?.top ?? null;
      await this.showFile(path, line ?? undefined);
      this.pane.forgetJump();
    });
  }

  // Ends the split of the editor area. The tabs of both sides are in one row
  // again, and the file of the side `stays` stays on screen.
  async joinSides(stays: Side = this.focusedSide) {
    if (!this.split) return;
    const hadFocus = stays === this.focusedSide;
    this.openFiles = withoutSides(this.openFiles);
    this.panes = [this.panes[stays], new Pane()];
    this.focusedSide = 0;
    this.split = null;
    if (!hadFocus) await this.move(() => this.sideFocused());
    this.saveSession();
  }

  // Brings the sides in line with the file tabs after several tabs were
  // closed at once.
  //   - When a side has no tab left, the split ends.
  //   - When the side without the focus showed a file whose tab was closed,
  //     it shows its first tab.
  private async settleSides() {
    if (!this.split) return;
    const rowOf = (side: Side) =>
      this.openFiles.filter((file) => sideOf(file) === side);
    if (!rowOf(0).length) return this.joinSides(1);
    if (!rowOf(1).length) return this.joinSides(0);
    const row = rowOf(this.otherSide);
    const pane = this.panes[this.otherSide];
    if (!row.some((file) => file.path === pane.selected))
      this.fillSide(pane, row[0].path);
  }

  // Changes the share of the first side of a split editor area, in percent,
  // between `SPLIT_LEAST` and what leaves the second side as much.
  setSplitShare(share: number) {
    this.splitShare = Math.min(100 - SPLIT_LEAST, Math.max(SPLIT_LEAST, share));
  }

  // Keeps how the editor area is split for the next time the folder is
  // opened. The divider calls it when a drag of it has ended.
  splitResized() {
    this.saveSession();
  }

  // Puts the second side of a split editor area to the right of the first
  // one, or below it.
  turnSplit(way: SplitWay) {
    if (!this.split) return;
    this.split = way;
    this.saveSession();
  }

  // Closes the file tab with the given path.
  //
  // Closing a tab that is not on screen only removes it from the row. Closing
  // the tab that is on screen also shows another one: the tab to its right,
  // or the tab to its left if it was the last in the row. When it was the
  // only tab, nothing is selected afterwards.
  //
  // In a split editor area the other tab is one of the same side, and the
  // focus stays where it is. When it was the only tab of its side, the split
  // ends.
  //
  // A file with changes that are not saved is closed only after the user
  // was asked about them (see `settleUnsaved`). With `force` true the tab
  // is closed without the question, and those changes are dropped.
  async closeOpenFile(path: string, force = false) {
    if (!force && !(await this.settleUnsaved([path]))) return;
    edits.close(path);
    const { files, next } = withoutClosed(this.openFiles, path);
    const other = this.panes[this.otherSide];
    const wasBeside = !!this.split && path === other.selected;
    const wasShown = path === this.selected;
    this.openFiles = files;
    if (wasBeside && next) this.fillSide(other, next.path);
    if (wasBeside && !next) return this.joinSides();
    if (wasShown && next) return this.showOpenFile(next.path);
    if (wasShown && this.split) return this.joinSides(this.otherSide);
    if (wasShown) this.clearSelection();
    this.saveSession();
  }

  // Moves the file tab with the given path to another place in its row. `to`
  // is the index in that row of the tab it is put in front of, or the number
  // of tabs in the row to put it at the end. What is on screen stays the
  // same. The order is kept for the next time the folder is opened.
  moveOpenFile(path: string, to: number) {
    const moved = this.openFiles.find((file) => file.path === path);
    if (!moved) return;
    const row = this.openFiles.filter((file) => sideOf(file) === sideOf(moved));
    const next = row[to];
    let index = this.openFiles.length;
    if (next) index = this.openFiles.indexOf(next);
    this.openFiles = withMoved(this.openFiles, path, index);
    this.saveSession();
  }

  // Gives the file tab with the given path the colour `colour`. With
  // `colour` null the tab has no colour afterwards. The colour is kept with
  // the tab for the next time the folder is opened.
  colourOpenFile(path: string, colour: TabColour | null) {
    this.openFiles = withColour(this.openFiles, path, colour);
    this.saveSession();
  }

  // Gives every file tab whose path is in `paths` the colour `colour`. With
  // `colour` null those tabs have no colour afterwards. A path that has no
  // tab is ignored. The colours are kept with the tabs for the next time
  // the folder is opened.
  colourOpenFiles(paths: string[], colour: TabColour | null) {
    this.openFiles = withColours(this.openFiles, new Set(paths), colour);
    this.saveSession();
  }

  // The folder that the dialog for a new file makes the file in, as a path
  // with a slash at its end. NewFileDialog.svelte shows that dialog while
  // `dialog` is "newfile".
  newFileIn = $state('');

  // Asks the user for the name of a new file in the folder `dir`. `dir` is
  // the path of the folder with a slash at its end.
  askNewFile(dir: string) {
    this.newFileIn = dir;
    this.dialog = 'newfile';
  }

  // Makes an empty file called `name` in the folder `dir`, closes the dialog
  // and shows the file in the source view. When the file cannot be made, the
  // error is thrown and the dialog stays open.
  async createFile(dir: string, name: string) {
    const path = await api.fileCreate(dir, name);
    this.dialog = null;
    await this.loadDir(dir.replace(/\/$/, '')).catch(() => {});
    await this.selectFile(path, 1);
  }

  // What the operating system calls the place deleted files go to.
  private get trashName(): string {
    if (this.info?.platform === 'windows') return 'Recycle Bin';
    return 'Trash';
  }

  // Moves a file or folder of the workspace to the trash of the operating
  // system, after the user confirmed it. `path` is the path inside the
  // workspace. The path of a folder ends with a slash, and the folder goes
  // to the trash with everything in it.
  //
  // The question also says which open files have changes that are not
  // saved, because those changes are lost. After the move, the file tabs of
  // the file, or of everything inside the folder, are closed.
  async trashEntry(path: string) {
    const entry = path.replace(/\/$/, '');
    const isFolder = path.endsWith('/');
    const tabs = this.openFiles
      .map((file) => file.path)
      .filter((open) => isAt(open, entry));
    const unsaved = tabs.filter((open) => edits.unsaved.has(open));
    const sentences: string[] = [];
    if (isFolder) sentences.push('Everything in the folder goes with it.');
    if (unsaved.length === 1)
      sentences.push(
        `${nameOf(unsaved[0])} has changes that are not saved. They are lost.`,
      );
    if (unsaved.length > 1)
      sentences.push(
        `${unsaved.length} files have changes that are not saved. They are lost.`,
      );
    sentences.push(`You can take it out of the ${this.trashName} again.`);
    const answer = await this.choose({
      title: `Move ${nameOf(path)} to the ${this.trashName}?`,
      text: sentences.join(' '),
      answers: [
        { id: 'cancel', label: 'Cancel' },
        { id: 'trash', label: `Move to ${this.trashName}`, primary: true },
      ],
    });
    if (answer !== 'trash') return;
    try {
      await api.entryTrash(entry);
    } catch (error) {
      this.fail(error);
      return;
    }
    for (const open of tabs) await this.closeOpenFile(open, true);
    await this.reloadLoaded([parentOf(entry)]);
  }

  // Moves a file or folder of the workspace into the folder `toDir` of the
  // workspace, after the user confirmed it. `path` is the path inside the
  // workspace, and `toDir` is empty for the workspace folder itself. A
  // slash at the end of either is ignored.
  //
  // Nothing happens when the file or folder is in `toDir` already, and
  // when `toDir` is the folder itself or a folder inside it. The core
  // refuses a move that would overwrite something, and its message is
  // shown.
  //
  // Open files. A file with changes that are not saved is asked about
  // first (see `settleUnsaved`), because those changes do not move with the
  // file. The file tabs of what was moved stay open under the new paths,
  // with their colours, and so do the bookmarks, the pinned lines and the
  // choice to treat a file as a log.
  //
  // Blueprints, films and discussions. The core gives those of what was
  // moved the new path, and the window reads them again (`relocated`). A
  // file or folder that a running job is about is not moved, because the
  // job writes into the folder of its artifact, and that folder gets
  // another name with the move.
  //
  // A moved folder is closed in the tree at its new place.
  async moveEntry(path: string, toDir: string) {
    const from = path.replace(/\/$/, '');
    const dir = toDir.replace(/\/$/, '');
    const name = from.split('/').pop() ?? from;
    let to = name;
    if (dir) to = `${dir}/${name}`;
    const intoItself = isAt(dir, from);
    if (to === from || intoItself) return;
    // A job writes into the folder of its artifact, and a move gives that
    // folder another name.
    const inWork = this.jobs.some((job) => {
      const subject = job.subject.replace(/\/$/, '');
      const concerned = isAt(subject, from) || isAt(from, subject);
      return job.status === 'running' && concerned;
    });
    if (inWork) {
      this.notify(
        `A job is running for ${nameOf(path)}. Move it when the job has ended.`,
        'error',
      );
      return;
    }
    let target = 'the top folder';
    if (dir) target = nameOf(dir + '/');
    const answer = await this.choose({
      title: `Move ${nameOf(path)} into ${target}?`,
      text: `Its path becomes ${to}.`,
      answers: [
        { id: 'cancel', label: 'Cancel' },
        { id: 'move', label: 'Move', primary: true },
      ],
    });
    if (answer !== 'move') return;
    const tabs = this.openFiles
      .map((file) => file.path)
      .filter((open) => isAt(open, from));
    const settled = await this.settleUnsaved(
      tabs,
      'Changes that are not saved do not move with the file.',
    );
    if (!settled) return;
    let answered: Moved;
    try {
      answered = await api.entryMove(from, dir);
    } catch (error) {
      this.fail(error);
      return;
    }
    const moved = answered.path;
    const rename = (old: string) => movedPath(old, from, moved);
    const shown = this.selected;
    const wasOnScreen = shown != null && isAt(shown, from);
    const other = this.panes[this.otherSide];
    const beside = other.selected;
    tabs.forEach((open) => edits.close(open));
    this.pathChanged(from, moved);
    if (answered.problem)
      this.notify(
        `The blueprints, films and discussions of ${name} still name its old path. ${answered.problem}`,
        'error',
      );
    await this.relocated(answered.followed);
    // What the tree knew about a moved folder is under its old path.
    for (const known of Object.keys(this.children))
      if (isAt(known, from)) delete this.children[known];
    for (const open of Object.keys(this.expanded))
      if (isAt(open, from)) delete this.expanded[open];
    if (beside && isAt(beside, from)) this.fillSide(other, rename(beside));
    if (wasOnScreen) {
      // The path that was selected no longer exists, so the tab of the
      // moved file is shown as a tab that was not on screen.
      this.selected = null;
      await this.showOpenFile(rename(shown));
    }
    await this.reloadLoaded([parentOf(from), dir]);
    this.saveSession();
  }

  // Gives what the window holds under the path of the file or folder
  // `from` the path `to`, which it has now: the file tabs, the bookmarks,
  // the pinned lines and the files the user treats as logs.
  private pathChanged(from: string, to: string) {
    const rename = (old: string) => movedPath(old, from, to);
    const rekeyed = <T>(record: Record<string, T>): Record<string, T> =>
      Object.fromEntries(
        Object.entries(record).map(([key, value]) => [rename(key), value]),
      );
    this.openFiles = this.openFiles.map((file) => ({
      ...file,
      path: rename(file.path),
    }));
    this.bookmarks = rekeyed(this.bookmarks);
    this.pins = rekeyed(this.pins);
    const logsBefore = Object.keys(this.logFiles).join('\n');
    this.logFiles = rekeyed(this.logFiles);
    if (Object.keys(this.logFiles).join('\n') !== logsBefore)
      void api.logFilesSet(Object.keys(this.logFiles)).catch(() => {});
  }

  // Brings the window up to date after artifacts and discussions got the
  // new path of a file or folder. `done` is what the app answered.
  //
  // An artifact whose file has another path has another id (see
  // `Relocated`). The new id is written wherever the window holds the old
  // one: the tab of a pipeline, the selection when a pipeline is on
  // screen, the artifacts ticked for a pipeline, and the visual of a part
  // of a file that is on show. Then the artifacts and the discussions are
  // read again.
  private async relocated(done: Relocated) {
    const renamed = (id: string) => done.ids[id] ?? id;
    this.openFiles = this.openFiles.map((file) => ({
      ...file,
      path: withArtifactIds(file.path, done.ids),
    }));
    const before = this.selected;
    for (const pane of this.panes)
      if (pane.selected)
        pane.selected = withArtifactIds(pane.selected, done.ids);
    this.composeSelection = this.composeSelection.map(renamed);
    if (this.spotlight) this.spotlight = renamed(this.spotlight);
    if (this.scopeArtifactId)
      this.scopeArtifactId = renamed(this.scopeArtifactId);
    await this.reloadArtifacts();
    this.reloadThreads();
    if (this.selected !== before) await this.loadDetail();
    if (done.kept.length)
      this.notify(
        `Left under the old path, because the new path has one of the same kind already: ${done.kept.join(', ')}`,
      );
  }

  // Asks the user where the file or folder of `artifact` is now, for an
  // artifact whose file or folder is no longer there, and then shows the
  // artifact.
  //
  // The question offers every file that has the same name and content as
  // the file had when the artifact was made (`api.artifactFileCandidates`),
  // and a button that lets the user choose the file in a dialog of the
  // operating system. That dialog shows only this computer, so the button is
  // left out for a folder on a remote machine. The artifacts and the
  // discussions of the old path then get the chosen path
  // (`api.artifactLocate`).
  async locateFileOf(artifact: ArtifactSummary) {
    const gone = artifact.scope?.path ?? artifact.subject[0];
    const isFolder = gone.endsWith('/');
    let candidates: string[] = [];
    try {
      candidates = await api.artifactFileCandidates(gone);
    } catch {
      // The user can still choose the file.
    }
    let what = 'file';
    if (isFolder) what = 'folder';
    let text = `“${artifact.title}” was made of ${gone}. If that ${what} was moved or renamed, choose where it is now. Its blueprints, films and discussions then belong to the ${what} you choose.`;
    if (candidates.length)
      text += ' A file with the same name and content is offered below.';
    const answers: Prompt['answers'] = [{ id: 'cancel', label: 'Cancel' }];
    if (!this.workspace?.machine)
      answers.push({
        id: 'pick',
        label: `Choose ${what}…`,
        primary: candidates.length === 0,
      });
    candidates.forEach((path, index) =>
      answers.push({
        id: `use:${path}`,
        label: `Use ${path}`,
        primary: index === 0,
      }),
    );
    const answer = await this.choose({
      title: `${nameOf(gone)} is no longer there`,
      text,
      answers,
    });
    if (answer === 'cancel') return;
    let to: string | null;
    let done: Relocated;
    try {
      if (answer === 'pick') to = await api.pickInWorkspace(isFolder);
      else to = answer.slice('use:'.length);
      if (!to) return;
      done = await api.artifactLocate(gone, to);
    } catch (error) {
      this.fail(error);
      return;
    }
    this.pathChanged(gone.replace(/\/$/, ''), to);
    await this.relocated(done);
    this.saveSession();
    const now = this.artifacts.find(
      (one) => one.id === (done.ids[artifact.id] ?? artifact.id),
    );
    // An artifact that was left under the old path would only be asked
    // about again.
    const follows = now != null && !done.kept.includes(now.title);
    if (follows) await this.openArtifact(now);
  }

  // Reads the folders `dirs` of the tree again, each only if the tree has
  // loaded it.
  private async reloadLoaded(dirs: string[]) {
    for (const dir of new Set(dirs))
      if (this.children[dir]) await this.loadDir(dir).catch(() => {});
  }

  // Closes every file tab except the one with the given path, and shows that
  // one. In a split editor area the tabs of the other side stay open.
  async closeOtherFiles(path: string) {
    const kept = this.openFiles.find((file) => file.path === path);
    if (!kept) return;
    const others = this.openFiles
      .filter((file) => file !== kept && sideOf(file) === sideOf(kept))
      .map((file) => file.path);
    if (!(await this.settleUnsaved(others))) return;
    others.forEach((other) => edits.close(other));
    await this.showOpenFile(path);
    this.openFiles = this.openFiles.filter(
      (file) => !others.includes(file.path),
    );
    this.saveSession();
  }

  // Closes every file tab whose path is not in `kept`.
  //
  // The tabs with changes that are not saved are closed only after the user
  // was asked about them (see `settleUnsaved`). If the user cancels that
  // question, no tab is closed.
  //
  // When the tab on screen is one of the closed tabs, another tab is shown
  // in its place.
  //   - The tab of `preferred` is shown when it is one of the tabs that
  //     stay.
  //   - Otherwise the first tab that stays is shown.
  //   - When no tab stays, nothing is selected afterwards.
  async closeFilesExcept(kept: string[], preferred: string) {
    const stays = new Set(kept);
    const closing = this.openFiles
      .map((file) => file.path)
      .filter((path) => !stays.has(path));
    if (!closing.length) return;
    if (!(await this.settleUnsaved(closing))) return;
    closing.forEach((path) => edits.close(path));
    const left = this.openFiles.filter((file) => stays.has(file.path));
    const shownIsClosing = this.selected != null && !stays.has(this.selected);
    if (shownIsClosing) {
      const row = left.filter((file) => sideOf(file) === this.focusedSide);
      const next =
        left.find((file) => file.path === preferred) ?? row[0] ?? left[0];
      if (next) await this.showOpenFile(next.path);
      else this.clearSelection();
    }
    this.openFiles = this.openFiles.filter((file) => stays.has(file.path));
    await this.settleSides();
    this.saveSession();
  }

  // Leaves nothing selected, so that the editor area shows its hint to select
  // a file.
  private clearSelection() {
    this.leavePlace();
    this.selected = null;
    this.fileInfo = null;
    this.folderInfo = null;
    this.detail = null;
    this.pickedVersion = null;
    this.sourceLine = null;
    this.sourceSpan = null;
    this.spotlight = null;
    this.leaveScope();
    this.clearSymbol();
    this.clearFeedbackContext();
  }

  // The panel beside the source view, and the visuals of a part of a file.

  // Opens the part `scope` of its file in the panel beside the source view,
  // and opens that panel. The panel shows the visual of the part
  // with the id `artifactId`, or the first visual the part has when none is
  // named. With `focus`, the question box of the panel takes the keyboard
  // focus, for a user who is about to ask.
  openScope(scope: Scope, artifactId: string | null = null, focus = false) {
    const same = this.scope?.id === scope.id && this.scope.path === scope.path;
    this.scope = scope;
    this.talkFile = null;
    this.inspectorOpen = true;
    const made = this.scopeArtifacts(scope);
    const wanted = made.find((a) => a.id === artifactId);
    const kept = same ? made.find((a) => a.id === this.scopeArtifactId) : null;
    this.scopeArtifactId = (wanted ?? kept ?? made[0])?.id ?? null;
    if (focus) this.scopeFocus++;
  }

  // Leaves nothing open in the panel beside the source view: no part of a
  // file and no whole file.
  closeScope() {
    this.scope = null;
    this.scopeArtifactId = null;
    this.talkFile = null;
  }

  // Closes what is open in the panel beside the source view because the
  // user goes to something else, such as a folder, a pipeline or a change.
  // A pinned discussion that is on show stays open (see `pinnedThreads`),
  // so the panel shows it again when the user is back in a source view.
  private leaveScope() {
    if (!this.openTalkPinned()) this.closeScope();
  }

  // The visuals that were made of the part `scope` of its file.
  scopeArtifacts(scope: Scope): ArtifactSummary[] {
    return this.artifacts.filter(
      (a) => a.scope?.id === scope.id && a.subject[0] === scope.path,
    );
  }

  // Shows the visual of a part of a file with the id `id` in the editor
  // area, in place of the source view. `closeSpotlight` shows the source
  // view again.
  async openSpotlight(id: string) {
    if (!this.artifacts.some((a) => a.id === id)) return;
    this.spotlight = id;
    this.pickedVersion = null;
    this.inspectorTab = 'about';
    await this.loadDetail();
  }

  async closeSpotlight() {
    if (!this.spotlight) return;
    this.spotlight = null;
    this.pickedVersion = null;
    await this.loadDetail();
  }

  // Opens the dialog that starts a visual of the part `scope` of the
  // selected file: the Animate dialog for a film, and the instructions step
  // for every other kind. If the part has a visual of that kind already, the
  // dialog starts from its instructions. `thread` is the id of the
  // discussion about the part, when there is one, so that the agent knows
  // what was said.
  async askScoped(scope: Scope, kind: FileKind, thread?: string) {
    const existing = this.scopeArtifacts(scope).find((a) => a.kind === kind);
    let initial = '';
    let companions: string[] = [];
    if (existing) {
      try {
        const made = (await api.artifactDetail(existing.id)).manifest;
        initial = made.instructions;
        companions = made.companions.map((c) => c.path);
      } catch {
        // The dialog then starts empty, as it does for a first version.
      }
    }
    const common = {
      subject: scope.path,
      initial,
      regenerate: !!existing,
      scope,
      thread,
    };
    this.withStore(() => {
      if (kind === 'film') {
        this.animateAsk = { ...common, companions };
        this.dialog = 'animate';
      } else {
        this.instructionsAsk = {
          ...common,
          kind:
            kind === 'visual'
              ? 'visualise'
              : kind === 'stepthrough'
                ? 'stepthrough'
                : 'view',
          view: isView(kind) ? kind : undefined,
        };
        this.dialog = 'instructions';
      }
    });
  }

  // Shows a context menu with the given commands at the point of the window
  // where `event` happened.
  openMenu(event: MouseEvent, items: MenuItem[], swatches?: MenuSwatches) {
    event.preventDefault();
    this.menu = { x: event.clientX, y: event.clientY, items, swatches };
  }

  // Shows a menu with the given commands under `button`, with the left edges
  // of the two in line. This is for a button that opens a menu when it is
  // clicked, so that the menu does not cover the button.
  openMenuBelow(button: HTMLElement, items: MenuItem[]) {
    const box = button.getBoundingClientRect();
    this.menu = { x: box.left, y: box.bottom + 4, items };
  }

  closeMenu() {
    this.menu = null;
  }

  // Shows a context menu with the commands `items`, and the command Paste at
  // its end, which runs `paste`. Paste is disabled until the app knows that
  // the clipboard holds text: the menu opens at once, and the native side is
  // asked meanwhile (`api.clipboardHasText`). The text itself is read only
  // when the user chooses Paste.
  openMenuWithPaste(event: MouseEvent, items: MenuItem[], paste: () => void) {
    const all: MenuItem[] = [...items];
    if (all.length) all.push('separator');
    const at = all.length;
    all.push({ label: 'Paste', disabled: true, action: paste });
    this.openMenu(event, all);
    const menu = this.menu;
    api
      .clipboardHasText()
      .then((hasText) => {
        const item = menu?.items[at];
        const stillOpen = this.menu === menu;
        if (hasText && stillOpen && item && item !== 'separator')
          item.disabled = false;
      })
      .catch(() => {});
  }

  // Shows what `text` stands for in a box at the point (`x`, `y`) of the
  // window (see InspectPopover.svelte).
  openInspect(x: number, y: number, text: string) {
    this.inspecting = { x, y, text };
  }

  closeInspect() {
    this.inspecting = null;
  }

  // Puts the path of a file or folder of the workspace on the clipboard.
  // `relPath` is the path inside the workspace. With `absolute` the full path
  // on this computer is copied instead.
  //
  // Returns true when the path was copied. A toast then says which path it
  // was, unless `announce` is false. The copy button of the toolbar passes
  // false, because it shows a tick of its own. When the path could not be
  // copied, a toast says so in every case.
  async copyPath(
    relPath: string,
    absolute = false,
    announce = true,
  ): Promise<boolean> {
    const inside = relPath.replace(/\/$/, '');
    const text =
      absolute && this.workspace
        ? absolutePath(this.workspace.root, inside)
        : inside;
    try {
      await navigator.clipboard.writeText(text);
      if (announce) this.notify(`Copied ${text}`);
      return true;
    } catch {
      this.notify('The path could not be copied to the clipboard.', 'error');
      return false;
    }
  }

  // Selects a file or folder and opens the dialog that starts a visual of it.
  // If it has a visual already, the dialog starts from that visual's
  // instructions. The dialog is not opened when no visual can be made: for a
  // file that is not text, and for a folder that holds no code or too much of
  // it. The editor area then says why.
  async visualise(path: string) {
    await this.selectFile(path);
    if (this.selected !== path) return;
    if (this.selectedIsFolder) {
      const folder = this.folderInfo;
      if (!folder || folder.tooLarge || folder.files.length === 0) return;
    } else if (!this.fileInfo || this.fileInfo.binary) return;
    if (!this.visualArtifact) return this.askInstructions();
    await this.setTab('visual');
    this.askInstructions(true);
  }

  // Selects a file and opens the dialog that starts a step-through of it. If
  // the file has a step-through already, the dialog starts from that one's
  // instructions. The dialog is not opened for a file that is not text.
  async stepThrough(path: string) {
    await this.selectFile(path);
    if (this.selected !== path || !this.fileInfo || this.fileInfo.binary)
      return;
    await this.setTab('steps');
    this.askInstructions(!!this.stepsArtifact, 'stepthrough');
  }

  // Selects a file or a folder and opens the dialog that starts one of the
  // four views of it. A map is made of a folder, and the other views of a
  // file; for the wrong one of the two nothing happens. If the view exists
  // already, the dialog starts from its instructions. The dialog is not
  // opened for a file that is not text, or for a folder that holds no code
  // or too much of it.
  async makeView(path: string, view: ViewName) {
    if (path.endsWith('/') !== (view === 'map')) return;
    await this.selectFile(path);
    if (this.selected !== path) return;
    if (this.selectedIsFolder) {
      const folder = this.folderInfo;
      if (!folder || folder.tooLarge || folder.files.length === 0) return;
    } else if (!this.fileInfo || this.fileInfo.binary) return;
    await this.setTab(view);
    this.askInstructions(!!this.viewArtifact(view), 'view', view);
  }

  // Selects a file and opens the Animate dialog for it. If the file has a
  // film already, the dialog starts from that film's instructions and
  // companions. The dialog is not opened for a file that is not text.
  async animate(path: string) {
    await this.selectFile(path);
    if (this.selected !== path || !this.fileInfo || this.fileInfo.binary)
      return;
    if (!this.filmArtifact) return this.askAnimate();
    await this.setTab('film');
    this.askAnimate(true);
  }

  // Called before the user leaves the place on screen. If that place is a film,
  // the time it has reached is kept with the place, so that Back can continue
  // the film from there.
  // If it is the source view, the first line in view is kept with the place
  // in the same way, so that Back shows the file scrolled as the user left
  // it. If the changes of the file are on screen, where the user is in them
  // is kept as well. The file tabs get the same positions (`keepScroll`).
  private leavePlace() {
    this.keepScroll();
    const here = this.places[this.placeIndex];
    if (here && this.tab === 'film' && this.filmMoment)
      here.filmTime = this.filmMoment.t;
    if (here && this.tab === 'source' && here.selected === this.selected) {
      // The position is not known while the file is still being read.
      here.top = this.pane.topOf(here.selected) ?? here.top;
      here.diff = this.readDiffPlace?.() ?? null;
    }
    this.resumeFilmAt = null;
    this.resumeSourceAt = null;
    this.resumeDiffAt = null;
    // A preview does not highlight the line Back returned to, so the line can
    // still be there.
    this.pane.origin = null;
  }

  // Keeps with the place on screen the line from which the user leaves it, so
  // that Back can highlight that line. `via` says why the user leaves. The
  // name can have been selected in another file than the one on screen, as
  // with a list of references that stayed open. The place then has no such
  // line. For a name of the diff view, DiffView.svelte checks whether the
  // version is one of the two it shows.
  private noteOrigin(via: TrailVia | null) {
    const here = this.places[this.placeIndex];
    if (!here) return;
    here.origin = null;
    const left = followedFrom(via);
    if (!left || here.selected !== this.selected) return;
    const isHere = left.version != null || left.from === here.selected;
    if (!isHere) return;
    here.origin = {
      path: here.selected,
      line: left.line,
      version: left.version,
    };
  }

  // Makes the view of `place` highlight the line the user left the place
  // from. The line is a line of the saved file. In a file with changes that
  // are not saved, it is highlighted where it is on screen now.
  private showOriginOf(place: Place) {
    const { origin } = place;
    if (!origin || place.tab !== 'source') return;
    let { line } = origin;
    if (!origin.version) line = edits.shownLineNear(origin.path, line);
    this.pane.origin = { ...origin, line };
  }

  // Adds the place on screen after `placeIndex`, unless it is the place already
  // there.
  private recordPlace() {
    if (!this.selected) return;
    const place: Place = {
      selected: this.selected,
      tab: this.tab,
      line: this.tab === 'source' ? this.sourceLine : null,
      top: null,
      diff: null,
      filmTime: null,
      stop: this.trail.current,
      origin: null,
    };
    const here = this.places[this.placeIndex];
    if (
      here &&
      here.selected === place.selected &&
      here.tab === place.tab &&
      here.line === place.line
    ) {
      here.stop = place.stop;
      return;
    }
    this.places = [...this.places.slice(0, this.placeIndex + 1), place].slice(
      -PLACES_KEPT,
    );
    this.placeIndex = this.places.length - 1;
  }

  goBack(): Promise<void> {
    return this.goToPlace(
      this.selected ? this.placeIndex - 1 : this.placeIndex,
    );
  }
  goForward(): Promise<void> {
    return this.goToPlace(this.placeIndex + 1);
  }

  // Whether the file or pipeline of a place is still there. A folder is not
  // checked.
  private async placeExists(place: Place) {
    if (place.selected.endsWith('/')) return true;
    return this.fileOrPipelineExists(place.selected);
  }

  // Whether the file at `path` is still in the workspace. For the id of a
  // pipeline after `PIPELINE_PREFIX`, whether that pipeline is still among
  // the artifacts. For the name of a change tab, whether the app still
  // knows what the tab shows.
  private async fileOrPipelineExists(path: string) {
    if (isChangeTab(path)) return !!changes.tabs[path];
    if (path.startsWith(PIPELINE_PREFIX))
      return this.artifacts.some(
        (a) => a.id === path.slice(PIPELINE_PREFIX.length),
      );
    try {
      await api.fileInfo(path);
      return true;
    } catch {
      return false;
    }
  }

  // Shows the place at `index` of `places` again: its file, folder or pipeline,
  // its tab, the line of the source view, and the moment of its film.
  private async goToPlace(index: number): Promise<void> {
    const place = this.places[index];
    if (!place) return;
    // A file or pipeline that was deleted since the user looked at it is taken
    // out of `places`. The user is told, and the next place in the same
    // direction is shown.
    if (!(await this.placeExists(place))) {
      const back = index < this.placeIndex;
      this.places = this.places.filter((_, i) => i !== index);
      if (back) this.placeIndex--;
      this.notify(
        `${
          place.selected.startsWith(PIPELINE_PREFIX)
            ? 'That pipeline'
            : isChangeTab(place.selected)
              ? 'That change'
              : place.selected
        } is no longer there.`,
      );
      return back ? this.goBack() : this.goForward();
    }
    const goesBack = index <= this.placeIndex;
    this.leavePlace();
    this.cameFrom = this.selected;
    this.placeIndex = index;
    this.toSideOf(place.selected);
    if (goesBack) this.showOriginOf(place);
    // `moves` is raised without `move`, so that the selections below record no
    // new place.
    this.moves++;
    try {
      if (place.tab === 'film') this.resumeFilmAt = place.filmTime;
      if (place.tab === 'source') this.resumeSourceAt = place.top;
      this.resumeDiffAt = place.diff;
      if (isChangeTab(place.selected))
        await this.openChange(changes.tabs[place.selected]);
      else if (place.selected.startsWith(PIPELINE_PREFIX))
        await this.selectPipeline(place.selected.slice(PIPELINE_PREFIX.length));
      else if (place.selected.endsWith('/')) {
        await this.selectFolder(place.selected);
        // A folder opens on its visual. Its map is the other thing it has.
        if (place.tab === 'map') await this.setTab('map');
      } else {
        // A file shows its text or its changes, and the two can be two
        // places of the same file: going to a definition from the changes
        // can lead to the text of that file.
        //   - A place that showed the changes shows them again.
        //   - A place that showed the text shows the text again when the
        //     user comes to it from another place of the same file.
        if (place.diff) {
          this.diffs[place.selected] = true;
          delete this.previews[place.selected];
        } else if (place.selected === this.cameFrom) {
          delete this.diffs[place.selected];
        }
        await this.selectFileAgain(
          place.selected,
          place.tab === 'source' && place.line != null ? place.line : undefined,
        );
        if (this.tab !== place.tab) await this.setTab(place.tab);
      }
    } finally {
      this.moves--;
      this.noteOpenFile();
      // The stop of the code trail that was current at this place becomes
      // the current one again, when the trail still has it.
      this.noteTrail(
        place.stop == null ? null : { kind: 'stop', id: place.stop },
      );
    }
  }

  // Selects an artifact's file and shows the artifact: the Film tab for a film,
  // the Blueprint tab for a visual.
  //
  // A visual of a part of a file is shown beside its code: the source view
  // goes to the first line of the part, and the panel on its right opens on
  // that visual.
  //
  // An artifact whose file or folder is no longer there is not shown. The
  // user is asked where the file is now (`locateFileOf`).
  async openArtifact(artifact: ArtifactSummary) {
    if (artifact.kind === 'pipeline') return this.selectPipeline(artifact.id);
    const made = artifact.scope?.path ?? artifact.subject[0];
    if (!(await this.tabExists(made))) return this.locateFileOf(artifact);
    if (artifact.scope) {
      const scope = artifact.scope;
      await this.selectFile(
        scope.path,
        artifact.scopeNow?.startLine ?? scope.startLine,
      );
      if (this.selected === scope.path) this.openScope(scope, artifact.id);
      return;
    }
    await this.move(async () => {
      await this.selectFile(artifact.subject[0]);
      await this.setTab(tabOf(artifact.kind));
    });
  }

  // Shows a pipeline. It takes the place of a file in the selection, because it
  // explains several files and belongs to none of them.
  async selectPipeline(id: string) {
    await this.move(async () => {
      this.toSideOf(PIPELINE_PREFIX + id);
      this.leaveScope();
      this.selected = PIPELINE_PREFIX + id;
      this.tab = 'visual';
      this.sourceLine = null;
      this.pickedVersion = null;
      this.detail = null;
      this.fileInfo = null;
      this.folderInfo = null;
      await this.loadDetail();
    });
  }

  // Ticks or unticks an artifact in the library for a pipeline.
  toggleCompose(id: string) {
    this.composeSelection = this.composeSelection.includes(id)
      ? this.composeSelection.filter((one) => one !== id)
      : [...this.composeSelection, id];
  }

  // Opens the compose dialog for the given artifacts.
  askCompose(ids: string[]) {
    this.withStore(() => {
      this.composeAsk = ids;
      this.dialog = 'compose';
    });
  }

  // Forgets what was attached to a feedback that has not been sent: the pinned
  // moment and the pointed-at element.
  private clearFeedbackContext() {
    this.pinnedTime = null;
    this.picked = null;
    this.picking = false;
    this.filmMoment = null;
  }

  // Loads the details of the version on screen, or clears them when the
  // selected file has no artifact of the kind the tab shows.
  async loadDetail() {
    const artifact = this.currentArtifact;
    const version = this.shownVersion;
    this.clearFeedbackContext();
    if (!artifact || version == null) {
      this.detail = null;
      return;
    }
    try {
      const detail = await api.artifactDetail(artifact.id, version);
      // The selection may have moved on while this was loading.
      if (
        this.currentArtifact?.id !== artifact.id ||
        this.shownVersion !== version
      )
        return;
      this.detail = detail;
      this.selectedNode = null;
      this.stepNode = null;
      this.rationaleOn = false;
      this.layers = Object.fromEntries(
        Object.keys(detail.definition?.layers ?? {}).map((layer) => [
          layer,
          true,
        ]),
      );
    } catch (error) {
      this.detail = null;
      this.fail(error);
    }
  }

  // The part of the file that the visual in the editor area is about, while
  // `spotlight` is set. A job that is started from the toolbar then makes a
  // visual of the same part.
  private get spotlightScope(): Scope | undefined {
    return this.spotlight ? this.currentArtifact?.scope : undefined;
  }

  // Opens the instructions step for the selected file. `regenerate` starts from
  // the instructions of the version on screen. `kind` is the job the step
  // starts: a visual, a step-through, or a view, which `view` then names.
  //
  // While the visual of a part of a file fills the editor area, the step
  // is for that part and for the file the part is in (`Scope.path`). That
  // file is not always the selected file: a pinned discussion stays open
  // beside every file, and its visual can be shown in the editor area from
  // there.
  askInstructions(
    regenerate = false,
    kind: InstructionsAsk['kind'] = 'visualise',
    view?: ViewName,
  ) {
    if (!this.selected || isChangeTab(this.selected)) return;
    const scope = this.spotlightScope;
    const subject = scope?.path ?? this.selected;
    const initial = regenerate
      ? (this.detail?.manifest.instructions ?? '')
      : '';
    this.withStore(() => {
      this.instructionsAsk = {
        kind,
        view,
        subject,
        initial,
        regenerate,
        scope,
      };
      this.dialog = 'instructions';
    });
  }

  // Opens the Animate dialog for the selected file. `regenerate` starts from
  // the instructions and companions of the film on screen. While the
  // visual of a part of a file fills the editor area, the dialog is for
  // that part and for the file the part is in (see `askInstructions`).
  askAnimate(regenerate = false) {
    if (!this.selected || isChangeTab(this.selected)) return;
    const scope = this.spotlightScope;
    const subject = scope?.path ?? this.selected;
    const from =
      regenerate && this.detail?.manifest.kind === 'film'
        ? this.detail.manifest
        : null;
    this.withStore(() => {
      this.animateAsk = {
        subject,
        initial: from?.instructions ?? '',
        companions: from?.companions.map((c) => c.path) ?? [],
        regenerate,
        scope,
      };
      this.dialog = 'animate';
    });
  }

  // Opens the right dialog to make the artifact on screen again: the Animate
  // dialog for a film, the instructions step for a visual.
  askRegenerate() {
    const artifact = this.currentArtifact;
    if (artifact?.kind === 'pipeline')
      this.askCompose((artifact.parts ?? []).map((part) => part.artifact));
    else if (artifact?.kind === 'film') this.askAnimate(true);
    else if (artifact?.kind === 'stepthrough')
      this.askInstructions(true, 'stepthrough');
    else if (isView(artifact?.kind))
      this.askInstructions(true, 'view', artifact?.kind as ViewName);
    else this.askInstructions(true);
  }

  // True while a job is running that makes a version of the artifact that
  // `target` names. `target` comes from `targetOf` or `targetOfArtifact`.
  isBusy(target: string): boolean {
    return this.jobs.some(
      (job) => job.status === 'running' && job.target === target,
    );
  }

  // True while a job is making a new version of the artifact on screen.
  // Regenerating it and sending feedback about it are disabled meanwhile.
  artifactBusy = $derived(
    !!this.currentArtifact &&
      this.isBusy(targetOfArtifact(this.currentArtifact)),
  );

  // Replaces the job whose key is `key` by what `change` returns for it. Does
  // nothing when that job is no longer in `jobs`. That is the case when the
  // user removed the job from the panel, or opened another folder, before one
  // of the job's events arrived.
  private updateJob(key: number, change: (job: JobView) => JobView) {
    const at = this.jobs.findIndex((job) => job.key === key);
    if (at >= 0) this.jobs[at] = change(this.jobs[at]);
  }

  // Starts a job and shows it in the job panel. `subject` is the file the job
  // is about; a feedback request does not carry it.
  //
  // Any number of jobs can run at the same time, with one exception. While a
  // job is making a version of an artifact, a second job for the same artifact
  // is not started. The user is told, and the panel shows the running job.
  async startJob(
    request: JobRequest,
    subject: string = request.subject[0] ?? '',
  ) {
    const target = targetOf(request, this.artifacts);
    const running = this.jobs.find(
      (job) => job.status === 'running' && job.target === target,
    );
    if (running) {
      this.notify(
        'A new version of this is already being made. Wait for that job to finish, or cancel it in the panel below.',
      );
      this.shownJobKey = running.key;
      this.dockTab = 'jobs';
      this.dockOpen = true;
      return;
    }
    this.dialog = null;
    this.instructionsAsk = null;
    this.animateAsk = null;
    this.composeAsk = null;
    const key = this.nextJobKey++;
    // An earlier job for the same artifact has ended. The new job takes its
    // place in the panel.
    this.jobs = [
      ...this.jobs.filter((job) => job.target !== target),
      newJob(request, Date.now(), subject, key, target),
    ];
    this.shownJobKey = key;
    this.dockTab = 'jobs';
    this.dockOpen = true;
    // The estimate is added to the job when it arrives. A job runs the same
    // without one.
    api
      .jobEstimate(request)
      .then((estimate) => this.updateJob(key, (job) => ({ ...job, estimate })))
      .catch(() => {});
    try {
      await api.jobStart(request, (event) => {
        this.updateJob(key, (job) => reduceJob(job, event, Date.now()));
        if (event.type === 'result') this.onJobResult(key);
      });
    } catch (error) {
      const failure = error as AppError;
      this.updateJob(key, (job) =>
        reduceJob(
          job,
          {
            type: 'failed',
            code: failure.code ?? 'error',
            message: messageOf(error),
          },
          Date.now(),
        ),
      );
    }
  }

  // Shows another job in the job panel.
  showJob(key: number) {
    this.shownJobKey = key;
  }

  // Removes a job that has ended from the job panel. If the panel was showing
  // it, the panel shows the newest job that is left. A running job is not
  // removed.
  dismissJob(key: number) {
    this.jobs = this.jobs.filter(
      (job) => job.key !== key || job.status === 'running',
    );
    if (!this.job) this.shownJobKey = this.jobs.at(-1)?.key ?? null;
  }

  // The artifact that the job in the job panel made, once the job has finished
  // and the artifact is listed.
  jobArtifact = $derived(
    this.job?.status === 'done'
      ? (this.artifacts.find((a) => a.id === this.job?.artifactId) ?? null)
      : null,
  );
  // True when the artifact that the job in the job panel made is not the one
  // on screen. The job panel then offers a button that opens it.
  //
  // A visual of a part of a file counts as on screen while it fills the
  // editor area, and while the panel beside the source view shows it.
  jobResultElsewhere = $derived(
    !!this.jobArtifact &&
      (this.jobArtifact.scope
        ? this.spotlight !== this.jobArtifact.id &&
          !(this.sourceShown && this.scopeArtifactId === this.jobArtifact.id)
        : this.tab === 'source' ||
          this.currentArtifact?.id !== this.jobArtifact.id),
  );

  // After the job whose key is `key` made a version: reads the artifacts again
  // and shows the new version.
  private async onJobResult(key: number) {
    await this.reloadArtifacts();
    await this.showJobResult(key);
  }

  // Shows the version that the job whose key is `key` made, on the tab of its
  // kind: the Film tab for a film, the Blueprint tab for a visual.
  private async showJobResult(key: number) {
    const job = this.jobs.find((one) => one.key === key);
    if (!job || job.status !== 'done') return;
    const made = this.artifacts.find((a) => a.id === job.artifactId);
    // A new pipeline is opened wherever the user is, because nothing else shows
    // it. The result of any other job is shown only if the user is still on its
    // file.
    if (
      made?.kind === 'pipeline' &&
      (job.request.kind === 'compose' || this.selectedPipelineId === made.id)
    ) {
      this.composeSelection = [];
      return this.selectPipeline(made.id);
    }
    if (this.selected !== job.subject) return;
    // A visual of a part of a file is shown where the user asked for it. If
    // it fills the editor area, its new version is shown there. Otherwise
    // the panel beside the source view opens on it, when that view is on
    // screen.
    if (made?.scope) {
      if (this.spotlight === made.id) {
        this.pickedVersion = null;
        await this.loadDetail();
      } else if (this.tab === 'source' && !this.spotlight)
        this.openScope(made.scope, made.id);
      return;
    }
    await this.move(async () => {
      this.tab = tabOf(made?.kind);
      this.pickedVersion = null;
      await this.loadDetail();
    });
  }

  // Opens the artifact that the job in the job panel made, selecting its file
  // if the user has moved to another.
  async openJobResult() {
    if (this.jobArtifact) await this.openArtifact(this.jobArtifact);
  }

  // Starts the film of the job in the job panel again, from an outline the
  // user edited. If that job is still running it is cancelled first, because
  // its film would follow the outline the user has just changed.
  async restartWithOutline(outline: Outline, instructions: string) {
    const job = this.job;
    if (!job || job.request.kind !== 'animate') return;
    if (job.status === 'running') {
      await this.cancelJob();
      // The job reports that it has stopped a moment after it was asked to.
      const stillRunning = () =>
        this.jobs.some(
          (one) => one.key === job.key && one.status === 'running',
        );
      for (let waited = 0; stillRunning() && waited < 10000; waited += 100)
        await new Promise((done) => setTimeout(done, 100));
    }
    await this.startJob({ ...job.request, instructions, outline });
  }

  // Asks the artifact on screen to report the next element the user clicks.
  startPick() {
    this.picking = true;
    this.frameSend?.({ cj: 'pick', on: true });
  }

  cancelPick() {
    this.picking = false;
    this.frameSend?.({ cj: 'pick', on: false });
  }

  // Sends the user's feedback about the version on screen as a job that makes a
  // new version. What the user was looking at is attached: the moment of the
  // film, the selected part, the element they pointed at, and a picture of the
  // frame where the app can take one.
  //
  // `thread` is the id of a discussion, when the feedback follows from one.
  // The agent then knows what was said in it.
  async sendFeedback(text: string, thread?: string) {
    const artifact = this.currentArtifact;
    const version = this.shownVersion;
    if (!artifact || version == null || !text.trim()) return;
    const feedback: Feedback = {
      text: text.trim(),
      pointAt: this.picked,
      selected: this.selectedNode,
    };
    if (showsFilm(artifact) && this.filmMoment) {
      const moment = this.filmMoment;
      // A pinned moment replaces the current one, but the scene's own time is
      // only known for the moment the film is at now.
      const pinned =
        this.pinnedTime != null && Math.abs(this.pinnedTime - moment.t) > 0.05;
      feedback.time = this.pinnedTime ?? moment.t;
      if (!pinned)
        Object.assign(feedback, {
          chapter: moment.chapterTitle,
          scene: moment.scene,
          sceneTime: moment.sceneT,
        });
    }
    const rect = this.frameRect?.();
    if (rect) {
      try {
        feedback.screenshot = await api.feedbackCapture({
          x: rect.x,
          y: rect.y,
          width: rect.width,
          height: rect.height,
        });
      } catch {
        // The feedback is still useful without a picture.
      }
    }
    await this.startJob(
      {
        kind: 'feedback',
        subject: [],
        artifactId: artifact.id,
        baseVersion: version,
        feedback,
        thread,
      },
      artifact.kind === 'pipeline'
        ? PIPELINE_PREFIX + artifact.id
        : artifact.subject[0],
    );
  }

  // Asks the job in the job panel to stop, if it is running.
  async cancelJob() {
    if (this.job?.jobId && this.job.status === 'running')
      await api.jobCancel(this.job.jobId);
  }

  async pickVersion(version: number) {
    this.pickedVersion =
      version === this.currentArtifact?.currentVersion ? null : version;
    await this.loadDetail();
  }

  // Makes the version on screen the one that is shown by default.
  async makeCurrent() {
    const artifact = this.currentArtifact;
    if (!artifact || this.shownVersion == null) return;
    try {
      await api.artifactSetCurrent(artifact.id, this.shownVersion);
      this.pickedVersion = null;
      await this.reloadArtifacts();
    } catch (error) {
      this.fail(error);
    }
  }

  async exportArtifact() {
    const artifact = this.currentArtifact;
    if (!artifact || this.shownVersion == null) return;
    try {
      const base =
        artifact.kind === 'pipeline'
          ? artifact.title
              .toLowerCase()
              .replace(/[^a-z0-9]+/g, '-')
              .replace(/^-|-$/g, '') || 'pipeline'
          : (
              artifact.subject[0].replace(/\/$/, '').split('/').pop() ??
              'artifact'
            ).replace(/\.[^.]+$/, '');
      const name = base + '.' + artifact.kind + '.html';
      const saved = await api.artifactExport(
        artifact.id,
        this.shownVersion,
        name,
      );
      if (saved) this.notify(`Exported to ${saved}`);
    } catch (error) {
      this.fail(error);
    }
  }

  async deleteArtifact(id: string) {
    try {
      await api.artifactDelete(id);
      await this.reloadArtifacts();
      await this.loadDetail();
    } catch (error) {
      this.fail(error);
    }
  }

  // Switches a layer of the visual on screen on or off.
  setLayer(layer: string, on: boolean) {
    this.layers[layer] = on;
    this.frameSend?.({ cj: 'layers', on: { [layer]: on } });
  }

  // Restores the files that the job in the job panel reported as changed while
  // it ran to their last committed content, where git can.
  async revertViolations() {
    if (!this.job?.violations.length) return;
    try {
      const results = await api.guardRevert(this.job.violations);
      const restored = results.filter((r) => r.reverted).length;
      this.notify(
        `${restored} of ${results.length} file(s) restored.` +
          (restored < results.length
            ? ' ' + results.find((r) => !r.reverted)!.note
            : ''),
      );
    } catch (error) {
      this.fail(error);
    }
  }

  // Shows and hides the terminal, for the key Control with `.
  //   - While the keyboard focus is in a terminal, the panel at the bottom
  //     of the window is closed.
  //   - Otherwise that panel is opened on its Terminal tab, and the shown
  //     terminal gets the keyboard focus.
  toggleTerminal() {
    if (this.dockOpen && this.dockTab === 'terminal' && terminals.hasFocus()) {
      this.dockOpen = false;
      return;
    }
    this.dockTab = 'terminal';
    this.dockOpen = true;
    terminals.focusAsked++;
  }

  notify(text: string, kind: Toast['kind'] = 'info') {
    const id = this.nextToast++;
    this.toasts.push({ id, kind, text });
    setTimeout(() => this.dismissToast(id), kind === 'error' ? 8000 : 4000);
  }

  // Removes the toast with this id. Does nothing if that toast has already
  // been removed.
  dismissToast(id: number) {
    this.toasts = this.toasts.filter((t) => t.id !== id);
  }

  fail(error: unknown) {
    this.notify(messageOf(error), 'error');
  }

  // The changed files of the open workspace, as git reports them (see
  // lib/gitStatus.ts). The file tree shows a letter and a colour for each.
  // The list is empty for a folder that is not inside a git repository.
  gitEntries = $state.raw<GitEntry[]>([]);
  // True when the open workspace is inside a git repository, which is known
  // once git has answered for the first time.
  gitRepo = $state(false);
  // The name of the branch that is checked out in that repository, which
  // the title bar shows. When no branch is checked out, it is the start of
  // the hash of the commit that is. It is empty when git cannot say.
  gitBranch = $state('');
  gitMarks = $derived(
    this.gitEntries.length ? gitMarks(this.gitEntries) : NO_MARKS,
  );
  // True while git is being asked for the changes.
  private gitAsking = false;
  // What git answered last for the open workspace: the changed files, the
  // branch and the commit that is checked out, as one text. Empty before
  // the first answer.
  private gitAnswer = '';
  // Decides when git is asked after files changed on disk (see
  // lib/git-pace.ts).
  private gitPace = new GitPace(() => void this.refreshGit());
  // How many times git has given `refreshGit` another answer than the
  // time before, for the open workspace. The list of commits in the
  // sidebar is read again whenever this number changes, because a commit
  // may have been made meanwhile.
  gitChecks = $state(0);
  // True when `refreshGit` was called while git was being asked. Git is
  // then asked once more when the answer arrives, because the files may
  // have changed after git read them.
  private gitAskAgain = false;

  // Asks git for the changed files of the workspace and for the branch that
  // is checked out, and keeps the answers in `gitEntries` and `gitBranch`.
  // It is called when a folder is opened and when the window comes to the
  // front. After changes on disk, `gitPace` decides when it is called. Git
  // is asked by one call at a time.
  async refreshGit() {
    if (!this.workspace) return;
    if (this.gitAsking) {
      this.gitAskAgain = true;
      return;
    }
    this.gitAsking = true;
    const root = this.workspace.root;
    try {
      // A failure to read the branch leaves the title bar without one. The
      // changed files are still shown.
      const [entries, branch, head] = await Promise.all([
        api.gitStatus(),
        api.gitBranch().catch(() => null),
        api.gitHead().catch(() => null),
      ]);
      // The answer is dropped when another folder was opened meanwhile.
      // It is also dropped when git says what it said last time, so that
      // the file tree and the list of commits are not made again for
      // nothing.
      const answer = JSON.stringify([entries, branch, head]);
      if (this.workspace?.root === root && answer !== this.gitAnswer) {
        this.gitAnswer = answer;
        this.gitEntries = entries ?? [];
        this.gitRepo = entries != null;
        this.gitBranch = branch ?? '';
        this.gitChecks++;
      }
    } catch {
      // Without an answer the tree keeps the marks it has.
    }
    this.gitAsking = false;
    if (this.gitAskAgain) {
      this.gitAskAgain = false;
      void this.refreshGit();
    }
  }

  // True while the dialog that picks a folder is open.
  private pickingFolder = false;

  // Shows the dialog that picks a folder and opens the folder the user
  // chooses. A second call while the dialog is open does nothing. On macOS
  // the key for "Open Folder…" can arrive twice, once from the menu bar and
  // once as a key press in the window.
  async pickAndOpen() {
    if (this.pickingFolder) return;
    this.pickingFolder = true;
    try {
      const path = await api.pickFolder();
      if (path) await this.openWorkspace(path);
    } catch (error) {
      this.fail(error);
    } finally {
      this.pickingFolder = false;
    }
  }

  // Opens a new window of the app, which shows the welcome screen.
  async newWindow() {
    try {
      await api.windowNew();
    } catch (error) {
      this.fail(error);
    }
  }

  // Loads the interface of this window again. The window then opens its
  // folder anew, with the same tabs. Opening a folder ends its terminals, and
  // a job could not be seen or stopped any more, so the user is asked first
  // when there are any.
  async reloadWindow() {
    const shells = terminals.list.length;
    const running = this.jobs.filter((job) => job.status === 'running');
    const ends: string[] = [];

    if (shells === 1) ends.push('The open terminal is closed.');
    if (shells > 1) ends.push(`The ${shells} open terminals are closed.`);
    if (running.length === 1) ends.push('The running job is stopped.');
    if (running.length > 1)
      ends.push(`The ${running.length} running jobs are stopped.`);

    if (ends.length) {
      const answer = await this.choose({
        title: 'Reload this window?',
        text: ends.join(' '),
        answers: [
          { id: 'cancel', label: 'Cancel' },
          { id: 'reload', label: 'Reload', primary: true },
        ],
      });
      if (answer !== 'reload') return;
    }

    if (!(await this.settleUnsaved([...edits.unsaved]))) return;

    // The answers are not waited for. A remote machine gives none while the
    // connection to it is lost.
    for (const job of running)
      if (job.jobId) void api.jobCancel(job.jobId).catch(() => {});

    await api.unsavedSet(false).catch(() => {});
    location.reload();
  }

  // Opens the folder at `path` in this window, in place of the folder that
  // is open. A folder is open in one window at a time: when another window
  // has the folder, that window is brought to the front and this window
  // stays as it is.
  async openWorkspace(path: string) {
    try {
      if (await api.workspaceFocus(path)) return;
      if (!(await this.settleUnsaved([...edits.unsaved]))) return;
      edits.closeAll();
      const machineBefore = this.workspace?.machine;
      const info = await api.workspaceOpen(path);
      remote.opened(info);
      // The agents are the ones of the machine that has the folder.
      if (info.machine !== machineBefore && !this.starting)
        void this.lookForAgentsAnew();
      void watches.load();
      this.children = {};
      this.expanded = {};
      this.resetSides();
      this.selected = null;
      this.fileInfo = null;
      this.openFiles = [];
      this.bookmarks = {};
      this.pins = {};
      this.pinnedThreads = [];
      this.logFiles = {};
      this.forgetTrail();
      this.gitEntries = [];
      this.gitRepo = false;
      this.gitBranch = '';
      this.gitAnswer = '';
      this.gitPace.reset();
      this.staleDue.clear();
      this.diffs = {};
      diffs.reset();
      changes.reset();
      branches.reset();
      search.reset();
      this.menu = null;
      this.tab = 'visual';
      this.workspace = info;
      this.artifacts = [];
      this.detail = null;
      this.pickedVersion = null;
      this.jobs = [];
      this.shownJobKey = null;
      this.dockOpen = false;
      this.dockTab = 'jobs';
      terminals.reset();
      void lsp.reset(true);
      void formats.reset(true);
      this.places = [];
      this.placeIndex = -1;
      this.filmTimes.clear();
      this.sourceLine = null;
      this.sourceSpan = null;
      this.spotlight = null;
      this.closeScope();
      this.clearSymbol();
      await this.loadDir('');
      // Git can take a moment in a large repository, so the folder does not
      // wait for it. The marks appear in the tree when git has answered.
      void this.refreshGit();
      await this.reloadArtifacts();
      await this.syncWatched();
      this.recents = await api.workspaceRecent();
      await this.restoreSession();
    } catch (error) {
      this.fail(error);
    }
  }

  async closeWorkspace() {
    if (!(await this.settleUnsaved([...edits.unsaved]))) return;
    edits.closeAll();
    const wasRemote = this.workspace?.machine != null;
    await api.workspaceClose();
    remote.closed();
    if (wasRemote) void this.lookForAgentsAnew();
    watches.clear();
    terminals.reset();
    void lsp.reset(false);
    void formats.reset(false);
    this.dockTab = 'jobs';
    this.workspace = null;
    this.resetSides();
    this.selected = null;
    this.fileInfo = null;
    this.openFiles = [];
    this.bookmarks = {};
    this.pins = {};
    this.pinnedThreads = [];
    this.logFiles = {};
    this.forgetTrail();
    this.gitEntries = [];
    this.gitRepo = false;
    this.gitBranch = '';
    this.gitAnswer = '';
    this.gitPace.reset();
    this.staleDue.clear();
    this.diffs = {};
    diffs.reset();
    changes.reset();
    branches.reset();
    search.reset();
    this.menu = null;
    this.places = [];
    this.placeIndex = -1;
    this.sourceLine = null;
    this.sourceSpan = null;
    this.symbol = null;
    this.recents = await api.workspaceRecent();
  }

  private async loadDir(dir: string) {
    this.children[dir] = await api.treeChildren(
      dir,
      !!this.settings?.showIgnoredFiles,
    );
  }

  // Switches between a file tree that leaves out what the ignore files such
  // as `.gitignore` name, and a tree that lists those files and folders too.
  // The choice is kept in the settings. Every folder the tree has loaded is
  // read again, so the rows change at once.
  async toggleIgnoredFiles() {
    if (!this.settings) return;
    await this.saveSettings({
      ...this.settings,
      showIgnoredFiles: !this.settings.showIgnoredFiles,
    });
    await this.reloadTree();
  }

  // Reads every folder the tree has loaded again.
  private async reloadTree() {
    await Promise.all(
      Object.keys(this.children).map((dir) =>
        // A folder that is gone, or that is inside a folder the tree no
        // longer lists, is skipped.
        this.loadDir(dir).catch(() => {}),
      ),
    );
  }

  // The call of `syncWatched` that is under way, or null when none is.
  private watchSyncing: Promise<void> | null = null;
  // True when `syncWatched` was called while a call was under way.
  private watchAgain = false;

  // Tells the core which folders to watch: the root, every expanded folder,
  // the selected folder, and the folder of every source file of the shown
  // artifacts (`shownArtifactKey`), so that an edit to such a file is
  // noticed even when its folder is closed in the tree.
  //
  // The core is told by one call at a time. A call while one is under way
  // makes the folders be sent once more when it is done, so the core always
  // ends with the newest set.
  private syncWatched(): Promise<void> {
    if (this.watchSyncing) {
      this.watchAgain = true;
      return this.watchSyncing;
    }
    this.watchSyncing = (async () => {
      try {
        do {
          this.watchAgain = false;
          const dirs = new Set<string>([
            '',
            ...Object.keys(this.expanded).filter((dir) => this.expanded[dir]),
          ]);
          for (const artifact of this.shownArtifacts())
            for (const source of artifact.sources) dirs.add(parentOf(source));
          if (this.selectedIsFolder && this.selected)
            dirs.add(this.selected.slice(0, -1));
          await api.watchDirs([...dirs]);
        } while (this.watchAgain);
      } finally {
        this.watchSyncing = null;
      }
    })();
    return this.watchSyncing;
  }

  async toggleDir(dir: string) {
    try {
      if (this.expanded[dir]) {
        this.expanded[dir] = false;
      } else {
        if (!this.children[dir]) await this.loadDir(dir);
        this.expanded[dir] = true;
      }
      await this.syncWatched();
    } catch (error) {
      this.fail(error);
    }
  }

  // Code navigation in the source view. A place is named by the file's path,
  // the line counted from 1 and the column counted from 0.
  //
  // A place the core is asked about is a place of the saved file. A
  // language server has the text on screen, which is another text while
  // the file has changes that are not saved. So the core is given both
  // places (`shownOf`), and a place a server gave is turned into a place
  // of the saved file (`fromServer`), which is what the rest of the app
  // works with.

  // Asks the core what the name at a place of the saved file is. The
  // language server of the file is told every change of the text first,
  // so that it answers about the text on screen.
  private async lookUp(
    path: string,
    line: number,
    column: number,
    declaration = false,
  ): Promise<NavLookup | null> {
    await lsp.settle(path);
    const lookup = await api.navLookup(
      path,
      line,
      column,
      declaration,
      this.shownOf(path, line, column),
    );
    if (lookup?.basis === 'server')
      lookup.definitions = lookup.definitions.map((one) =>
        this.fromServer(one),
      );
    return lookup;
  }

  // The place of the saved file at `path` as a place of the text on
  // screen, or undefined when its line was removed since the save.
  private shownOf(path: string, line: number, column: number) {
    const shown = edits.shownLine(path, line);
    if (shown == null) return undefined;
    return { line: shown, column };
  }

  // A place a language server gave, as a place of the saved file. Only a
  // file with changes is another text on screen than on disk.
  //   - The line becomes the line of the saved file. A line the saved
  //     file does not have becomes the nearest line it has.
  //   - The text of the line is the text on screen, because the core read
  //     the line with that number from disk, which can be another line.
  private fromServer<
    Place extends { path: string; line: number; text: string },
  >(place: Place): Place {
    const file = edits.of(place.path);
    if (!file?.changed) return place;
    return {
      ...place,
      line: edits.savedLineNear(place.path, place.line),
      text: file.buffer.lines[place.line - 1] ?? place.text,
    };
  }

  // Makes the name at a place of a file the selected name: the source viewer
  // marks its uses, and the panel on the right lists its definitions and
  // references. Returns what is known about the name, or null when there is
  // no name at that place. In that case nothing stays selected.
  async selectSymbol(
    path: string,
    line: number,
    column: number,
  ): Promise<NavLookup | null> {
    const mine = ++this.lookups;
    let lookup: NavLookup | null;
    try {
      lookup = await this.lookUp(path, line, column);
    } catch (error) {
      this.fail(error);
      return null;
    }
    // The user has clicked somewhere else since this lookup was started.
    if (mine !== this.lookups) return null;
    if (!lookup) {
      this.clearSymbol();
      return null;
    }
    this.setSymbol(path, lookup);
    return lookup;
  }

  // Makes `lookup`, which was found in the file at `path`, the selected
  // name. `version` is the version of the file the name was found in, for
  // a name of the diff view, and null for a name of the text of the file.
  // If that same name at that same place of that same version is selected
  // already, its list of references is kept and not searched for again.
  private setSymbol(
    path: string,
    lookup: NavLookup,
    version: GitSide | null = null,
  ) {
    const now = this.symbol;
    const sameVersion =
      now?.version?.commit === version?.commit &&
      now?.version?.path === version?.path;
    if (
      now &&
      sameVersion &&
      now.path === path &&
      now.lookup.name === lookup.name &&
      now.lookup.line === lookup.line &&
      now.lookup.column === lookup.column
    ) {
      now.lookup = lookup;
      return;
    }
    if (now?.search === 'running') api.navCancel().catch(() => {});
    const here = currentStop(this.trail);
    this.symbolStop = here?.path === path ? here.id : null;
    this.symbol = {
      path,
      version,
      lookup,
      references: [],
      search: 'idle',
      outcome: null,
    };
  }

  // Leaves no name selected, and stops a search for references that is
  // running.
  clearSymbol() {
    this.lookups++;
    if (this.symbol?.search === 'running') api.navCancel().catch(() => {});
    this.symbol = null;
  }

  // Searches for the references of the selected name, unless that was done
  // or is being done. The panel that lists them calls this when it appears,
  // so that nothing is searched while nobody looks at the list.
  async searchReferences() {
    const symbol = this.symbol;
    if (!symbol || symbol.search !== 'idle') return;
    symbol.search = 'running';
    const { path, version } = symbol;
    const { line, column } = symbol.lookup;
    const onEvent = (event: NavRefsEvent) => {
      // Reports of a search for a name that is no longer selected are
      // dropped.
      if (this.symbol !== symbol) return;
      if (event.type === 'done') {
        symbol.outcome = {
          total: event.total,
          files: event.files,
          exact: event.exact,
          truncated: event.truncated,
          server: event.server,
        };
        return;
      }
      let found = event.references;
      if (event.server) found = found.map((one) => this.fromServer(one));
      symbol.references.push(...found);
    };
    try {
      if (version) {
        // A name of the diff view. A language server is not asked.
        await api.navReferencesVersion(version, line, column, onEvent);
      } else {
        await lsp.settle(path);
        await api.navReferences(
          path,
          line,
          column,
          onEvent,
          this.shownOf(path, line, column),
        );
      }
    } catch (error) {
      if (this.symbol === symbol) this.fail(error);
    }
    if (this.symbol === symbol) symbol.search = 'done';
  }

  // Goes to the definition of the name at a place of a file. `declaration`
  // asks for the prototype where a name has a prototype and a body, as in C
  // and C++.
  //   - If one definition is certain, the source viewer goes there. The
  //     selected name is left as it is, so that a list of references the
  //     user is working through stays.
  //   - If several definitions are equally likely, the name becomes the
  //     selected name and the panel on the right opens with all of them.
  //   - If the place is itself the only definition, the same happens, and
  //     the panel shows where the name is used.
  //   - If there is no definition in the workspace, a toast says so.
  async goToDefinition(
    path: string,
    line: number,
    column: number,
    declaration = false,
  ) {
    const mine = ++this.lookups;
    let lookup: NavLookup | null;
    try {
      lookup = await this.lookUp(path, line, column, declaration);
    } catch (error) {
      return this.fail(error);
    }
    if (mine !== this.lookups || !lookup) return;
    const target = lookup.definitions[0];
    const isHere =
      !!target &&
      target.path === path &&
      target.line === lookup.line &&
      target.column === lookup.column;
    if (target && lookup.certain && !isHere)
      return this.openSpan(target, {
        kind: 'follow',
        from: path,
        to: {
          path: target.path,
          line: target.line,
          text: target.text,
          name: lookup.name,
          how: target.declaration ? 'declaration' : 'definition',
          fromLine: line,
        },
      });
    this.setSymbol(path, lookup);
    this.showReferences();
    if (!target)
      this.notify(`No definition of ${lookup.name} was found in this folder.`);
  }

  // Makes the name at a place of a file the selected name and opens the
  // panel that lists its references.
  async findReferences(path: string, line: number, column: number) {
    if (await this.selectSymbol(path, line, column)) this.showReferences();
  }

  // ---- Names in the diff view (see DiffView.svelte)
  //
  // The diff view shows two versions of a file. A version is the file as
  // a commit has it, or the file on disk. A name the user clicks there is
  // looked up in the text of the version it was clicked in, and a
  // language server is never asked (`navLookupVersion`).
  //
  // Where the places of such a name are.
  //   - A parameter or a local variable (`lookup.basis` is `scope`) has
  //     its definition and its uses in the version it was clicked in.
  //   - Every other name has its definitions and uses in the files of the
  //     workspace as they are on disk now, because the core knows only
  //     those files. For a version in a commit they can differ from what
  //     that commit had.

  // True when both name the same version of the same file.
  private sameSide(a: GitSide | null, b: GitSide | null): boolean {
    return !!a && !!b && a.commit === b.commit && a.path === b.path;
  }

  // The version among the two on screen in the diff view in which a place
  // of a name is to be shown, or null when the place is to be opened as a
  // file on disk. `version` and `lookup` are the version the name was
  // found in and what is known about it. `path` is the file of the place.
  // `ofType` is true for a definition of the name's type.
  //   - A parameter or a local variable that was found in a version in a
  //     commit has its places in that version.
  //   - Any other place is a place of a file on disk. It is shown in the
  //     diff view when the diff view has that file on disk as one of its
  //     two versions.
  // Null is returned while the diff view is not on screen.
  private diffVersionOf(
    version: GitSide | null,
    lookup: NavLookup,
    path: string,
    ofType: boolean,
  ): GitSide | null {
    const sides = this.diffSides;
    if (!sides) return null;
    const shown = [sides.old, sides.new];
    const inCommit = this.placesInCommit(version, lookup);
    if (inCommit && !ofType) {
      const isShown = shown.some((side) => this.sameSide(side, inCommit));
      return isShown ? inCommit : null;
    }
    const onDisk = { commit: null, path };
    const isShown = shown.some((side) => this.sameSide(side, onDisk));
    return isShown ? onDisk : null;
  }

  // The version in a commit that holds the definition and the uses of a
  // name, or null when they are places of files on disk. `version` and
  // `lookup` are the version the name was found in and what is known
  // about it.
  private placesInCommit(
    version: GitSide | null,
    lookup: NavLookup,
  ): GitSide | null {
    const isLocal = lookup.basis === 'scope';
    if (!version || version.commit == null || !isLocal) return null;
    return version;
  }

  // Asks the diff view to scroll to a place of one of its two versions.
  // `tab` and `mark` are as in `diffReveal`.
  private revealInDiff(
    version: GitSide,
    place: NavSpan,
    tab: string | null = null,
    mark = false,
  ) {
    this.diffReveal = {
      version,
      line: place.line,
      column: place.column,
      endColumn: place.endColumn,
      n: (this.diffReveal?.n ?? 0) + 1,
      tab,
      mark,
    };
  }

  // DiffView.svelte calls this with the two versions it has on screen,
  // and with null when it leaves the screen. A selected parameter or
  // local variable of a version in a commit is given up when that version
  // is no longer on screen, because its places could not be shown.
  setDiffSides(sides: { old: GitSide | null; new: GitSide | null } | null) {
    this.diffSides = sides;
    const symbol = this.symbol;
    if (!symbol) return;
    const inCommit = this.placesInCommit(symbol.version, symbol.lookup);
    if (!inCommit) return;
    const shown = sides ? [sides.old, sides.new] : [];
    const stillShown = shown.some((side) => this.sameSide(side, inCommit));
    if (!stillShown) this.clearSymbol();
  }

  // Makes the name at a place of the version `version` of a file the
  // selected name, as `selectSymbol` does for the text of a file. The
  // diff view marks its uses, and the panel on the right lists its
  // definitions and references.
  async selectSymbolIn(
    version: GitSide,
    line: number,
    column: number,
  ): Promise<NavLookup | null> {
    const mine = ++this.lookups;
    let lookup: NavLookup | null;
    try {
      lookup = await api.navLookupVersion(version, line, column);
    } catch (error) {
      this.fail(error);
      return null;
    }
    if (mine !== this.lookups) return null;
    if (!lookup) {
      this.clearSymbol();
      return null;
    }
    this.setSymbol(version.path, lookup, version);
    return lookup;
  }

  // Goes to the definition of the name at a place of the version
  // `version` of a file, as `goToDefinition` does for the text of a file.
  //   - If one definition is certain, it is shown: in the diff view when
  //     it is a place of a version on screen there, and otherwise as a
  //     file on disk. The selected name is left as it is.
  //   - Otherwise the name becomes the selected name and the panel on the
  //     right opens with what is known.
  async goToDefinitionIn(
    version: GitSide,
    line: number,
    column: number,
    declaration = false,
  ) {
    const mine = ++this.lookups;
    let lookup: NavLookup | null;
    try {
      lookup = await api.navLookupVersion(version, line, column, declaration);
    } catch (error) {
      return this.fail(error);
    }
    if (mine !== this.lookups || !lookup) return;
    const target = lookup.definitions[0];
    // The definition is the clicked place itself only when it is a place
    // of the version that was clicked: the definition of a parameter or a
    // local variable, or any definition when that version is the file on
    // disk.
    const isLocal = lookup.basis === 'scope';
    const inClicked = isLocal || version.commit == null;
    const isHere =
      !!target &&
      inClicked &&
      target.path === version.path &&
      target.line === lookup.line &&
      target.column === lookup.column;
    if (target && lookup.certain && !isHere) {
      const shownIn = this.diffVersionOf(version, lookup, target.path, false);
      if (shownIn) return this.revealInDiff(shownIn, target);
      return this.openSpan(target, {
        kind: 'follow',
        from: version.path,
        version,
        to: {
          path: target.path,
          line: target.line,
          text: target.text,
          name: lookup.name,
          how: target.declaration ? 'declaration' : 'definition',
          fromLine: line,
        },
      });
    }
    this.setSymbol(version.path, lookup, version);
    this.showReferences();
    if (!target)
      this.notify(`No definition of ${lookup.name} was found in this folder.`);
  }

  // Makes the name at a place of the version `version` of a file the
  // selected name and opens the panel that lists its references.
  async findReferencesIn(version: GitSide, line: number, column: number) {
    if (await this.selectSymbolIn(version, line, column)) this.showReferences();
  }

  // Opens the file that an import names, for the command "Go to file" on
  // an import. `from` is the path of the file that holds the import and
  // `specifier` is the import as the code writes it, such as
  // `base/Machine.h`. `line` is the line of the import, as a line of the
  // saved file, or of `version` when the import is in the diff view. `x` and
  // `y` say where in the window the user asked.
  //   - If one file of the workspace fits, it is opened.
  //   - If several fit, a menu at that point lists them, and a click on
  //     one opens it.
  //   - If none fits, as for a header of the system, a toast says so.
  async goToImport(
    from: string,
    line: number,
    specifier: string,
    x: number,
    y: number,
    version: GitSide | null = null,
  ) {
    let files: string[];
    try {
      files = await api.navImport(from, specifier);
    } catch (error) {
      return this.fail(error);
    }
    if (!files.length)
      return this.notify(`No file in this folder is named ${specifier}.`);
    const via: TrailVia = { kind: 'import', from, line, version };
    const open = (path: string) =>
      this.selectFile(path, undefined, undefined, via);
    if (files.length === 1) return open(files[0]);
    this.menu = {
      x,
      y,
      items: files.map((path) => ({
        label: path,
        action: () => void open(path),
      })),
    };
  }

  // Opens the panel on the right of the source view with the definitions
  // and uses of the selected name, also when it was showing the outline.
  private showReferences() {
    this.inspectorOpen = true;
    this.sourceTab = 'refs';
  }

  // Shows a place in the source viewer: the file at `path`, scrolled to the
  // line of `span`, with the characters of `span` marked. `via` says why,
  // for the code trail (see `TrailVia`).
  //
  // `place` is a place of the file on disk, as the core gives it. For a
  // file the user is changing, it is shown at the line that line of the
  // saved file is on screen now (see edits.svelte.ts). Its characters are
  // marked only when that line still has its saved text.
  openSpan(place: NavSpan & { path: string }, via?: TrailVia): Promise<void> {
    const line = edits.shownLineNear(place.path, place.line);
    const same =
      edits.shownLine(place.path, place.line) === line &&
      edits.untouched(place.path, line);
    return this.selectFile(
      place.path,
      line,
      same
        ? { line, column: place.column, endColumn: place.endColumn }
        : undefined,
      via,
    );
  }

  // Shows line `line` of the file at `path` in the source viewer, where
  // `line` counts in the file on disk, as in an answer of an agent or in a
  // list of changes. See `openSpan` for a file the user is changing. `via`
  // says why, for the code trail (see `TrailVia`).
  openLine(path: string, line: number, via?: TrailVia): Promise<void> {
    return this.selectFile(
      path,
      edits.shownLineNear(path, line),
      undefined,
      via,
    );
  }

  // ---- Changing files in the source view (see edits.svelte.ts)

  // Asks the user a question with a few answers and returns the `id` of
  // the answer that was picked. Closing the dialog in any other way
  // answers "cancel". While one question is open, another one is answered
  // "cancel" at once.
  choose(prompt: Prompt): Promise<string> {
    if (this.prompt) return Promise.resolve('cancel');
    this.prompt = prompt;
    this.dialog = 'prompt';
    return new Promise((done) => (this.promptDone = done));
  }

  // PromptDialog.svelte calls this with the answer the user picked.
  answerPrompt(id: string) {
    const done = this.promptDone;
    this.promptDone = null;
    this.prompt = null;
    if (this.dialog === 'prompt') this.dialog = null;
    done?.(id);
  }

  // Saves the changes the user made to the file at `path` in the source
  // view. Returns true when the file has no changes that are not saved
  // afterwards.
  //
  // The file is not written when another program changed or removed it on
  // disk since the user started. The user is told so, and the changes stay
  // in the source view, where they can be copied. The bar that view shows
  // then (`EditFile.diskChanged`) loads the file from disk, which drops
  // the changes.
  //
  // The bookmarks and the pins of the file keep the text of their lines.
  // After a save they take the text those lines have now.
  //
  // With `format` true, the file is first formatted by the formatter of
  // its language, when the user turned that on for the language in the
  // settings (`formatOnSave`). Only the source view passes true, for
  // Command or Control and S on the file on screen. Every other save
  // writes the text as it is. A formatter that fails does not stop the
  // save: the user is told why, and the text is written as it is.
  async saveFile(path: string, format = false): Promise<boolean> {
    const large = edits.large(path);
    if (large) return this.saveLargeFile(path, large);
    const file = edits.of(path);
    if (!file?.changed) return true;
    if (!file.dirty && !file.diskChanged) return true;
    if (format) await this.formatForSave(file);
    const lineEnding = this.settings?.lineEnding ?? 'git';
    const trim = this.settings?.trimTrailingWhitespace ?? false;
    const result = await file.save(lineEnding, trim);
    if (result.how === 'busy') {
      await file.idle();
      return !file.dirty;
    }
    if (result.how === 'changed') {
      file.diskChanged = true;
      file.noticeHidden = false;
      this.notify(
        `${path.split('/').pop()} changed on disk, so your changes were ` +
          'not saved. They are still in the source view.',
        'error',
      );
      return false;
    }
    if (result.how === 'failed') this.fail(result.error);
    if (result.how !== 'saved') return false;
    const lines = file.buffer.lines;
    this.setBookmarks(path, retexted(this.bookmarksOf(path), lines));
    this.setPins(path, retexted(this.pinsOf(path), lines));
    return !file.dirty;
  }

  // Formats `file` before it is saved, when the setting `formatOnSave`
  // has the family of its language and a formatter for it is installed.
  // Nothing is formatted while a save of the file runs, and while the
  // file on disk is not the file the changes started from, because that
  // save writes nothing.
  private async formatForSave(file: EditFile) {
    if (file.saving || file.diskChanged) return;
    if (!formats.onSave(file.path, this.settings)) return;
    const result = await formats.run(file, null, this.settings);
    if (result.how !== 'failed') return;
    const name = file.path.split('/').pop();
    this.notify(
      `${name} was saved without formatting. ${result.message}`,
      'error',
    );
  }

  // Formats the file `file`, which the source view shows, because the
  // user pressed Command or Control with K and then with F. `lines` is
  // the first and the last selected line, counted from 1, or null when
  // nothing is selected, and the whole file is formatted then. The file
  // is not saved.
  //
  // The user is told when nothing was formatted and why, and when the
  // whole file was formatted although lines were selected.
  async formatFile(
    file: EditFile,
    lines: { first: number; last: number } | null,
  ) {
    const result = await formats.run(file, lines, this.settings);
    if (result.how === 'busy') return;
    if (result.how === 'none') return this.notify(result.message);
    if (result.how === 'failed') return this.notify(result.message, 'error');
    if (result.how === 'stale')
      return this.notify(
        'The text changed while it was formatted, so it was left as it is.',
      );
    if (result.whole)
      return this.notify(
        `${result.formatter} cannot format a selection, so the whole file ` +
          'was formatted.',
      );
    if (!result.changed) this.notify(`${result.formatter} changed nothing.`);
  }

  // True once the user was told that a save of a large file leaves the
  // spaces at the ends of lines and the line endings as they are.
  private largeSaveNoted = false;

  // `saveFile` for a file of more than 2 MiB, whose changed text is `file`
  // (see large-edit.svelte.ts). The changed lines are written, and every
  // other line is copied from the file on disk.
  //
  // The settings "Trim trailing whitespace on save" and "Line endings" are
  // not applied to such a file, because both would change lines all over
  // it. The first save of such a file says so, when one of the two
  // settings asks for a change.
  private async saveLargeFile(path: string, file: LargeEdit): Promise<boolean> {
    if (!file.dirty && !file.diskChanged) return true;
    const result = await file.save();
    if (result.how === 'busy') {
      await file.idle();
      return !file.dirty;
    }
    if (result.how === 'changed') {
      file.diskChanged = true;
      file.noticeHidden = false;
      this.notify(
        `${path.split('/').pop()} changed on disk, so your changes were ` +
          'not saved. They are still in the source view.',
        'error',
      );
      return false;
    }
    if (result.how === 'failed') this.fail(result.error);
    if (result.how !== 'saved') return false;
    // The text of each line that has a bookmark or a pin, as far as the
    // line is in memory. The other bookmarks keep the text they have.
    const lines: string[] = [];
    for (const mark of [...this.bookmarksOf(path), ...this.pinsOf(path)]) {
      const text = file.textOf(mark.line);
      if (text !== undefined) lines[mark.line - 1] = text;
    }
    this.setBookmarks(path, retexted(this.bookmarksOf(path), lines));
    this.setPins(path, retexted(this.pinsOf(path), lines));
    const settings = this.settings;
    const asked =
      !!settings?.trimTrailingWhitespace ||
      (settings?.lineEnding ?? 'git') !== 'git';
    if (asked && !this.largeSaveNoted) {
      this.largeSaveNoted = true;
      this.notify(
        'Saved. In a file of more than 2 MB, the spaces at the ends of ' +
          'lines and the line endings are left as they are.',
      );
    }
    return true;
  }

  // Asks the user what to do with the changes of the files `paths` that
  // are not saved, before something that would lose them: closing a tab,
  // closing the folder, opening another folder, reloading the window,
  // ending the app, or restarting it for an update.
  // Returns true when that may go on. `lost` is the sentence of the
  // question that says what happens to the changes.
  //   - With no such changes, nothing is asked.
  //   - "Save" saves them. If one of them cannot be saved, the answer is
  //     false, so that nothing is lost.
  //   - "Do not save" drops them.
  //   - "Cancel" answers false.
  async settleUnsaved(
    paths: string[],
    lost = 'Changes that are not saved are lost.',
  ): Promise<boolean> {
    const unsaved = paths.filter((path) => edits.unsaved.has(path));
    if (!unsaved.length) return true;
    const names = unsaved.map((path) => path.split('/').pop());
    const answer = await this.choose({
      title:
        unsaved.length === 1
          ? `Save the changes to ${names[0]}?`
          : `Save the changes to ${unsaved.length} files?`,
      text: (unsaved.length === 1 ? '' : `${names.join(', ')}. `) + lost,
      answers: [
        { id: 'cancel', label: 'Cancel' },
        { id: 'drop', label: 'Do not save' },
        { id: 'save', label: 'Save', primary: true },
      ],
    });
    if (answer === 'drop') return true;
    if (answer !== 'save') return false;
    for (const path of unsaved) if (!(await this.saveFile(path))) return false;
    return true;
  }

  // True while `unsavedAsked` waits for the user's answer.
  private unsavedAsking = false;

  // The app wants to close this window, or to end, while files have
  // changes that are not saved (see `settle` in
  // src-tauri/src/windows.rs). The user is asked what to do with them,
  // and the app is told the answer.
  //   - When the user saved the changes or chose to drop them, the changes
  //     are let go of and the app is told that it may go on.
  //   - When the user chose "Cancel", or a file could not be saved, the
  //     app is told that the changes must be kept.
  //   - When the question is already on screen, the app is told that the
  //     changes must be kept, and no second question is shown.
  private async unsavedAsked(ask: UnsavedAsk) {
    if (this.unsavedAsking) {
      await api.unsavedSettled(ask.token, false);
      return;
    }
    this.unsavedAsking = true;
    let goOn = false;
    try {
      goOn = await this.settleUnsaved(
        [...edits.unsaved],
        ask.lost ?? undefined,
      );
      if (goOn) edits.closeAll();
    } finally {
      this.unsavedAsking = false;
      await api.unsavedSettled(ask.token, goOn);
    }
  }

  // Asks every other window of the app about its changes that are not
  // saved, before a step of this window that ends the app. `lost` is the
  // sentence of the question that says what happens to the changes.
  // Returns true when the step may go on.
  async settleOtherWindows(lost: string): Promise<boolean> {
    try {
      return await api.unsavedSettleOthers(lost);
    } catch (error) {
      this.fail(error);
      return false;
    }
  }

  // Shows a place from the lists of the selected name (`symbol`): one of
  // its definitions, or with `how` set to `reference` one of the places
  // that use it. `text` of the place is its line of code. `name` is the
  // name the place belongs to, when it is not the selected name itself, as
  // for a definition of the selected name's type. In the code trail, the
  // place becomes a stop under the stop the name was selected at.
  followSymbol(
    place: NavSpan & { path: string; text: string },
    how: 'definition' | 'declaration' | 'reference',
    name?: string,
  ): Promise<void> {
    const symbol = this.symbol;
    if (!symbol) return this.openSpan(place);
    // A place in one of the two versions the diff view has on screen is
    // shown there. A definition of the name's type (`name` is given) is
    // always a place in a file on disk.
    const version = this.diffVersionOf(
      symbol.version,
      symbol.lookup,
      place.path,
      name != null,
    );
    if (version) {
      this.revealInDiff(version, place);
      return Promise.resolve();
    }
    return this.openSpan(place, {
      kind: 'follow',
      from: symbol.path,
      version: symbol.version,
      parent: this.symbolStop,
      to: {
        path: place.path,
        line: place.line,
        text: place.text,
        name: name ?? symbol.lookup.name,
        how,
        fromLine: symbol.lookup.line,
      },
    });
  }

  // Called when the window comes to the front. The user may have changed
  // files in another program meanwhile, or made a commit, so git is asked
  // for the changed files again. The core is also asked to look for changed
  // files, at most once in five seconds.
  windowFocused() {
    this.gitPace.focused();
    if (!this.workspace || Date.now() - this.lastNavRefresh < 5000) return;
    this.lastNavRefresh = Date.now();
    api.navRefresh().catch(() => {});
  }

  // Called when the window stops being the front window. Git is asked for
  // the changed files then only while reports of changes on disk have no
  // effect on it (see lib/git-pace.ts).
  windowBlurred() {
    this.gitPace.blurred();
  }

  // Opens the quick-open dialog. With `symbols` it starts as a search for
  // definitions by name.
  openQuickOpen(symbols = false) {
    this.quickOpenStart = symbols ? '#' : '';
    this.dialog = 'quickopen';
  }

  // The path of the file that "Go to line" works on, or null when there is
  // none. It is the selected file once the app has read what kind of file
  // it is. A folder, a pipeline, a change tab and a file that is not text
  // have no lines to go to.
  get lineFile(): string | null {
    const path = this.selected;
    if (!path || this.selectedIsFolder) return null;
    if (this.selectedPipelineId || this.selectedChange) return null;
    if (this.fileInfo?.relPath !== path || this.fileInfo.binary) return null;
    return path;
  }

  // Opens the quick-open dialog as "Go to line". Its text starts with ":",
  // and the number the user types after it is a line of `lineFile`.
  openGoToLine() {
    this.quickOpenStart = ':';
    this.dialog = 'quickopen';
  }

  // Shows the counterpart of the selected file: the source file of a C or
  // C++ header, or the header of a source file (see lib/counterpart.ts).
  // The editor area stays on the kind of view it shows, so from the source
  // view the counterpart opens in the source view.
  //   - Nothing happens while the selected file is neither a header nor a
  //     source file.
  //   - A toast says so when the workspace has no counterpart.
  async switchHeaderSource() {
    const path = this.selected;
    if (!path || this.selectedPipelineId || this.selectedChange) return;
    const word = counterpartWord(path);
    if (!word) return;
    try {
      const found = bestCounterpart(
        path,
        await api.filesNamed(counterpartNames(path)),
      );
      if (found) await this.selectFile(found);
      else
        this.notify(
          `No ${word} of ${path.slice(path.lastIndexOf('/') + 1)} was found in this folder.`,
        );
    } catch (error) {
      this.fail(error);
    }
  }

  // Selects a file, expanding the folders above it so its row is visible.
  // `line` scrolls the source viewer to that line and switches to it. `span`
  // names the characters of that line to mark. `via` says why the file is
  // selected, for the code trail (see `TrailVia`).
  async selectFile(
    relPath: string,
    line?: number,
    span?: NavSpan,
    via?: TrailVia,
  ) {
    if (relPath.endsWith('/')) return this.selectFolder(relPath);
    await this.move(() => {
      // When an earlier change of place is still loading, such as a click on
      // a tab, `resumeSourceAt` can hold the scroll position it set. The
      // source view would scroll there and not to `line`, so the position is
      // removed when a line is asked for.
      if (line != null) this.resumeSourceAt = null;
      return this.showFile(relPath, line, span);
    }, via);
  }

  // Selects a file the user was on before, through its file tab or with
  // Back and Forward. `line` is the line its source view was at then.
  // `selectFile` takes a line as a request to see that line of the text.
  // Here the line is only where the user was, so the file is scrolled as the
  // user left it, and a file that was showing its changes shows them again.
  private async selectFileAgain(relPath: string, line?: number) {
    await this.move(() => this.showFile(relPath, line, undefined, true));
  }

  // The work of `selectFile` for a path that is a file, and with `again`
  // true the work of `selectFileAgain`.
  private async showFile(
    relPath: string,
    line?: number,
    span?: NavSpan,
    again = false,
  ) {
    // A file that has its tab on the other side of a split is shown there.
    const changedSide = this.toSideOf(relPath);
    const { pane } = this;
    // `resumeSourceAt` of the side that has just got the focus is left from
    // when that side last showed another file.
    if (changedSide) pane.resumeSourceAt = null;
    // The user asked to see a line of the text of the file, so the file
    // shows its text again when it was showing its changes. In every other
    // case the file is scrolled as the user left it.
    const asksForLine = line != null && !again;
    if (asksForLine) delete this.diffs[relPath];
    else this.startWhereLeft(relPath);
    // Going to a line of the file that is already selected changes only what
    // the source viewer shows. The file is not read and described again.
    if (
      line != null &&
      relPath === this.selected &&
      this.fileInfo?.relPath === relPath
    ) {
      this.sourceLine = line;
      this.sourceSpan = span ?? null;
      this.tab = 'source';
      this.sourceReveal++;
      if (changedSide) await this.sideFocused();
      return;
    }
    try {
      this.folderInfo = null;
      for (const dir of ancestorsOf(relPath)) {
        if (!this.children[dir]) await this.loadDir(dir);
        this.expanded[dir] = true;
      }
      // What is open in the panel beside the source view belongs to the
      // file the user leaves, so it is closed. A pinned discussion that is
      // on show stays open (see `pinnedThreads`).
      const open = this.scope?.path ?? this.talkFile;
      if (open && open !== relPath) this.leaveScope();
      if (this.selected !== relPath) pane.forgetTop();
      this.selected = relPath;
      this.sourceLine = line ?? null;
      this.sourceSpan = span ?? null;
      this.sourceReveal++;
      if (line != null) this.tab = 'source';
      // A file that has only a film opens on it, and a file without a film does
      // not stay on the Film tab's empty state when it has a visual.
      else if (
        this.tab === 'visual' &&
        !this.visualArtifact &&
        this.filmArtifact
      )
        this.tab = 'film';
      else if (this.tab === 'film' && !this.filmArtifact && this.visualArtifact)
        this.tab = 'visual';
      // A file without a step-through does not stay on that tab's empty
      // state when it has a visual or a film to show.
      else if (this.tab === 'steps' && !this.stepsArtifact)
        this.tab = this.visualArtifact
          ? 'visual'
          : this.filmArtifact
            ? 'film'
            : 'steps';
      // The same holds for a view the file does not have. A map is made of a
      // folder, so a file is never left on the Map tab.
      else if (
        isView(this.tab) &&
        (this.tab === 'map' || !this.viewArtifact(this.tab))
      )
        this.tab = this.visualArtifact
          ? 'visual'
          : this.filmArtifact
            ? 'film'
            : this.tab === 'map'
              ? 'visual'
              : this.tab;
      this.pickedVersion = null;
      this.detail = null;
      this.fileInfo = null;
      const info = await api.fileInfo(relPath);
      // The answers to two calls can arrive in either order. An answer
      // about a file that is no longer the selected one is dropped, and the
      // call that selected the other file does the rest.
      if (pane.selected !== relPath) return;
      pane.fileInfo = info;
      // The other side got the focus meanwhile. What is loaded below is
      // about the focused side.
      if (this.pane !== pane) return;
      void this.loadSuggestion(relPath);
      await this.loadDetail();
      await this.syncWatched();
    } catch (error) {
      this.fail(error);
    }
  }

  // Selects a folder, to make or show a visual or a map of the whole folder.
  // A folder has no source view and no film. It opens on the Blueprint tab.
  async selectFolder(relDir: string) {
    await this.move(() => this.showFolder(relDir));
  }

  // The work of `selectFolder`.
  private async showFolder(relDir: string) {
    const dir = relDir.replace(/\/+$/, '');
    try {
      this.toSideOf(dir + '/');
      for (const parent of ancestorsOf(dir)) {
        if (!this.children[parent]) await this.loadDir(parent);
        this.expanded[parent] = true;
      }
      this.leaveScope();
      this.selected = dir + '/';
      this.tab = 'visual';
      this.sourceLine = null;
      this.pickedVersion = null;
      this.detail = null;
      this.fileInfo = null;
      this.folderInfo = null;
      this.folderInfo = await api.folderInfo(dir);
      await this.loadDetail();
      await this.syncWatched();
    } catch (error) {
      this.fail(error);
    }
  }

  // The reports of changes on disk that have arrived and are not handled
  // yet, as one: the folders and the files of all of them, and whether one
  // of them had `entriesChanged` or `git`. Null when there is none.
  private fsPending: {
    dirs: Set<string>;
    paths: Set<string>;
    entriesChanged: boolean;
    git: boolean;
  } | null = null;
  // True while `handleFsChanges` runs.
  private fsHandling = false;

  // Called for every report of changes on disk. The report is added to
  // `fsPending`. Reports that arrive while earlier ones are being handled
  // are handled together afterwards, so many reports in a short time, as
  // after a checkout of another branch, do not each start work of their
  // own.
  private onFsChanged(changes: Changes) {
    const pending = (this.fsPending ??= {
      dirs: new Set(),
      paths: new Set(),
      entriesChanged: false,
      git: false,
    });
    for (const dir of changes.dirs) pending.dirs.add(dir);
    for (const path of changes.paths) pending.paths.add(path);
    pending.entriesChanged ||= changes.entriesChanged;
    pending.git ||= changes.git;
    if (!this.fsHandling) void this.handleFsChanges();
  }

  // Handles `fsPending` until no report is left.
  private async handleFsChanges() {
    this.fsHandling = true;
    try {
      while (this.fsPending) {
        const { dirs, paths, entriesChanged, git } = this.fsPending;
        this.fsPending = null;
        // A changed file that git does not ignore may have another git
        // status now.
        if (git) this.gitPace.changed();
        this.sourcesChanged(paths);
        await this.applyFsChanges(dirs, paths, entriesChanged);
      }
    } finally {
      this.fsHandling = false;
    }
  }

  // Brings the file tree, the file tabs and the file on screen up to date
  // with changes on disk in the folders `dirs` to the files `paths`.
  private async applyFsChanges(
    dirs: Set<string>,
    paths: Set<string>,
    entriesChanged: boolean,
  ) {
    try {
      // A folder of the tree is read again when a file was added to it,
      // removed from it or renamed in it. It is also read again when an
      // ignore file changed, because the tree shows which entries are
      // ignored. A change of the content of other files leaves the rows
      // of the tree as they are.
      const rules = [...paths].some((path) => path.endsWith('.gitignore'));
      if (entriesChanged || rules)
        for (const dir of dirs) if (this.children[dir]) await this.loadDir(dir);
      // A file that was deleted loses its file tab. A file can only be gone
      // when the names in a folder changed. Whether a file is still there
      // is read from the entries of its folder, so a file whose folder is
      // not loaded is left alone. If the deleted file was on screen,
      // closing its tab shows the tab next to it.
      for (const file of entriesChanged ? [...this.openFiles] : []) {
        if (!paths.has(file.path)) continue;
        const siblings = this.children[parentOf(file.path)];
        if (!siblings || siblings.some((e) => e.relPath === file.path))
          continue;
        await this.closeOpenFile(file.path);
      }
      // A change tab that compares with the file on disk reads the file
      // again when it changed.
      const onDisk = this.selectedChange?.file.new;
      if (onDisk?.commit === null && paths.has(onDisk.path))
        this.sourceRefresh++;
      for (const pane of this.panes) {
        const { selected } = pane;
        if (!selected || !paths.has(selected)) continue;
        const info = await api.fileInfo(selected).catch(() => null);
        if (!info || pane.selected !== selected) continue;
        pane.fileInfo = info;
        pane.sourceRefresh++;
        if (pane === this.pane) void this.loadSuggestion(selected);
      }
    } catch {
      // A folder that was deleted while it was being re-read is not worth
      // reporting: the next change event for its parent removes it from the
      // tree.
    }
  }

  async saveSettings(next: Settings) {
    try {
      const before = this.settings;
      this.settings = await api.settingsSet(next);
      // A provider's model and address decide whether it can run jobs, so the
      // lists that show that are read again when either changed.
      if (
        before &&
        (JSON.stringify(before.models) !== JSON.stringify(next.models) ||
          JSON.stringify(before.apiBaseUrls) !==
            JSON.stringify(next.apiBaseUrls))
      ) {
        await this.loadApiProviders();
      }
    } catch (error) {
      this.fail(error);
    }
  }

  // Another window of the app saved the settings. `next` is what it saved,
  // with the layout of this window, which every window has for itself.
  // What this window shows from the settings is brought up to date:
  //   - The lists of the API providers and of the agents are read again
  //     when a model or an address changed.
  //   - Every folder the tree has loaded is read again when the setting
  //     that lists ignored files changed.
  private async settingsChanged(next: Settings) {
    const before = this.settings;
    this.settings = next;
    if (!before) return;
    const providersChanged =
      JSON.stringify(before.models) !== JSON.stringify(next.models) ||
      JSON.stringify(before.apiBaseUrls) !== JSON.stringify(next.apiBaseUrls);
    if (providersChanged) await this.loadApiProviders();
    if (before.showIgnoredFiles !== next.showIgnoredFiles) {
      await this.reloadTree();
    }
  }

  // Reads the API providers again, and the agent list with them, because each
  // provider is also an entry in that list.
  async loadApiProviders() {
    try {
      this.apiProviders = await api.apiProviders();
      this.agents = await api.agentsDetect(false);
    } catch (error) {
      this.fail(error);
    }
  }

  // Saves a provider's key. Returns true when it was saved.
  async saveApiKey(providerId: string, key: string): Promise<boolean> {
    try {
      await api.apiKeySet(providerId, key);
      await this.loadApiProviders();
      return true;
    } catch (error) {
      this.fail(error);
      return false;
    }
  }

  async clearApiKey(providerId: string) {
    try {
      await api.apiKeyClear(providerId);
      await this.loadApiProviders();
    } catch (error) {
      this.fail(error);
    }
  }

  // Makes sure the workspace's .codjiva folder exists, and asks the .gitignore
  // question the first time. `then` runs once the folder is ready and the
  // question, if asked, is answered.
  async withStore(then: () => void) {
    if (!this.workspace) return;
    try {
      const status = await api.storeEnsure();
      this.workspace.store = status;
      if (status.askAboutGitignore) {
        this.afterGitignore = then;
        this.dialog = 'gitignore';
      } else {
        then();
      }
    } catch (error) {
      this.fail(error);
    }
  }

  // Records the answer to the .gitignore question.
  //   - `add` adds the .codjiva folder to .gitignore.
  //   - `track` records that the folder is to stay tracked.
  //   - `later` records nothing, so the question is asked again next time.
  //   - `never` records that the question is not to be asked again in this
  //     workspace. It decides nothing about .gitignore.
  async answerGitignore(answer: 'add' | 'track' | 'later' | 'never') {
    try {
      if (this.workspace && answer === 'add')
        this.workspace.store = await api.gitignoreAdd();
      if (this.workspace && answer === 'track')
        this.workspace.store = await api.gitignoreKeepTracked();
      if (this.workspace && answer === 'never')
        this.workspace.store = await api.gitignoreStopAsking();
    } catch (error) {
      this.fail(error);
    }
    this.dialog = null;
    const next = this.afterGitignore;
    this.afterGitignore = null;
    next?.();
  }

  async setTheater(on: boolean) {
    this.theater = on;
    try {
      await api.setFullscreen(on);
    } catch {
      // The panels are hidden either way; a window that cannot go full screen
      // still shows the film as large as the window allows.
    }
  }

  // Lays the panels out as a settings file has them. Widths outside the limits
  // are brought back inside them.
  private applyLayout(layout: Layout | undefined) {
    if (!layout) return;
    this.sidebarOpen = layout.sidebarOpen;
    this.sidebarWidth = Math.min(
      SIDEBAR_MAX,
      Math.max(SIDEBAR_MIN, layout.sidebarWidth),
    );
    this.inspectorOpen = layout.inspectorOpen;
    this.inspectorWidth = Math.min(
      INSPECTOR_MAX,
      Math.max(INSPECTOR_MIN, layout.inspectorWidth),
    );
    this.dockHeight = layout.dockHeight;
    this.libraryOpen = layout.libraryOpen;
    this.libraryHeight = layout.libraryHeight;
    this.stepPanelHeight = layout.stepPanelHeight;
    this.sourcePanelWidth = Math.max(
      INSPECTOR_MIN,
      layout.sourcePanelWidth ?? SOURCE_PANEL_WIDTH,
    );
    this.sourceSplit = Math.min(
      SOURCE_SPLIT_MAX,
      Math.max(SOURCE_SPLIT_MIN, layout.sourceSplit ?? 40),
    );
    this.sourceSwapped = !!layout.sourceSwapped;
    this.sourceTab = layout.sourceOutline ? 'outline' : 'refs';
    this.diffSplit = !!layout.diffSplit;
    this.diffWholeFile = !!layout.diffWholeFile;
    this.diffIgnoreWhitespace = !!layout.diffIgnoreWhitespace;
    this.diffWords = layout.diffWords ?? true;
    this.showWhitespace = !!layout.showWhitespace;
    this.showLineEndings = !!layout.showLineEndings;
    this.wrapLogLines = !!layout.wrapLogLines;
  }

  // Writes the panels' sizes and open states to the settings, if they differ
  // from what the settings hold, so that the window looks the same the next
  // time the app starts.
  async saveLayout() {
    if (!this.settings) return;
    const whole = (size: number | null) =>
      size == null ? null : Math.round(size);
    const layout: Layout = {
      sidebarOpen: this.sidebarOpen,
      sidebarWidth: Math.round(this.sidebarWidth),
      inspectorOpen: this.inspectorOpen,
      inspectorWidth: Math.round(this.inspectorWidth),
      dockHeight: whole(this.dockHeight),
      libraryOpen: this.libraryOpen,
      libraryHeight: whole(this.libraryHeight),
      stepPanelHeight: whole(this.stepPanelHeight),
      sourcePanelWidth: Math.round(this.sourcePanelWidth),
      sourceSplit: Math.round(this.sourceSplit),
      sourceSwapped: this.sourceSwapped,
      sourceOutline: this.sourceTab === 'outline',
      diffSplit: this.diffSplit,
      diffWholeFile: this.diffWholeFile,
      diffIgnoreWhitespace: this.diffIgnoreWhitespace,
      diffWords: this.diffWords,
      showWhitespace: this.showWhitespace,
      showLineEndings: this.showLineEndings,
      wrapLogLines: this.wrapLogLines,
    };
    if (JSON.stringify(layout) === JSON.stringify(this.settings.layout)) return;
    await this.saveSettings({ ...this.settings, layout });
  }

  dispose() {
    this.stopWatching?.();
    this.stopValidating?.();
  }
}

export const app = new AppState();
