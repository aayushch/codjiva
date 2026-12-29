//! Watches folders of the workspace for changes on disk.
//!
//! Only the folders the caller names are watched, each without its subfolders.
//! The interface names the folders that are expanded in the file tree, and the
//! app adds the folders of every file an artifact was made from. That keeps the
//! number of watches small in a repository with a hundred thousand files, on
//! every operating system.
//!
//! A report also says whether a file or folder was added, removed or renamed,
//! or whether only the content of files changed (`Changes::entries_changed`).
//! The operating systems do not all say which of the two happened, so the
//! watcher keeps the names in each watched folder and compares them with the
//! names that are there when a report is made.

use crate::error::{AppError, Result};
use crate::names::DOT_DIR;
use crate::workspace::to_rel_string;
use notify::event::{AccessKind, AccessMode};
use notify::{
    EventHandler, EventKind, PathsMut, RecommendedWatcher, RecursiveMode,
    Watcher, WatcherKind,
};
use notify_debouncer_mini::{
    new_debouncer_opt, DebounceEventResult, Debouncer,
};
use std::collections::{BTreeSet, HashMap};
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

/// Changes are collected for this long before they are reported, so saving one
/// file from an editor, which often touches several paths, produces one report.
const DEBOUNCE: Duration = Duration::from_millis(250);

/// One report of changes. Paths are relative to the workspace root, with `/`
/// separators.
#[derive(Debug, Clone, Default, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Changes {
    /// The watched folders in which something changed. `""` is the workspace
    /// root.
    pub dirs: Vec<String>,
    /// The files and folders that changed.
    pub paths: Vec<String>,
    /// True when a file or folder was added to a watched folder, removed
    /// from it or renamed in it. False when only the content of files
    /// changed.
    pub entries_changed: bool,
    /// The files and folders that were added to a watched folder, and the
    /// ones that were removed from it, as far as the names kept of the
    /// folder tell. A file that was renamed is in both, by its two names.
    /// The language servers are told them. The interface is not.
    #[serde(skip)]
    pub added: Vec<String>,
    #[serde(skip)]
    pub removed: Vec<String>,
}

impl Changes {
    /// These changes without the paths for which `left_out` answers true.
    /// A folder stays in `dirs` only while one of the paths that are left
    /// is in it.
    pub fn without(self, left_out: impl Fn(&str) -> bool) -> Changes {
        let kept = |paths: Vec<String>| -> Vec<String> {
            paths.into_iter().filter(|path| !left_out(path)).collect()
        };
        let paths = kept(self.paths);
        let dirs: BTreeSet<String> = paths
            .iter()
            .map(|path| match path.rsplit_once('/') {
                Some((dir, _)) => dir.to_string(),
                None => String::new(),
            })
            .collect();
        Changes {
            dirs: dirs.into_iter().collect(),
            paths,
            entries_changed: self.entries_changed,
            added: kept(self.added),
            removed: kept(self.removed),
        }
    }
}

/// The watcher of the operating system without the reports that a file was
/// opened or read.
///
/// Linux reports those as well. The app reads a file because it changed. If
/// that read were reported as a change, the app would read the file again,
/// and so on without end.
struct ChangeWatcher(RecommendedWatcher);

/// True for a report that says that something changed. A file that was open
/// for writing and is closed now has changed.
fn is_change(kind: &EventKind) -> bool {
    match kind {
        EventKind::Access(AccessKind::Close(AccessMode::Write)) => true,
        EventKind::Access(_) => false,
        _ => true,
    }
}

impl Watcher for ChangeWatcher {
    fn new<F: EventHandler>(
        mut handler: F,
        config: notify::Config,
    ) -> notify::Result<Self> {
        let changes_only = move |report: notify::Result<notify::Event>| {
            let is_read = matches!(&report, Ok(e) if !is_change(&e.kind));
            if !is_read {
                handler.handle_event(report);
            }
        };
        RecommendedWatcher::new(changes_only, config).map(ChangeWatcher)
    }

