// The shapes that cross between the interface and the Rust core. Each type
// mirrors a struct in crates/codjiva-core or ui/src-tauri; field names are the
// camelCase form of the Rust fields.

export type AppInfo = {
  name: string;
  version: string;
  platform: 'macos' | 'windows' | 'linux' | string;
  runtimeVersion: string;
  dotDir: string;
};

export type GitState = 'not_a_repository' | 'ignored' | 'not_ignored';

export type StoreStatus = {
  git: GitState;
  gitignoreChoice: 'added' | 'tracked' | null;
  askAboutGitignore: boolean;
};

export type WorkspaceInfo = { root: string; name: string; store: StoreStatus };

export type RecentWorkspace = { path: string; name: string; openedAt: string };

// One file tab of a workspace, as it is remembered between two openings of
// the folder. `path` is what the tab stands for, `view` is the view of it
// that was showing, such as `visual` or `source`, and `line` is the line the
// source view was at, or null.
export type SessionTab = { path: string; view: string; line: number | null };
// A line of a file that the user bookmarked in the source view: the number
// of the line, counted from 1, and the code that was on it, which is used to
// find the line again after the file changed.
export type Bookmark = { line: number; text: string };
// What the app keeps about a workspace between two times the user opens it:
// the file tabs from left to right, the `path` of the tab that was on screen,
// the bookmarks of each file by the file's path inside the workspace, and
// in the same way the pinned lines of each file. A pinned line is kept like
// a bookmark. The Trail tab of the sidebar lists the pinned lines of every
// file together.
//
// `trail` is the code trail of the workspace (the type `Trail` in
// lib/trail.ts), or null for a workspace that has none. It has the type
// `unknown` because the core returns whatever the settings file holds for
// it. `trailFromSaved` in lib/trail.ts checks it before the app uses it.
export type WorkspaceSession = {
  openFiles: SessionTab[];
  selected: string | null;
  bookmarks: Record<string, Bookmark[]>;
  pins: Record<string, Bookmark[]>;
  trail: unknown;
};

// An image file for the viewer: its path inside the workspace, the image as
// a `data:` address that an `<img>` element can show, and the size of the
// file in bytes.
export type ImageContent = { relPath: string; dataUrl: string; bytes: number };

// What git says about a changed file (see lib/gitStatus.ts for how the file
// tree shows each one).
//   - `modified`: the content of a tracked file changed.
//   - `added`: the file is new and was added to the index.
//   - `untracked`: the file is new and git does not track it.
//   - `deleted`: a tracked file was deleted.
//   - `renamed`: a tracked file was given another name.
//   - `conflicted`: a merge left the file with a conflict that is not
//     resolved.
export type GitStatus =
  'modified' | 'added' | 'untracked' | 'deleted' | 'renamed' | 'conflicted';

// One changed file or folder of the workspace. `path` is its path inside the
// workspace. A path with a slash at its end is a folder in which git tracks
// nothing; git reports such a folder once, and not each file inside it.
export type GitEntry = { path: string; status: GitStatus };

// One version of a file, for the diff view.
//   - With `commit`, it is the file as that commit has it. `commit` is the
//     full hash, the hash followed by `^` for the first parent of that
//     commit, or `HEAD`. `path` is then the path from the root of the
//     repository.
//   - With `commit` null, it is the file as it is on disk now. `path` is
//     then the path inside the workspace.
export type GitSide = { commit: string | null; path: string };

// One change of a file: a commit that changed it, or the changes that are
// not committed.
//   - `commit` is the full hash of the commit. It is null for the changes
//     that are not committed; `author` and `summary` are then empty and
//     `time` is 0.
//   - `time` is when the author made the commit, in seconds since the start
//     of 1970 in UTC.
//   - `old` is the version before the change. It is null when the change
//     created the file.
//   - `new` is the version the change made.
export type GitChange = {
  commit: string | null;
  author: string;
  time: number;
  summary: string;
  old: GitSide | null;
  new: GitSide;
};

// The changes of one file, newest first. The changes that are not committed
// come first, when the file has any. `more` is true when the file has more
// commits than the app lists.
export type GitFileHistory = { changes: GitChange[]; more: boolean };

// A run of lines that differ between two versions. The first line of a file
// has the number 1. `oldLines` lines of the old version, starting at line
// `oldStart`, were replaced by `newLines` lines of the new version, starting
// at line `newStart`. The start beside a count of 0 is the line after which
// the lines of the other version belong.
export type GitHunk = {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
};

// Two versions of a file and the lines in which they differ. When `binary`
// or `tooLarge` is true, the versions are not compared: both texts and
// `hunks` are empty.
export type GitFileDiff = {
  oldText: string;
  newText: string;
  hunks: GitHunk[];
  binary: boolean;
  tooLarge: boolean;
};

// One file of a `GitChangeSet`.
//   - `path` is the path of the file as the interface shows it: the path
//     from the workspace folder. A file of the repository that is outside
//     the workspace folder starts with `../`.
//   - `from` is the path the file had before, written like `path`, when the
//     change gave the file another name. Otherwise it is null.
//   - `old` is the version before the change. It is null when the change
//     created the file.
//   - `new` is the version after the change. It is null when the change
//     deleted the file.
//   - `file` is the path inside the workspace at which a file with this
//     name is on disk now, or null when there is none.
//   - `highlighter` is the name of the syntax highlighter for the file, or
//     an empty text when the name of the file says nothing.
export type GitChangedFile = {
  path: string;
  from: string | null;
  status: GitStatus;
  old: GitSide | null;
  new: GitSide | null;
  file: string | null;
  highlighter: string;
};

// A set of changed files: the files of one commit, or the files with
// changes that are not committed.
//   - `commit` is the full hash of the commit. It is null for the changes
//     that are not committed; `author`, `summary` and `body` are then empty
//     and `time` is 0.
//   - `time` is when the author made the commit, in seconds since the start
//     of 1970 in UTC.
//   - `summary` is the first line of the commit message and `body` the rest
//     of it.
//   - `files` are the changed files, ordered by `path`.
export type GitChangeSet = {
  commit: string | null;
  author: string;
  time: number;
  summary: string;
  body: string;
  files: GitChangedFile[];
};

