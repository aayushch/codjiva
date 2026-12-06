//! Watches one file for changes by looking at it at a fixed interval.
//!
//! The app follows the log file that is on screen with this. A log file is
//! written to many times a second, and the watcher of folders (`watch.rs`)
//! is not used for it, because the interface does work for every change
//! that watcher reports which a growing log does not need.
//!
//! Looking at a file means asking the file system for its size and for the
//! time of its last change. That reads nothing of the file, and it works
//! the same on every operating system and on a network drive.

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, UNIX_EPOCH};

/// How long a [`FilePoll`] waits between two looks at its file. It is the
/// time the watcher of folders collects changes for before it reports them
/// (`DEBOUNCE` in `watch.rs`), so a file that is followed is shown as fast
/// as a file that is not.
pub const POLL_EVERY: Duration = Duration::from_millis(250);

/// What a [`FilePoll`] saw.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Seen {
    /// The file has another size or another time of its last change than
    /// at the look before. A file that was gone and is there again counts
    /// as changed.
    Changed,
    /// The file was there at the look before and is gone now.
    Gone,
}

/// The size of the file at `path` and the time of its last change, or
/// `None` when the file is not there.
fn facts_of(path: &PathBuf) -> Option<(u64, u128)> {
    let meta = std::fs::metadata(path).ok()?;
    let modified = meta
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |since| since.as_nanos());
    Some((meta.len(), modified))
}

/// A thread that looks at one file every `every` and reports what changed.
/// The thread ends when this value is dropped.
pub struct FilePoll {
    stop: Arc<AtomicBool>,
}

impl FilePoll {
    /// Starts to look at the file at `path`. `on_seen` is called from a
    /// background thread each time a look finds the file changed or gone.
    /// The state the file is in at the start is not reported.
    pub fn start(
        path: PathBuf,
        every: Duration,
        on_seen: impl Fn(Seen) + Send + 'static,
    ) -> FilePoll {
        let stop = Arc::new(AtomicBool::new(false));
        let stopped = Arc::clone(&stop);
        let mut before = facts_of(&path);
        std::thread::spawn(move || loop {
            std::thread::sleep(every);
            if stopped.load(Ordering::SeqCst) {
                return;
            }
            let now = facts_of(&path);
            if now == before {
                continue;
            }
            before = now;
            on_seen(if now.is_some() {
                Seen::Changed
            } else {
                Seen::Gone
            });
        });
        FilePoll { stop }
    }
}

impl Drop for FilePoll {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;

    #[test]
    fn reports_a_file_that_grows_and_one_that_is_gone_and_back() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("a.log");
        std::fs::write(&path, b"one\n").unwrap();
        let (tx, rx) = mpsc::channel();
        let every = Duration::from_millis(20);
        let poll = FilePoll::start(path.clone(), every, move |seen| {
            let _ = tx.send(seen);
        });
        let wait = Duration::from_secs(5);
        // Nothing is reported for a file that stays as it is.
        assert!(rx.recv_timeout(Duration::from_millis(100)).is_err());

        std::fs::write(&path, b"one\ntwo\n").unwrap();
        assert_eq!(rx.recv_timeout(wait), Ok(Seen::Changed));
        std::fs::remove_file(&path).unwrap();
        assert_eq!(rx.recv_timeout(wait), Ok(Seen::Gone));
        std::fs::write(&path, b"new\n").unwrap();
        assert_eq!(rx.recv_timeout(wait), Ok(Seen::Changed));

        // After the poll was dropped, nothing more is reported.
        drop(poll);
        std::thread::sleep(Duration::from_millis(60));
        std::fs::write(&path, b"new\nand more\n").unwrap();
        assert!(rx.recv_timeout(Duration::from_millis(150)).is_err());
    }
}