    fn watch(
        &mut self,
        path: &Path,
        mode: RecursiveMode,
    ) -> notify::Result<()> {
        self.0.watch(path, mode)
    }

    fn unwatch(&mut self, path: &Path) -> notify::Result<()> {
        self.0.unwatch(path)
    }

    fn paths_mut<'me>(&'me mut self) -> Box<dyn PathsMut + 'me> {
        self.0.paths_mut()
    }

    fn configure(&mut self, config: notify::Config) -> notify::Result<bool> {
        self.0.configure(config)
    }

    fn kind() -> WatcherKind {
        RecommendedWatcher::kind()
    }
}

/// The names of the files and folders in each watched folder, by the
/// folder's path relative to the workspace root. `None` stands for a folder
/// that could not be read.
type Listings = Arc<Mutex<HashMap<String, Option<Vec<OsString>>>>>;

/// The names of the files and folders in `dir`, sorted. `None` when the
/// folder cannot be read, for example because it was deleted.
fn names_in(dir: &Path) -> Option<Vec<OsString>> {
    let mut names: Vec<OsString> = std::fs::read_dir(dir)
        .ok()?
        .flatten()
        .map(|entry| entry.file_name())
        .collect();
    names.sort_unstable();
    Some(names)
}

/// The folder a path is in, as a path relative to the workspace root. `""`
/// for a path in the root.
fn parent_of(rel: &str) -> &str {
    rel.rsplit_once('/').map_or("", |(dir, _)| dir)
}

/// What is different in the names of the folders a report is about.
#[derive(Debug, Default)]
struct NamesChanged {
    /// The value of [`Changes::entries_changed`].
    changed: bool,
    added: Vec<String>,
    removed: Vec<String>,
}

/// The names that are in `names` and not in `other`, as paths in the
/// folder `folder`. Both lists are sorted.
fn names_only_in(
    folder: &str,
    names: &Option<Vec<OsString>>,
    other: &Option<Vec<OsString>>,
) -> Vec<String> {
    let other = other.as_deref().unwrap_or_default();
    names
        .iter()
        .flatten()
        .filter(|name| other.binary_search(name).is_err())
        .map(|name| to_rel_string(&Path::new(folder).join(name)))
        .collect()
}

/// Compares the names in the folders a report is about with the names that
/// are kept in `listings`. The kept names of a folder that has other names
/// now are replaced by those.
///
/// The folders that are compared are the folder each of `paths` is in, and
/// each of `paths` that is a watched folder itself. A path that is in no
/// watched folder and is no watched folder counts as a change of the
/// names, because nothing is known about the folder it is in.
fn names_changed(
    root: &Path,
    listings: &Listings,
    paths: &[String],
) -> NamesChanged {
    let mut listings = listings.lock().expect("the lock is not poisoned");
    let mut folders: BTreeSet<&str> = BTreeSet::new();
    let mut found = NamesChanged::default();
    for path in paths {
        let parent = parent_of(path);
        let known = [path.as_str(), parent]
            .into_iter()
            .filter(|folder| listings.contains_key(*folder))
            .map(|folder| folders.insert(folder))
            .count();
        found.changed |= known == 0;
    }
    for folder in folders {
        let now = names_in(&root.join(folder));
        if let Some(kept) = listings.get_mut(folder) {
            if *kept != now {
                found.added.extend(names_only_in(folder, &now, kept));
                found.removed.extend(names_only_in(folder, kept, &now));
                *kept = now;
                found.changed = true;
            }
        }
    }
    found
}

pub struct DirWatcher {
    root: PathBuf,
    debouncer: Debouncer<ChangeWatcher>,
    watched: BTreeSet<String>,
    listings: Listings,
}

