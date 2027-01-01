//! Language servers: the user's own programs, such as clangd, gopls and
//! rust-analyzer, that know the types of the code.
//!
//! The source view asks them for four things: the errors and warnings of
//! the file on screen (diagnostics), what a name is (hover), what can be
//! typed next (completion), and where a name is defined and used. The
//! interface tells [`Lsp`] the text of the files it shows and every change
//! of it, and `Lsp` passes that on to the server of the file's language.
//!
//! One `Lsp` belongs to one open workspace. It is made when the workspace
//! is opened and ended with [`Lsp::close_all`] when the workspace is
//! closed.
//!
//! Which servers there are. [`Lsp::detect`] looks for the installed
//! server of each [`Family`] of languages (see `servers.rs`). The app
//! installs none.
//!
//! When a server runs. A server is started when the first file of its
//! family is opened with [`Lsp::open`], and not before. It runs until the
//! workspace is closed. A server that ends by itself is started again by
//! the next `open`, at most [`RESTARTS`] times within [`RESTART_WINDOW`].
//! After that it stays off until the workspace is opened again.
//!
//! Which files a server knows. Only the files the interface opens with
//! [`Lsp::open`]: the file on screen and the files with changes that are
//! not saved. The text of a file is not kept here. The interface has it.
//!
//! Diagnostics. A server says them in one of two ways, and some servers
//! use both.
//!   - It sends them by itself after it has looked at a file
//!     (`textDocument/publishDiagnostics`). clangd, gopls and the server
//!     for TypeScript 6 do that.
//!   - It gives them when it is asked (`textDocument/diagnostic`). The
//!     server of TypeScript 7, Pyright and the server for Svelte do that.
//!     `Lsp` asks after every change of a file, with at most one request
//!     for a file under way. rust-analyzer gives its own diagnostics this
//!     way, and sends those of `cargo check` by itself after a save.
//!
//! The two lists of a file are kept apart, because each belongs to the
//! version of the text it was made for. Diagnostics of a file that is not
//! open are dropped when they arrive, so nothing is kept for the many
//! files a server reports on after a build.
//!
//! Changed files. The server for Svelte is told which files changed on
//! disk, so that its answers about a file fit the files that one imports.
//! The other servers are not told.
//!   - [`Lsp::files_changed`] takes the changes the watcher of the
//!     workspace found (see `watch.rs`), and [`Lsp::file_written`] a file
//!     the editor saved. The watcher only looks at the folders that are
//!     expanded in the file tree and the folders artifacts were made from,
//!     so a file another program changes in any other folder is missed.
//!   - The changes are kept as one set for each server
//!     (`Server::changed`), in which each file is once. The whole set is
//!     sent as one message, and the next one is sent when the server has
//!     dealt with it (`send_changed`). A server that is busy gets no
//!     message meanwhile, and the set cannot grow beyond the files that
//!     are there and the ones the server was told of.
//!   - A server that does not run is told nothing. It reads the files when
//!     it is started.
//!
//! What the window is told. Everything goes through the function `Lsp`
//! was made with (the `sink` in this file), as one [`Report`] for all the
//! files whose diagnostics changed. A server often sends many messages at
//! once. The report is made once after all of them
//! (`Handler::idle`).
//!
//! Which threads there are. Each server has three threads of its own (see
//! `client.rs`). The functions of `Lsp` are called by the commands of the
//! app on background threads. A function that waits for an answer of a
//! server ([`Lsp::hover`], [`Lsp::completion`], [`Lsp::definition`],
//! [`Lsp::references`], and [`Lsp::open`] for a server it has to start)
//! does not hold the lock of the state while it waits.

mod client;
mod servers;

pub use servers::{Family, Found};
// The formatters are looked for in the same places as the language
// servers (see `format.rs`).
pub(crate) use servers::{extra_folders, first_line, program_in, quiet};

use crate::env::ShellEnv;
use crate::watch::Changes;
use client::{Answer, Client, Failure, Handler};
use codjiva_nav::Place;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::{Duration, Instant};

/// How long a click on a name waits for a server that is ready to say
/// where the name is defined or used. After that the app's own
/// navigation answers. The servers that were measured on projects of
/// 10,000 files answered in 0 to 216 ms once they had read the project,
/// except rust-analyzer for a name that is in every file (386 ms).
pub const NAV_WAIT: Duration = Duration::from_millis(300);

/// How long any other request waits: the start of a server, a hover and
/// a completion. The longest that was measured for a file of up to 3 MB
/// was 0.2 seconds. A server that needs longer than this is busy reading
/// a project, and the request is given up.
const REQUEST_LIMIT: Duration = Duration::from_secs(10);

/// At most this many diagnostics are kept of each list of a file. The
/// errors are kept first, then the warnings. The interface is told how
/// many were left out. The most that was seen in a real file is 45.
pub const DIAGNOSTICS_KEPT: usize = 10_000;

/// A message of a diagnostic is cut to this many characters. A message of
/// a C++ template error can be many thousand characters long.
const MESSAGE_CHARS: usize = 2_000;

/// A server that ends by itself is started again at most this many times
/// within [`RESTART_WINDOW`].
pub const RESTARTS: usize = 3;
pub const RESTART_WINDOW: Duration = Duration::from_secs(5 * 60);

/// At most this many completions are given to the interface for one
/// request, the best first. rust-analyzer answers with every name in
/// scope, which was 4.3 MB for one request in a file of 3 MB. The
/// interface asks again after each key, with the letters typed so far, so
/// the list gets shorter as the user types.
pub const COMPLETIONS_KEPT: usize = 200;

/// The detail of a completion, and the text of a hover, are cut to this
/// many characters.
const DETAIL_CHARS: usize = 200;
const HOVER_CHARS: usize = 8_000;

/// One error, warning or note of a file. `line` and `end_line` are
/// counted from 1. `column` and `end_column` are counted from 0 in UTF-16
/// code units, and `end_column` is the column after the last character.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Diagnostic {
    pub line: u32,
    pub column: u32,
    pub end_line: u32,
    pub end_column: u32,
    /// `error`, `warning`, `info` or `hint`.
    pub severity: &'static str,
    pub message: String,
    /// Who found it, such as `clangd` or `rustc`, when the server says.
    pub source: Option<String>,
    /// The code of the diagnostic, such as `E0425`, when it has one.
    pub code: Option<String>,
}

/// One list of diagnostics of a file.
///   - `version` is the version of the text the list was made for, as the
///     interface numbered it (see [`Lsp::change`]). `None` when the
///     server did not say.
///   - `more` is how many diagnostics were left out because the list had
///     more than [`DIAGNOSTICS_KEPT`].
#[derive(Debug, Clone, PartialEq, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticList {
    pub version: Option<i32>,
    pub items: Vec<Diagnostic>,
    pub more: usize,
}

/// The diagnostics of one file that changed. `sent` is the list the
/// server sent by itself and `asked` the list it gave when asked. A list
/// that did not change is `None`.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileDiagnostics {
    pub path: String,
    pub sent: Option<DiagnosticList>,
    pub asked: Option<DiagnosticList>,
}

/// What the settings and the source view know about the server of one
/// family.
///
/// `phase` is one of these.
///   - `detecting`: the installed servers are still being looked for.
///   - `missing`: no server of this family is installed.
///   - `found`: one is installed and not running.
///   - `starting`: it is being started.
///   - `loading`: it runs and is still reading the project.
///   - `ready`: it runs and has read the project.
///   - `failed`: it could not be started, or ended too often.
///
/// The other fields.
///   - `server`, `version` and `path` describe the installed program.
///   - `detail` says more for a person to read: why the server failed, or
///     why it is not used for a file.
///   - `generation` is a number that is another one each time the server
///     is started. A file that was opened in an earlier generation is not
///     known to the server that runs now.
///   - `endings` are the endings of the names of the files the family
///     serves, in small letters and without the dot.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerStatus {
    pub family: Family,
    pub label: &'static str,
    pub endings: Vec<&'static str>,
    pub phase: &'static str,
    pub server: Option<&'static str>,
    pub version: Option<String>,
    pub path: Option<String>,
    pub detail: Option<String>,
    pub generation: u32,
}

