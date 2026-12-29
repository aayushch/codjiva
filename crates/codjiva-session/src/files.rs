//! The commands that write files, and the ones that follow and watch them.

use crate::event::{Event, FileChanged};
use crate::session::Session;
use codjiva_core::edit::{self, LineBreak, Piece, Saved};
use codjiva_core::error::Result;
use codjiva_core::lines::LinesInfo;
use codjiva_core::log_kept::LOGS_ON_SCREEN;
use codjiva_core::poll::{FilePoll, Seen, POLL_EVERY};
use codjiva_core::relocate::{self, Relocated};
use serde::Serialize;
use std::sync::Arc;

/// What [`Session::move_entry`] answers with.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Moved {
    /// The path the file or folder has now.
    pub path: String,
    /// The artifacts and discussions that name that path now.
    pub followed: Relocated,
    /// Why the artifacts and discussions still name the old path, when
    /// writing the new path into them failed. The file or folder itself
    /// has moved in that case too.
    pub problem: Option<String>,
}

impl Session {
    /// Writes the text the user edited to its file (see
    /// `Workspace::save_text`), and tells the language servers.
    pub fn save_file(
        &self,
        rel_path: &str,
        text: &str,
        base: Option<&str>,
    ) -> Result<Saved> {
        let saved = self.workspace()?.save_text(rel_path, text, base)?;
        self.tell_servers_of_save(rel_path);
        Ok(saved)
    }

    /// Writes the changed text of a large file (see
    /// `Workspace::save_pieces`), and tells the language servers.
    pub fn save_file_pieces(
        &self,
        rel_path: &str,
        pieces: &[Piece],
        stamp: &str,
        bytes: u64,
    ) -> Result<LinesInfo> {
        let saved = self
            .workspace()?
            .save_pieces(rel_path, pieces, stamp, bytes)?;
        self.tell_servers_of_save(rel_path);
        Ok(saved)
    }

    /// Tells the language servers that the file at `rel_path` was saved. A
    /// save is not told by the watcher of the folder when the folder of the
    /// file is not expanded in the file tree.
    fn tell_servers_of_save(&self, rel_path: &str) {
        // The file is saved, so a folder that was closed meanwhile, which
        // has no servers, is no error.
        if let Ok(servers) = self.language_servers() {
            servers.file_written(rel_path);
        }
    }

    /// The line break git is set up to put in the working tree for a file,
    /// or `None` when git does not say (see `edit::git_line_break`).
    pub fn git_line_break(&self, rel_path: &str) -> Result<Option<LineBreak>> {
        let workspace = self.workspace()?;
        workspace.resolve(rel_path)?;
        Ok(edit::git_line_break(&workspace, rel_path))
    }

    /// With `on` true, starts to follow the log file at `rel_path`. With
    /// `on` false, stops following it, and does nothing when it is not
    /// followed.
    ///
    /// At most `LOGS_ON_SCREEN` files are followed, one for each side of a
    /// split editor area. When another one is added, the file that was added
    /// first is no longer followed.
    ///
    /// The size of a followed file and the time of its last change are looked
    /// at every `POLL_EVERY`, and the event `FileChanged` is told when either
    /// is another one. The interface then asks what happened to the file.
    pub fn follow_file(&self, rel_path: String, on: bool) -> Result<()> {
        let workspace = self.workspace()?;
        let mut followed = self
            .followed
            .lock()
            .expect("the followed files lock is not poisoned");
        followed.retain(|(of, _)| *of != rel_path);
        if on {
            let path = workspace.resolve(&rel_path)?;
            let named = rel_path.clone();
            let tell = Arc::clone(&self.tell);
            let poll = FilePoll::start(path, POLL_EVERY, move |seen| {
                tell(&Event::FileChanged(FileChanged {
                    rel_path: named.clone(),
                    gone: seen == Seen::Gone,
                }));
            });
            followed.push((rel_path, poll));
            if followed.len() > LOGS_ON_SCREEN {
                followed.remove(0);
            }
        }
        let on_screen: Vec<&str> =
            followed.iter().map(|(of, _)| of.as_str()).collect();
        workspace.pin_lines(&on_screen)
    }

    /// Replaces the set of folders watched for changes. The interface names
    /// the folders that are expanded in the file tree, and the folders of the
    /// source files of the artifacts on screen. `""` is the workspace root.
    pub fn watch_dirs(&self, dirs: &[String]) -> Result<()> {
        self.workspace()?;
        let mut watcher = self
            .watcher
            .lock()
            .expect("the watcher lock is not poisoned");
        if let Some(watcher) = watcher.as_mut() {
            watcher.set(dirs);
        }
        Ok(())
    }

    /// Moves a file or folder of the workspace into another folder of the
    /// workspace. `to_dir` is empty for the workspace folder itself. Nothing
    /// is overwritten (see `Workspace::move_entry`). The artifacts and the
    /// discussions of what was moved then get its new path (see
    /// `relocate::relocate`).
    pub fn move_entry(&self, rel_path: &str, to_dir: &str) -> Result<Moved> {
        let workspace = self.workspace()?;
        let path = workspace.move_entry(rel_path, to_dir)?;
        let (followed, problem) =
            match relocate::relocate(&workspace, rel_path, &path) {
                Ok(followed) => (followed, None),
                Err(error) => (Relocated::default(), Some(error.message)),
            };
        Ok(Moved {
            path,
            followed,
            problem,
        })
    }
}
