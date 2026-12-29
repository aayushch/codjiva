//! What a session says by itself, without being asked.

use codjiva_core::log_watch::FileWatches;
use codjiva_core::lsp::Report;
use codjiva_core::watch::Changes;
use serde::Serialize;
use std::sync::Arc;

/// Where the events of a session go. It is called on the threads that watch
/// files and that read what language servers say, so it must return soon.
pub type Tell = Arc<dyn Fn(&Event) + Send + Sync>;

/// One event. It is serialised as its content alone. The interface gets the
/// name of the event ([`Event::name`]) beside it.
#[derive(Debug, Clone, Serialize)]
#[serde(untagged)]
pub enum Event {
    FsChanged(FsChanged),
    FileChanged(FileChanged),
    /// The watches of every log file whose watches found something.
    WatchesChanged(Vec<FileWatches>),
    LspChanged(Report),
    CommandEnded(CommandEnded),
}

impl Event {
    /// The name the interface listens for (see `ui/src/lib/ipc/tauri.ts`).
    pub fn name(&self) -> &'static str {
        match self {
            Event::FsChanged(_) => "fs-changed",
            Event::FileChanged(_) => "file-changed",
            Event::WatchesChanged(_) => "log-watches-changed",
            Event::LspChanged(_) => "lsp-changed",
            Event::CommandEnded(_) => "log-command-ended",
        }
    }
}

/// One report of changes on disk, and whether one of the changed files is a
/// file git does not ignore. The interface asks git for the changed files
/// again only for such a report.
#[derive(Debug, Clone, Serialize)]
pub struct FsChanged {
    #[serde(flatten)]
    pub changes: Changes,
    pub git: bool,
}

/// A log file that is followed changed (see `Session::follow_file`): its path
/// inside the workspace, and whether the file is gone.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileChanged {
    pub rel_path: String,
    pub gone: bool,
}

/// A command whose output is shown as a log has ended (see
/// `Session::start_log_command`): the path of the file the output was written
/// to, and the exit code when the command has one.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandEnded {
    pub rel_path: String,
    pub code: Option<i32>,
}