/// What `Lsp` tells the window: the diagnostics that changed, and the
/// state of every server when the state of one changed.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    pub diagnostics: Vec<FileDiagnostics>,
    pub servers: Option<Vec<ServerStatus>>,
}

/// The function that takes the reports.
pub type Sink = Box<dyn Fn(Report) + Send + Sync>;

/// What [`Lsp::open`] answers.
///   - `attached` is true when a server now knows the file. It is false
///     when no server of the file's language is installed or running,
///     and when the installed servers are still being looked for.
///   - `incremental` is true when the server takes changes as ranges of
///     the text. When it is false, every change must be the whole text.
///   - `generation` is the generation of the server (see
///     [`ServerStatus`]).
///   - `hover` and `completion` say whether the server answers those.
///   - `triggers` are the characters after which the server wants to be
///     asked for completions, such as `.`.
#[derive(Debug, Clone, PartialEq, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Opened {
    pub attached: bool,
    pub incremental: bool,
    pub generation: u32,
    pub hover: bool,
    pub completion: bool,
    pub triggers: Vec<String>,
}

/// One change of the text of a file. With a range, the characters from
/// `line`:`column` up to `end_line`:`end_column` are replaced with
/// `text`. Without one (`line` is `None`), `text` is the whole new text.
/// Lines are counted from 1 and columns from 0 in UTF-16 code units.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Change {
    pub line: Option<u32>,
    #[serde(default)]
    pub column: u32,
    #[serde(default)]
    pub end_line: u32,
    #[serde(default)]
    pub end_column: u32,
    pub text: String,
}

/// What a server says about the name at a place, for showing it in a
/// card. `markdown` is true when `text` is Markdown and false when it is
/// plain text.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Hover {
    pub text: String,
    pub markdown: bool,
}

/// One change a completion makes at another place of the file, such as
/// the line that imports what was completed. The fields are those of
/// [`Change`].
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtraEdit {
    pub line: u32,
    pub column: u32,
    pub end_line: u32,
    pub end_column: u32,
    pub text: String,
}

/// One thing that can be typed at the caret.
///   - `label` is what the list shows, and `detail` more about it, such
///     as its type.
///   - `kind` is what it is, such as `function` or `field`, or `None`.
///   - Choosing it replaces the characters of the caret's line from
///     `column` up to `end_column` with `insert`.
///   - `extra` are the changes it makes elsewhere in the file.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Completion {
    pub label: String,
    pub kind: Option<&'static str>,
    pub detail: Option<String>,
    pub insert: String,
    pub column: u32,
    pub end_column: u32,
    pub extra: Vec<ExtraEdit>,
}

/// What [`Lsp::completion`] answers. `more` is true when the server had
/// more than [`COMPLETIONS_KEPT`] that fit.
#[derive(Debug, Clone, PartialEq, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Completions {
    pub items: Vec<Completion>,
    pub more: bool,
}

/// The places a server named for a definition. `places` are the ones
/// inside the workspace, and `outside` is how many it named outside it,
/// such as a header of the system.
#[derive(Debug, Clone, PartialEq)]
pub struct Located {
    pub places: Vec<Place>,
    pub outside: usize,
}

/// How far the server of one family is.
#[derive(Debug, Clone, Copy, PartialEq)]
enum Phase {
    /// It does not run. The next `open` starts it.
    Idle,
    /// One thread is starting it. The others wait.
    Starting,
    Running,
    /// It does not run and is not started again.
    Failed,
}

/// The server of one family.
struct Server {
    found: Found,
    phase: Phase,
    client: Option<Client>,
    generation: u32,
    /// What the server said it can do, when it was started.
    can: Abilities,
    /// The work the server has said it is doing and has not said it
    /// finished, by the name the server gave each piece of work.
    working: HashSet<String>,
    /// True once the server has finished a piece of work or has given
    /// the diagnostics of a file, while it had no other work.
    settled: bool,
    /// What rust-analyzer says about itself: false while it still reads
    /// the project. `None` for a server that does not say.
    quiescent: Option<bool>,
    /// When the server was started, for each start within
    /// [`RESTART_WINDOW`].
    starts: VecDeque<Instant>,
    detail: Option<String>,
    /// The files that changed on disk and that the server was not told of
    /// yet, by their paths in the workspace.
    changed: BTreeMap<String, OnDisk>,
    /// True while the server deals with the changes it was sent last.
    telling: bool,
}

/// What happened to a file on disk.
#[derive(Debug, Clone, Copy, PartialEq)]
enum OnDisk {
    Added,
    Written,
    Removed,
}

impl OnDisk {
    /// The number the language server protocol has for it.
    fn number(self) -> u8 {
        match self {
            OnDisk::Added => 1,
            OnDisk::Written => 2,
            OnDisk::Removed => 3,
        }
    }

    /// What a server has to be told of a file to which `self` happened and
    /// then `next`, when it was not told of `self`. `None` when there is
    /// nothing to tell: the file was added and is gone again.
    fn then(self, next: OnDisk) -> Option<OnDisk> {
        match (self, next) {
            (OnDisk::Added, OnDisk::Removed) => None,
            (OnDisk::Added, _) => Some(OnDisk::Added),
            (_, OnDisk::Removed) => Some(OnDisk::Removed),
            (_, _) => Some(OnDisk::Written),
        }
    }
}

/// What a server said it can do.
#[derive(Debug, Clone, Default)]
struct Abilities {
    incremental: bool,
    /// True when the server gives diagnostics when it is asked.
    asked: bool,
    hover: bool,
    completion: bool,
    triggers: Vec<String>,
    declaration: bool,
    definition: bool,
    references: bool,
}

impl Server {
    /// True when the answers of the server can be taken as complete: it
    /// runs and has no work left.
    fn ready(&self) -> bool {
        self.phase == Phase::Running
            && self.working.is_empty()
            && self.settled
            && self.quiescent != Some(false)
    }
}

/// One file a server knows.
struct Doc {
    family: Family,
    uri: String,
    version: i32,
    generation: u32,
    /// True while a request for the diagnostics of the file is under
    /// way, and true in `again` when the file changed meanwhile.
    asking: bool,
    again: bool,
    /// The lists that changed and were not reported yet.
    sent: Option<DiagnosticList>,
    asked: Option<DiagnosticList>,
}

#[derive(Default)]
struct State {
    /// The installed servers, once they have been looked for.
    detected: bool,
    servers: HashMap<Family, Server>,
    /// The environment the servers are started with.
    env: BTreeMap<String, String>,
    docs: HashMap<String, Doc>,
    /// The file of each address a server knows a file by.
    by_uri: HashMap<String, String>,
    /// True when the state of a server changed and was not reported.
    status_changed: bool,
    /// True once [`Lsp::close_all`] was called.
    closed: bool,
    /// Why clangd was not used for the last C or C++ file, or `None`.
    cpp_note: Option<String>,
}

struct Shared {
    /// The folder of the workspace, without symbolic links, so that the
    /// paths a server answers with start with it.
    root: PathBuf,
    sink: Sink,
    state: Mutex<State>,
    /// Woken when a server has been started or could not be started.
    started: Condvar,
}

/// The language servers of one workspace. Cloning it gives another handle
/// to the same servers.
#[derive(Clone)]
pub struct Lsp {
    shared: Arc<Shared>,
}