// One commit in the list of commits of the current branch. `merge` is true
// for a commit with more than one parent, which joins two lines of history.
export type GitLogEntry = {
  commit: string;
  author: string;
  time: number;
  summary: string;
  merge: boolean;
};

// A part of the list of commits of the current branch, newest first.
//   - `branch` is the name of the branch that is checked out, or the start
//     of the hash of the commit that is, when no branch is.
//   - `more` is true when the branch has older commits than the last one of
//     `commits`.
export type GitLog = { branch: string; commits: GitLogEntry[]; more: boolean };

export type TreeEntry = {
  name: string;
  relPath: string;
  kind: 'file' | 'dir';
  lang: string | null;
  size: number | null;
};

export type FileInfo = {
  relPath: string;
  name: string;
  lang: string | null;
  highlighter: string;
  bytes: number;
  lines: number | null;
  hash: string | null;
  binary: boolean;
};

export type FileContent = {
  relPath: string;
  text: string;
  truncated: boolean;
  highlighter: string;
};

export type FileHit = { relPath: string; name: string };

export type Changes = { dirs: string[]; paths: string[] };

export type Settings = {
  agent: string | null;
  models: Record<string, string>;
  // How much effort the model spends on thinking. `auto` lets the app choose by
  // the kind of job, and `agent` asks for nothing, so the agent uses its own
  // default.
  effort: 'auto' | 'agent' | 'low' | 'medium' | 'high';
  // The address of each API provider, by provider id, when it is not the
  // provider's usual one.
  apiBaseUrls: Record<string, string>;
  agentPaths: Record<string, string>;
  maxFixIterations: number;
  // Whether a command-line agent may load the user's own setup for it, such as
  // CLAUDE.md files, skills, plugins and hooks. With false, an agent that has
  // `plainArgs` is started with them.
  agentCustomizations: boolean;
  filmLength: 'short' | 'standard' | 'deep';
  soundOnByDefault: boolean;
  basePlaybackSpeed: number;
  externalEditorCommand: string;
  maxCompanionFiles: number;
  // Patterns for files and folders that are never suggested as companions,
  // written like the lines of a `.gitignore` file.
  companionIgnore: string[];
  // The colours of the app's own window. `system` follows the operating system.
  theme: 'system' | 'light' | 'dark';
  // The size of the code in the source view, in pixels: one of the `code`
  // sizes of TEXT_SIZES in state/app.svelte.ts. The text of the sidebar and
  // of the panel on the right grows and shrinks with it.
  codeFontSize: number;
  maxBudgetUsd: number | null;
  layout: Layout;
  // Whether the app looks for a newer version by itself. With false it looks
  // only when the user asks in Settings.
  checkForUpdates: boolean;
  // Whether the source view takes the keys of the Vim editor that move
  // through a file (see lib/vim.ts).
  vimKeys: boolean;
};

// A newer version of the app that the latest release offers. `notes` is the
// text of the release, or null if it has none.
export type UpdateInfo = { version: string; notes: string | null };

// The panels around the editor area as the user left them: which are open, and
// their sizes in pixels. A height of null means the height the app chooses.
// `stepPanelHeight` is the height of the strip of panels under a step-through.
// That strip is drawn by the step-through's own page, and null means the
// height that page starts with.
export type Layout = {
  sidebarOpen: boolean;
  sidebarWidth: number;
  inspectorOpen: boolean;
  inspectorWidth: number;
  dockHeight: number | null;
  libraryOpen: boolean;
  libraryHeight: number | null;
  stepPanelHeight: number | null;
  // The panel on the right of the source view: its width, the share of its
  // height that its upper section has, in percent, and whether the
  // discussion is the upper section in place of the references.
  sourcePanelWidth: number;
  sourceSplit: number;
  sourceSwapped: boolean;
  // How the diff view of a file is laid out. With `diffSplit`, the old
  // version is on the left and the new version on the right; without it,
  // both are in one column. With `diffWholeFile`, every line of the file is
  // shown; without it, the lines that did not change are folded away,
  // except a few around each change.
  diffSplit: boolean;
  diffWholeFile: boolean;
  // With `diffIgnoreWhitespace`, the diff view counts a line whose only
  // changes are in its spaces, tabs or line ending as unchanged.
  diffIgnoreWhitespace: boolean;
  // With `showWhitespace`, the source view and the diff view draw a mark on
  // each space and tab. With `showLineEndings`, they draw a mark at the end
  // of each line that says whether it ends with LF, CRLF or CR.
  showWhitespace: boolean;
  showLineEndings: boolean;
};

// An agent that could run jobs, as found on this machine.
export type AgentInfo = {
  id: string;
  name: string;
  kind: 'cli' | 'api' | 'replay' | string;
  path: string | null;
  version: string | null;
  ok: boolean;
  note: string;
  supportsResume: boolean;
  // True when the agent can run git to read the history of the repository.
  // A question about a change is put only to such an agent.
  readsGit?: boolean;
  verified: boolean;
  // The model jobs use when Settings names none, for agents that have one.
  defaultModel?: string | null;
  // A small, fast model for a short question, for agents that name one.
  quickModel?: string | null;
  // What the user should know about how far this agent can be confined. Empty
  // for an agent that its own permission rules confine to the folder it writes
  // into.
  limits?: string;
  // The arguments that start this agent without the user's own setup for it,
  // and what they keep out of a job, as the end of the sentence "Codjiva
  // starts this agent without ...". Both are empty or missing for an agent
  // that has no such arguments.
  plainArgs?: string[];
  plainNote?: string;
};

// An API provider and what it still needs before it can run a job.
export type ApiProvider = {
  id: string;
  name: string;
  // Where the key in use came from. null means there is no key.
  keySource: 'saved' | 'environment' | null;
  keyOptional: boolean;
  envVars: string[];
  // The model jobs will use. null means the user still has to choose one.
  model: string | null;
  defaultModel: string | null;
  // The address requests go to. null means the user still has to enter one.
  baseUrl: string | null;
  defaultBaseUrl: string | null;
  ok: boolean;
  // What is missing, as a sentence. Empty when nothing is.
  note: string;
};