impl DirWatcher {
    /// Creates a watcher for the workspace at `root`. `on_change` is called
    /// from a background thread each time watched folders change.
    pub fn new(
        root: &Path,
        on_change: impl Fn(Changes) + Send + 'static,
    ) -> Result<DirWatcher> {
        let base = root.to_path_buf();
        let listings = Listings::default();
        let kept = Arc::clone(&listings);
        let config =
            notify_debouncer_mini::Config::default().with_timeout(DEBOUNCE);
        let debouncer =
            new_debouncer_opt(config, move |result: DebounceEventResult| {
                let Ok(events) = result else { return };
                let mut dirs = BTreeSet::new();
                let mut paths = BTreeSet::new();
                for event in events {
                    let Ok(rel) = event.path.strip_prefix(&base) else {
                        continue;
                    };
                    let rel_text = to_rel_string(rel);
                    // Changes inside Codjiva's own folder are reported through
                    // job events instead.
                    if rel_text == DOT_DIR
                        || rel_text.starts_with(&format!("{DOT_DIR}/"))
                    {
                        continue;
                    }
                    dirs.insert(
                        rel.parent().map(to_rel_string).unwrap_or_default(),
                    );
                    paths.insert(rel_text);
                }
                if !paths.is_empty() {
                    let paths: Vec<String> = paths.into_iter().collect();
                    let names = names_changed(&base, &kept, &paths);
                    on_change(Changes {
                        dirs: dirs.into_iter().collect(),
                        paths,
                        entries_changed: names.changed,
                        added: names.added,
                        removed: names.removed,
                    });
                }
            })
            .map_err(|e| {
                AppError::new(
                    "watch_failed",
                    "Could not watch the folder for changes.",
                )
                .with_detail(e)
            })?;
        Ok(DirWatcher {
            root: root.to_path_buf(),
            debouncer,
            watched: BTreeSet::new(),
            listings,
        })
    }

    /// Replaces the set of watched folders. Folders that no longer exist are
    /// skipped.
    ///
    /// The names in a folder are read before the folder is watched. A file
    /// that is added after that is then reported as a change of the names,
    /// whether it was added before or after the watching began.
    pub fn set(&mut self, rel_dirs: &[String]) {
        let wanted: BTreeSet<String> = rel_dirs.iter().cloned().collect();
        let (to_remove, to_add): (Vec<String>, Vec<String>) = (
            self.watched.difference(&wanted).cloned().collect(),
            wanted.difference(&self.watched).cloned().collect(),
        );
        let listings =
            || self.listings.lock().expect("the lock is not poisoned");
        // The changes are handed to the operating system together. On
        // macOS the watching stops and starts again for every change of
        // the set, which takes seconds when thousands of folders are
        // added one at a time.
        let mut paths = self.debouncer.watcher().paths_mut();
        for rel in to_remove {
            let _ = paths.remove(&self.root.join(&rel));
            self.watched.remove(&rel);
            listings().remove(&rel);
        }
        for rel in to_add {
            let dir = self.root.join(&rel);
            listings().insert(rel.clone(), names_in(&dir));
            if paths.add(&dir, RecursiveMode::NonRecursive).is_ok() {
                self.watched.insert(rel);
            } else {
                listings().remove(&rel);
            }
        }
        let _ = paths.commit();
    }