impl Lsp {
    /// The language servers of the workspace in the folder `root`. None
    /// is looked for or started yet.
    pub fn new(root: &Path, sink: Sink) -> Lsp {
        let root = root.canonicalize().unwrap_or_else(|_| root.to_path_buf());
        Lsp {
            shared: Arc::new(Shared {
                root,
                sink,
                state: Mutex::new(State::default()),
                started: Condvar::new(),
            }),
        }
    }

    /// Looks for the installed servers. `env` is the environment of the
    /// user's login shell, which the servers are also started with. It
    /// starts each program once, so it belongs on a background thread.
    pub fn detect(&self, env: &ShellEnv) {
        let found = servers::detect(&self.shared.root, env);
        self.set_servers(found, env.vars().clone());
    }

    /// Takes `found` as the installed servers, to be started with the
    /// environment `env`. [`Lsp::detect`] and the tests use it.
    pub fn set_servers(
        &self,
        found: Vec<Found>,
        env: BTreeMap<String, String>,
    ) {
        {
            let mut state = self.lock();
            state.env = env;
            state.detected = true;
            for one in found {
                state.servers.entry(one.family).or_insert_with(|| Server {
                    found: one,
                    phase: Phase::Idle,
                    client: None,
                    generation: 0,
                    can: Abilities::default(),
                    working: HashSet::new(),
                    settled: false,
                    quiescent: None,
                    starts: VecDeque::new(),
                    detail: None,
                    changed: BTreeMap::new(),
                    telling: false,
                });
            }
            state.status_changed = true;
        }
        report(&self.shared);
    }

    /// The state of the server of every family.
    pub fn status(&self) -> Vec<ServerStatus> {
        statuses(&self.lock())
    }

    /// Tells the server of the file's language that the file at `rel`
    /// has the text `text`, and starts that server if it does not run.
    /// The file then has the version 1.
    ///
    /// A file that is already open is opened anew with `text`.
    pub fn open(&self, rel: &str, text: &str) -> Opened {
        let Some((family, language)) = Family::of(rel) else {
            return Opened::default();
        };
        if family == Family::Cpp
            && !servers::has_compile_commands(&self.shared.root, rel)
        {
            let mut state = self.lock();
            let note = "No compile_commands.json was found for the last C \
                        or C++ file, so clangd is not used for it."
                .to_string();
            if state.cpp_note.as_ref() != Some(&note) {
                state.cpp_note = Some(note);
                state.status_changed = true;
            }
            drop(state);
            report(&self.shared);
            return Opened::default();
        }
        let Some((client, generation, can)) = self.running(family) else {
            report(&self.shared);
            return Opened::default();
        };
        let uri = uri_of(&self.shared.root.join(rel));
        {
            let mut state = self.lock();
            if let Some(old) = state.docs.remove(rel) {
                client.notify(
                    "textDocument/didClose",
                    json!({ "textDocument": { "uri": old.uri } }),
                );
            }
            state.by_uri.insert(uri.clone(), rel.to_string());
            state.docs.insert(
                rel.to_string(),
                Doc {
                    family,
                    uri: uri.clone(),
                    version: 1,
                    generation,
                    asking: false,
                    again: false,
                    sent: None,
                    asked: None,
                },
            );
            if family == Family::Cpp && state.cpp_note.take().is_some() {
                state.status_changed = true;
            }
        }
        client.notify(
            "textDocument/didOpen",
            json!({ "textDocument": {
                "uri": uri,
                "languageId": language,
                "version": 1,
                "text": text,
            } }),
        );
        ask_diagnostics(&self.shared, rel);
        report(&self.shared);
        Opened {
            attached: true,
            incremental: can.incremental,
            generation,
            hover: can.hover,
            completion: can.completion,
            triggers: can.triggers,
        }
    }

    /// Tells the server that the text of the file at `rel` changed.
    /// `version` is the number the interface gives the text after the
    /// changes. It must be greater than the one before. Nothing happens
    /// for a file that is not open.
    pub fn change(&self, rel: &str, version: i32, changes: Vec<Change>) {
        let Some((client, uri)) = self.client_of(rel, |doc| {
            doc.version = version;
        }) else {
            return;
        };
        let changes: Vec<Value> = changes
            .into_iter()
            .map(|change| match change.line {
                Some(line) => json!({
                    "range": {
                        "start": position(line, change.column),
                        "end": position(change.end_line, change.end_column),
                    },
                    "text": change.text,
                }),
                None => json!({ "text": change.text }),
            })
            .collect();
        client.notify(
            "textDocument/didChange",
            json!({
                "textDocument": { "uri": uri, "version": version },
                "contentChanges": changes,
            }),
        );
        ask_diagnostics(&self.shared, rel);
    }

    /// Tells the server that the file at `rel` was saved. rust-analyzer
    /// runs `cargo check` then.
    pub fn save(&self, rel: &str) {
        if let Some((client, uri)) = self.client_of(rel, |_| {}) {
            client.notify(
                "textDocument/didSave",
                json!({ "textDocument": { "uri": uri } }),
            );
            ask_diagnostics(&self.shared, rel);
        }
    }

    /// Takes the changes `changes` of files on disk, for the servers that
    /// are told of them. It asks the disk about every changed file, so it
    /// belongs on a background thread.
    pub fn files_changed(&self, changes: &Changes) {
        for family in self.told() {
            let wanted = |path: &&String| {
                family.told_of().iter().any(|ending| path.ends_with(ending))
            };
            let mut found: BTreeMap<String, OnDisk> = BTreeMap::new();
            for path in changes.paths.iter().filter(wanted) {
                // A file that is gone and is not in `removed` was added
                // and removed again before anyone knew of it.
                if self.shared.root.join(path).is_file() {
                    found.insert(path.clone(), OnDisk::Written);
                }
            }
            for path in changes.added.iter().filter(wanted) {
                found.insert(path.clone(), OnDisk::Added);
            }
            for path in changes.removed.iter().filter(wanted) {
                found.insert(path.clone(), OnDisk::Removed);
            }
            self.keep_changed(family, found);
        }
    }

    /// Takes the file at `rel` as changed, for the servers that are told of
    /// changed files. The editor has just saved it.
    pub fn file_written(&self, rel: &str) {
        for family in self.told() {
            if family.told_of().iter().any(|ending| rel.ends_with(ending)) {
                let one = BTreeMap::from([(rel.to_string(), OnDisk::Written)]);
                self.keep_changed(family, one);
            }
        }
    }

    /// The families whose servers run and are told of changed files.
    fn told(&self) -> Vec<Family> {
        let state = self.lock();
        Family::ALL
            .into_iter()
            .filter(|family| !family.told_of().is_empty())
            .filter(|family| {
                state
                    .servers
                    .get(family)
                    .is_some_and(|server| server.phase == Phase::Running)
            })
            .collect()
    }

    /// Adds `found` to the changes the server of `family` is to be told
    /// of, and tells it now if it is not dealing with earlier ones.
    fn keep_changed(&self, family: Family, found: BTreeMap<String, OnDisk>) {
        let generation = {
            let mut state = self.lock();
            let Some(server) = state
                .servers
                .get_mut(&family)
                .filter(|server| server.phase == Phase::Running)
            else {
                return;
            };
            for (path, next) in found {
                let now = match server.changed.remove(&path) {
                    Some(before) => before.then(next),
                    None => Some(next),
                };
                if let Some(now) = now {
                    server.changed.insert(path, now);
                }
            }
            if server.telling {
                return;
            }
            server.telling = true;
            server.generation
        };
        send_changed(&self.shared, family, generation);
    }

