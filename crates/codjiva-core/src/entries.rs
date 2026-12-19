//! Making a new file in a folder of the workspace, moving a file or a folder
//! of the workspace into another folder of the workspace, and naming the
//! file or folder that is to go to the trash of the operating system.
//!
//! The paths these functions take are paths inside the workspace, written
//! with forward slashes. A slash at the end of a path, which the interface
//! writes after the path of a folder, is ignored.

use std::fs;
use std::io::ErrorKind;
use std::path::PathBuf;

use crate::error::{AppError, Result};
use crate::workspace::Workspace;

/// `rel` without the slashes at its end.
fn trimmed(rel: &str) -> &str {
    rel.trim_end_matches('/')
}

/// True when `name` can be the name of one file. A name that contains a
/// separator of the operating system would be a path. On Windows a colon
/// names a hidden part of another file (an alternate data stream), so a name
/// with a colon would not make the file the user asked for.
fn is_file_name(name: &str) -> bool {
    let is_folder = name.is_empty() || name == "." || name == "..";
    let is_path = name.chars().any(std::path::is_separator);
    let names_a_stream = cfg!(windows) && name.contains(':');
    !is_folder && !is_path && !names_a_stream
}

impl Workspace {
    /// Makes an empty file called `name` in the folder `dir` and returns its
    /// path. An empty `dir` is the workspace folder itself.
    ///
    /// Nothing is overwritten.
    ///   - When `dir` already has a file or folder of that name, this fails
    ///     with the code `exists`.
    ///   - When `name` is not the name of one file, for example because it
    ///     contains a slash, this fails with the code `bad_name`.
    ///   - When there is no folder `dir`, this fails with the code
    ///     `not_found`.
    pub fn create_file(&self, dir: &str, name: &str) -> Result<String> {
        let dir = trimmed(dir);
        if !is_file_name(name) {
            return Err(AppError::new(
                "bad_name",
                format!("“{name}” cannot be the name of a file."),
            ));
        }
        let folder = self.resolve(dir)?;
        let created = match dir {
            "" => name.to_string(),
            dir => format!("{dir}/{name}"),
        };
        let taken =
            || AppError::new("exists", format!("{created} already exists."));
        let path = folder.join(name);
        // The name is looked for first, because the operating systems do not
        // agree on the error for a name that a folder has. Windows reports
        // that access is denied. A symbolic link whose target is gone counts
        // as an entry too.
        if fs::symlink_metadata(&path).is_ok() {
            return Err(taken());
        }
        // `create_new` fails when something took the name between the look
        // above and this call, so nothing is overwritten then either.
        fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)
            .map_err(|e| match e.kind() {
                ErrorKind::AlreadyExists => taken(),
                _ => AppError::io("create that file", e),
            })?;
        Ok(created)
    }

    /// Moves the file or folder `rel` into the folder `to_dir` and returns
    /// the path it has afterwards. An empty `to_dir` is the workspace
    /// folder itself. A folder is moved with everything in it.
    ///
    /// Nothing is overwritten and nothing is merged.
    ///   - When `to_dir` already has a file or folder of the same name, the
    ///     move fails with the code `exists`.
    ///   - A folder cannot be moved into itself or into a folder inside
    ///     it. That fails with the code `into_itself`.
    ///   - The workspace folder itself cannot be moved. That fails with
    ///     the code `not_movable`.
    ///   - A file or folder that is already in `to_dir` stays where it is,
    ///     and its path is returned.
    pub fn move_entry(&self, rel: &str, to_dir: &str) -> Result<String> {
        let doing = "move that";
        let rel = trimmed(rel);
        let to_dir = trimmed(to_dir);
        if rel.is_empty() {
            return Err(AppError::new(
                "not_movable",
                "The open folder itself cannot be moved.",
            ));
        }
        let from = self.resolve(rel)?;
        let folder = self.resolve(to_dir)?;
        let name = rel.rsplit('/').next().unwrap_or(rel);
        let moved = match to_dir {
            "" => name.to_string(),
            dir => format!("{dir}/{name}"),
        };
        if moved == rel {
            return Ok(moved);
        }
        let inside_itself =
            to_dir == rel || to_dir.starts_with(&format!("{rel}/"));
        if inside_itself {
            return Err(AppError::new(
                "into_itself",
                "A folder cannot be moved into itself.",
            ));
        }
        if !fs::metadata(&folder).is_ok_and(|facts| facts.is_dir()) {
            return Err(AppError::new(
                "not_found",
                format!("There is no folder {to_dir}."),
            ));
        }
        let to = folder.join(name);
        // A symbolic link whose target is gone counts as an entry too.
        if fs::symlink_metadata(&to).is_ok() {
            return Err(AppError::new(
                "exists",
                format!("{moved} already exists, so nothing was moved."),
            ));
        }
        fs::rename(&from, &to).map_err(|e| AppError::io(doing, e))?;
        Ok(moved)
    }

    /// The full path of the file or folder `rel`, for moving it to the
    /// trash of the operating system. Fails with the code `not_removable`
    /// for the workspace folder itself, and with `not_found` when nothing
    /// has that path.
    pub fn removable(&self, rel: &str) -> Result<PathBuf> {
        let rel = trimmed(rel);
        if rel.is_empty() {
            return Err(AppError::new(
                "not_removable",
                "The open folder itself cannot be moved to the Trash.",
            ));
        }
        let path = self.resolve(rel)?;
        if fs::symlink_metadata(&path).is_err() {
            return Err(AppError::new(
                "not_found",
                format!("There is no file or folder {rel}."),
            ));
        }
        Ok(path)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn workspace() -> (tempfile::TempDir, Workspace) {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir_all(dir.path().join("src/orders")).unwrap();
        fs::create_dir_all(dir.path().join("docs")).unwrap();
        fs::write(dir.path().join("src/orders/handler.go"), "package a\n")
            .unwrap();
        fs::write(dir.path().join("notes.md"), "notes\n").unwrap();
        let ws = Workspace::open(dir.path()).unwrap();
        (dir, ws)
    }

    #[test]
    fn a_new_file_is_empty_and_is_made_in_the_folder() {
        let (dir, ws) = workspace();
        assert_eq!(
            ws.create_file("src/orders/", "store.go").unwrap(),
            "src/orders/store.go"
        );
        assert_eq!(
            fs::read(dir.path().join("src/orders/store.go")).unwrap(),
            b""
        );
        assert_eq!(ws.create_file("", "go.mod").unwrap(), "go.mod");
        assert!(dir.path().join("go.mod").is_file());
    }

    #[test]
    fn a_new_file_does_not_replace_what_has_its_name() {
        let (dir, ws) = workspace();
        let refused = ws.create_file("", "notes.md").unwrap_err();
        assert_eq!(refused.code, "exists");
        assert_eq!(
            fs::read_to_string(dir.path().join("notes.md")).unwrap(),
            "notes\n"
        );
        assert_eq!(ws.create_file("", "docs").unwrap_err().code, "exists");
    }

    #[test]
    fn a_new_file_needs_a_name_and_a_folder_inside_the_workspace() {
        let (_dir, ws) = workspace();
        for name in ["", ".", "..", "a/b.go", "../b.go"] {
            assert_eq!(
                ws.create_file("docs", name).unwrap_err().code,
                "bad_name",
                "{name}"
            );
        }
        assert_eq!(
            ws.create_file("../elsewhere", "a.go").unwrap_err().code,
            "outside_workspace"
        );
        assert_eq!(
            ws.create_file("gone", "a.go").unwrap_err().code,
            "not_found"
        );
    }

    #[test]
    fn a_file_moves_into_a_folder_and_keeps_its_name() {
        let (dir, ws) = workspace();
        let moved = ws.move_entry("notes.md", "docs/").unwrap();
        assert_eq!(moved, "docs/notes.md");
        assert!(!dir.path().join("notes.md").exists());
        assert_eq!(
            fs::read_to_string(dir.path().join("docs/notes.md")).unwrap(),
            "notes\n"
        );
    }

    #[test]
    fn a_folder_moves_with_what_is_in_it_and_a_file_moves_to_the_root() {
        let (dir, ws) = workspace();
        assert_eq!(
            ws.move_entry("src/orders/", "docs").unwrap(),
            "docs/orders"
        );
        assert!(dir.path().join("docs/orders/handler.go").is_file());
        assert_eq!(
            ws.move_entry("docs/orders/handler.go", "").unwrap(),
            "handler.go"
        );
        assert!(dir.path().join("handler.go").is_file());
    }

    #[test]
    fn nothing_is_overwritten() {
        let (dir, ws) = workspace();
        fs::write(dir.path().join("docs/notes.md"), "kept\n").unwrap();
        let refused = ws.move_entry("notes.md", "docs").unwrap_err();
        assert_eq!(refused.code, "exists");
        assert_eq!(
            fs::read_to_string(dir.path().join("docs/notes.md")).unwrap(),
            "kept\n"
        );
        assert!(dir.path().join("notes.md").is_file());
    }

    #[test]
    fn a_folder_does_not_move_into_itself_and_the_root_does_not_move() {
        let (_dir, ws) = workspace();
        assert_eq!(
            ws.move_entry("src", "src/orders").unwrap_err().code,
            "into_itself"
        );
        assert_eq!(
            ws.move_entry("src", "src").unwrap_err().code,
            "into_itself"
        );
        assert_eq!(ws.move_entry("", "docs").unwrap_err().code, "not_movable");
        assert_eq!(
            ws.move_entry("notes.md", "../elsewhere").unwrap_err().code,
            "outside_workspace"
        );
    }

    #[test]
    fn an_entry_that_is_already_in_the_folder_stays() {
        let (dir, ws) = workspace();
        assert_eq!(
            ws.move_entry("src/orders/handler.go", "src/orders")
                .unwrap(),
            "src/orders/handler.go"
        );
        assert!(dir.path().join("src/orders/handler.go").is_file());
    }

    #[test]
    fn only_what_exists_inside_the_workspace_can_go_to_the_trash() {
        let (dir, ws) = workspace();
        assert_eq!(
            ws.removable("docs/").unwrap(),
            fs::canonicalize(dir.path()).unwrap().join("docs")
        );
        assert_eq!(ws.removable("").unwrap_err().code, "not_removable");
        assert_eq!(ws.removable("gone.md").unwrap_err().code, "not_found");
        assert_eq!(ws.removable("../x").unwrap_err().code, "outside_workspace");
    }
}