// One chapter of a film's outline, as the agent plans it before it draws.
export type OutlineChapter = {
  id: string;
  title: string;
  summary: string;
  beats: { t?: number; what: string }[];
  rewind?: boolean;
};
export type Outline = {
  schemaVersion: 1;
  title: string;
  targetSeconds?: number;
  chapters: OutlineChapter[];
};

// One chapter of a finished film: where it starts and how long it runs, in real
// seconds.
export type Chapter = {
  id: string;
  title: string;
  name: string;
  desc: string;
  start: number;
  dur: number;
};

// The element the user pointed at in an artifact, as the artifact describes it.
// `x` and `y` are where the pointer was, and `box` is the element's box, all in
// stage pixels. A film adds the scene on screen, the film time `t` and that
// scene's animation time `sceneT`.
export type PickedElement = {
  x: number;
  y: number;
  selector?: string;
  part?: string;
  text?: string;
  box?: [number, number, number, number];
  scene?: string;
  t?: number;
  sceneT?: number;
};

// What the user said about a version, and what they were looking at.
export type Feedback = {
  text: string;
  time?: number | null;
  chapter?: string | null;
  scene?: string | null;
  sceneTime?: number | null;
  pointAt?: PickedElement | null;
  selected?: string | null;
  // A picture of the frame, as a path relative to the workspace.
  screenshot?: string | null;
};

// One port of an artifact: a point where work crosses the edge of the code it
// explains.
export type Port = {
  id: string;
  dir: 'in' | 'out';
  symbol: string;
  ref: string;
  carries: string;
  kind: string;
  anchor: [number, number] | null;
};

// The ports of one artifact's current version.
export type ArtifactPorts = {
  artifactId: string;
  version: number;
  title: string;
  subject: string[];
  ports: Port[];
};

// A join between an out port of one artifact and an in port of another.
// `strength` is set for a join the app proposed: the same symbol, the same last
// name, or a mention in the line of code.
export type Join = {
  fromArtifact: string;
  fromPort: string;
  toArtifact: string;
  toPort: string;
  symbol: string;
  kind: string;
  carries: string;
  reason: string;
  strength: 'exact' | 'name' | 'line' | null;
};

// One artifact that a pipeline is composed of, under the short key the pipeline
// gives it.
export type Part = { key: string; artifact: string; version: number };

export type JobRequest = {
  kind:
    'visualise' | 'animate' | 'compose' | 'stepthrough' | 'view' | 'feedback';
  // For a view job: which of the four views to make.
  view?: ViewName;
  // The file the artifact explains. Empty for a feedback job, which names a
  // version instead.
  subject: string[];
  companions?: string[];
  instructions?: string;
  // For a film: its target length in real seconds, and an outline the user
  // approved or edited.
  lengthSeconds?: number;
  outline?: Outline | null;
  // For feedback: the version to change and what the user said.
  artifactId?: string;
  baseVersion?: number;
  feedback?: Feedback;
  // For a pipeline: the artifacts to join, in flow order, the confirmed joins,
  // and whether the pipeline is a film instead of a still visual.
  parts?: string[];
  joins?: Join[];
  film?: boolean;
  // The part of the subject file the artifact is about. Without it the
  // artifact is about the whole file.
  scope?: Scope;
  // The id of the discussion the job was started from. The agent then
  // continues that discussion's conversation, or is given its text.
  thread?: string;
};

// A part of one file that a discussion or a visual is about. The Rust side
// is `scope.rs`.
//   - `id` names the scope within its file and never changes.
//   - `symbol` is the name of the definition the scope is anchored to, such
//     as `Queue.Push`. A scope without it is anchored to its lines.
//   - `startLine` and `endLine` are the lines the scope had when it was
//     made, counted from 1, and `textHash` is the hash of their text.
export type Scope = {
  id: string;
  path: string;
  symbol?: string;
  startLine: number;
  endLine: number;
  textHash: string;
};
// Where a scope is in its file now, and how its code compares with the code
// it was made for.
//   - `same`: the same text on the same lines.
//   - `moved`: the same text on other lines.
//   - `changed`: the definition is still there and its text is different.
//   - `lost`: the definition or the text is no longer in the file. The
//     lines are then the ones the scope was made on.
export type ScopeNow = {
  startLine: number;
  endLine: number;
  state: 'same' | 'moved' | 'changed' | 'lost';
};
// What a selection of lines can stand for: the lines themselves, and the
// smallest definition that holds them all, when there is one. `exact` is
// true when the selected lines are exactly that definition.
export type ScopeCandidates = { lines: Scope; symbol?: Scope; exact: boolean };

// Discussions. The Rust side is `threads.rs`.