    /// Tells the server that the file at `rel` is no longer shown. Its
    /// diagnostics are dropped.
    pub fn close(&self, rel: &str) {
        let mut state = self.lock();
        let Some(doc) = state.docs.remove(rel) else {
            return;
        };
        state.by_uri.remove(&doc.uri);
        let client = state
            .servers
            .get(&doc.family)
            .filter(|server| server.generation == doc.generation)
            .and_then(|server| server.client.clone());
        drop(state);
        if let Some(client) = client {
            client.notify(
                "textDocument/didClose",
                json!({ "textDocument": { "uri": doc.uri } }),
            );
        }
    }

    /// What the server says about the name at `line` and `column` of the
    /// file at `rel`. `line` is counted from 1. Returns `None` when the
    /// file is not open, when the server says nothing about that place
    /// and when it does not answer.
    pub fn hover(&self, rel: &str, line: u32, column: u32) -> Option<Hover> {
        let (client, uri) = self.client_of(rel, |_| {})?;
        let answer = client
            .request(
                "textDocument/hover",
                json!({
                    "textDocument": { "uri": uri },
                    "position": position(line, column),
                }),
                REQUEST_LIMIT,
            )
            .ok()?;
        hover_of(&answer)
    }

    /// What can be typed at `line` and `column` of the file at `rel`.
    ///
    /// `prefix` is the part of a name the user has typed in front of that
    /// place. Only the completions that start with it are returned,
    /// whatever the case of the letters, at most [`COMPLETIONS_KEPT`].
    /// `trigger` is the character the user typed last, when it is one of
    /// the characters the server wants to be asked after.
    pub fn completion(
        &self,
        rel: &str,
        line: u32,
        column: u32,
        prefix: &str,
        trigger: Option<&str>,
    ) -> Completions {
        let Some((client, uri)) = self.client_of(rel, |_| {}) else {
            return Completions::default();
        };
        let context = match trigger {
            Some(character) => {
                json!({ "triggerKind": 2, "triggerCharacter": character })
            }
            None => json!({ "triggerKind": 1 }),
        };
        let answer = client.request(
            "textDocument/completion",
            json!({
                "textDocument": { "uri": uri },
                "position": position(line, column),
                "context": context,
            }),
            REQUEST_LIMIT,
        );
        match answer {
            Ok(answer) => completions_of(&answer, line, column, prefix),
            Err(_) => Completions::default(),
        }
    }

    /// Where the server says the name at `line` and `column` of the file
    /// at `rel` is defined. With `declaration` true, a server that knows
    /// prototypes is asked for the prototype.
    ///
    /// Returns `None` when the answer cannot be taken as complete or
    /// there is none: the file is not open, the server is still reading
    /// the project, it does not answer within [`NAV_WAIT`], or it names
    /// no place.
    pub fn definition(
        &self,
        rel: &str,
        line: u32,
        column: u32,
        declaration: bool,
    ) -> Option<Located> {
        let (client, uri, can) = self.ready_client_of(rel)?;
        let method = if declaration && can.declaration {
            "textDocument/declaration"
        } else if can.definition {
            "textDocument/definition"
        } else {
            return None;
        };
        let answer = client
            .request(
                method,
                json!({
                    "textDocument": { "uri": uri },
                    "position": position(line, column),
                }),
                NAV_WAIT,
            )
            .ok()?;
        let located = self.located(&answer);
        (located.outside > 0 || !located.places.is_empty()).then_some(located)
    }

    /// Where the server says the name at `line` and `column` of the file
    /// at `rel` is used, with the places that define it. Only places
    /// inside the workspace are returned.
    ///
    /// Returns `None` in the cases [`Lsp::definition`] does.
    pub fn references(
        &self,
        rel: &str,
        line: u32,
        column: u32,
    ) -> Option<Vec<Place>> {
        let (client, uri, can) = self.ready_client_of(rel)?;
        if !can.references {
            return None;
        }
        let answer = client
            .request(
                "textDocument/references",
                json!({
                    "textDocument": { "uri": uri },
                    "position": position(line, column),
                    "context": { "includeDeclaration": true },
                }),
                NAV_WAIT,
            )
            .ok()?;
        let places = self.located(&answer).places;
        (!places.is_empty()).then_some(places)
    }

    /// Ends every server. Nothing is reported after it.
    pub fn close_all(&self) {
        let clients: Vec<Client> = {
            let mut state = self.lock();
            state.closed = true;
            state.docs.clear();
            state.by_uri.clear();
            state
                .servers
                .values_mut()
                .filter_map(|server| {
                    server.phase = Phase::Failed;
                    server.client.take()
                })
                .collect()
        };
        for client in clients {
            client.end();
        }
        self.shared.started.notify_all();
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        self.shared.state.lock().expect("the lock is not poisoned")
    }

    /// The connection to the server that knows the file at `rel` and the
    /// address the server knows the file by, after `update` has changed
    /// what is kept of the file. Returns `None` for a file that is not
    /// open, and for one that was opened in a server that has ended.
    fn client_of(
        &self,
        rel: &str,
        update: impl FnOnce(&mut Doc),
    ) -> Option<(Client, String)> {
        let mut state = self.lock();
        let doc = state.docs.get_mut(rel)?;
        let (family, generation, uri) =
            (doc.family, doc.generation, doc.uri.clone());
        update(doc);
        let server = state.servers.get(&family)?;
        if server.generation != generation {
            return None;
        }
        Some((server.client.clone()?, uri))
    }

    /// The same as `client_of`, for a server whose answers can be taken
    /// as complete, with what that server can do.
    fn ready_client_of(
        &self,
        rel: &str,
    ) -> Option<(Client, String, Abilities)> {
        let state = self.lock();
        let doc = state.docs.get(rel)?;
        let server = state.servers.get(&doc.family)?;
        if server.generation != doc.generation || !server.ready() {
            return None;
        }
        Some((server.client.clone()?, doc.uri.clone(), server.can.clone()))
    }

    /// The places of an answer to "where is this defined" or "where is
    /// this used". The answer is one place, a list of places, or nothing.
    fn located(&self, answer: &Value) -> Located {
        let one;
        let list: &[Value] = match answer {
            Value::Array(list) => list,
            Value::Null => &[],
            other => {
                one = [other.clone()];
                &one
            }
        };
        let mut located = Located {
            places: Vec::new(),
            outside: 0,
        };
        for item in list {
            // A place is given as `uri` and `range`, or, by a server that
            // also says what the place belongs to, as `targetUri` and
            // `targetSelectionRange`.
            let uri = item.get("uri").or_else(|| item.get("targetUri"));
            let range = item
                .get("targetSelectionRange")
                .or_else(|| item.get("range"));
            let (Some(uri), Some(range)) = (uri.and_then(Value::as_str), range)
            else {
                continue;
            };
            let Some(span) = span_of(range) else { continue };
            match self.rel_of(uri) {
                Some(path) => located.places.push(Place {
                    path,
                    line: span.line,
                    column: span.column,
                    end_column: if span.end_line == span.line {
                        span.end_column
                    } else {
                        span.column
                    },
                }),
                None => located.outside += 1,
            }
        }
        located
    }

    /// The path inside the workspace of the file a server names with
    /// `uri`, or `None` for a file outside it.
    fn rel_of(&self, uri: &str) -> Option<String> {
        if let Some(rel) = self.lock().by_uri.get(uri) {
            return Some(rel.clone());
        }
        let path = path_of(uri)?;
        // `path_of` gives a path without the prefix `\\?\`, so the folder
        // of the workspace is compared without it too.
        let root = self.shared.root.to_string_lossy();
        let root = Path::new(without_long_prefix(&root));
        let inside = path.strip_prefix(root).ok()?;
        Some(inside.to_string_lossy().replace('\\', "/"))
    }