    pub fn watched(&self) -> Vec<String> {
        self.watched.iter().cloned().collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;
    use std::time::Instant;

    #[test]
    fn changes_can_leave_out_some_paths_and_the_folders_of_only_those() {
        let changes = Changes {
            dirs: vec![String::new(), "logs".into(), "src".into()],
            paths: vec![
                "a.log".into(),
                "logs/b.log".into(),
                "src/main.go".into(),
            ],
            entries_changed: true,
            added: vec!["logs/b.log".into(), "src/main.go".into()],
            removed: vec!["old.log".into()],
        };
        let kept = changes.clone().without(|path| path.ends_with(".log"));
        assert_eq!(kept.dirs, vec!["src"]);
        assert_eq!(kept.paths, vec!["src/main.go"]);
        assert!(kept.entries_changed);
        assert_eq!(kept.added, vec!["src/main.go"]);
        assert!(kept.removed.is_empty());
        assert_eq!(changes.clone().without(|_| false).paths, changes.paths);
        // `entries_changed` stays as it was when every path is left out.
        assert_eq!(
            changes.without(|_| true),
            Changes {
                entries_changed: true,
                ..Changes::default()
            }
        );
    }

    #[test]
    fn a_change_of_the_names_in_a_folder_is_told_from_a_change_of_content() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        std::fs::create_dir_all(root.join("src/deep")).unwrap();
        std::fs::write(root.join("src/a.txt"), "a").unwrap();
        let listings = Listings::default();
        for folder in ["", "src"] {
            listings
                .lock()
                .unwrap()
                .insert(folder.to_string(), names_in(&root.join(folder)));
        }
        let changed = |paths: &[&str]| {
            let paths: Vec<String> =
                paths.iter().map(|p| p.to_string()).collect();
            names_changed(root, &listings, &paths).changed
        };

        // Only the content of a file changes.
        std::fs::write(root.join("src/a.txt"), "more").unwrap();
        assert!(!changed(&["src/a.txt"]));
        // A file is added, and the next report about the folder finds the
        // names as they were kept then.
        std::fs::write(root.join("src/b.txt"), "b").unwrap();
        assert!(changed(&["src/b.txt"]));
        assert!(!changed(&["src/a.txt", "src/b.txt"]));
        // A file is replaced by another file with the same name, as an
        // editor does that saves to a new file and renames it.
        std::fs::write(root.join("src/a.tmp"), "new").unwrap();
        std::fs::rename(root.join("src/a.tmp"), root.join("src/a.txt"))
            .unwrap();
        assert!(!changed(&["src/a.tmp", "src/a.txt"]));
        // A file is renamed, and a file is removed.
        std::fs::rename(root.join("src/b.txt"), root.join("src/c.txt"))
            .unwrap();
        assert!(changed(&["src/b.txt", "src/c.txt"]));
        std::fs::remove_file(root.join("src/c.txt")).unwrap();
        assert!(changed(&["src/c.txt"]));
        // A report about the watched folder itself compares the names in
        // it and in the folder it is in.
        assert!(!changed(&["src"]));
        // A path in a folder that is not watched says nothing about the
        // names there, so it counts as a change of them.
        assert!(changed(&["src/deep/x.txt"]));
        // The watched folder is removed.
        std::fs::remove_dir_all(root.join("src")).unwrap();
        assert!(changed(&["src"]));
        assert!(!changed(&["src"]));
    }

