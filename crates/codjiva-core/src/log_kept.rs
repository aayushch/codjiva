//! What the log view keeps in the core between two questions about a file:
//! the lines its filter found, its errors and warnings, its table, the
//! numbers of its info panel, and how the colours of one chunk go on into the
//! next.
//!
//! These results are made by reading the file, and a file that has grown is
//! read on from where the last reading stopped. So they have to be kept for
//! every log that is on screen. Two logs are on screen while the editor area
//! is split. With one result for both, each question about one log would
//! drop the result of the other, and every new line would make the app read
//! a whole file again.
//!
//! The results are kept for these files and no others:
//!   - the logs on screen (`FileMaps::pinned`), which are at most
//!     [`LOGS_ON_SCREEN`],
//!   - the file that was asked about last. The interface can ask about a
//!     file a moment before it says that the file is on screen.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use crate::log_info::InfoState;
use crate::logs::LogState;
use crate::table::TableState;
use crate::workspace::Carried;

/// How many logs can be on screen in one window: one on each side of a split
/// editor area.
pub const LOGS_ON_SCREEN: usize = 2;

/// What is kept for one file.
#[derive(Default)]
pub struct LogKept {
    pub(crate) logs: LogState,
    pub(crate) table: TableState,
    pub(crate) info: InfoState,
    /// What `Workspace::paint_chunk` found out about the lines that go on
    /// from one chunk into the next.
    pub(crate) carried: Mutex<Carried>,
}

impl LogKept {
    /// Stops the readings of the file that are running, because nobody waits
    /// for them any more.
    fn stop(&self) {
        self.logs.stop();
        self.table.stop();
        self.info.stop();
    }
}

/// What is kept for each file. The file that was asked about last is last.
#[derive(Default)]
pub struct LogsKept {
    files: Mutex<Vec<(PathBuf, Arc<LogKept>)>>,
}

impl LogsKept {
    /// What is kept for the file at `path`. `on_screen` are the paths of the
    /// logs on screen. What was kept for any other file is dropped.
    pub fn of(&self, path: &Path, on_screen: &[PathBuf]) -> Arc<LogKept> {
        let mut files = self.files.lock().expect("the lock is whole");
        let kept = match files.iter().position(|(of, _)| of == path) {
            Some(at) => files.remove(at).1,
            None => Arc::default(),
        };
        files.push((path.to_path_buf(), kept.clone()));
        drop_others(&mut files, on_screen);
        kept
    }

    /// Drops what is kept for files that are neither in `on_screen` nor the
    /// file that was asked about last.
    pub fn keep_only(&self, on_screen: &[PathBuf]) {
        let mut files = self.files.lock().expect("the lock is whole");
        drop_others(&mut files, on_screen);
    }
}

fn drop_others(
    files: &mut Vec<(PathBuf, Arc<LogKept>)>,
    on_screen: &[PathBuf],
) {
    let last = files.last().map(|(path, _)| path.clone());
    files.retain(|(path, kept)| {
        let stays = Some(path) == last.as_ref() || on_screen.contains(path);
        if !stays {
            kept.stop();
        }
        stays
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn paths(kept: &LogsKept) -> Vec<String> {
        let files = kept.files.lock().unwrap();
        files
            .iter()
            .map(|(path, _)| path.to_string_lossy().into_owned())
            .collect()
    }

    #[test]
    fn one_file_is_kept_while_one_log_is_on_screen() {
        let kept = LogsKept::default();
        let (a, b) = (PathBuf::from("a.log"), PathBuf::from("b.log"));
        kept.of(&a, std::slice::from_ref(&a));
        // `b` takes the place of `a` on screen. Its first question can come
        // before the interface has said so.
        kept.of(&b, std::slice::from_ref(&a));
        kept.keep_only(std::slice::from_ref(&b));
        assert_eq!(paths(&kept), ["b.log"]);
    }

    #[test]
    fn two_logs_on_screen_keep_their_results_side_by_side() {
        let kept = LogsKept::default();
        let (a, b) = (PathBuf::from("a.log"), PathBuf::from("b.log"));
        let on_screen = [a.clone(), b.clone()];
        let first = kept.of(&a, &on_screen);
        kept.of(&b, &on_screen);
        assert!(Arc::ptr_eq(&first, &kept.of(&a, &on_screen)));
        kept.of(Path::new("c.log"), &on_screen);
        assert_eq!(paths(&kept), ["b.log", "a.log", "c.log"]);
        kept.of(&b, &on_screen);
        assert_eq!(paths(&kept), ["a.log", "b.log"]);
    }
}