// A note an answer puts on a visual. `part` is the id of the node it is on,
// for a visual or a view. `time` is the moment it is shown at, in real
// seconds, for a film.
export type Note = {
  id: string;
  artifactId: string;
  part?: string;
  time?: number;
  kind: 'note' | 'flag' | 'emphasis';
  text: string;
};
// A place in the code that an answer names and that exists. `text` is the
// place as the answer writes it, such as `handler.go:42`.
export type AnswerRef = {
  text: string;
  path: string;
  line: number;
  end?: number;
};
// What the user was looking at when they asked: the visual and its version,
// the part selected in it, and the moment and chapter of a film.
export type AskAbout = {
  artifactId?: string;
  version?: number;
  part?: string;
  time?: number;
  chapter?: string;
  lines?: ChangeLines;
};
// Lines of a change that the user selected in the diff view. A line of the
// old version and a line of the new version are counted from 1, each in its
// own version. A selection that holds no line of a version has no numbers
// for that version. `text` is the selected lines as the diff view shows
// them: each with `-` in front when it is only in the old version, `+` when
// it is only in the new version, and a space otherwise.
export type ChangeLines = {
  oldStart?: number;
  oldEnd?: number;
  newStart?: number;
  newEnd?: number;
  text: string;
};
// The change a discussion is about.
//   - With `path`, it is about one file: the difference between the
//     versions `old` and `new` of that file. One of the two is missing for
//     a file the change created or deleted. `path` is the path of the file
//     as the interface shows it.
//   - Without `path`, it is about every file of the change.
// `commit` is the full hash of the commit whose change it is. Without it,
// the change is one of two things: the changes that are not committed, when
// `new` is the file on disk or there is no `path`, or otherwise the
// difference between two versions the user chose.
export type ChangeRef = {
  commit?: string;
  path?: string;
  old?: GitSide;
  new?: GitSide;
};
// One question or one answer. `author` is the name of the person who asked,
// as git knows it, or the name of the agent that answered.
export type ThreadMessage = {
  role: 'user' | 'agent';
  text: string;
  createdAt: string;
  author: string;
  model?: string;
  about?: AskAbout;
  refs?: AnswerRef[];
  notes?: Note[];
};
// One discussion. It is about one of four things.
//   - With `scope`: the part `scope` of the file `path`. `scopeNow` says
//     where the scope is in the file now.
//   - With `artifactId`: the artifact with that id.
//   - With `change`: that change. `path` is then empty.
//   - With none of the three: the whole file `path`.
export type Thread = {
  id: string;
  title: string;
  path: string;
  scope?: Scope;
  artifactId?: string;
  change?: ChangeRef;
  createdAt: string;
  updatedAt: string;
  messages: ThreadMessage[];
  scopeNow?: ScopeNow;
};
// One question. `threadId` names the discussion to add to. Without it a new
// discussion is started: about `scope`, or about `change`, or with `file`
// about the whole file `path`, or else about the artifact in `about`.
export type AskRequest = {
  threadId?: string;
  path: string;
  scope?: Scope;
  change?: ChangeRef;
  file?: boolean;
  text: string;
  about: AskAbout;
};
// What a question reports while its agent works.
//   - `started`: an agent is about to be asked. `continues` is true when it
//     continues an earlier conversation.
//   - `text`: prose from the agent. What it writes after its last use of a
//     tool is its answer.
//   - `tool`: the agent used a tool, for example to read a file.
//   - `notice`: something the user should know.
export type AskEvent =
  | { type: 'started'; agent: string; continues: boolean }
  | { type: 'text'; text: string }
  | { type: 'tool'; name: string; summary: string }
  | { type: 'notice'; text: string };

// How long a job is expected to take, in seconds. Most jobs like it finish
// between `lowSeconds` and `highSeconds`. `samples` is the number of earlier
// jobs on this computer the estimate was corrected with. With 0 it comes from
// the size of the code alone.
export type Estimate = {
  lowSeconds: number;
  highSeconds: number;
  typicalSeconds: number;
  samples: number;
};

// What a Visualise job on a whole folder would have to read.
export type FolderInfo = {
  // The folder, relative to the workspace root, without a trailing slash.
  relPath: string;
  name: string;
  // The code files in the folder and below it.
  files: string[];
  bytes: number;
  // A rough count of the tokens an agent reads for those files.
  estimatedTokens: number;
  // True for a folder big enough to deserve a stronger warning.
  large: boolean;
  // True for a folder too big to be visualised as a whole.
  tooLarge: boolean;
};

// A file suggested as a companion for a film, with the reason.
export type Suggestion = { path: string; why: string; score: number };

// What a set of ignore patterns matches in the open workspace.
export type IgnoreCheck = {
  // How many code files of the workspace the patterns match, and the first few
  // of them.
  matched: number;
  examples: string[];
  // Which of the paths that were asked about match.
  matchedPaths: string[];
  // The patterns that could not be read as a pattern.
  invalid: string[];
};

// Code navigation in the source view. The Rust side is the crate
// `codjiva-nav`. A line is counted from 1. A column is counted from 0 and is
// an index into the line's text as a JavaScript string.

// A range of characters on one line: from `column` up to, but not including,
// `endColumn`.
export type NavSpan = { line: number; column: number; endColumn: number };
// What kind of thing a definition is.
export type NavKind =
  | 'function'
  | 'method'
  | 'class'
  | 'struct'
  | 'interface'
  | 'trait'
  | 'enum'
  | 'type'
  | 'constant'
  | 'variable'
  | 'field'
  | 'enumerator'
  | 'namespace'
  | 'module'
  | 'macro';
// How close a definition is to the place the name was clicked, closest
// first.
//   - `scope`: the name is a parameter or a local variable, and this is the
//     place in the same function that defines it.
//   - `owner`: the code says what the name belongs to, and this definition
//     belongs to that. `sink.write()` names the owner. A name inside a method
//     of a C++ or Java class can belong to that class without anything in
//     front of it.
//   - `inherited`: this definition belongs to something the owner derives
//     from, such as a base class.
//   - `file`: defined in the file the name was clicked in.
//   - `imported`: defined in a file that file imports.
//   - `folder`: defined in another file of the same folder.
//   - `elsewhere`: defined anywhere else in the workspace.
export type NavGroup =
  | 'scope'
  | 'owner'
  | 'inherited'
  | 'file'
  | 'imported'
  | 'folder'
  | 'elsewhere';
// What one occurrence of a name is. `declaration` is a place that announces
// the name without its body, such as a prototype in a C header. `text` means
// the word was found in a file that is not parsed, so nothing is known about
// how it is used there.
export type NavRole =
  'definition' | 'declaration' | 'call' | 'type' | 'use' | 'text';
