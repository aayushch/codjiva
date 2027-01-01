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

// The folder that is open. For a folder on a remote machine, `machine` is
// what the user would type after the command `ssh`, `address` is the text
// that names the folder in the list of recent folders, and `status` is the
// state of the connection. `root` is then a path on that machine.
export type WorkspaceInfo = {
  root: string;
  name: string;
  store: StoreStatus;
  machine?: string;
  address?: string;
  status?: RemoteStatus;
};

// The state of the connection to a remote machine.
//   - 'connected': `survives` is false when the machine ends everything that
//     runs there as soon as the connection is lost.
//   - 'reconnecting': the connection was lost, and the app makes a new one by
//     itself. Calls wait until it is there.
//   - 'needsUser': a new connection needs something from the user, such as a
//     password. `why` is what `ssh` said.
//   - 'ended': there is no connection, and what ran on the machine is gone.
export type RemoteStatus =
  | { state: 'connecting' }
  | { state: 'connected'; survives: boolean }
  | { state: 'reconnecting' }
  | { state: 'needsUser'; why: string }
  | { state: 'ended'; why: string };

// A question of the program `ssh`. `text` is in its words, such as
// "ada@build's password:". `kind` is 'confirm' for a question with the
// answers yes and no, 'none' for a text that needs no answer, such as that a
// security key has to be touched, and otherwise empty. `token` names the
// question in the answer.
export type RemoteQuestion = { token: string; text: string; kind: string };

// The folders in one folder of a remote machine. `path` is its full path,
// `address` the text that names it for `workspaceOpen`, and `parent` the
// path of the folder it is in, or null for `/`.
export type RemoteFolders = {
  path: string;
  address: string;
  parent: string | null;
  names: string[];
};

export type RecentWorkspace = { path: string; name: string; openedAt: string };

// One file tab of a workspace, as it is remembered between two openings of
// the folder. `path` is what the tab stands for, `view` is the view of it
// that was showing, such as `visual` or `source`, and `line` is the line the
// source view was at, or null. `side` is 1 for a tab of the second side of a
// split editor area. `top` is the first line that was in view in the text of
// the file.
export type SessionTab = {
  path: string;
  view: string;
  line: number | null;
  colour?: string | null;
  side?: number | null;
  top?: number | null;
};