    /// The running server of `family`, started if it does not run, with
    /// its generation and what it can do. Returns `None` when no server
    /// of the family is installed, when the installed servers are still
    /// being looked for, and when the server cannot be started.
    fn running(&self, family: Family) -> Option<(Client, u32, Abilities)> {
        let mut state = self.lock();
        loop {
            if state.closed {
                return None;
            }
            let server = state.servers.get_mut(&family)?;
            match server.phase {
                Phase::Running => {
                    let client = server.client.clone()?;
                    return Some((
                        client,
                        server.generation,
                        server.can.clone(),
                    ));
                }
                Phase::Failed => return None,
                Phase::Starting => {
                    state = self
                        .shared
                        .started
                        .wait(state)
                        .expect("the lock is not poisoned");
                }
                Phase::Idle => break,
            }
        }
        let server = state.servers.get_mut(&family)?;
        let now = Instant::now();
        server
            .starts
            .retain(|start| now.duration_since(*start) < RESTART_WINDOW);
        if server.starts.len() > RESTARTS {
            server.phase = Phase::Failed;
            server.detail = Some(format!(
                "{} ended {} times within five minutes, so it is not \
                 started again until the folder is opened again.",
                server.found.name,
                server.starts.len(),
            ));
            state.status_changed = true;
            return None;
        }
        server.starts.push_back(now);
        server.phase = Phase::Starting;
        server.generation += 1;
        server.working.clear();
        server.settled = false;
        server.quiescent = None;
        server.detail = None;
        server.changed.clear();
        server.telling = false;
        let generation = server.generation;
        let found = server.found.clone();
        let env = state.env.clone();
        state.status_changed = true;
        drop(state);
        report(&self.shared);

        let started = self.start(&found, &env, generation);
        let mut state = self.lock();
        let server = state.servers.get_mut(&family)?;
        let outcome = match started {
            Ok((client, can)) if server.generation == generation => {
                server.phase = Phase::Running;
                server.client = Some(client.clone());
                server.can = can.clone();
                Some((client, generation, can))
            }
            Ok((client, _)) => {
                client.kill();
                None
            }
            Err(why) => {
                server.phase = Phase::Failed;
                server.detail = Some(why);
                None
            }
        };
        state.status_changed = true;
        drop(state);
        self.shared.started.notify_all();
        outcome
    }

    /// Starts the program of `found` and greets it. Returns the
    /// connection and what the server said it can do, or why it could
    /// not be started, for a person to read.
    fn start(
        &self,
        found: &Found,
        env: &BTreeMap<String, String>,
        generation: u32,
    ) -> std::result::Result<(Client, Abilities), String> {
        let mut command = Command::new(&found.program);
        command
            .args(&found.args)
            .current_dir(&self.shared.root)
            .env_clear()
            .envs(env);
        servers::quiet(&mut command);
        let link = Arc::new(Link {
            shared: Arc::downgrade(&self.shared),
            family: found.family,
            generation,
        });
        let client = Client::start(command, link).map_err(|error| {
            format!("{} could not be started: {error}", found.name)
        })?;
        self.greet(found, client)
    }

    /// Sends the first request of a connection, which says what the app
    /// can do and asks what the server can do.
    fn greet(
        &self,
        found: &Found,
        client: Client,
    ) -> std::result::Result<(Client, Abilities), String> {
        let root_uri = uri_of(&self.shared.root);
        let name = self
            .shared
            .root
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_default();
        let mut params = json!({
            "processId": std::process::id(),
            "clientInfo": { "name": "Codjiva" },
            "rootUri": root_uri,
            "workspaceFolders": [{ "uri": root_uri, "name": name }],
            "capabilities": capabilities(found.family),
        });

        // `tsc` cannot read files such as `.svelte` files by itself. From
        // version 7.1 on, a project can name a program in its
        // `tsconfig.json` that turns such files into TypeScript
        // (`contentMappers`). `tsc` starts that program only when the
        // editor allows it with this option. Without the option, it reports
        // every import from such a file as an error. Version 7.0 ignores
        // the option.
        if found.name == "tsc" {
            params["initializationOptions"] =
                json!({ "runExternalCode": true });
        }

        let answer = client.request("initialize", params, REQUEST_LIMIT);
        match answer {
            Ok(result) => {
                client.notify("initialized", json!({}));
                Ok((client, abilities_of(&result)))
            }
            Err(failure) => {
                client.kill();
                let why = match failure {
                    Failure::Refused { message, .. } => message,
                    Failure::TimedOut => "it did not answer".to_string(),
                    Failure::Closed => "it ended at once".to_string(),
                };
                Err(format!("{} could not be started: {why}", found.name))
            }
        }
    }

    /// Connects to a language server that runs inside a test, as the
    /// server of `found`. The tests use it in place of starting a
    /// program.
    #[cfg(test)]
    fn connect_for_test(
        &self,
        found: Found,
        from: Box<dyn std::io::Read + Send>,
        to: Box<dyn std::io::Write + Send>,
    ) {
        let family = found.family;
        self.set_servers(vec![found.clone()], BTreeMap::new());
        let generation = 1;
        let link = Arc::new(Link {
            shared: Arc::downgrade(&self.shared),
            family,
            generation,
        });
        let client = Client::connect(from, to, link);
        let (client, can) = self.greet(&found, client).expect("the greeting");
        let mut state = self.lock();
        let server = state.servers.get_mut(&family).expect("the server");
        server.phase = Phase::Running;
        server.generation = generation;
        server.client = Some(client);
        server.can = can;
        server.starts.push_back(Instant::now());
    }
}

/// What the app tells the server of `family` it can do.
fn capabilities(family: Family) -> Value {
    let mut can = json!({
        "general": { "positionEncodings": ["utf-16"] },
        "window": { "workDoneProgress": true },
        "workspace": {
            "configuration": true,
            "workspaceFolders": true,
            "diagnostics": { "refreshSupport": true },
        },
        "textDocument": {
            "synchronization": { "didSave": true },
            "publishDiagnostics": { "versionSupport": true },
            "diagnostic": { "dynamicRegistration": true },
            "hover": { "contentFormat": ["markdown", "plaintext"] },
            "completion": {
                "contextSupport": true,
                "completionItem": {
                    "snippetSupport": false,
                    "insertReplaceSupport": false,
                    "documentationFormat": ["plaintext"],
                },
            },
            "definition": { "linkSupport": true },
            "declaration": { "linkSupport": true },
            "references": {},
        },
        // rust-analyzer then says when it has read the project.
        "experimental": { "serverStatusNotification": true },
    });
    // The server for Svelte watches the whole workspace itself when the
    // app does not say that it reports changed files. It opens every
    // source file for that and leaves out only `.git` and `node_modules`.
    // In a workspace with a large build folder it ran out of open files
    // and ended two seconds after its start. Told this, it watches
    // nothing, and the app reports the changed files it knows of (see
    // `Lsp::files_changed`).
    if !family.told_of().is_empty() {
        can["workspace"]["didChangeWatchedFiles"] =
            json!({ "dynamicRegistration": true });
    }
    can
}