// One place that defines a name. `text` is the line of code.
export type NavTarget = NavSpan & {
  path: string;
  kind: NavKind;
  container: string | null;
  declaration: boolean;
  group: NavGroup;
  text: string;
};
// What is known about the name at one place of a file.
export type NavLookup = NavSpan & {
  name: string;
  // How the answer was found.
  //   - `scope`: the name is local to a function and its definition was
  //     found exactly.
  //   - `name`: every definition with this name is a candidate, ranked by how
  //     close it is.
  //   - `text`: the file's language is not parsed, so the name was read as a
  //     word of text.
  basis: 'scope' | 'name' | 'text';
  role: NavRole;
  // Every place in the same file where the name means the same thing.
  occurrences: NavSpan[];
  // The places that define the name, best first.
  definitions: NavTarget[];
  // How many entries at the start of `definitions` the code around the name
  // points to. The entries after them only have the same name. Equal to the
  // length of `definitions` when nothing tells them apart.
  likely: number;
  // The type the code gives the name, as written, when the workspace defines
  // that type, and the places that define it. `types` is empty when
  // `typeName` is null.
  typeName: string | null;
  types: NavTarget[];
  // True when the first definition is the one the name can mean, so the
  // interface can go there without asking.
  certain: boolean;
  // True while the workspace is still being indexed.
  indexing: boolean;
};
// One place where a name is used. `text` is the line of code.
export type NavReference = NavSpan & {
  path: string;
  role: NavRole;
  text: string;
};
// The last change of one line of a file, as git knows it.
export interface Blame {
  // False for a line that is changed and not committed. The other fields
  // are then empty, and `time` is 0.
  committed: boolean;
  // The full hash of the commit.
  commit: string;
  // The name of the commit's author.
  author: string;
  // True when the author is the user, by git's `user.email` or `user.name`.
  byUser: boolean;
  // When the commit was made, in seconds since the start of 1970.
  time: number;
  // The first line of the commit message.
  summary: string;
  // The commit message after its first line.
  body: string;
}

// What a search for references reports while it runs: more references, in
// the order they are listed, and at the end how it went. `exact` is true when
// the name is local to a function, so the list is all of its uses and nothing
// else. `truncated` is true when the search stopped at its limit.
export type NavRefsEvent =
  | { type: 'found'; references: NavReference[] }
  | {
      type: 'done';
      total: number;
      files: number;
      exact: boolean;
      truncated: boolean;
    };
// What the user asked to find in the files of the workspace.
//   - `text` is the text to find, or the regular expression when `regex`
//     is true.
//   - With `matchCase` false, capital and small letters count as the same.
//   - With `wholeWord` true, a match must not have a letter, a digit or an
//     underscore directly in front of it or directly after it.
//   - `include` is a list of glob patterns with commas between them, such
//     as `*.go, docs`. When it holds at least one pattern, only the files
//     that one of the patterns matches are searched.
//   - `exclude` is a list of the same kind. A file that one of its patterns
//     matches is not searched, also when a pattern of `include` matches it.
//
// A glob pattern matches at any depth, so `*.go` matches `main.go` and
// `orders/total.go`. A pattern that starts with `./` matches only from the
// root of the workspace. A pattern that matches a folder also matches every
// file below that folder. `file_filter` in `search.rs` of the crate
// codjiva-nav has all the rules.
export type TextQuery = {
  text: string;
  matchCase: boolean;
  wholeWord: boolean;
  regex: boolean;
  include: string;
  exclude: string;
};
// One place where the text of a search stands. `line`, `column` and
// `endColumn` say where it is in the file at `path`. `text` is the line of
// code, and `textColumn` is the column of the first character of the match
// inside `text`. `textColumn` is the same as `column`, except for a very
// long line, of which `text` is only a part.
export type TextHit = NavSpan & {
  path: string;
  text: string;
  textColumn: number;
};
// What a search for text reports while it runs: more matches, in the order
// they are listed, and at the end how it went. `total` is the number of
// matches and `files` the number of files they are in. `truncated` is true
// when the search stopped at its limit.
export type TextSearchEvent =
  | { type: 'found'; hits: TextHit[] }
  | { type: 'done'; total: number; files: number; truncated: boolean };
// A kind of artifact that can be made of one file.
export type FileKind =
  'visual' | 'film' | 'stepthrough' | 'schema' | 'lanes' | 'structure';
// An agent's answer to which kind of artifact suits a file. `ranked` holds
// the kinds, best first, each with one sentence of reason. A kind the agent
// left out is not listed. `sourceHash` is the hash of the file's content when
// the agent was asked.
export type ViewSuggestion = {
  path: string;
  ranked: { kind: FileKind; reason: string }[];
  agent: string;
  model: string | null;
  createdAt: string;
  sourceHash: string;
};
// One definition found by its name.
export type SymbolHit = NavSpan & {
  name: string;
  kind: NavKind;
  container: string | null;
  path: string;
};

// An area of the window, in CSS pixels from the top-left of the page.
export type Rect = { x: number; y: number; width: number; height: number };

export type Violation = {
  path: string;
  change: 'created' | 'modified' | 'deleted';
  tracked: boolean;
};
export type RevertResult = { path: string; reverted: boolean; note: string };

// One element named by a self-test issue: where it is and what it says.
//
// `box` is the element's box in stage pixels, as the viewer sees it. `world` is
// the same box in world pixels, the coordinates the agent wrote in its files.
// An element outside the drawn world, such as the title, has no `world`.
//
// `drawnBy` and `move` are set for an element the agent cannot find in its
// files by the name in `selector`: a label that a part function of the runtime
// wrote, or a marker of a visual. `drawnBy` names the call or the entry that
// draws the element, and `move` says which arguments of that call place it.
export type IssueElement = {
  selector: string;
  text: string;
  box: [number, number, number, number];
  world?: [number, number, number, number];
  drawnBy?: string;
  move?: string;
};
// `overlap` is set on a `text-overlap` issue between two labels of the drawn
// world. It is how far the two labels reach into each other, as
// `[across, down]` in world pixels.
export type Issue = {
  check: string;
  severity: 'error' | 'warning';
  scene?: string;
  t?: number;
  message?: string;
  hint?: string;
  a?: IssueElement;
  b?: IssueElement;
  overlap?: [number, number];
  count?: number;
};
export type BuildProblem = {
  check: string;
  severity: 'error' | 'warning';
  file: string;
  line: number | null;
  message: string;
};
// The combined result of building a version and running its self-test.
export type ValidationReport = {
  ok: boolean;
  built?: boolean;
  build?: BuildProblem[];
  issues: Issue[];
  stats?: unknown;
  duration?: number | null;
};