    #[test]
    fn the_names_that_were_added_and_removed_are_listed() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        std::fs::create_dir_all(root.join("src")).unwrap();
        for name in ["a", "b", "c"] {
            std::fs::write(root.join("src").join(name), "").unwrap();
        }
        let listings = Listings::default();
        listings
            .lock()
            .unwrap()
            .insert("src".into(), names_in(&root.join("src")));
        std::fs::rename(root.join("src/b"), root.join("src/d")).unwrap();
        std::fs::write(root.join("src/a"), "more").unwrap();
        let paths = ["src/a", "src/b", "src/d"].map(String::from);
        let found = names_changed(root, &listings, &paths);
        assert_eq!(found.added, vec!["src/d"]);
        assert_eq!(found.removed, vec!["src/b"]);
        // The folder is removed with everything in it.
        std::fs::remove_dir_all(root.join("src")).unwrap();
        let found = names_changed(root, &listings, &["src".to_string()]);
        assert!(found.added.is_empty());
        assert_eq!(found.removed, vec!["src/a", "src/c", "src/d"]);
    }

    #[test]
    fn a_report_says_whether_a_file_was_added() {
        let dir = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(dir.path()).unwrap();
        std::fs::create_dir_all(root.join("src")).unwrap();
        std::fs::write(root.join("src/a.txt"), "a").unwrap();
        let (tx, rx) = mpsc::channel();
        let mut watcher = DirWatcher::new(&root, move |changes| {
            let _ = tx.send(changes);
        })
        .unwrap();
        watcher.set(&["src".to_string()]);
        // The operating system can report that `src` and `src/a.txt` were
        // created after the watching began. Those reports have all
        // arrived before the next file is written.
        std::thread::sleep(Duration::from_millis(600));
        while rx.try_recv().is_ok() {}
        // The next report that names `path`, read for up to five seconds.
        let report_of = |path: &str| {
            let deadline = Instant::now() + Duration::from_secs(5);
            loop {
                let changes: Changes = rx
                    .recv_timeout(
                        deadline.saturating_duration_since(Instant::now()),
                    )
                    .expect("the change is reported");
                if changes.paths.contains(&path.to_string()) {
                    break changes;
                }
            }
        };

        std::fs::write(root.join("src/b.txt"), "b").unwrap();
        assert!(report_of("src/b.txt").entries_changed);
        // The reports of the first change have all arrived before the
        // content of a file changes.
        std::thread::sleep(Duration::from_millis(600));
        while rx.try_recv().is_ok() {}
        std::fs::write(root.join("src/a.txt"), "more").unwrap();
        assert!(!report_of("src/a.txt").entries_changed);
    }

    /// Linux tells a watcher that a file was opened, also when it was only
    /// read. The app reads files because of a report, so such a report would
    /// be followed by the next one without end.
    #[test]
    fn a_file_that_is_only_read_is_not_reported() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let file = root.join("a.txt");
        std::fs::write(&file, "one").unwrap();
        std::fs::create_dir(root.join("src")).unwrap();
        let (tx, rx) = mpsc::channel();
        let mut watcher = DirWatcher::new(&root, move |changes| {
            let _ = tx.send(changes.paths);
        })
        .unwrap();
        watcher.set(&[String::new()]);
        // The changes made above can be reported a moment later.
        std::thread::sleep(Duration::from_secs(1));
        while rx.try_recv().is_ok() {}
        for _ in 0..20 {
            assert_eq!(std::fs::read_to_string(&file).unwrap(), "one");
            assert_eq!(std::fs::read_dir(&root).unwrap().count(), 2);
            std::thread::sleep(Duration::from_millis(50));
        }
        let report = rx.recv_timeout(Duration::from_secs(1));
        assert!(report.is_err(), "reading was reported: {report:?}");
        std::fs::write(&file, "two").unwrap();
        let report = rx.recv_timeout(Duration::from_secs(10)).unwrap();
        assert!(report.contains(&"a.txt".to_string()), "{report:?}");
    }

    #[test]
    fn reports_a_change_in_a_watched_folder_and_ignores_unwatched_ones() {
        let dir = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(dir.path()).unwrap();
        std::fs::create_dir_all(root.join("src")).unwrap();
        std::fs::create_dir_all(root.join("other")).unwrap();
        let (tx, rx) = mpsc::channel();
        let mut watcher = DirWatcher::new(&root, move |changes| {
            let _ = tx.send(changes);
        })
        .unwrap();
        watcher.set(&["src".to_string()]);
        assert_eq!(watcher.watched(), vec!["src"]);
        std::thread::sleep(Duration::from_millis(200));

        std::fs::write(root.join("other/b.txt"), "b").unwrap();
        std::fs::write(root.join("src/a.txt"), "a").unwrap();
        // The report that names `src/a.txt` is not always the first one. The
        // operating system can also send an event for the folder `src`
        // itself, and the watcher reports that event with the workspace root,
        // `""`, in `dirs`. The loop reads reports for up to five seconds
        // until one names `src/a.txt`. No report may name a path in `other`.
        let deadline = Instant::now() + Duration::from_secs(5);
        let changes = loop {
            let changes = rx
                .recv_timeout(
                    deadline.saturating_duration_since(Instant::now()),
                )
                .expect("a change to src/a.txt is reported");
            assert!(
                !changes.paths.iter().any(|p| p.starts_with("other")),
                "{changes:?}"
            );
            if changes.paths.contains(&"src/a.txt".to_string()) {
                break changes;
            }
        };
        assert!(changes.dirs.contains(&"src".to_string()), "{changes:?}");
    }
}