/// What the answer to the first request says the server can do.
fn abilities_of(result: &Value) -> Abilities {
    let can = &result["capabilities"];
    // A server says a thing it can do as `true` or as an object with
    // options, and one it cannot do as `false` or not at all.
    let has = |name: &str| match &can[name] {
        Value::Bool(yes) => *yes,
        Value::Object(_) => true,
        _ => false,
    };
    // How the text is kept in step is a number, or an object with the
    // number as `change`. 2 means that changes are ranges of the text.
    let sync = match &can["textDocumentSync"] {
        Value::Number(kind) => kind.as_i64(),
        other => other["change"].as_i64(),
    };
    let triggers = can["completionProvider"]["triggerCharacters"]
        .as_array()
        .map(|list| {
            list.iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    Abilities {
        incremental: sync == Some(2),
        asked: has("diagnosticProvider"),
        hover: has("hoverProvider"),
        completion: has("completionProvider"),
        triggers,
        declaration: has("declarationProvider"),
        definition: has("definitionProvider"),
        references: has("referencesProvider"),
    }
}

/// What a connection tells the `Lsp` it belongs to. It names the server
/// by its family and generation, so that a message of a server that has
/// been replaced changes nothing.
struct Link {
    shared: std::sync::Weak<Shared>,
    family: Family,
    generation: u32,
}

impl Link {
    /// Runs `change` on the server of this connection, if that server is
    /// still the one that runs. `change` returns true when the state of
    /// the server changed in a way the window is told about.
    fn on_server(&self, change: impl FnOnce(&mut Server) -> bool) {
        let Some(shared) = self.shared.upgrade() else {
            return;
        };
        let mut state = shared.state.lock().expect("the lock is not poisoned");
        let Some(server) = state.servers.get_mut(&self.family) else {
            return;
        };
        if server.generation != self.generation {
            return;
        }
        let was = server.ready();
        let changed = change(server);
        if changed || was != server.ready() {
            state.status_changed = true;
        }
    }
}

impl Handler for Link {
    fn notification(&self, method: &str, params: Value) {
        match method {
            "textDocument/publishDiagnostics" => {
                let Some(shared) = self.shared.upgrade() else {
                    return;
                };
                let Some(uri) = params["uri"].as_str() else {
                    return;
                };
                let mut state =
                    shared.state.lock().expect("the lock is not poisoned");
                let Some(rel) = state.by_uri.get(uri).cloned() else {
                    return;
                };
                let generation = self.generation;
                let Some(doc) = state
                    .docs
                    .get_mut(&rel)
                    .filter(|doc| doc.generation == generation)
                else {
                    return;
                };
                let version =
                    params["version"].as_i64().map(|version| version as i32);
                doc.sent = Some(list_of(&params["diagnostics"], version));
                drop(state);
                self.on_server(|server| {
                    if server.working.is_empty() {
                        server.settled = true;
                    }
                    false
                });
            }
            "$/progress" => {
                let token = params["token"].to_string();
                match params["value"]["kind"].as_str() {
                    Some("begin") => self.on_server(|server| {
                        server.working.insert(token);
                        false
                    }),
                    Some("end") => self.on_server(|server| {
                        server.working.remove(&token);
                        if server.working.is_empty() {
                            server.settled = true;
                        }
                        false
                    }),
                    _ => {}
                }
            }
            "experimental/serverStatus" => {
                if let Some(quiescent) = params["quiescent"].as_bool() {
                    self.on_server(|server| {
                        server.quiescent = Some(quiescent);
                        false
                    });
                }
            }
            _ => {}
        }
    }

    fn request(&self, method: &str, params: Value) -> Option<Value> {
        match method {
            // The app has no settings for a server. Each setting the
            // server asks for is answered with "not set".
            "workspace/configuration" => {
                let count = params["items"].as_array().map_or(0, Vec::len);
                Some(Value::Array(vec![Value::Null; count]))
            }
            // A server can say after its start that it gives diagnostics
            // when asked.
            "client/registerCapability" => {
                let asked =
                    params["registrations"].as_array().is_some_and(|list| {
                        list.iter().any(|one| {
                            one["method"] == "textDocument/diagnostic"
                        })
                    });
                if asked {
                    self.on_server(|server| {
                        server.can.asked = true;
                        false
                    });
                    self.ask_all();
                }
                Some(Value::Null)
            }
            // The server says that the diagnostics it gave are out of
            // date, for example because it has read the project now.
            "workspace/diagnostic/refresh" => {
                self.ask_all();
                Some(Value::Null)
            }
            "workspace/workspaceFolders" => {
                let shared = self.shared.upgrade()?;
                Some(json!([{ "uri": uri_of(&shared.root), "name": "" }]))
            }
            "workspace/applyEdit" => Some(json!({ "applied": false })),
            "client/unregisterCapability"
            | "window/workDoneProgress/create"
            | "window/showMessageRequest"
            | "window/showDocument"
            | "workspace/semanticTokens/refresh"
            | "workspace/inlayHint/refresh"
            | "workspace/codeLens/refresh" => Some(Value::Null),
            _ => None,
        }
    }

    fn idle(&self) {
        if let Some(shared) = self.shared.upgrade() {
            report(&shared);
        }
    }

    fn exited(&self, why: String) {
        let Some(shared) = self.shared.upgrade() else {
            return;
        };
        {
            let mut state =
                shared.state.lock().expect("the lock is not poisoned");
            if state.closed {
                return;
            }
            let Some(server) = state.servers.get_mut(&self.family) else {
                return;
            };
            if server.generation != self.generation {
                return;
            }
            // The server ended by itself. The next `open` starts it
            // again, and the files it knew are opened anew by the
            // interface, which sees that the server is not running.
            server.phase = Phase::Idle;
            server.client = None;
            server.working.clear();
            server.settled = false;
            server.quiescent = None;
            server.changed.clear();
            server.telling = false;
            server.detail =
                Some(format!("{} ended by itself. {why}", server.found.name));
            let family = self.family;
            let gone: Vec<String> = state
                .docs
                .iter()
                .filter(|(_, doc)| doc.family == family)
                .map(|(rel, _)| rel.clone())
                .collect();
            for rel in gone {
                if let Some(doc) = state.docs.remove(&rel) {
                    state.by_uri.remove(&doc.uri);
                }
            }
            state.status_changed = true;
        }
        shared.started.notify_all();
        report(&shared);
    }
}

impl Link {
    /// Asks the server of this connection for the diagnostics of every
    /// file it knows.
    fn ask_all(&self) {
        let Some(shared) = self.shared.upgrade() else {
            return;
        };
        let family = self.family;
        let files: Vec<String> = shared
            .state
            .lock()
            .expect("the lock is not poisoned")
            .docs
            .iter()
            .filter(|(_, doc)| doc.family == family)
            .map(|(rel, _)| rel.clone())
            .collect();
        for rel in files {
            ask_diagnostics(&shared, &rel);
        }
    }
}

/// Sends the changes that are kept for the server of `family` to it, as
/// one message, and again when it has dealt with them, until no change is
/// left. `Server::telling` is true when this is called.
///
/// A server does not say when it has dealt with the changes. So a request
/// is sent after them, and the server comes to it when it is done with
/// what was sent before. The method of the request is one no server has.
/// The protocol says that a server answers a request it does not know,
/// when its name starts with `$/`, with an error. The error is the answer
/// that is waited for.
///
/// A server for Svelte then asks for the diagnostics of the open files to
/// be read again, by itself.
fn send_changed(shared: &Arc<Shared>, family: Family, generation: u32) {
    let (client, changed) = {
        let mut state = shared.state.lock().expect("the lock is not poisoned");
        let Some(server) = state
            .servers
            .get_mut(&family)
            .filter(|server| server.generation == generation)
        else {
            return;
        };
        let changed = std::mem::take(&mut server.changed);
        let client = server.client.clone().filter(|_| !changed.is_empty());
        let Some(client) = client else {
            server.telling = false;
            return;
        };
        (client, changed)
    };
    let changes: Vec<Value> = changed
        .iter()
        .map(|(path, what)| {
            json!({
                "uri": uri_of(&shared.root.join(path)),
                "type": what.number(),
            })
        })
        .collect();
    client.notify(
        "workspace/didChangeWatchedFiles",
        json!({ "changes": changes }),
    );
    let weak = Arc::downgrade(shared);
    client.request_then("$/codjiva/done", Value::Null, move |_| {
        if let Some(shared) = weak.upgrade() {
            send_changed(&shared, family, generation);
        }
    });
}

/// Asks the server of the file at `rel` for the diagnostics of the file,
/// if that server gives them when asked. At most one request for a file
/// is under way. When the file changes while one is, the server is asked
/// once more when the answer is there.
fn ask_diagnostics(shared: &Arc<Shared>, rel: &str) {
    let mut state = shared.state.lock().expect("the lock is not poisoned");
    let Some(doc) = state.docs.get(rel) else {
        return;
    };
    let (family, generation, version, uri) =
        (doc.family, doc.generation, doc.version, doc.uri.clone());
    let Some(server) = state.servers.get(&family) else {
        return;
    };
    if !server.can.asked || server.generation != generation {
        return;
    }
    let Some(client) = server.client.clone() else {
        return;
    };
    let doc = state.docs.get_mut(rel).expect("the file is open");
    if doc.asking {
        doc.again = true;
        return;
    }
    doc.asking = true;
    drop(state);

    let weak = Arc::downgrade(shared);
    let rel = rel.to_string();
    client.request_then(
        "textDocument/diagnostic",
        json!({ "textDocument": { "uri": uri } }),
        move |answer: Answer| {
            let Some(shared) = weak.upgrade() else { return };
            let mut state =
                shared.state.lock().expect("the lock is not poisoned");
            let Some(doc) = state
                .docs
                .get_mut(&rel)
                .filter(|doc| doc.generation == generation)
            else {
                return;
            };
            doc.asking = false;
            let again = std::mem::take(&mut doc.again);
            // An answer without `items` says that nothing changed since
            // the answer before.
            if let Ok(result) = &answer {
                if result["items"].is_array() {
                    doc.asked = Some(list_of(&result["items"], Some(version)));
                }
            }
            let answered = answer.is_ok();
            if let Some(server) = state.servers.get_mut(&family) {
                let was = server.ready();
                if answered && server.working.is_empty() {
                    server.settled = true;
                }
                if was != server.ready() {
                    state.status_changed = true;
                }
            }
            drop(state);
            if again {
                ask_diagnostics(&shared, &rel);
            }
        },
    );
}

/// Tells the window what changed since the last report: the lists of
/// diagnostics that are new, and the state of the servers if the state
/// of one changed. Nothing is sent when nothing changed.
fn report(shared: &Arc<Shared>) {
    let report = {
        let mut state = shared.state.lock().expect("the lock is not poisoned");
        if state.closed {
            return;
        }
        let mut diagnostics = Vec::new();
        for (rel, doc) in state.docs.iter_mut() {
            if doc.sent.is_some() || doc.asked.is_some() {
                diagnostics.push(FileDiagnostics {
                    path: rel.clone(),
                    sent: doc.sent.take(),
                    asked: doc.asked.take(),
                });
            }
        }
        let servers =
            std::mem::take(&mut state.status_changed).then(|| statuses(&state));
        if diagnostics.is_empty() && servers.is_none() {
            return;
        }
        Report {
            diagnostics,
            servers,
        }
    };
    (shared.sink)(report);
}

/// The state of the server of every family, in the order of
/// [`Family::ALL`].
fn statuses(state: &State) -> Vec<ServerStatus> {
    Family::ALL
        .into_iter()
        .map(|family| {
            let server = state.servers.get(&family);
            let phase = match server {
                None if state.detected => "missing",
                None => "detecting",
                Some(server) => match server.phase {
                    Phase::Idle => "found",
                    Phase::Starting => "starting",
                    Phase::Failed => "failed",
                    Phase::Running if server.ready() => "ready",
                    Phase::Running => "loading",
                },
            };
            let note = (family == Family::Cpp)
                .then(|| state.cpp_note.clone())
                .flatten();
            ServerStatus {
                family,
                label: family.label(),
                endings: family.endings(),
                phase,
                server: server.map(|server| server.found.name),
                version: server.and_then(|server| server.found.version.clone()),
                path: server.map(|server| {
                    server.found.program.to_string_lossy().into_owned()
                }),
                detail: server
                    .and_then(|server| server.detail.clone())
                    .or(note),
                generation: server.map_or(0, |server| server.generation),
            }
        })
        .collect()
}

/// A place as the language server protocol writes it: the line counted
/// from 0. `line` is counted from 1.
fn position(line: u32, column: u32) -> Value {
    json!({ "line": line.saturating_sub(1), "character": column })
}

/// A range of the text as this module keeps it. Lines are counted
/// from 1.
struct TextSpan {
    line: u32,
    column: u32,
    end_line: u32,
    end_column: u32,
}

/// The range `range` of a message of a server, or `None` when it is not a
/// range.
fn span_of(range: &Value) -> Option<TextSpan> {
    let number = |value: &Value| value.as_u64().map(|number| number as u32);
    Some(TextSpan {
        line: number(&range["start"]["line"])? + 1,
        column: number(&range["start"]["character"])?,
        end_line: number(&range["end"]["line"])? + 1,
        end_column: number(&range["end"]["character"])?,
    })
}

/// `text` cut to at most `most` characters.
fn cut(text: &str, most: usize) -> String {
    match text.char_indices().nth(most) {
        Some((end, _)) => text[..end].to_string(),
        None => text.to_string(),
    }
}

/// The diagnostics `items` of a message of a server, as a list for the
/// version `version` of the text. The errors are first, then the
/// warnings, the notes and the hints, each in the order of the file.
fn list_of(items: &Value, version: Option<i32>) -> DiagnosticList {
    let mut list: Vec<(u8, Diagnostic)> = items
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default()
        .iter()
        .filter_map(|item| {
            let span = span_of(&item["range"])?;
            // A diagnostic without a severity is shown as an error.
            let rank = item["severity"].as_u64().unwrap_or(1).clamp(1, 4) as u8;
            let severity = match rank {
                1 => "error",
                2 => "warning",
                3 => "info",
                _ => "hint",
            };
            let code = match &item["code"] {
                Value::String(code) => Some(code.clone()),
                Value::Number(code) => Some(code.to_string()),
                _ => None,
            };
            Some((
                rank,
                Diagnostic {
                    line: span.line,
                    column: span.column,
                    end_line: span.end_line,
                    end_column: span.end_column,
                    severity,
                    message: cut(
                        item["message"].as_str().unwrap_or(""),
                        MESSAGE_CHARS,
                    ),
                    source: item["source"].as_str().map(str::to_string),
                    code,
                },
            ))
        })
        .collect();
    list.sort_by_key(|(rank, one)| (*rank, one.line, one.column));
    let more = list.len().saturating_sub(DIAGNOSTICS_KEPT);
    list.truncate(DIAGNOSTICS_KEPT);
    DiagnosticList {
        version,
        items: list.into_iter().map(|(_, one)| one).collect(),
        more,
    }
}

/// The answer to a hover as text. A server gives the text as one string,
/// as an object with the text as `value`, or as a list of those.
fn hover_of(answer: &Value) -> Option<Hover> {
    let contents = &answer["contents"];
    let mut markdown = false;
    let mut parts: Vec<String> = Vec::new();
    let mut take = |part: &Value| match part {
        Value::String(text) => {
            markdown = true;
            parts.push(text.clone());
        }
        Value::Object(_) => {
            let text = part["value"].as_str().unwrap_or("");
            // With a `language`, the text is code of that language. It
            // is written as a block of code, so that it is drawn as one.
            if let Some(language) = part["language"].as_str() {
                markdown = true;
                parts.push(format!("```{language}\n{text}\n```"));
            } else {
                markdown |= part["kind"] == "markdown";
                parts.push(text.to_string());
            }
        }
        _ => {}
    };
    match contents {
        Value::Array(list) => list.iter().for_each(&mut take),
        other => take(other),
    }
    let text = parts
        .iter()
        .map(|part| part.trim())
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join("\n\n");
    if text.is_empty() {
        return None;
    }
    Some(Hover {
        text: cut(&text, HOVER_CHARS),
        markdown,
    })
}

/// The name the interface has for the kind of a completion, by the
/// number the language server protocol gives it.
fn completion_kind(kind: u64) -> Option<&'static str> {
    Some(match kind {
        2 => "method",
        3 | 4 => "function",
        5 | 10 => "field",
        6 => "variable",
        7 | 22 => "class",
        8 => "interface",
        9 | 19 => "module",
        13 | 20 => "enum",
        14 => "keyword",
        15 => "snippet",
        21 => "constant",
        25 => "type",
        _ => return None,
    })
}

/// The text of a snippet, without its marks for the places the user would
/// go to next. The editor has no such places.
///   - `$1` and `${1}` are removed.
///   - `${1:name}` becomes `name`, which can hold marks itself.
///   - `${1|one,two|}` becomes its first choice, `one`.
///   - `\\$`, `\\}` and `\\\\` become the character after the backslash.
fn plain_of_snippet(text: &str) -> String {
    let mut plain = String::with_capacity(text.len());
    let mut rest = text.chars().peekable();
    // How many marks with a text of their own are open.
    let mut open = 0;
    while let Some(one) = rest.next() {
        match one {
            '\\' if matches!(rest.peek(), Some('$' | '}' | '\\')) => {
                plain.extend(rest.next());
            }
            '}' if open > 0 => open -= 1,
            '$' if rest.peek().is_some_and(char::is_ascii_digit) => {
                while rest.next_if(char::is_ascii_digit).is_some() {}
            }
            '$' if rest.peek() == Some(&'{') => {
                rest.next();
                while rest.next_if(char::is_ascii_digit).is_some() {}
                match rest.next() {
                    Some(':') => open += 1,
                    Some('|') => {
                        let choices: String =
                            rest.by_ref().take_while(|c| *c != '}').collect();
                        let first = choices.split([',', '|']).next();
                        plain.push_str(first.unwrap_or(""));
                    }
                    // The `}` of a mark without a text.
                    _ => {}
                }
            }
            other => plain.push(other),
        }
    }
    plain
}

/// The completions of an answer that start with `prefix`, the best
/// first. `line` and `column` are the place they were asked for.
///
/// The answer is a list of completions, or an object with the list as
/// `items`. Each completion says with `sortText` where it belongs in the
/// list, and with `filterText` what the typed letters are compared to.
/// Both are the label when they are missing.
fn completions_of(
    answer: &Value,
    line: u32,
    column: u32,
    prefix: &str,
) -> Completions {
    let items = match answer {
        Value::Array(items) => items.as_slice(),
        other => other["items"]
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or_default(),
    };
    let typed = prefix.to_lowercase();
    let start = column.saturating_sub(prefix.encode_utf16().count() as u32);
    let mut fitting: Vec<(bool, &str, &Value)> = items
        .iter()
        .filter_map(|item| {
            let label = item["label"].as_str()?;
            let filter = item["filterText"].as_str().unwrap_or(label);
            if !filter.to_lowercase().starts_with(&typed) {
                return None;
            }
            // A completion that has the typed letters in the same case
            // comes before one that has them in another case.
            let other_case = !filter.starts_with(prefix);
            let sort = item["sortText"].as_str().unwrap_or(label);
            Some((other_case, sort, item))
        })
        .collect();
    fitting.sort_by(|a, b| (a.0, a.1).cmp(&(b.0, b.1)));
    let more = fitting.len() > COMPLETIONS_KEPT;
    fitting.truncate(COMPLETIONS_KEPT);

    let items = fitting
        .into_iter()
        .map(|(_, _, item)| {
            // clangd writes a space in front of a label.
            let label = item["label"].as_str().unwrap_or("").trim().to_string();
            // What is put into the text, and which characters of the
            // line it replaces. A completion that does not say replaces
            // the typed letters with its label.
            let edit = &item["textEdit"];
            let span = span_of(&edit["range"])
                .filter(|span| span.line == line && span.end_line == line);
            let (insert, from, to) = match (edit["newText"].as_str(), span) {
                (Some(text), Some(span)) => {
                    (text.to_string(), span.column, span.end_column)
                }
                _ => (
                    item["insertText"].as_str().unwrap_or(&label).to_string(),
                    start,
                    column,
                ),
            };
            // The app tells every server that it takes no snippets. The
            // server for Svelte sends them all the same.
            let insert = if item["insertTextFormat"] == 2 {
                plain_of_snippet(&insert)
            } else {
                insert
            };
            let extra = item["additionalTextEdits"]
                .as_array()
                .map(Vec::as_slice)
                .unwrap_or_default()
                .iter()
                .filter_map(|edit| {
                    let span = span_of(&edit["range"])?;
                    Some(ExtraEdit {
                        line: span.line,
                        column: span.column,
                        end_line: span.end_line,
                        end_column: span.end_column,
                        text: edit["newText"].as_str()?.to_string(),
                    })
                })
                .collect();
            Completion {
                label,
                kind: item["kind"].as_u64().and_then(completion_kind),
                detail: item["detail"]
                    .as_str()
                    .map(|detail| cut(detail.trim(), DETAIL_CHARS)),
                insert,
                column: from,
                end_column: to,
                extra,
            }
        })
        .collect();
    Completions { items, more }
}

/// The text of a path without the prefix `\\?\`. Windows gives that
/// prefix to the full form of a path on a drive, as in `\\?\C:\folder`,
/// and the address of a file has no place for it. A path on a network
/// share, which starts with `\\?\UNC\`, is returned as it is. So is a
/// path without the prefix.
fn without_long_prefix(text: &str) -> &str {
    match text.strip_prefix(r"\\?\") {
        Some(rest) if !rest.starts_with(r"UNC\") => rest,
        _ => text,
    }
}

/// The address a language server knows the file at `path` by: `file://`
/// and the path, with every character that is not a letter, a digit or
/// one of `-._~/` written as `%` and its two hexadecimal digits. On
/// Windows the path starts with a slash, has slashes for backslashes, and
/// is written without the prefix `\\?\` (see `without_long_prefix`).
fn uri_of(path: &Path) -> String {
    let text = path.to_string_lossy();
    let text = without_long_prefix(&text).replace('\\', "/");
    let mut uri = String::from("file://");
    if !text.starts_with('/') {
        uri.push('/');
    }
    for byte in text.bytes() {
        let plain = byte.is_ascii_alphanumeric()
            || matches!(byte, b'-' | b'.' | b'_' | b'~' | b'/');
        // The colon after the letter of a Windows drive is kept.
        if plain || (byte == b':' && cfg!(windows)) {
            uri.push(byte as char);
        } else {
            uri.push_str(&format!("%{byte:02X}"));
        }
    }
    uri
}

/// The path of the file a language server names with `uri`, or `None`
/// for an address that is not a file.
fn path_of(uri: &str) -> Option<PathBuf> {
    let rest = uri.strip_prefix("file://")?;
    let mut bytes = Vec::with_capacity(rest.len());
    let mut input = rest.bytes();
    while let Some(byte) = input.next() {
        if byte != b'%' {
            bytes.push(byte);
            continue;
        }
        let digits = [input.next()?, input.next()?];
        let digits = std::str::from_utf8(&digits).ok()?;
        bytes.push(u8::from_str_radix(digits, 16).ok()?);
    }
    let text = String::from_utf8(bytes).ok()?;
    // `file:///C:/folder` names `C:/folder` on Windows.
    let text = if cfg!(windows) {
        text.trim_start_matches('/').to_string()
    } else {
        text
    };
    Some(PathBuf::from(text))
}

#[cfg(test)]
mod tests;