export type JobEvent =
  | {
      type: 'started';
      jobId: string;
      artifactId: string;
      version: number;
      agent: string;
    }
  | {
      type: 'phase';
      phase: string;
      detail: string | null;
      chapter?: number | null;
      of?: number | null;
    }
  | { type: 'outline'; outline: Outline }
  | { type: 'log'; level: 'info' | 'tool' | 'warn' | 'error'; text: string }
  | { type: 'guard'; violations: Violation[] }
  | { type: 'validation'; report: ValidationReport; iteration: number }
  | {
      type: 'usage';
      costUsd: number | null;
      inputTokens: number;
      outputTokens: number;
    }
  | {
      type: 'result';
      artifactId: string;
      version: number;
      passed: boolean;
      errors: number;
      warnings: number;
    }
  | { type: 'failed'; code: string; message: string }
  | { type: 'cancelled' };

// The four views. A view is drawn by the runtime from data that the agent
// wrote, without coordinates. `schema` shows the data shapes of the code,
// `lanes` who talks to whom in time order, `structure` a data structure in
// memory step by step, and `map` a folder level by level.
export type ViewName = 'schema' | 'lanes' | 'structure' | 'map';
// A step-through is a visual that the viewer can run on an input, one step
// at a time.
export type ArtifactKind =
  'visual' | 'film' | 'pipeline' | 'stepthrough' | ViewName;

export type VersionSummary = {
  version: number;
  createdAt: string;
  passed: boolean;
  errors: number;
  warnings: number;
  instructions: string;
  agent: string;
  model: string | null;
  parent: number | null;
};

export type ArtifactSummary = {
  id: string;
  kind: ArtifactKind;
  title: string;
  subject: string[];
  currentVersion: number;
  versions: VersionSummary[];
  sources: string[];
  stale: boolean;
  staleSources: string[];
  durationSec: number | null;
  ports: Port[];
  // For a pipeline: whether its current version is a visual or a film, and its
  // parts.
  form?: 'visual' | 'film';
  parts?: Part[];
  // For an artifact of a part of a file: that part as the current version
  // recorded it, and where it is in the file now.
  scope?: Scope;
  scopeNow?: ScopeNow;
};

// A place in the code. `end` is the last line when the reference names a
// range of lines and not one line.
export type CodeRef = { path: string; line: number; end?: number };
// Why the code does what a node of a visual or a bubble of a film describes.
// `text` is plain words with identifiers between backticks. `basis` says
// where the reason comes from: "stated" when a comment or a name in the code
// gives it, "inferred" when the agent concluded it from how the code works.
// `refs` are the places in the code that show the reason.
export type Rationale = {
  text: string;
  basis: 'stated' | 'inferred';
  refs: CodeRef[];
};
// One way the work goes on from a part. `to` is the id of another node, or a
// few words when the target is not drawn.
export type NodeTransition = { when: string; to: string };
// Something the code does that a reader would not expect. `example` is an
// input that shows it. `refs` name the lines that make it so.
export type EdgeCase = { text: string; example?: string; refs: CodeRef[] };
// One part of a visual or a step-through that the viewer can select. Besides
// its name and role it carries the detail the inspector shows for it: the
// code behind it (the first entry of `refs`), what it reads and writes, where
// the work goes next, and its edge cases.
export type VisualNode = {
  id: string;
  label: string;
  role: string;
  refs?: CodeRef[];
  rationale?: Rationale;
  select: string[];
  inputs?: string[];
  outputs?: string[];
  transitions?: NodeTransition[];
  edgeCases?: EdgeCase[];
  // What kind of thing the node is, in a view: `struct` or `enum` in a
  // schema, `service` or `thread` in lanes, `file` or `function` on a map.
  kind?: string;
  // In a schema: the fields of the type, in the order of the code.
  fields?: SchemaField[];
  // On a map: the id of the node this one is inside, and the workspace path
  // of the file or folder it stands for.
  parent?: string;
  path?: string;
};
// One field of a type in a schema view. An enum's values are fields without
// a `type`. `key` is true for a field that identifies the record.
export type SchemaField = {
  name: string;
  type?: string;
  note?: string;
  key?: boolean;
  optional?: boolean;
};
// In a schema view: the function `by` reads or writes the field `field` of
// the node `node`, at the place `ref` names as `path:line`.
export type FieldUse = {
  node: string;
  field: string;
  by: string;
  how: 'reads' | 'writes';
  ref: string;
};
// On a map: the node `from` uses the node `to`.
export type MapLink = {
  from: string;
  to: string;
  kind: string;
  label?: string;
};
// What a step-through adds to a visual, as far as the app reads it.
export type Stepper = {
  input: { label: string; hint?: string };
  presets: { label: string; input: string }[];
};
// One chapter of a film as film.json holds it, as far as the app reads it.
export type FilmScene = {
  id: string;
  title: string;
  name?: string;
  bubbles: { kicker: string; html: string; rationale?: Rationale }[];
};

export type Manifest = {
  artifactId: string;
  version: number;
  kind: ArtifactKind;
  title: string;
  subject: string[];
  companions: { path: string; why: string }[];
  sources: Record<string, string>;
  instructions: string;
  agent: {
    kind: string;
    version: string | null;
    model: string | null;
    sessionId: string | null;
  };
  promptVersion: string;
  runtimeVersion: string;
  validation: {
    passed: boolean;
    iterations: number;
    errors: number;
    warnings: number;
  };
  createdAt: string;
  parent?: number;
  costUsd?: number;
  // For a film: its length in seconds and its chapters.
  durationSec?: number;
  chapters?: Chapter[];
  // The user's feedback that produced this version.
  feedback?: string;
  // For a pipeline: its form, its parts in flow order and the joins between
  // them.
  form?: 'visual' | 'film';
  parts?: Part[];
  joins?: Join[];
  // For an artifact of a part of a file: that part.
  scope?: Scope;
};

