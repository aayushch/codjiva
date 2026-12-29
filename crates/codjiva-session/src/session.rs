//! One open folder and what runs for it.

use crate::event::{Event, FsChanged, Tell};
use crate::nav::NavState;
use crate::shared::Shared;
use codjiva_core::error::{AppError, Result};
use codjiva_core::format::Formatters;
use codjiva_core::git_status;
use codjiva_core::jobs::Validator;
use codjiva_core::lsp::Lsp;
use codjiva_core::poll::FilePoll;
use codjiva_core::spool::Commands;
use codjiva_core::store::{self, StoreStatus};
use codjiva_core::terminal::Terminals;
use codjiva_core::watch::{Changes, DirWatcher};
use codjiva_core::workspace::Workspace;
use serde::Serialize;
use std::collections::HashMap;
use std::sync::{Arc, Mutex, RwLock};
use tokio_util::sync::CancellationToken;

pub struct Session {
    pub shared: Arc<Shared>,
    pub(crate) tell: Tell,
    /// The folder that is open. `None` while none is.
    folder: RwLock<Option<Arc<Workspace>>>,
    pub(crate) watcher: Mutex<Option<DirWatcher>>,
    /// The log files the source view follows, each by its path inside the
    /// workspace with the thread that looks at it. It has two files while
    /// both sides of a split editor area show a log (see
    /// `Session::follow_file`).
    pub(crate) followed: Mutex<Vec<(String, FilePoll)>>,
    /// The commands whose output is written to a file for the log view. They
    /// are stopped when another folder is opened, when the folder is closed
    /// and when the session ends.
    pub commands: Arc<Commands>,
    /// The shells of the terminal panel. They are ended when the commands
    /// above are stopped.
    pub terminals: Terminals,
    pub(crate) nav: NavState,
    /// The language servers of the open folder. `None` while no folder is
    /// open. They are ended when the commands above are stopped.
    pub(crate) lsp: Mutex<Option<Lsp>>,
    /// The formatter programs of the open folder. `None` while no folder is
    /// open.
    pub(crate) formatters: Mutex<Option<Arc<Formatters>>>,
    /// Runs the self-test of what a job made, in the window that shows the
    /// folder.
    pub(crate) validator: Arc<dyn Validator>,
    /// The jobs and questions that are running, by their id, each with the
    /// switch that stops it.
    pub(crate) running: Mutex<HashMap<String, CancellationToken>>,
}

/// What the interface learns of a folder that was opened.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Opened {
    pub root: String,
    pub name: String,
    pub store: StoreStatus,
}

/// The error for a command that needs an open folder when none is open.
pub(crate) fn no_folder() -> AppError {
    AppError::new("no_workspace", "Open a folder first.")
}

impl Session {
    /// A session without an open folder. Its events go to `tell`, and
    /// `validator` runs the self-tests of its jobs.
    pub fn new(
        shared: Arc<Shared>,
        tell: Tell,
        validator: Arc<dyn Validator>,
    ) -> Arc<Session> {
        Arc::new(Session {
            shared,
            tell,
            folder: RwLock::new(None),
            watcher: Mutex::new(None),
            followed: Mutex::new(Vec::new()),
            commands: Arc::new(Commands::default()),
            terminals: Terminals::default(),
            nav: NavState::default(),
            lsp: Mutex::new(None),
            formatters: Mutex::new(None),
            validator,
            running: Mutex::default(),
        })
    }

    /// The folder that is open, or the error the interface shows when a
    /// command needs one and none is open.
    pub fn workspace(&self) -> Result<Arc<Workspace>> {
        self.open_workspace().ok_or_else(no_folder)
    }

    /// The folder that is open, if one is.
    pub fn open_workspace(&self) -> Option<Arc<Workspace>> {
        self.folder
            .read()
            .expect("the workspace lock is not poisoned")
            .clone()
    }

    /// Makes `ws` the open folder, in place of the folder that was open.
    /// What ran for that folder is ended.
    pub fn open_folder(self: &Arc<Self>, ws: Arc<Workspace>) -> Result<Opened> {
        ws.start_indexing();
        self.commands.stop_all();
        self.terminals.close_all();
        self.begin_language_servers(&ws);
        self.begin_formatters(&ws);
        let watcher = self.watch_folder(&ws)?;
        self.watch_logs(&ws);
        self.stop_following();
        *self
            .watcher
            .lock()
            .expect("the watcher lock is not poisoned") = Some(watcher);
        let opened = Opened {
            root: ws.root().to_string_lossy().into_owned(),
            name: ws.name().to_string(),
            store: store::status(&ws)?,
        };
        *self
            .folder
            .write()
            .expect("the workspace lock is not poisoned") = Some(ws);
        Ok(opened)
    }

    /// Starts to watch the folder `ws`, which is about to be opened. A report
    /// of changes brings the lists of files up to date, and is told to the
    /// interface and to the language servers.
    fn watch_folder(&self, ws: &Arc<Workspace>) -> Result<DirWatcher> {
        let tell = Arc::clone(&self.tell);
        let indexed = Arc::clone(ws);
        let servers = self.language_servers()?;
        DirWatcher::new(ws.root(), move |changes: Changes| {
            // A file the user treats as a log is written to many times a
            // second. Its changes are left out here, so that they start
            // none of the work below. The source view follows the log file
            // it shows by itself (see `Session::follow_file`).
            let changes = changes.without(|path| indexed.is_log_file(path));
            if changes.paths.is_empty() {
                return;
            }
            // The quick-open list is read again when a file was added,
            // removed or renamed. When only the content of files changed,
            // the navigation index reads those files again. Both happen on
            // background threads.
            indexed.files_changed(&changes);
            let git = git_status::has_unignored(&indexed, &changes.paths);
            let event = Event::FsChanged(FsChanged { changes, git });
            tell(&event);
            if let Event::FsChanged(changed) = &event {
                servers.files_changed(&changed.changes);
            }
        })
    }

    /// Starts to look at the watches of log files of the folder `ws`, which
    /// is about to be opened. That happens on a thread of its own, which
    /// tells the interface what it found.
    fn watch_logs(self: &Arc<Self>, ws: &Arc<Workspace>) {
        let session = Arc::downgrade(self);
        let watched = Arc::downgrade(ws);
        ws.watches_start(move |found| {
            // A folder that was closed, or that another folder took the
            // place of, can still be in use by a running command for a
            // moment. What its watches find is not told to the interface,
            // which shows the other folder by then.
            let Some(session) = session.upgrade() else {
                return;
            };
            let is_open = session
                .open_workspace()
                .zip(watched.upgrade())
                .is_some_and(|(open, mine)| Arc::ptr_eq(&open, &mine));
            if is_open {
                (session.tell)(&Event::WatchesChanged(found));
            }
        });
    }

    /// Follows no log file any more.
    fn stop_following(&self) {
        self.followed
            .lock()
            .expect("the followed files lock is not poisoned")
            .clear();
    }

    /// Ends what runs for the open folder: its commands, its terminals and
    /// its language servers. This waits for programs to end.
    pub fn end_programs(&self) {
        self.commands.stop_all();
        self.terminals.close_all();
        self.end_language_servers();
    }

    /// Ends what runs for the open folder, and lets go of the folder, its
    /// watcher, its formatters and the files that are followed.
    pub fn close_folder(&self) {
        self.end_programs();
        *self
            .watcher
            .lock()
            .expect("the watcher lock is not poisoned") = None;
        self.stop_following();
        *self.formatters.lock().expect("the lock is not poisoned") = None;
        *self
            .folder
            .write()
            .expect("the workspace lock is not poisoned") = None;
    }
}