// How the editor area of a workspace was split.
//   - `way` says where the second side was: 'right' or 'down'.
//   - `share` is the share of the first side, in percent.
//   - `beside` is the `path` of the tab that was on screen on the side that
//     did not have the focus.
export type SessionSplit = {
  way: string;
  share: number;
  beside: string | null;
};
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
// `pinnedThreads` are the ids of the discussions the user pinned (see
// `pinnedThreads` in lib/state/app.svelte.ts).
//
// `trail` is the code trail of the workspace (the type `Trail` in
// lib/trail.ts), or null for a workspace that has none. It has the type
// `unknown` because the core returns whatever the settings file holds for
// it. `trailFromSaved` in lib/trail.ts checks it before the app uses it.
//
// `logFiles` are the files the user told the app to treat as logs, by their
// path inside the workspace (see `logFiles` in lib/state/app.svelte.ts).
//
// `split` is null while the editor area is not split.
export type WorkspaceSession = {
  openFiles: SessionTab[];
  selected: string | null;
  split?: SessionSplit | null;
  bookmarks: Record<string, Bookmark[]>;
  pins: Record<string, Bookmark[]>;
  pinnedThreads: string[];
  logFiles: string[];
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
//
// `words` says which parts of the changed lines differ, when they were
// asked for (see `GitWords`). Otherwise it is null.
export type GitFileDiff = {
  oldText: string;
  newText: string;
  hunks: GitHunk[];
  binary: boolean;
  tooLarge: boolean;
  words: GitWords | null;
};

// The parts of the changed lines of a file that differ between its two
// versions. `old` holds the parts of the old version that the new version
// does not have, and `new` the parts of the new version that the old
// version does not have.
//
// Each list holds three numbers for every part: the line, counted from 1,
// the column of the part's first character and the column after its last
// character, both counted from 0. The parts are in the order of the file,
// and no two parts of a line touch or overlap.
//
// Only a run of changed lines that has lines in both versions has parts.
// A run whose two versions are very different has none (see `EDITS_MAX`
// in crates/codjiva-core/src/word_diff.rs).
export type GitWords = { old: number[]; new: number[] };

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

// One branch of the repository, in the Branches tab of the sidebar.
//   - `refname` is the full name git has for the branch, such as
//     `refs/heads/main` or `refs/remotes/origin/main`. The commands that
//     compare two branches and switch to a branch take this name.
//   - `name` is the name the interface shows: `main` for a local branch,
//     and `origin/main` for a remote-tracking branch.
//   - `remote` is true for a remote-tracking branch, which is the copy this
//     repository keeps of a branch of another repository.
//   - `current` is true for the branch that is checked out.
//   - `commit`, `time`, `author` and `summary` describe the newest commit
//     of the branch: its full hash, when it was committed in seconds since
//     the start of 1970 in UTC, its author and the first line of its
//     message.
export type GitBranch = {
  refname: string;
  name: string;
  remote: boolean;
  current: boolean;
  commit: string;
  time: number;
  author: string;
  summary: string;
};

// One of the two branches of a `GitComparison`: its full name, the name
// the interface shows, and the full hash of the newest commit it had when
// the two branches were compared.
export type GitBranchTip = { refname: string; name: string; commit: string };

// The files that differ between two branches.
//   - `base` is the branch the files are compared from. In a pull request
//     it is the branch that is merged into.
//   - `head` is the branch the files are compared to. Its version of a file
//     is the new version. In a pull request it is the branch that is
//     merged.
//   - `sinceSplit` is false when the newest commits of the two branches
//     are compared as they are. It is true when only what `head` changed
//     since the two branches parted is listed, as a pull request of `head`
//     into `base` shows it.
//   - `from` is the full hash of the commit the old version of every file
//     is read from: the newest commit of `base`, or with `sinceSplit` the
//     commit at which the two branches parted.
//   - `files` are the files that differ, ordered by `path`. A file that
//     only the new version has counts as added, and a file that only the
//     old version has counts as deleted.
export type GitComparison = {
  base: GitBranchTip;
  head: GitBranchTip;
  sinceSplit: boolean;
  from: string;
  files: GitChangedFile[];
};

export type TreeEntry = {
  name: string;
  relPath: string;
  kind: 'file' | 'dir';
  lang: string | null;
  size: number | null;
  // True for a file or folder that an ignore file such as `.gitignore` leaves
  // out. The tree gets such an entry only when it asks for ignored entries.
  ignored: boolean;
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

// The text of a file as one piece (`fileRead`).
//   - `truncated` is true when the file is longer than `text`.
//   - `highlighter` is the app's id for the file's language, or "".
//   - `stamp` names the bytes of the file. Two reads give the same stamp
//     exactly when the file has the same bytes, and `fileSave` takes it as
//     its `base`. It is null when `text` is not exactly the content of the
//     file: for a file that was cut, and for a file with bytes that are
//     not valid UTF-8. Such a file cannot be changed in the source view.
export type FileContent = {
  relPath: string;
  text: string;
  truncated: boolean;
  highlighter: string;
  stamp: string | null;
};

// What the source view knows of a large file before it reads chunks of it
// (see LargeSourceView.svelte). A chunk is a run of whole lines of the file
// that is at most 2 MiB long.
//   - `highlighter` is the app's id for the file's language, or "".
//   - `bytes` is the size of the file.
//   - `lines` is how many lines the file has. It is at least 1.
//   - `stamp` is a text that stays the same while the file is only added
//     to at its end, as a log file is, and is another one once the file
//     changed in any other way. Every answer about the file carries it.
//     With the same stamp and more `bytes`, the file has grown: the chunks
//     the view holds are still right, and only the last of them can have
//     become longer. With another stamp, nothing the view holds of the
//     file is right any more.
//   - `chunks` has one entry for each chunk of the file: the number of the
//     chunk's first line, counted from 0.
//   - `finalFeed` is true when the last line of the file ends with a line
//     feed.
export type LinesInfo = {
  relPath: string;
  highlighter: string;
  bytes: number;
  lines: number;
  stamp: string;
  chunks: number[];
  finalFeed: boolean;
};

// One part of the changed text of a large file, as `fileSavePieces` takes
// it. The parts are written one after the other.
//   - 'file' is lines of the file as it is on disk: `lines` lines from the
//     line `first` on, with lines counted from 0. Their bytes are copied
//     as they are, with their line breaks. With `bare` true, the line
//     break of the last of these lines is left out.
//   - 'text' is text that is written as it is. It holds the line breaks
//     of its lines.
export type SavePiece =
  | { kind: 'file'; first: number; lines: number; bare: boolean }
  | { kind: 'text'; text: string };

// One chunk of a large file, as one text.
//   - `chunk` is the number of the chunk, counted from 0.
//   - `text` is the lines of the chunk with their line endings, as they are
//     in the file.
//   - `cut` has the numbers, counted from 1, of the lines that are longer
//     than a chunk. `text` holds only the start of each.
//   - `start` is the byte of the file at which `text` starts: the start
//     of the chunk, unless the chunk was asked for from a later byte.
//   - `end` is the byte of the file after the last byte of the chunk.
//   - `tail` is the byte of the file at which the last line of `text`
//     starts when that line has no line feed yet, and `end` when `text`
//     ends with a line feed. A chunk that has grown is asked for from
//     this byte (`fileChunk` with `from`), and the answer then has only
//     the lines that are new or longer.
export type FileChunk = {
  stamp: string;
  chunk: number;
  text: string;
  cut: number[];
  start: number;
  end: number;
  tail: number;
};

// What a search of a whole large file found: how many places each chunk
// holds. The places themselves are asked for one chunk at a time
// (`fileFindChunk`).
//   - `total` is how many places the file holds. At most 5000 are counted
//     for one chunk.
//   - `capped` is true when some chunk holds more than 5000 places, so the
//     file holds more than `total`.
//   - `superseded` is true when a later search was started before this one
//     was done. The summary then holds nothing.
//   - `chunks` lists every chunk that holds a place, in the order of the
//     file, as the number of the chunk and how many places it holds.
//   - `ticks` are the marks for the right edge of the view, at most 2000.
//     Each has the line of a place and the position of that place among
//     all the places of the file, counted from 0.
export type FindSummary = {
  stamp: string;
  total: number;
  capped: boolean;
  superseded: boolean;
  chunks: [number, number][];
  ticks: { line: number; index: number }[];
};

// The places a search found in one chunk, in the order of the file.
export type ChunkMatches = { stamp: string; matches: NavSpan[] };

export type FileHit = { relPath: string; name: string };

// One report of changes on disk in the folders the core watches.
//   - `dirs` are the folders in which something changed, and `paths` the
//     files and folders that changed.
//   - `entriesChanged` is true when a file or folder was added, removed or
//     renamed, and false when only the content of files changed.
//   - `git` is true when one of `paths` is a file that git does not ignore,
//     so that git may report other changed files now.
export type Changes = {
  dirs: string[];
  paths: string[];
  entriesChanged: boolean;
  git: boolean;
};

// What the core says happened to a log file since the source view was told
// of it last (`fileFollow`).
//   - 'same': the file is as it was.
//   - 'grew': the file was only added to at its end. `info` is what
//     `fileOpen` would answer for it now, with the stamp it had.
//   - 'rewritten': the file changed in another way than by being added to.
//     The core has not read it again.
//   - 'gone': the file is not there any more.
//   - 'unknown': the core no longer has what it knew of the file, so it
//     cannot say. The view opens the file again.
// `info` is set only for 'grew'.
export type FollowedLines = {
  state: 'same' | 'grew' | 'rewritten' | 'gone' | 'unknown';
  info: LinesInfo | null;
};

// The event for a change of the log file the source view follows
// (`fileWatch`): the path of the file inside the workspace, and whether
// the file is gone.
export type FileChanged = { relPath: string; gone: boolean };

// Line syntax: colours for the lines of a file the user treats as a log.
// A syntax is a file of rules. Each rule has a pattern and a style, and
// the lines and the places in lines that the pattern matches are drawn in
// that style. `resources/syntax/levels.toml` is an example of such a file,
// and `crates/codjiva-core/src/syntax.rs` describes the notation.

// How what one rule matched is drawn.
//   - `name` says what the rule is for.
//   - `style` is one of the names of LINE_STYLES in line-paint.ts, or a
//     colour such as "#ff8800".
//   - `fill` gives the line or the place a pale background in the colour.
//   - `line` is true for a rule that paints whole lines, and false for a
//     rule that paints places inside lines.
export type Paint = {
  name: string;
  style: string;
  bold: boolean;
  italic: boolean;
  underline: boolean;
  fill: boolean;
  line: boolean;
};

// One syntax, as the lists of the interface show it.
//   - `id` is the name of its file without ".toml".
//   - `name` is the name the file gives itself, or `id`.
//   - `builtin` is true for a syntax that ships with the app and that the
//     user has no file of their own for.
//   - `ships` is true when a syntax of this id ships with the app, also
//     when the user has a file of their own for it.
//   - `paints` are the rules that can be used, in the order of the file. A
//     rule has the number of its place in this list plus 1.
//   - `problems` has one sentence for each thing in the file that cannot
//     be used.
//   - `hasRecord` is true when the file also says how the lines of the log
//     are read as records, for the table of the log view.
//   - `version` is another text whenever the file changed.
export type SyntaxInfo = {
  id: string;
  name: string;
  builtin: boolean;
  ships: boolean;
  paints: Paint[];
  problems: string[];
  hasRecord: boolean;
  version: string;
};

// One line of the list that says which file gets which syntax.
//   - `pattern` names files. The full path of a file names that file. A
//     pattern with a "/" is compared with the path of a file inside its
//     workspace, and any other pattern with the name of a file. "*" stands
//     for any characters.
//   - `syntax` is the id of the syntax.
//   - `force` is true when the syntax also replaces the colours of a file
//     whose language the app colours by itself.
export type Association = { pattern: string; syntax: string; force: boolean };

// The text of a syntax file. `builtin` is true when it is the text that
// ships with the app.
export type SyntaxText = { text: string; builtin: boolean };

// What a text says as a syntax, before it is saved (`syntaxCheck`).
export type SyntaxCheck = { name: string; paints: Paint[]; problems: string[] };

// What of a log file is sent to the agent that writes a syntax for it
// (`syntaxSample`): how many lines of the file are in `text`, how many
// bytes `text` has, and the text itself.
export type SyntaxSample = { lines: number; bytes: number; text: string };

// The syntax an agent wrote for a log file (`syntaxGenerate`), or the
// syntax an agent changed (`syntaxRefine`).
//   - `text` is the text of the syntax file, `name` the name it gives
//     itself, and `paints` its rules that can be used.
//   - `problems` has one sentence for each thing that does not fit the
//     log.
//   - The app tried the syntax on `tried` lines of the log. A rule
//     colours `coloured` of them. `entries` of them start an entry, and
//     the syntax divides `divided` of these into fields.
//   - `corrected` is true when the agent was told what did not fit and
//     wrote the file a second time.
export type SyntaxDraft = {
  text: string;
  name: string;
  paints: Paint[];
  problems: string[];
  tried: number;
  coloured: number;
  entries: number;
  divided: number;
  corrected: boolean;
};

// What is known about a command whose output is written to a file for
// the log view (`logCommandStatus`): the command as the user typed it,
// whether it still runs, and its exit code when it ended with one.
export type CommandStatus = {
  command: string;
  running: boolean;
  code: number | null;
};

// A command whose output the log view follows has ended
// (`onLogCommandEnded`). `relPath` is the file its output was written to.
export type CommandEnded = { relPath: string; code: number | null };

// What `terminalOpen` answers: the number the other terminal calls name
// the terminal by, and the name of its shell, such as `zsh` or `pwsh`.
export type TerminalOpened = { id: number; shell: string };

// What a terminal gives to the interface (`terminalOpen`).
//   - `data` is what the shell printed, as bytes of UTF-8 text with the
//     control codes of a terminal in it. A character of several bytes can
//     be cut between two pieces.
//   - `exit` says the shell has ended, with its exit code. The code is
//     null when a signal ended the shell. Nothing follows it.
export type TerminalOutput = { data: Uint8Array } | { exit: number | null };

// Which syntax one file gets: the full path of the file, and the line of
// the list of associations that applies to it, or null when none does.
export type SyntaxOf = { path: string; association: Association | null };

// What the filter of the log view looks for.
//   - `query` is a text, or a pattern when `regex` is true. The pattern
//     is in the notation of the `regex` crate of Rust, which reads most
//     of what other programs call a regular expression.
//   - Capital and small letters count as the same unless `matchCase` is
//     true.
//   - With `invert`, the lines that do not match are shown.
//   - With kinds in `levels`, only the lines that the syntax of the file
//     paints as one of those kinds are shown: 'error' for a rule with
//     the style error, and 'warn' for a rule with the style warn. A line
//     that goes on with an entry of the log above it has the kind of
//     that entry. `query` is then looked for in those lines only, and an
//     empty `query` shows all of them.
export type FilterSpec = {
  query: string;
  regex: boolean;
  matchCase: boolean;
  invert: boolean;
  levels: ('error' | 'warn')[];
};

// What the log view learns when it filters a file (`fileFilter`).
//   - `total` is how many lines the filter shows, and `lines` how many
//     lines the file has.
//   - `done` is false when the filter was stopped because a later one was
//     started. The view then waits for the answer of the later one.
export type FilterSummary = {
  stamp: string;
  total: number;
  lines: number;
  done: boolean;
};

// One line the filter shows (`fileFilterRows`).
//   - `line` is the number of the line in the file, counted from 1.
//   - `text` is the line without its line feed.
//   - `spans` are the places of the line that match: the column of the
//     first character of each and the column after its last.
//   - `rule` and `paint` are set when a syntax was named. `rule` is the
//     number of the rule that gives the line its style, or 0. `paint` has
//     the places inside the line that rules paint: the column of the
//     first character, the column after the last, and the number of the
//     rule.
export type FilterRow = {
  line: number;
  text: string;
  spans: [number, number][];
  rule: number;
  paint: [number, number, number][];
};

// Where in a file the lines are that a syntax paints as errors and as
// warnings (`fileMarks`), for the marks at the right edge of the log view.
//   - `errors` and `warnings` are how many lines there are of each.
//   - The file is divided into MARK_PARTS parts of the same number of
//     lines (see line-paint.ts). `parts` has the parts that hold such a
//     line: the number of the part, counted from 0, and the kind of its
//     mark. A part with errors and warnings has the mark of an error.
//   - `rules` has, for each rule of the syntax that can be used
//     (`SyntaxInfo.paints`) and in their order, how many lines have the
//     style of that rule.
//   - `lastError` and `lastWarning` are the numbers of the last line of
//     each kind, counted from 1, or null when there is none.
//   - `done` is false when the reading was stopped because a later one
//     was started.
export type LogMarks = {
  stamp: string;
  version: string;
  errors: number;
  warnings: number;
  parts: [number, 'error' | 'warn'][];
  rules: number[];
  lastError: number | null;
  lastWarning: number | null;
  done: boolean;
};

// What one field holds in the entries of a log (`logFields`).
//   - `count` entries have a value in the field, and `missing` have none.
//   - `distinct` is how many different values there are. It is null for a
//     field with more than 10,000 different values, such as the text of
//     a message. The core counts such a field without keeping its values,
//     and `top` is then empty.
//   - `top` has the values that most entries have, with the number of
//     entries, the most frequent first.
//   - `numbers` is set when at least one value reads as a number: how
//     many do, the least, the greatest and the mean. A field of the type
//     'time' has them in milliseconds since 1970.
export type FieldInfo = {
  name: string;
  type: TableColumn['type'];
  count: number;
  missing: number;
  distinct: number | null;
  top: [string, number][];
  numbers: { count: number; min: number; max: number; mean: number } | null;
};

// What the fields of a log hold (`logFields`). `lines` lines of the file
// were read, and they hold `entries` entries. `problems` has one sentence
// for each thing in the `record` part of the syntax that cannot be used.
// `done` is false when the reading was stopped because a later one was
// started.
export type LogFields = {
  stamp: string;
  version: string;
  lines: number;
  entries: number;
  fields: FieldInfo[];
  problems: string[];
  done: boolean;
};

// When the first and the last entry of a log were written (`logSpan`).
//   - `field` is the name of the field the times are read from, or null
//     when no field of the first entry reads as a point in time.
//   - `first` and `last` are the values of that field as they are
//     written in the log.
//   - `firstMs` and `lastMs` are the same points in time in milliseconds
//     since 1970, or null for a value that cannot be read as one.
export type LogSpan = {
  field: string | null;
  first: string | null;
  last: string | null;
  firstMs: number | null;
  lastMs: number | null;
};

// A watch: a pattern the app looks for in one log file, also while the
// file is not on screen.
//   - `id` is a name the interface chooses. No two watches of one file
//     have the same.
//   - `name` is what the user calls the watch.
//   - `query` is a text, or a pattern when `regex` is true, as in
//     `FilterSpec`. Capital and small letters count as the same unless
//     `matchCase` is true.
export type WatchSpec = {
  id: string;
  name: string;
  query: string;
  regex: boolean;
  matchCase: boolean;
};

// What a watch found so far.
//   - `total` lines of the file hold a match, of the lines that were
//     read.
//   - `fresh` of those lines were written after the user last looked at
//     the watch (`watchSeen`), or after the watch was made.
//   - `lastLine` is the number of the last line with a match, counted
//     from 1, and `lastText` its text, of which at most the first 300
//     characters are kept. Both are null when no line matched.
//   - `reading` is true while a part of the file is not read yet.
//   - `problem` says why the pattern cannot be used, or is null.
export type WatchState = WatchSpec & {
  total: number;
  fresh: number;
  lastLine: number | null;
  lastText: string | null;
  reading: boolean;
  problem: string | null;
};

// The watches of one file. `relPath` is its path inside the workspace.
export type FileWatches = { relPath: string; watches: WatchState[] };

// The table of the log view. It shows the entries of a log as rows and
// their fields as columns. The `record` part of the syntax of the file
// says how a line is divided into fields
// (`crates/codjiva-core/src/records.rs` describes it).
//
// A table is a picture of the file at one moment: it covers the lines the
// file had when `tableOpen` was called, and does not change while the
// file grows.

// One column of a table. With the type 'auto', a value is compared as a
// number when it reads as one and as text otherwise. A column of the type
// 'time' holds points in time.
export type TableColumn = {
  name: string;
  type: 'auto' | 'text' | 'number' | 'time';
};

// What the interface learns when it opens a table (`tableOpen`).
//   - `rows` is how many rows the table has, and `lines` how many lines
//     of the file they cover.
//   - `problems` has one sentence for each thing in the `record` part of
//     the syntax that cannot be used.
export type TableInfo = {
  stamp: string;
  version: string;
  rows: number;
  lines: number;
  columns: TableColumn[];
  problems: string[];
};

// How a filter of a table compares the value of a row with its own.
//   - 'is' and 'isNot': the value is, or is not, exactly the text.
//   - 'contains' and 'excludes': the value holds the text, or does not.
//     Capital and small letters count as the same.
//   - 'greater' and 'less': two values that read as numbers are compared
//     as numbers, and two texts by their letters.
export type TableOp =
  'is' | 'isNot' | 'contains' | 'excludes' | 'greater' | 'less';
// One filter of a table. `column` is the index of the column in
// `TableInfo.columns`.
export type TableFilter = { column: number; op: TableOp; value: string };

// Which rows of a table are shown, and in which order.
//   - `sort` orders the rows by a column. Without it they are in the
//     order of the file.
//   - A row is shown when every filter lets it through.
//   - With `search`, a row is shown only when its first line holds that
//     text.
export type TableView = {
  sort: { column: number; descending: boolean } | null;
  filters: TableFilter[];
  search: string;
};

// One row of a table.
//   - `row` is the number of the row in the table without filters and in
//     the order of the file, counted from 0.
//   - `line` is the number of its first line in the file, counted from 1.
//   - `more` is how many more lines the entry of the log has.
//   - `cells` has the value of each column, empty where there is none.
export type TableRow = {
  row: number;
  line: number;
  more: number;
  cells: string[];
};

// Some rows of a view of a table (`tableRows`). `total` is how many rows
// the view shows. `done` is false when the reading was stopped because a
// later one was started.
export type TablePage = { total: number; rows: TableRow[]; done: boolean };

// What a column holds in the rows of a view (`tableStats`).
//   - `count` rows have a value, and `missing` rows have none.
//   - `distinct` is how many different values there are.
//   - `top` has the values that most rows have, with the number of rows.
//   - `numbers` is set when at least one value reads as a number: how
//     many do, the least, the greatest, the mean, and the values that 50,
//     95 and 99 of 100 values are not greater than. A column of the type
//     'time' has them in milliseconds since 1970.
export type ColumnStats = {
  count: number;
  missing: number;
  distinct: number;
  top: [string, number][];
  numbers: {
    count: number;
    min: number;
    max: number;
    mean: number;
    p50: number;
    p95: number;
    p99: number;
  } | null;
  done: boolean;
};

// One entry of the log with all its lines (`tableRecord`).
export type TableRecord = { line: number; text: string };

// What the rules of a syntax match in a chunk of a file (`filePaint`).
//   - `stamp` is the stamp of the file, and `version` that of the syntax.
//   - `start` is the byte of the file at which the painted lines start,
//     and `tail` the byte from which the chunk is asked for when the file
//     has grown, as in FileChunk.
//   - `complete` is how many of the painted lines end with a line feed.
//   - `lines` has the number of the rule that gives each line its style,
//     or 0 for none.
//   - `spans` has the places inside lines, ordered by line and column: the
//     index of the line in `lines`, the column of the first character, the
//     column after the last, and the number of the rule. No two places of
//     a line overlap.
export type PaintedChunk = {
  stamp: string;
  version: string;
  chunk: number;
  start: number;
  tail: number;
  complete: number;
  lines: number[];
  spans: [number, number, number, number][];
};

// A thin vertical line that the source view and the diff view draw behind
// the code, to show where a column is.
//   - `column` is the number of characters of code the line is drawn after,
//     for example 80. With 0, no line is drawn.
//   - `style` is how the line is drawn: without gaps, as short strokes, or as
//     dots.
//   - `colour` is one of TAB_COLOURS in lib/tabs.ts. With null, the line has
//     the colour of the app's own borders.
export type Margin = {
  column: number;
  style: 'solid' | 'broken' | 'dotted';
  colour: string | null;
};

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
  // How many hours terminals, commands and jobs go on on a remote machine
  // after the connection to it was lost. With 0 they end at once.
  remoteKeepHours: number;
  // Whether a command-line agent may load the user's own setup for it, such as
  // CLAUDE.md files, skills, plugins and hooks. With false, an agent that has
  // `plainArgs` is started with them.
  agentCustomizations: boolean;
  filmLength: 'short' | 'standard' | 'deep';
  soundOnByDefault: boolean;
  basePlaybackSpeed: number;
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
  // Whether the file tree also lists the files and folders that an ignore
  // file such as `.gitignore` leaves out.
  showIgnoredFiles: boolean;
  // How the two columns of the diff view scroll up and down. With true both
  // columns are inside one scrolling element. With false each column is a
  // scrolling element of its own (see DiffView.svelte).
  diffScrollAsOne: boolean;
  // The colours of removed and added lines in the diff view. With
  // 'red-green' removed lines are red and added lines are green. With
  // 'blue-orange' removed lines are orange and added lines are blue, which
  // people who see red and green alike can tell apart.
  diffColours: 'red-green' | 'blue-orange';
  // The line break the source view writes when it saves a file whose own
  // lines do not decide it: a file with both kinds of line break, or with
  // none. 'git' asks git (see `gitLineEnding`), 'lf' is a line feed and
  // 'crlf' a carriage return and a line feed.
  lineEnding: 'git' | 'lf' | 'crlf';
  // Whether the Tab key of the source view puts in the indentation the
  // file itself uses. With true, `indentWith` and `tabSize` are used only
  // for a file without an indented line. With false they are used for
  // every file.
  detectIndent: boolean;
  // What the Tab key puts in: `tabSize` spaces, or one tab character.
  indentWith: 'spaces' | 'tabs';
  // How many characters apart the tab stops of a line of code are, which
  // is how wide a tab character is drawn at the start of a line: one of
  // TAB_SIZES in lib/whitespace.ts.
  tabSize: number;
  // Whether a save in the source view first removes the spaces and tabs
  // at the end of every line of the file.
  trimTrailingWhitespace: boolean;
  // The margin lines of the source view and the diff view. Settings offers
  // up to MOST_MARGINS of them (lib/whitespace.ts).
  margins: Margin[];
  // The families of languages whose files are formatted by their
  // formatter program when the user saves one in the source view with
  // Command or Control and S (see `FormatterFamily`). Empty until the
  // user turns that on for a language in Settings.
  formatOnSave: LspFamily[];
  // The formatter the user picked for a family that has more than one
  // installed, by the family: `ruff` or `black` for `python`. A family
  // without an entry uses the first formatter that is installed.
  formatters: Partial<Record<LspFamily, string>>;
};

// A newer version of the app that the latest release offers. `notes` is the
// text of the release, or null if it has none. `installEndsApp` is true
// when installing the version ends the app at once, without a restart the
// user asks for. The installer on Windows works that way.
export type UpdateInfo = {
  version: string;
  notes: string | null;
  installEndsApp: boolean;
};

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
  // With `sourceOutline`, the section that lists the definitions and uses
  // of the selected name shows the outline of the file in their place.
  sourcePanelWidth: number;
  sourceSplit: number;
  sourceSwapped: boolean;
  sourceOutline: boolean;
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
  // With `diffWords`, the diff view draws the parts of a changed line that
  // differ between the two versions in a stronger colour than the rest of
  // the line.
  diffWords: boolean;
  // With `showWhitespace`, the source view and the diff view draw a mark on
  // each space and tab. With `showLineEndings`, they draw a mark at the end
  // of each line that says whether it ends with LF, CRLF or CR.
  showWhitespace: boolean;
  showLineEndings: boolean;
  // With `wrapLogLines`, the view of a file the user treats as a log wraps
  // a line that is wider than the view, and does not scroll sideways.
  wrapLogLines: boolean;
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
  // The start of the code the discussion was started about, at most 1,000
  // characters, so that the user can find the discussion by its code. A
  // discussion about a visual or about a change has none.
  excerpt?: string;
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
// One definition of a file as the outline of the file lists it
// (OutlinePanel.svelte). Lines are counted from 1.
//   - `container` is the name of the class, namespace or other definition
//     the code says this one belongs to, or null. A Go method that is
//     written outside its type has the type here.
//   - `declaration` is true for a definition without its body, such as a
//     prototype in a C header.
//   - `line`, `column` and `endColumn` say where the name is.
//   - `firstLine` and `lastLine` are the first and the last line of the
//     whole definition, with its body.
//   - `depth` says how many definitions of the list this one is written
//     inside. A method inside the braces of its class has 1, and the class
//     has 0.
export type OutlineEntry = NavSpan & {
  name: string;
  kind: NavKind;
  container: string | null;
  declaration: boolean;
  firstLine: number;
  lastLine: number;
  depth: number;
};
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
  //   - `server`: a language server of the user's named the definitions
  //     (see `LspServer`). They are the ones the name means, and their
  //     places are places in the text the server has, which is the text on
  //     screen for a file with changes that are not saved.
  basis: 'scope' | 'name' | 'text' | 'server';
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
// else. `truncated` is true when the search stopped at its limit. `server`
// is true when a language server of the user's named the references. Their
// places are then places in the text the server has, which is the text on
// screen for a file with changes that are not saved.
export type NavRefsEvent =
  | { type: 'found'; references: NavReference[]; server: boolean }
  | {
      type: 'done';
      total: number;
      files: number;
      exact: boolean;
      truncated: boolean;
      server: boolean;
    };

// Language servers: the user's own programs, such as clangd, gopls and
// rust-analyzer, that know the types of the code. The Rust side is the
// module `lsp` of the crate codjiva-core. A line is counted from 1. A
// column is counted from 0 and is an index into the line's text as a
// JavaScript string.

// The languages one language server serves.
export type LspFamily = 'cpp' | 'rust' | 'go' | 'script' | 'python' | 'svelte';

// A formatter program that is installed on this computer, such as
// `gofmt`.
//   - `program` is the full path of the program.
//   - `version` is the first line the program prints as its version, or
//     null for a program that cannot be asked.
//   - `ranges` is true when the program can format some lines of a file
//     and leave the other lines as they are.
export type Formatter = {
  name: string;
  program: string;
  version: string | null;
  ranges: boolean;
};
// The formatters of one family of languages.
//   - `label` is the name of the languages, such as "C and C++".
//   - `endings` are the endings of the names of the files of the family,
//     in small letters and without the dot, such as `go`.
//   - `formatters` are the ones that are installed. The list is empty
//     when none is.
export type FormatterFamily = {
  family: LspFamily;
  label: string;
  endings: string[];
  formatters: Formatter[];
};
// Lines that a formatter changed: at position `at` of the lines that were
// sent, counted from 0, `removed` lines are replaced with the lines
// `added`.
export type FormatHunk = { at: number; removed: number; added: string[] };
// What a formatter did to a text.
//   - `formatter` is the name of the formatter that ran.
//   - `hunks` are the lines that differ, in the order they are in the
//     text. The list is empty when the formatter changed nothing.
//   - `whole` is true when only some lines were to be formatted and the
//     whole text was formatted instead, because the formatter cannot
//     format a part of a file.
export type Formatted = {
  formatter: string;
  hunks: FormatHunk[];
  whole: boolean;
};
// What is known about the language server of one family.
//   - `label` is the name of the languages, such as "C and C++".
//   - `endings` are the endings of the names of the files the family
//     serves, in small letters and without the dot, such as `go`.
//   - `phase` says how far the server is.
//       `detecting`: the installed servers are still being looked for.
//       `missing`: no server of this family is installed.
//       `found`: one is installed and not running.
//       `starting`: it is being started.
//       `loading`: it runs and is still reading the project.
//       `ready`: it runs and has read the project.
//       `failed`: it could not be started, or ended too often.
//   - `server`, `version` and `path` describe the installed program, and
//     are null when none is installed.
//   - `detail` says more for a person to read, or is null: why the server
//     failed, or why it is not used for a file.
//   - `generation` is a number that is another one each time the server is
//     started. A file that was opened in an earlier generation is not known
//     to the server that runs now.
export type LspServer = {
  family: LspFamily;
  label: string;
  endings: string[];
  phase:
    | 'detecting'
    | 'missing'
    | 'found'
    | 'starting'
    | 'loading'
    | 'ready'
    | 'failed';
  server: string | null;
  version: string | null;
  path: string | null;
  detail: string | null;
  generation: number;
};
// One error, warning or note of a file. `endColumn` is the column after
// the last character. `source` says who found it, such as `clangd`, and
// `code` is its code, such as `E0425`. Both can be null.
export type LspDiagnostic = {
  line: number;
  column: number;
  endLine: number;
  endColumn: number;
  severity: 'error' | 'warning' | 'info' | 'hint';
  message: string;
  source: string | null;
  code: string | null;
};
// One list of diagnostics of a file.
//   - `version` is the version of the text the list was made for, as the
//     interface numbered it with `lspChange`. Null when the server did not
//     say.
//   - `more` is how many diagnostics the core left out because the list
//     was too long.
export type LspDiagnosticList = {
  version: number | null;
  items: LspDiagnostic[];
  more: number;
};
// The diagnostics of one file that changed. A server gives diagnostics in
// two ways: it sends them by itself (`sent`), and it gives them when the
// core asks (`asked`). The two lists are kept apart, because each belongs
// to the version of the text it was made for. A list that did not change
// is null.
export type LspFileDiagnostics = {
  path: string;
  sent: LspDiagnosticList | null;
  asked: LspDiagnosticList | null;
};
// What the core reports about the language servers: the diagnostics that
// changed, and the state of every server when the state of one changed
// (null otherwise).
export type LspReport = {
  diagnostics: LspFileDiagnostics[];
  servers: LspServer[] | null;
};
// What `lspOpen` answers.
//   - `attached` is true when a server now knows the file.
//   - `incremental` is true when the server takes changes as ranges of the
//     text. When it is false, every change must be the whole text.
//   - `generation` is the generation of the server (see `LspServer`).
//   - `hover` and `completion` say whether the server answers those.
//   - `triggers` are the characters after which the server wants to be
//     asked for completions, such as `.`.
export type LspOpened = {
  attached: boolean;
  incremental: boolean;
  generation: number;
  hover: boolean;
  completion: boolean;
  triggers: string[];
};
// One change of the text of a file. With `line` a number, the characters
// from `line`:`column` up to `endLine`:`endColumn` are replaced with
// `text`. With `line` null, `text` is the whole new text.
export type LspChange = {
  line: number | null;
  column: number;
  endLine: number;
  endColumn: number;
  text: string;
};
// What a server says about the name at a place. `markdown` is true when
// `text` is Markdown and false when it is plain text.
export type LspHover = { text: string; markdown: boolean };
// One change a completion makes at another place of the file, such as the
// line that imports what was completed.
export type LspExtraEdit = {
  line: number;
  column: number;
  endLine: number;
  endColumn: number;
  text: string;
};
// One thing that can be typed at the caret.
//   - `label` is what the list shows, and `detail` more about it, such as
//     its type, or null.
//   - `kind` is what it is, such as `function` or `field`, or null.
//   - Choosing it replaces the characters of the caret's line from
//     `column` up to `endColumn` with `insert`.
//   - `extra` are the changes it makes elsewhere in the file.
export type LspCompletion = {
  label: string;
  kind: string | null;
  detail: string | null;
  insert: string;
  column: number;
  endColumn: number;
  extra: LspExtraEdit[];
};
// What `lspCompletion` answers. `more` is true when the server had more
// completions that fit than the core gives.
export type LspCompletions = { items: LspCompletion[]; more: boolean };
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
// The change whose lines `gitChangeSearch` searches.
//   - `commit`: the commit with the full hash `commit`.
//   - `uncommitted`: the changes that are not committed.
//   - `compare`: the difference between two commits, given as full hashes.
export type ChangeTarget =
  | { kind: 'commit'; commit: string }
  | { kind: 'uncommitted' }
  | { kind: 'compare'; from: string; to: string };
// One place where the text of a search stands in a line that a change added
// or removed. `path` is the path of the file as `GitChangedFile` has it. When
// `removed` is true, `line` is a line of the old version of the file.
// Otherwise it is a line of the new version.
export type ChangeHit = TextHit & { removed: boolean };
// The places such a search found, file by file. `truncated` is true when it
// stopped at its limit.
export type ChangeHits = { hits: ChangeHit[]; truncated: boolean };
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

// What `Api.onUnsavedAsked` gives its handler. `token` names the question,
// for the answer the interface gives with `Api.unsavedSettled`. `lost` is
// the sentence of the question that says what happens to the changes, or
// null for the usual sentence.
export interface UnsavedAsk {
  token: string;
  lost: string | null;
}

// Everything the interface can ask the core to do. Two implementations exist:
// one that calls the Tauri commands, and an in-memory one for running the
// interface in a plain browser.
//
// The app can have several windows, each with a folder of its own. Every
// method works with the folder of the window the interface runs in, and
// every `on…` method calls its handler for what happens in that window.
// What got the new path of a file or folder that was moved or renamed.
export type Relocated = {
  // How many artifacts and how many discussions name the new path now.
  artifacts: number;
  threads: number;
  // For every artifact that has another id now: the id it had, and the id
  // it has now. The id of an artifact is made from the path of its file.
  ids: Record<string, string>;
  // The titles of the artifacts that still name the old path, because the
  // new path already has an artifact of the same kind.
  kept: string[];
};

// What `Api.entryMove` answers with: the path the file or folder has now,
// and what followed it there. `problem` says why the artifacts and
// discussions still name the old path, when writing the new one failed.
export type Moved = {
  path: string;
  followed: Relocated;
  problem: string | null;
};

export interface Api {
  appInfo(): Promise<AppInfo>;
  pickFolder(): Promise<string | null>;
  workspaceOpen(path: string): Promise<WorkspaceInfo>;
  workspaceClose(): Promise<void>;
  // The machines the ssh config of the user names.
  remoteMachines(): Promise<string[]>;
  // The folders in the folder `path` of a remote machine, or in the home
  // folder of the user there when `path` is null. The app connects to the
  // machine first, and can ask the user for a password meanwhile
  // (`onRemoteAsked`).
  remoteFolders(machine: string, path: string | null): Promise<RemoteFolders>;
  // Says that the user closed the dialog that connects to `machine`. A
  // connection no window needs is closed.
  remoteDismiss(machine: string): Promise<void>;
  // Connects to the machine of the open folder again, with the user.
  remoteReconnect(): Promise<void>;
  // Answers a question of `ssh`. With null, the user closed the question.
  remoteAnswer(token: string, answer: string | null): Promise<void>;
  // Calls `handler` when the connection to the machine of the open folder
  // changes, when `ssh` asks something, and when it takes a question back
  // (`handler` gets the token of that question).
  onRemoteStatus(handler: (status: RemoteStatus) => void): Promise<() => void>;
  onRemoteAsked(
    handler: (question: RemoteQuestion) => void,
  ): Promise<() => void>;
  onRemoteAskDropped(handler: (token: string) => void): Promise<() => void>;
  // Calls `handler` when files on the remote machine changed while there was
  // no connection. Nothing says which ones.
  onRemoteMissed(handler: () => void): Promise<() => void>;
  // Calls `handler` when the user chooses "Open Remote Folder…" in the menu
  // bar of macOS.
  onMenuOpenRemote(handler: () => void): Promise<() => void>;
  workspaceRecent(): Promise<RecentWorkspace[]>;
  // The path of the folder this window opens when its interface starts, or
  // null when it starts with the welcome screen. The app opens a window
  // for each folder that was open when it last stopped.
  workspaceLast(): Promise<string | null>;
  // Brings the window to the front that has the folder at `path` open,
  // when that is another window than this one, and answers whether there
  // is such a window. A folder is open in one window at a time, so the
  // interface does not open the folder when the answer is true.
  workspaceFocus(path: string): Promise<boolean>;
  // Opens a new window of the app, which shows the welcome screen.
  windowNew(): Promise<void>;
  // The file tabs that were open in the open workspace when it was last
  // used, and keeping the ones that are open now for the next time.
  workspaceSessionGet(): Promise<WorkspaceSession>;
  workspaceSessionSet(session: WorkspaceSession): Promise<void>;
  // The entries of one folder. With `showIgnored` the list also holds the
  // entries that an ignore file leaves out, each with `ignored` set.
  treeChildren(relPath: string, showIgnored: boolean): Promise<TreeEntry[]>;
  fileInfo(relPath: string): Promise<FileInfo>;
  fileRead(relPath: string): Promise<FileContent>;
  // Writes `text` as the content of the file and answers with the stamp
  // the file has after that. `base` is the stamp of the text the user
  // started from (`FileContent.stamp`).
  //   - With a `base`, a file that has another stamp on disk by now, or is
  //     gone, is not written, and the call fails with the code
  //     `changed_on_disk`.
  //   - With null the file is written whatever is on disk. The source
  //     view always gives a `base`.
  // A file the user may not write to fails with `permission_denied`.
  fileSave(
    relPath: string,
    text: string,
    base: string | null,
  ): Promise<{ stamp: string }>;
  // Writes the changed text of a large file and answers with what
  // `fileOpen` says of the file after that. `pieces` is the changed text
  // in order (`Pieces.forSave` in lib/pieces.ts). `stamp` and `bytes` are
  // the stamp and the size `fileOpen` gave for the file the pieces name
  // lines of. A file that is not that file any more, also one that was
  // only added to, is not written, and the call fails with the code
  // `changed_on_disk`. A file the user may not write to fails with
  // `permission_denied`.
  fileSavePieces(
    relPath: string,
    pieces: SavePiece[],
    stamp: string,
    bytes: number,
  ): Promise<LinesInfo>;
  // The line break git is set up to put in the working tree for the file:
  // 'lf' for a line feed, 'crlf' for a carriage return and a line feed.
  // Null when git does not say, as for a folder that is not a repository.
  gitLineEnding(relPath: string): Promise<'lf' | 'crlf' | null>;
  // The calls of LargeSourceView.svelte, which shows the files that are
  // larger than `fileRead` gives as one text.
  //   - `fileOpen` says how many lines a file has and where its chunks
  //     start. Fails for a file that is not text.
  //   - `fileChunk` reads chunk `chunk`, counted from 0. `stamp` is the
  //     stamp `fileOpen` gave. While the core still has the map with that
  //     stamp, it reads the chunk without looking whether the file
  //     changed. Otherwise the answer has another stamp. With `from`, the
  //     text of the answer starts at that byte of the file (see
  //     `FileChunk.tail`).
  //   - `fileFind` searches the whole file for `query` and says how many
  //     places each chunk holds. Capital and small letters count as the
  //     same unless `matchCase` is true. The core keeps the result, so the
  //     same search of the unchanged file is answered at once. `ticket` is
  //     a number that is greater for every search that is started. A
  //     search stops when a later one has been started. `stamp` is the
  //     stamp `fileOpen` gave: the file is searched as far as `fileOpen`
  //     saw it last. When the file has grown since the same search was
  //     made, only what was added is read.
  //   - `fileFindChunk` gives the places of one chunk. `stamp` is the stamp
  //     `fileFind` answered with.
  //   - `fileAnchor` returns the bookmarks `marks` of the file, each put
  //     on the line that has its text now (see `reanchored` in
  //     lib/bookmarks.ts for the rules).
  //   - `fileCopy` puts the whole text of the file on the system
  //     clipboard, as it is on disk, and returns how many bytes it has.
  //     The core reads the file and gives it to the clipboard, so the text
  //     does not pass through the window, and the app sets no limit of its
  //     own. It fails with what the operating system reported.
  fileOpen(relPath: string): Promise<LinesInfo>;
  fileCopy(relPath: string): Promise<number>;
  fileChunk(
    relPath: string,
    chunk: number,
    stamp: string,
    from?: number,
  ): Promise<FileChunk>;
  fileFind(
    relPath: string,
    query: string,
    matchCase: boolean,
    ticket: number,
    stamp: string,
  ): Promise<FindSummary>;
  fileFindChunk(
    relPath: string,
    query: string,
    matchCase: boolean,
    chunk: number,
    stamp: string,
  ): Promise<ChunkMatches>;
  fileAnchor(relPath: string, marks: Bookmark[]): Promise<Bookmark[]>;
  // The files the user treats as logs (see LargeSourceView.svelte).
  //   - `logFilesSet` tells the core which files of the workspace those
  //     are. The core then leaves their changes out of what `onFsChanged`
  //     reports, because a log is written to many times a second.
  //   - `fileWatch` with `on` true starts to follow the file at `relPath`.
  //     With `on` false it stops following that file, and does nothing when
  //     the file is not followed. Two files are followed at most, one for
  //     each side of a split editor area. The core looks at a followed file
  //     four times a second and calls the handlers of `onFileChanged` when
  //     its size or the time of its last change is another one.
  //   - `fileFollow` says what happened to the file since `fileOpen` or
  //     `fileFollow` told the view of it last. `stamp` is the stamp
  //     `fileOpen` gave. A file that was only added to is mapped from
  //     where its map ended. A file that changed in any other way is not
  //     read.
  logFilesSet(relPaths: string[]): Promise<void>;
  fileWatch(relPath: string, on: boolean): Promise<void>;
  fileFollow(relPath: string, stamp: string): Promise<FollowedLines>;

  // Line syntax, for the log view.
  //   - `syntaxList` gives every syntax: the ones that ship with the app
  //     and the files of the user.
  //   - `syntaxText` gives the text of the file of one syntax, and
  //     `syntaxCheck` says what a text means as a syntax without saving
  //     it. `syntaxCheck` fails when the text is not a syntax at all.
  //   - `syntaxSave` writes `text` as the file of the user for the syntax
  //     `id`, and answers the id. With `id` null it makes a new syntax,
  //     whose id is made from the name the text gives itself.
  //   - `syntaxDelete` removes the file of the user for a syntax. A syntax
  //     that ships with the app is then as it shipped.
  //   - `syntaxAssociations` and `syntaxAssociationsSet` read and write
  //     the list that says which file gets which syntax.
  //   - `syntaxOf` says which line of that list applies to one file.
  //     `coloured` is true when the app colours the language of the file
  //     by itself. Only lines with `force` apply to such a file.
  //   - `filePaint` says what the rules of the syntax `syntax` match in a
  //     chunk of a file. With `from`, only the lines from that byte of
  //     the file on are painted, for a chunk that has grown. `from` is the
  //     `tail` of the earlier answer for the chunk, and `carried` the rule
  //     that answer gave for the last line in front of `from`.
  // The syntaxes are files in the folder the app keeps its own files in,
  // and are the same for every workspace.
  syntaxList(): Promise<SyntaxInfo[]>;
  syntaxText(id: string): Promise<SyntaxText>;
  syntaxCheck(text: string): Promise<SyntaxCheck>;
  syntaxSave(id: string | null, text: string): Promise<string>;
  syntaxDelete(id: string): Promise<void>;
  syntaxAssociations(): Promise<Association[]>;
  syntaxAssociationsSet(list: Association[]): Promise<void>;
  syntaxOf(relPath: string, coloured: boolean): Promise<SyntaxOf>;
  // `syntaxSample` gives what of a log file would be sent to the agent
  // that writes a syntax for it, so that the user sees how much it is
  // before anything is sent.
  //
  // `syntaxGenerate` sends it to the agent that is chosen in Settings and
  // answers the syntax the agent wrote. Nothing is saved. What the agent
  // does meanwhile arrives on `onEvent`. `askId` is a name the caller
  // chooses. Passing it to `jobCancel` stops the agent, and the promise
  // is then rejected with the code `cancelled`.
  //
  // `syntaxRefine` lets that agent change a syntax that exists. `text` is
  // the text of the syntax file as it is now, and `request` is what the
  // user wants changed. With `relPath`, the agent also gets what
  // `syntaxSample` gives for that file, and the app tries the answer on
  // lines of it. With `relPath` null, no part of a file is sent, and the
  // numbers of the answer are 0. Nothing is saved. `askId` and `onEvent`
  // are as for `syntaxGenerate`.
  // Files the app writes for the log view. Each of these answers the
  // path of a file in the folder `.codjiva/logs` of the workspace, which
  // is then shown like any other log.
  //   - `logUnpack` writes the content of the gzip file at `relPath`.
  //   - `logCommandStart` runs `command` with the shell in the folder
  //     `dir` of the workspace and writes what the command prints.
  //     `logCommandStatus` says what is known about the command whose
  //     output is the file at `relPath`, or null for any other file.
  //     `logCommandStop` stops that command. `onLogCommandEnded` calls
  //     `handler` when such a command has ended.
  //   - `logMerge` writes the entries of the logs at `relPaths` in the
  //     order of their times. Each of them needs a syntax with a field
  //     of the type time.
  logUnpack(relPath: string): Promise<string>;
  logCommandStart(command: string, dir: string): Promise<string>;
  logCommandStatus(relPath: string): Promise<CommandStatus | null>;
  logCommandStop(relPath: string): Promise<void>;
  onLogCommandEnded(
    handler: (ended: CommandEnded) => void,
  ): Promise<() => void>;
  logMerge(relPaths: string[]): Promise<string>;
  // The terminal panel. A terminal is the user's shell, running in the
  // folder of the workspace.
  //   - `terminalOpen` starts a shell in a terminal of `cols` columns and
  //     `rows` rows. `onOutput` is called with what the shell prints, in
  //     pieces, and last with the end of the shell.
  //   - `terminalAck` says that the interface has drawn `bytes` more
  //     bytes of the output of terminal `id`. A terminal whose output is
  //     not acknowledged stops reading from its shell after 100,000
  //     bytes, so that a program that prints without end waits for the
  //     window.
  //   - `terminalWrite` gives `data` to the shell as if the user had
  //     typed it. With `binary` true, each character of `data` stands for
  //     the byte with the character's number.
  //   - `terminalResize` tells the shell the new size of the terminal.
  //   - `terminalClose` ends the terminal and its shell.
  //   - `clipboardText` reads the text on the system clipboard, for a
  //     paste into a terminal.
  terminalOpen(
    cols: number,
    rows: number,
    onOutput: (output: TerminalOutput) => void,
  ): Promise<TerminalOpened>;
  terminalAck(id: number, bytes: number): Promise<void>;
  terminalWrite(id: number, data: string, binary: boolean): Promise<void>;
  terminalResize(id: number, cols: number, rows: number): Promise<void>;
  terminalClose(id: number): Promise<void>;
  clipboardText(): Promise<string>;
  // True when the system clipboard holds text that is not empty. The text
  // stays on the native side.
  clipboardHasText(): Promise<boolean>;
  syntaxSample(relPath: string): Promise<SyntaxSample>;
  syntaxGenerate(
    relPath: string,
    askId: string,
    onEvent: (event: AskEvent) => void,
  ): Promise<SyntaxDraft>;
  syntaxRefine(
    relPath: string | null,
    text: string,
    request: string,
    askId: string,
    onEvent: (event: AskEvent) => void,
  ): Promise<SyntaxDraft>;
  filePaint(
    relPath: string,
    chunk: number,
    stamp: string,
    syntax: string,
    from?: number,
    carried?: number,
  ): Promise<PaintedChunk>;

  // The filter of the log view, which shows only the lines of a file that
  // match a pattern. The core reads the file and keeps what it found.
  //   - `fileFilter` finds the lines that `spec` shows. For the same
  //     filter of a file that was only added to since, the core reads only
  //     the lines that were added. `ticket` is a number that is greater
  //     for each filter that is started (`nextSearchTicket`), and a filter
  //     stops when a later one has been started. It fails for a pattern
  //     that cannot be read. `syntax` is the id of the syntax of the
  //     file. A filter with `FilterSpec.levels` needs it, and fails
  //     without it.
  //   - `fileFilterRows` gives the rows `first` to `first + count` of what
  //     `fileFilter` found for the same file and the same filter, counted
  //     from 0. With `syntax`, each row also says what the rules of that
  //     syntax paint in it.
  //   - `fileFilterRow` gives the row that shows line `line`, counted
  //     from 1, or the first row after it. It gives null when `fileFilter`
  //     was called for another file or another filter since.
  //   - `fileMarks` says where the lines are that the syntax `syntax`
  //     paints as errors and as warnings. `ticket` works as in
  //     `fileFilter`.
  fileFilter(
    relPath: string,
    stamp: string,
    spec: FilterSpec,
    ticket: number,
    syntax?: string,
  ): Promise<FilterSummary>;
  fileFilterRows(
    relPath: string,
    stamp: string,
    spec: FilterSpec,
    first: number,
    count: number,
    syntax?: string,
  ): Promise<FilterRow[]>;
  fileFilterRow(
    relPath: string,
    spec: FilterSpec,
    line: number,
  ): Promise<number | null>;
  fileMarks(
    relPath: string,
    stamp: string,
    syntax: string,
    ticket: number,
  ): Promise<LogMarks>;

  // The info panel of the log view (LogInfoPanel.svelte).
  //   - `logFields` says what the fields of the entries of a log hold.
  //     `syntax` is the id of the syntax of the file, whose `record` part
  //     divides an entry into fields. The core reads every entry once
  //     and keeps what it counted. For a file that was only added to
  //     since, it reads only the lines that were added. `ticket` is a
  //     number that is greater when another file or another syntax is
  //     asked about (`nextSearchTicket`), and a reading stops when a
  //     later one has been started.
  //   - `logSpan` says when the first and the last entry of a log were
  //     written. It reads only the start and the end of the file.
  logFields(
    relPath: string,
    stamp: string,
    syntax: string,
    ticket: number,
  ): Promise<LogFields>;
  logSpan(relPath: string, stamp: string, syntax: string): Promise<LogSpan>;

  // Watches (see `WatchSpec`). The core looks at every watched file of
  // the workspace about once a second, on a thread of its own, and reads
  // only what was added to a file.
  //   - `watchesList` gives the watches of every watched file.
  //   - `watchesSet` makes `specs` the watches of the file at `relPath`,
  //     and saves them. A watch the file already has under the same id,
  //     and that looks for the same thing, keeps what it counted. With
  //     an empty list the file is not watched any more.
  //   - `watchSeen` says that the user has looked at the watch `id` of
  //     the file: `fresh` is 0 afterwards. It answers the watches of the
  //     file, or null when the file has no such watch.
  //   - `onWatchesChanged` calls `handler` with the watches of every file
  //     whose watches found something.
  watchesList(): Promise<FileWatches[]>;
  watchesSet(relPath: string, specs: WatchSpec[]): Promise<FileWatches>;
  watchSeen(relPath: string, id: string): Promise<FileWatches | null>;
  onWatchesChanged(
    handler: (found: FileWatches[]) => void,
  ): Promise<() => void>;

  // The table of the log view.
  //   - `tableOpen` opens the table of a file with the `record` part of
  //     the syntax `syntax`. It fails when that syntax has no such part.
  //     Called again for the same file, it takes in the lines that were
  //     added since.
  //   - `tableRows` gives the rows `first` to `first + count` of a view of
  //     the table that was opened for the file, counted from 0. The core
  //     reads the whole file once for a view with a filter, a search or a
  //     sort, and keeps the rows of the view it was asked for last.
  //   - `tableStats` says what the column with the index `column` holds
  //     in the rows of a view. The core reads the whole file for it.
  //   - `tableRecord` gives one entry of the log with all its lines.
  //     `row` is `TableRow.row`.
  // `ticket` is a number that is greater for each reading that is
  // started (`nextSearchTicket`). A reading stops when a later one has
  // been started.
  tableOpen(relPath: string, stamp: string, syntax: string): Promise<TableInfo>;
  tableRows(
    relPath: string,
    view: TableView,
    first: number,
    count: number,
    ticket: number,
  ): Promise<TablePage>;
  tableStats(
    relPath: string,
    view: TableView,
    column: number,
    ticket: number,
  ): Promise<ColumnStats>;
  tableRecord(relPath: string, row: number): Promise<TableRecord>;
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
  // The settings. All windows share them, except `layout`, which every
  // window has for itself. `onSettingsChanged` calls `handler` with the
  // new settings when another window saved them. Returns a function that
  // stops it.
  settingsGet(): Promise<Settings>;
  settingsSet(settings: Settings): Promise<Settings>;
  onSettingsChanged(handler: (settings: Settings) => void): Promise<() => void>;
  reveal(relPath: string): Promise<void>;
  // Makes an empty file called `name` in the folder `dir` of the workspace,
  // and answers with its path. `dir` is empty for the workspace folder
  // itself. Nothing is overwritten: when `dir` has a file or folder of that
  // name, the call fails with the code `exists`. It fails with the code
  // `bad_name` when `name` is not the name of one file, for example because
  // it contains a slash.
  fileCreate(dir: string, name: string): Promise<string>;
  // Moves a file or folder of the workspace into the folder `toDir` of the
  // workspace. `toDir` is empty for the workspace folder itself. Nothing is
  // overwritten: when `toDir` has a file or folder of the same name, the
  // call fails with the code `exists`. The artifacts and the discussions
  // of what was moved get its new path, and the answer says which.
  entryMove(relPath: string, toDir: string): Promise<Moved>;
  // The files that the file `path`, which artifacts name and which is
  // gone, may be now: the files with the same name and the same content
  // that `path` had when an artifact was last made of it.
  artifactFileCandidates(path: string): Promise<string[]>;
  // Makes the artifacts and the discussions that name the file or folder
  // `from`, which is gone, name `to` instead. `from` has a slash at its
  // end for a folder. Fails with the code `still_there` when `from` is
  // there, `not_found` when `to` is not, and `wrong_kind` when one is a
  // file and the other a folder.
  artifactLocate(from: string, to: string): Promise<Relocated>;
  // Lets the user choose a file of the open workspace in a dialog of the
  // operating system, or a folder with `folder` true, and answers with
  // its path inside the workspace. Null when the user chose nothing. Fails
  // with the code `outside_workspace` for a choice outside the workspace.
  pickInWorkspace(folder: boolean): Promise<string | null>;
  // Moves a file or folder of the workspace to the trash of the operating
  // system. A folder goes there with everything in it.
  entryTrash(relPath: string): Promise<void>;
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
  // Every artifact of the workspace. `stale` and `staleSources` of each
  // say what its last check found (`artifactCheck`), and are false and
  // empty for an artifact that was never checked. No source file is read.
  artifactList(): Promise<ArtifactSummary[]>;
  // Works out whether one artifact is stale now and answers with the
  // artifact. The core keeps the answer, so `artifactList` gives it from
  // then on.
  artifactCheck(id: string): Promise<ArtifactSummary>;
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
  // Calls `handler` whenever the file that `fileWatch` follows changed on
  // disk. Returns a function that stops it.
  onFileChanged(handler: (changed: FileChanged) => void): Promise<() => void>;
  // Calls `handler` whenever a syntax file or the list of associations
  // changed, also when the user saved a syntax file in another program.
  onSyntaxChanged(handler: () => void): Promise<() => void>;
  // `unsavedSet` tells the app whether the interface of this window holds
  // changes of files that are not saved. While it does, the app does not
  // close the window, and does not end, before the user was asked about
  // them.
  //
  // `onUnsavedAsked` calls `handler` when the app wants to close this
  // window or to end. The interface asks the user about the changes and
  // answers with `unsavedSettled`: `goOn` is true when the user saved the
  // changes or chose to drop them, and false when they must be kept.
  //
  // `unsavedSettleOthers` asks every other window in the same way, with
  // `lost` as the sentence that says what happens to the changes. It
  // answers true when every one of them may be closed. The interface calls
  // it before a step of its own that ends the app, such as a restart for
  // an update.
  unsavedSet(unsaved: boolean): Promise<void>;
  onUnsavedAsked(handler: (ask: UnsavedAsk) => void): Promise<() => void>;
  unsavedSettled(token: string, goOn: boolean): Promise<void>;
  unsavedSettleOthers(lost: string): Promise<boolean>;
  // Calls `handler` when the user chooses "Open Folder…" in the File menu of
  // the menu bar, which only macOS has, while this window is in front.
  // Returns a function that stops it.
  onMenuOpenFolder(handler: () => void): Promise<() => void>;
  // The same for "Reload Window" in the View menu.
  onMenuReload(handler: () => void): Promise<() => void>;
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
  // spaces, tabs or line endings count as unchanged (`git diff -w`). With
  // `words` true, the answer says which parts of the changed lines differ.
  gitFileDiff(
    old: GitSide | null,
    next: GitSide | null,
    ignoreWhitespace?: boolean,
    words?: boolean,
  ): Promise<GitFileDiff>;
  // The files the commit with the full hash `commit` changed, with its
  // author and its message.
  gitCommitChanges(commit: string): Promise<GitChangeSet>;
  // The files of the workspace with changes that are not committed. Null
  // when git cannot say, for example for a folder that is not inside a
  // repository.
  gitUncommittedChanges(): Promise<GitChangeSet | null>;
  // The places where `text` stands in the lines `target` added or removed.
  // Capital and small letters count as the same. One such search runs at a
  // time: a call stops the one that is running, whose answer then has only a
  // part of its places. A call with an empty `text` only stops it.
  gitChangeSearch(target: ChangeTarget, text: string): Promise<ChangeHits>;
  // At most `limit` commits of the branch that is checked out, newest
  // first, after leaving out the `skip` newest ones. When the workspace is
  // a folder inside the repository, only the commits that changed something
  // in that folder are listed. Null when git cannot say.
  gitLog(skip: number, limit: number): Promise<GitLog | null>;
  // The name of the branch that is checked out, or the start of the hash of
  // the commit that is checked out when no branch is. Null when git cannot
  // say, for example for a folder that is not inside a repository.
  gitBranch(): Promise<string | null>;
  // The full hash of the commit that is checked out. It is another one
  // after a commit or a checkout. Null when git cannot say.
  gitHead(): Promise<string | null>;
  // The branches of the repository: the branch that is checked out, then
  // the other local branches, then the remote-tracking branches. The local
  // branches and the remote-tracking branches are each ordered by their
  // newest commit, newest first. Null when git cannot say, for example for
  // a folder that is not inside a repository.
  gitBranches(): Promise<GitBranch[] | null>;
  // The files that differ between the branches `base` and `head`, which
  // are full names (`GitBranch.refname`). Without `sinceSplit`, the newest
  // commits of the two are compared, as `git diff base head` does. With
  // `sinceSplit`, the commit at which the two parted is compared with the
  // newest commit of `head`, as `git diff base...head` does. The promise is
  // rejected with the code `no_common_commit` when `sinceSplit` is asked
  // for two branches that have no commit in common.
  gitCompareBranches(
    base: string,
    head: string,
    sinceSplit?: boolean,
  ): Promise<GitComparison>;
  // Checks out the branch with the full name `refname`, which changes the
  // files of the repository on disk. For a remote-tracking branch, git
  // makes a local branch that follows it and checks that one out. The
  // promise is rejected when git refuses, and the error then has what git
  // printed as its `detail`.
  gitSwitchBranch(refname: string): Promise<void>;
  // Says what the name at a place of a file is and where it is defined.
  // `declaration` asks for prototypes before bodies. Returns null when there
  // is no name at that place.
  //
  // `line` and `column` are the place in the saved text. `shown` is the
  // same place in the text on screen, which is another one while the file
  // has changes that are not saved. A language server is asked with it.
  navLookup(
    relPath: string,
    line: number,
    column: number,
    declaration?: boolean,
    shown?: { line: number; column: number },
  ): Promise<NavLookup | null>;
  // Searches for the uses of the name at a place of a file. `onEvent` is
  // called as they are found. The promise resolves when the search has ended.
  // Starting another search, or calling `navCancel`, ends a running one early.
  // `shown` is the place in the text on screen, as for `navLookup`.
  navReferences(
    relPath: string,
    line: number,
    column: number,
    onEvent: (event: NavRefsEvent) => void,
    shown?: { line: number; column: number },
  ): Promise<void>;
  // The same two questions for a name in one version of a file, which the
  // diff view asks. `side` is the version: the file as a commit has it, or
  // the file on disk. `line` and `column` are a place in the text of that
  // version. A language server is never asked.
  //
  // For a version in a commit, the places in the answers are of two kinds.
  //   - `occurrences` of the lookup are places in that version. So are the
  //     definition and the references of a parameter or a local variable,
  //     which is a lookup with the basis `scope`.
  //   - Every other definition and reference is a place in a file of the
  //     workspace as it is on disk now.
  navLookupVersion(
    side: GitSide,
    line: number,
    column: number,
    declaration?: boolean,
  ): Promise<NavLookup | null>;
  navReferencesVersion(
    side: GitSide,
    line: number,
    column: number,
    onEvent: (event: NavRefsEvent) => void,
  ): Promise<void>;
  // The files of the workspace that an import in the file at `relPath`
  // names, best first. `specifier` is the text of the import as the code
  // writes it, such as `base/Machine.h` in `#include "base/Machine.h"`.
  // The list is empty when no file of the workspace fits.
  navImport(relPath: string, specifier: string): Promise<string[]>;
  // The language servers (see `LspServer`).
  //   - `lspStatus` says what is known about the server of every family.
  //   - `lspOpen` tells the server of the file's language that the file is
  //     shown with the text `text`, and starts that server if it does not
  //     run. The text then has the version 1.
  //   - `lspChange` tells the server that the text changed. `version` is
  //     the number of the text after the changes, one more than before.
  //     The interface waits for its answer before it sends the next change
  //     or asks about the file, so that the server gets everything in the
  //     order it happened.
  //   - `lspSave` tells the server that the file was saved, and `lspClose`
  //     that it is no longer shown and has no changes that are not saved.
  //   - `lspHover` answers what the server says about the name at a place,
  //     or null.
  //   - `lspCompletion` answers what can be typed at a place. `prefix` is
  //     the part of a name the user has typed in front of the place, and
  //     `trigger` the character typed last when it is one of
  //     `LspOpened.triggers`, or null.
  //   - `onLspChanged` calls `handler` when diagnostics or the state of a
  //     server changed. The promise resolves to a function that stops it.
  // The places are places in the text the server was last told.
  lspStatus(): Promise<LspServer[]>;
  lspOpen(relPath: string, text: string): Promise<LspOpened>;
  lspChange(
    relPath: string,
    version: number,
    changes: LspChange[],
  ): Promise<void>;
  lspSave(relPath: string): Promise<void>;
  lspClose(relPath: string): Promise<void>;
  lspHover(
    relPath: string,
    line: number,
    column: number,
  ): Promise<LspHover | null>;
  lspCompletion(
    relPath: string,
    line: number,
    column: number,
    prefix: string,
    trigger: string | null,
  ): Promise<LspCompletions>;
  onLspChanged(handler: (report: LspReport) => void): Promise<() => void>;
  // The formatter programs (see `FormatterFamily`).
  //   - `formatStatus` lists the installed formatters of every family of
  //     languages. The first call after a folder was opened looks for
  //     them.
  //   - `formatText` runs the formatter of the language of the file at
  //     `relPath` on `text`, which is the text of the file as the editor
  //     has it, with "\n" between its lines. The file on disk is not read
  //     and not written. `lines` is the first and the last line to
  //     format, counted from 1, or null for the whole text. `formatter` is
  //     the name of the formatter the user picked for the language, or
  //     null. The promise is rejected, with a message for the user, when
  //     no formatter is installed, when the formatter reports an error,
  //     and when it runs longer than its time limit.
  formatStatus(): Promise<FormatterFamily[]>;
  formatText(
    relPath: string,
    text: string,
    lines: { first: number; last: number } | null,
    formatter: string | null,
  ): Promise<Formatted>;
  navCancel(): Promise<void>;
  // Lists what a file defines, in the order of the file. Returns null for
  // a file that has no outline: a file whose language has no parser, a file
  // that is too large, and a file that is not text.
  navOutline(relPath: string): Promise<OutlineEntry[] | null>;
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
  // Downloads the version `updateCheck` found and checks its signature.
  // `onProgress` is called with the share of the download that has
  // arrived, from 0 to 100.
  updateDownload(onProgress: (percent: number) => void): Promise<void>;
  // Installs the version `updateDownload` downloaded. With
  // `UpdateInfo.installEndsApp` true, the app ends during this call and
  // the promise does not resolve. Otherwise the new version runs after
  // `relaunch`.
  updateInstall(): Promise<void>;
  // Restarts the app.
  relaunch(): Promise<void>;
  // Opens the page of the latest release in the user's browser.
  openReleases(): Promise<void>;
  // Opens the web address `address` in the user's browser. `address`
  // starts with "http://" or "https://".
  openWebAddress(address: string): Promise<void>;
}