export type ArtifactDetail = {
  manifest: Manifest;
  // The version's visual.json or film.json.
  definition: {
    title?: string;
    nodes?: VisualNode[];
    // Set for a step-through only.
    stepper?: Stepper;
    // Set for a view: which view it is, and the parts of its data that the
    // inspector shows beside the nodes.
    view?: ViewName;
    uses?: FieldUse[];
    links?: MapLink[];
    layers?: Record<string, string[]>;
    legend?: unknown[];
    // The chapters of a film. A visual has none.
    scenes?: FilmScene[];
  } | null;
  // The agent's analysis of the code, model.json.
  model: Record<string, any> | null;
  validation: ValidationReport | null;
  bytes: number;
};

// What the window is asked to check for a running job: load this version in a
// hidden frame and run its self-test.
export type ValidateRequest = {
  token: string;
  artifactId: string;
  version: number;
};

// An error returned by a command. `code` is stable and may be branched on;
// `message` is a full sentence for the user.
export type AppError = { code: string; message: string; detail?: string };

// Everything the interface can ask the core to do. Two implementations exist:
// one that calls the Tauri commands, and an in-memory one for running the
// interface in a plain browser.
export interface Api {
  appInfo(): Promise<AppInfo>;
  pickFolder(): Promise<string | null>;
  workspaceOpen(path: string): Promise<WorkspaceInfo>;
  workspaceClose(): Promise<void>;
  workspaceRecent(): Promise<RecentWorkspace[]>;
  // The path of the folder that was open when the app last stopped, or null
  // when the user had closed the folder or the folder no longer exists.
  workspaceLast(): Promise<string | null>;
  // The file tabs that were open in the open workspace when it was last
  // used, and keeping the ones that are open now for the next time.
  workspaceSessionGet(): Promise<WorkspaceSession>;
  workspaceSessionSet(session: WorkspaceSession): Promise<void>;
  treeChildren(relPath: string): Promise<TreeEntry[]>;
  fileInfo(relPath: string): Promise<FileInfo>;
  fileRead(relPath: string): Promise<FileContent>;
  // Reads an image file for the viewer. Fails for a file that is not an
  // image, and for an image larger than 20 MB.
  fileImage(relPath: string): Promise<ImageContent>;
  filesSearch(query: string, limit?: number): Promise<FileHit[]>;
  // The paths of the files whose file name is one of `names`, in the order
  // of the paths. Capital and small letters count as the same.
  filesNamed(names: string[]): Promise<string[]>;
  watchDirs(dirs: string[]): Promise<void>;
  storeEnsure(): Promise<StoreStatus>;
  gitignoreAdd(): Promise<StoreStatus>;
  gitignoreKeepTracked(): Promise<StoreStatus>;
  // Stops the .gitignore question for this workspace. It changes neither
  // .gitignore nor `gitignoreChoice`.
  gitignoreStopAsking(): Promise<StoreStatus>;
  settingsGet(): Promise<Settings>;
  settingsSet(settings: Settings): Promise<Settings>;
  openExternal(relPath: string, line?: number): Promise<void>;
  reveal(relPath: string): Promise<void>;
  setFullscreen(on: boolean): Promise<void>;
  // Sets the theme of the window itself. `null` follows the operating system.
  setWindowTheme(theme: 'light' | 'dark' | null): Promise<void>;
  agentsDetect(refresh?: boolean): Promise<AgentInfo[]>;
  apiProviders(): Promise<ApiProvider[]>;
  // Saves a provider's key in the operating system's credential store.
  apiKeySet(providerId: string, key: string): Promise<void>;
  apiKeyClear(providerId: string): Promise<void>;
  // Sends one very small request to the provider. Returns the name of the model
  // that answered.
  apiCheck(providerId: string): Promise<string>;
  // Suggests companion files for a film of this file, best first.
  companionsSuggest(relPath: string): Promise<Suggestion[]>;
  // Reports what the ignore patterns match in the open workspace and which of
  // `paths` they match. Saves nothing.
  companionsIgnoreCheck(
    patterns: string[],
    paths: string[],
  ): Promise<IgnoreCheck>;
  folderInfo(relPath: string): Promise<FolderInfo>;
  // Reads the ports of the given artifacts and proposes joins between them.
  composePropose(
    artifactIds: string[],
  ): Promise<{ parts: ArtifactPorts[]; joins: Join[] }>;
  // Saves a picture of an area of the window for a feedback job. Returns its
  // path relative to the workspace, or null where the app cannot take such a
  // picture.
  feedbackCapture(rect: Rect): Promise<string | null>;
  // Starts a job and returns its id. `onEvent` is called for everything the job
  // does.
  jobStart(
    request: JobRequest,
    onEvent: (event: JobEvent) => void,
  ): Promise<string>;
  // Estimates how long `request` would take if it were started now. Returns
  // null when no agent is available. Nothing is started.
  jobEstimate(request: JobRequest): Promise<Estimate | null>;
  jobCancel(jobId: string): Promise<void>;
  jobValidated(token: string, report: ValidationReport): Promise<void>;
  artifactList(): Promise<ArtifactSummary[]>;
  artifactDetail(id: string, version?: number): Promise<ArtifactDetail>;
  artifactSetCurrent(id: string, version: number): Promise<void>;
  artifactDelete(id: string): Promise<void>;
  // Asks the user where to save, then writes the version's self-contained page
  // there. Returns the chosen path, or null when the user cancelled.
  artifactExport(
    id: string,
    version: number,
    suggestedName: string,
  ): Promise<string | null>;
  artifactOpenInBrowser(id: string, version: number): Promise<void>;
  artifactReveal(id: string, version: number): Promise<void>;
  guardRevert(violations: Violation[]): Promise<RevertResult[]>;
  // Calls `handler` whenever a running job needs a version checked. Returns a
  // function that stops it.
  onValidateRequest(
    handler: (request: ValidateRequest) => void,
  ): Promise<() => void>;
  // Calls `handler` whenever watched folders change on disk. Returns a function
  // that stops it.
  onFsChanged(handler: (changes: Changes) => void): Promise<() => void>;
  // Calls `handler` when the user chooses "Open Folder…" in the File menu of
  // the menu bar, which only macOS has. Returns a function that stops it.
  onMenuOpenFolder(handler: () => void): Promise<() => void>;
  // The address the sandboxed frame loads for a path served by the app, such as
  // `artifact/<id>/<version>`.
  artifactUrl(path: string): string;
  // Asks git for the last change of line `line` of a file, counted from 1.
  // Returns null when git cannot say: the folder is not a repository, git
  // does not track the file, or the file has no such line.
  gitBlame(relPath: string, line: number): Promise<Blame | null>;
  // The changed files of the open workspace, as git reports them. Null when
  // git cannot say, for example for a folder that is not inside a
  // repository.
  gitStatus(): Promise<GitEntry[] | null>;
  // The changes of a file of the workspace, newest first. Null when git
  // cannot say, for example for a folder that is not inside a repository.
  gitFileHistory(relPath: string): Promise<GitFileHistory | null>;
  // The versions `old` and `next` of a file and the lines in which they
  // differ. With `old` null, every line of `next` counts as added. With
  // `next` null, every line of `old` counts as removed. The two are the
  // `old` and the `new` of one entry of `gitFileHistory`, or of one file of
  // a `GitChangeSet`. With `ignoreWhitespace` true, lines that differ only in
  // spaces, tabs or line endings count as unchanged (`git diff -w`).
  gitFileDiff(
    old: GitSide | null,
    next: GitSide | null,
    ignoreWhitespace?: boolean,
  ): Promise<GitFileDiff>;
  // The files the commit with the full hash `commit` changed, with its
  // author and its message.
  gitCommitChanges(commit: string): Promise<GitChangeSet>;
  // The files of the workspace with changes that are not committed. Null
  // when git cannot say, for example for a folder that is not inside a
  // repository.
  gitUncommittedChanges(): Promise<GitChangeSet | null>;
  // At most `limit` commits of the branch that is checked out, newest
  // first, after leaving out the `skip` newest ones. When the workspace is
  // a folder inside the repository, only the commits that changed something
  // in that folder are listed. Null when git cannot say.
  gitLog(skip: number, limit: number): Promise<GitLog | null>;
  // The name of the branch that is checked out, or the start of the hash of
  // the commit that is checked out when no branch is. Null when git cannot
  // say, for example for a folder that is not inside a repository.
  gitBranch(): Promise<string | null>;
  // Says what the name at a place of a file is and where it is defined.
  // `declaration` asks for prototypes before bodies. Returns null when there
  // is no name at that place.
  navLookup(
    relPath: string,
    line: number,
    column: number,
    declaration?: boolean,
  ): Promise<NavLookup | null>;
  // Searches for the uses of the name at a place of a file. `onEvent` is
  // called as they are found. The promise resolves when the search has ended.
  // Starting another search, or calling `navCancel`, ends a running one early.
  navReferences(
    relPath: string,
    line: number,
    column: number,
    onEvent: (event: NavRefsEvent) => void,
  ): Promise<void>;
  navCancel(): Promise<void>;
  // Lists definitions whose name contains `query`, best first.
  navSymbols(query: string, limit?: number): Promise<SymbolHit[]>;
  // Asks the core to look for files that changed since navigation last read
  // them.
  navRefresh(): Promise<void>;
  // Searches the files of the workspace for what `query` describes.
  // `onEvent` is called as matches are found. The promise resolves when the
  // search has ended. Starting another search, or calling
  // `textSearchCancel`, ends a running one early.
  //
  // The promise is rejected with the code `bad_pattern` when the query is a
  // regular expression that cannot be read. It is rejected with the code
  // `bad_glob` when a glob pattern of `query.include` or `query.exclude`
  // cannot be read. The message of either error names the mistake.
  textSearch(
    query: TextQuery,
    onEvent: (event: TextSearchEvent) => void,
  ): Promise<void>;
  textSearchCancel(): Promise<void>;
  // The kept answer to which kind of artifact suits a file, or null when the
  // agent was never asked about the file as it is now.
  suggestCached(relPath: string): Promise<ViewSuggestion | null>;
  // Asks the agent which kind of artifact suits a file. The promise resolves
  // when the agent has answered, which takes a few seconds or more.
  suggestViews(relPath: string): Promise<ViewSuggestion>;
  // Every discussion of the open workspace, the one that was added to last
  // first.
  threadList(): Promise<Thread[]>;
  // Puts one question to the agent. The promise resolves with the
  // discussion, with the question and the answer added, when the agent has
  // answered. `onEvent` is called with what the agent does meanwhile.
  // `askId` is a name the caller chooses for the question. Passing it to
  // `jobCancel` stops the question, and the promise is then rejected with
  // the code `cancelled`.
  threadAsk(
    request: AskRequest,
    askId: string,
    onEvent: (event: AskEvent) => void,
  ): Promise<Thread>;
  // Deletes a discussion, and with it the notes its answers put on visuals.
  threadDelete(id: string): Promise<void>;
  // Works out what lines `startLine` to `endLine` of a file can stand for.
  scopeForSelection(
    relPath: string,
    startLine: number,
    endLine: number,
  ): Promise<ScopeCandidates>;
  // Builds a version of an artifact again with the runtime of this app, as a
  // new version, without an agent. Returns the number of the new version.
  // The promise is rejected, and nothing is kept, when the new page does not
  // pass its checks.
  artifactRebuild(id: string, version: number): Promise<number>;
  // Asks the latest release on GitHub whether it is newer than this app.
  // Returns that version, or null if this app is the newest.
  updateCheck(): Promise<UpdateInfo | null>;
  // Downloads the version `updateCheck` found, checks its signature and
  // installs it. `onProgress` is called with the share of the download that
  // has arrived, from 0 to 100. The new version runs after `relaunch`.
  updateInstall(onProgress: (percent: number) => void): Promise<void>;
  // Restarts the app.
  relaunch(): Promise<void>;
  // Opens the page of the latest release in the user's browser.
  openReleases(): Promise<void>;
}
