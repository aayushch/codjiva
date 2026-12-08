//! Saving the text of a file that the user changed in the source view.
//!
//! A stamp says which bytes a text was read from. [`Workspace::read_text`]
//! returns the stamp of the file it read, and the interface hands that
//! stamp back when it saves. [`Workspace::save_text`] writes only when the
//! file on disk still has that stamp, so a change that an agent, git or
//! another program made in the meantime is not written over.
//!
//! [`git_line_break`] says which line break git is set up to put in the
//! working tree for a file. The interface asks it for a file whose own
//! lines do not decide the line break, when the setting
//! `Settings::line_ending` leaves the choice to git.

use crate::blame::git;
use crate::workspace::{hash_bytes, Workspace};
use crate::{AppError, Result};
use serde::Serialize;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

/// What [`Workspace::save_text`] answers.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Saved {
    /// The stamp of the file as it is on disk after the save.
    pub stamp: String,
}

/// The stamp of a file with these bytes: a hash of them. Two files have the
/// same stamp exactly when they have the same bytes, so a program that
/// writes a file again with the same content does not change its stamp.
pub fn stamp_of(bytes: &[u8]) -> String {
    hash_bytes(bytes)
}

/// The error for a file that has other bytes on disk than the editor
/// started from, or that is no longer there.
fn changed_on_disk() -> AppError {
    AppError::new(
        "changed_on_disk",
        "This file changed on disk since it was read.",
    )
}

impl Workspace {
    /// Writes `text` as the content of the file `rel`, and returns the
    /// stamp of the file after that.
    ///
    /// `base` is the stamp of the text the editor started from.
    ///   - With a `base`, the file is written only when the file on disk
    ///     has that stamp now. A file with another stamp, and a file that
    ///     is gone, fail with the code `changed_on_disk` and stay as they
    ///     are.
    ///   - Without a `base`, the file is written whatever is on disk. A
    ///     file that is gone is created. The interface always gives a
    ///     `base`.
    ///
    /// A file the user may not write to is not saved, and fails with the
    /// code `permission_denied`.
    ///
    /// The text goes to a temporary file in the same folder, which is then
    /// renamed over the file. A reader of the file therefore sees the old
    /// content or the new one, also when the app stops in the middle. The
    /// new file has the permissions of the old one. A path that is a
    /// symbolic link stays a link, and the file it points to is written.
    pub fn save_text(
        &self,
        rel: &str,
        text: &str,
        base: Option<&str>,
    ) -> Result<Saved> {
        let doing = "save that file";
        let path = self.resolve(rel)?;
        // The file a symbolic link points to, so that the rename below
        // replaces that file and not the link.
        let target = fs::canonicalize(&path).unwrap_or(path);
        let before = match fs::read(&target) {
            Ok(bytes) => Some(bytes),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
            Err(e) => return Err(AppError::io(doing, e)),
        };
        if let Some(base) = base {
            let same =
                before.as_ref().is_some_and(|bytes| stamp_of(bytes) == base);
            if !same {
                return Err(changed_on_disk());
            }
        }
        let permissions = match fs::metadata(&target) {
            Ok(facts) => Some(facts.permissions()),
            Err(_) => None,
        };
        if permissions.as_ref().is_some_and(|p| p.readonly()) {
            return Err(AppError::new(
                "permission_denied",
                "This file is read-only, so it was not saved.",
            ));
        }
        let temporary = temporary_beside(&target);
        let written = write_then_rename(
            &temporary,
            &target,
            text.as_bytes(),
            permissions,
        );
        if let Err(e) = written {
            // The temporary file is left behind only when the rename did
            // not happen.
            let _ = fs::remove_file(&temporary);
            return Err(AppError::io(doing, e));
        }
        Ok(Saved {
            stamp: stamp_of(text.as_bytes()),
        })
    }
}

/// A line break between two lines of a text file.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum LineBreak {
    /// A line feed.
    Lf,
    /// A carriage return and a line feed.
    Crlf,
}

/// The line break git is set up to put in the working tree for the file
/// `rel`, or `None` when git does not say. Git does not say for a workspace
/// that is not a repository, for a file with the attribute `-text`, and for
/// a file with no attribute while `core.autocrlf` is off.
///
/// Git is run twice: `git check-attr` reads the attributes `text` and
/// `eol` that the `.gitattributes` files give the path, and `git config`
/// reads `core.autocrlf` and `core.eol`. Neither reads the file itself.
pub fn git_line_break(ws: &Workspace, rel: &str) -> Option<LineBreak> {
    let attributes = git(ws, &["check-attr", "-z", "text", "eol", "--", rel])?;
    // `git config` fails when neither setting is there.
    let config =
        git(ws, &["config", "--get-regexp", r"^core\.(autocrlf|eol)$"])
            .unwrap_or_default();
    line_break_of(&attributes, &config, cfg!(windows))
}

/// Works out the line break from what git printed. The rules are the ones
/// git itself converts line breaks by when it checks a file out.
///
/// `attributes` is the output of `git check-attr -z text eol`: for each of
/// the two attributes the path, the name and the value, each followed by a
/// NUL byte. `config` is the output of `git config --get-regexp` for
/// `core.autocrlf` and `core.eol`: one line for each value that is set,
/// with the name, a space and the value. `on_windows` says which line
/// break `core.eol=native` means.
///
///   - The attribute `-text` tells git not to touch the line breaks, so
///     the answer is `None`.
///   - The attribute `eol=lf` or `eol=crlf` decides.
///   - Otherwise `core.autocrlf=true` means a carriage return and a line
///     feed, and `core.autocrlf=input` means a line feed.
///   - Otherwise a file with the attribute `text` or `text=auto` gets what
///     `core.eol` says, and with `core.eol` not set or `native` the line
///     break of the system.
///   - Otherwise git does not convert the file, and the answer is `None`.
fn line_break_of(
    attributes: &str,
    config: &str,
    on_windows: bool,
) -> Option<LineBreak> {
    let mut text = "unspecified";
    let mut eol = "unspecified";
    let mut fields = attributes.split('\0');
    while let (Some(_path), Some(name), Some(value)) =
        (fields.next(), fields.next(), fields.next())
    {
        match name {
            "text" => text = value,
            "eol" => eol = value,
            _ => {}
        }
    }
    if text == "unset" {
        return None;
    }
    match eol {
        "lf" => return Some(LineBreak::Lf),
        "crlf" => return Some(LineBreak::Crlf),
        _ => {}
    }
    // A later line is from a file git reads later, and its value counts. A
    // name without a value is a setting that is switched on.
    let mut autocrlf = String::new();
    let mut core_eol = String::new();
    for line in config.lines() {
        let (name, value) = line.split_once(' ').unwrap_or((line, "true"));
        match name {
            "core.autocrlf" => autocrlf = value.trim().to_ascii_lowercase(),
            "core.eol" => core_eol = value.trim().to_ascii_lowercase(),
            _ => {}
        }
    }
    match autocrlf.as_str() {
        "true" | "yes" | "on" | "1" => return Some(LineBreak::Crlf),
        "input" => return Some(LineBreak::Lf),
        _ => {}
    }
    if text == "unspecified" {
        return None;
    }
    Some(match core_eol.as_str() {
        "crlf" => LineBreak::Crlf,
        "lf" => LineBreak::Lf,
        _ if on_windows => LineBreak::Crlf,
        _ => LineBreak::Lf,
    })
}

/// The path of the temporary file that a save of `target` writes: a file
/// in the same folder, so that renaming it over `target` stays on one file
/// system. Its name starts with a dot and has the number of this process
/// in it, so it is not a name a project uses.
fn temporary_beside(target: &Path) -> PathBuf {
    let name = target
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    target
        .with_file_name(format!(".{name}.{}.codjiva-save", std::process::id()))
}

/// Writes `bytes` to `temporary`, gives that file `permissions` when there
/// are some, and renames it to `target`. The bytes are flushed to the disk
/// before the rename, so that the renamed file is complete.
fn write_then_rename(
    temporary: &Path,
    target: &Path,
    bytes: &[u8],
    permissions: Option<fs::Permissions>,
) -> std::io::Result<()> {
    let mut file = fs::File::create(temporary)?;
    file.write_all(bytes)?;
    if let Some(permissions) = permissions {
        file.set_permissions(permissions)?;
    }
    file.sync_all()?;
    drop(file);
    fs::rename(temporary, target)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::workspace::VIEW_LIMIT_BYTES;

    fn workspace_with(
        files: &[(&str, &[u8])],
    ) -> (tempfile::TempDir, Workspace) {
        let dir = tempfile::tempdir().unwrap();
        for (rel, bytes) in files {
            let path = dir.path().join(rel);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, bytes).unwrap();
        }
        let ws = Workspace::open(dir.path()).unwrap();
        (dir, ws)
    }

    /// The names of the entries of the folder `rel` of the workspace.
    fn names_in(dir: &tempfile::TempDir, rel: &str) -> Vec<String> {
        let mut names: Vec<String> = fs::read_dir(dir.path().join(rel))
            .unwrap()
            .map(|entry| {
                entry.unwrap().file_name().to_string_lossy().into_owned()
            })
            .collect();
        names.sort();
        names
    }

    /// The stamp `read_text` gives for the file `rel`.
    fn stamp(ws: &Workspace, rel: &str) -> String {
        ws.read_text(rel).unwrap().stamp.unwrap()
    }

    #[test]
    fn a_file_is_read_with_the_stamp_of_its_bytes() {
        let (_dir, ws) =
            workspace_with(&[("src/a.go", b"package a\r\n\r\nvar x = 1")]);
        let file = ws.read_text("src/a.go").unwrap();
        assert_eq!(file.text, "package a\r\n\r\nvar x = 1");
        assert_eq!(file.stamp, Some(hash_bytes(b"package a\r\n\r\nvar x = 1")));
    }

    #[test]
    fn a_text_that_is_not_the_content_of_its_file_has_no_stamp() {
        let long = vec![b'a'; VIEW_LIMIT_BYTES + 1];
        let (_dir, ws) = workspace_with(&[
            ("long.txt", &long),
            ("latin.txt", b"caf\xe9\n"),
            ("limit.txt", &long[..VIEW_LIMIT_BYTES]),
        ]);
        // A file that is cut, and a file whose bytes were replaced.
        assert_eq!(ws.read_text("long.txt").unwrap().stamp, None);
        assert_eq!(ws.read_text("latin.txt").unwrap().stamp, None);
        // A file of exactly the limit is read whole.
        assert!(ws.read_text("limit.txt").unwrap().stamp.is_some());
    }

    #[test]
    fn a_save_writes_the_text_and_leaves_no_other_file() {
        let (dir, ws) = workspace_with(&[("src/a.go", b"package a\n")]);
        let base = stamp(&ws, "src/a.go");
        let saved = ws
            .save_text("src/a.go", "package a\n\nvar x = 1\n", Some(&base))
            .unwrap();
        assert_eq!(
            fs::read_to_string(dir.path().join("src/a.go")).unwrap(),
            "package a\n\nvar x = 1\n"
        );
        // The stamp of the save is the stamp the file is read with next.
        assert_eq!(saved.stamp, stamp(&ws, "src/a.go"));
        assert_eq!(names_in(&dir, "src"), ["a.go"]);
        // A second save from the new stamp works.
        ws.save_text("src/a.go", "package b\n", Some(&saved.stamp))
            .unwrap();
        assert_eq!(
            fs::read_to_string(dir.path().join("src/a.go")).unwrap(),
            "package b\n"
        );
    }

    #[test]
    fn a_save_does_not_write_over_a_change_it_was_not_told_of() {
        let (dir, ws) = workspace_with(&[("a.txt", b"one\n")]);
        let path = dir.path().join("a.txt");
        let base = stamp(&ws, "a.txt");
        // Another program changes the file.
        fs::write(&path, "two\n").unwrap();
        let refused = ws.save_text("a.txt", "mine\n", Some(&base));
        assert_eq!(refused.unwrap_err().code, "changed_on_disk");
        assert_eq!(fs::read_to_string(&path).unwrap(), "two\n");
        assert_eq!(names_in(&dir, ""), ["a.txt"]);
        // Without a base the file is written over.
        ws.save_text("a.txt", "mine\n", None).unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), "mine\n");
        // A program that writes the same bytes again changes nothing for
        // the editor.
        let base = stamp(&ws, "a.txt");
        fs::write(&path, "mine\n").unwrap();
        ws.save_text("a.txt", "mine too\n", Some(&base)).unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), "mine too\n");
    }

    #[test]
    fn a_file_that_is_gone_is_saved_only_without_a_base() {
        let (dir, ws) = workspace_with(&[("sub/a.txt", b"one\n")]);
        let path = dir.path().join("sub/a.txt");
        let base = stamp(&ws, "sub/a.txt");
        fs::remove_file(&path).unwrap();
        let refused = ws.save_text("sub/a.txt", "mine\n", Some(&base));
        assert_eq!(refused.unwrap_err().code, "changed_on_disk");
        assert!(!path.exists());
        ws.save_text("sub/a.txt", "mine\n", None).unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), "mine\n");
        assert_eq!(names_in(&dir, "sub"), ["a.txt"]);
    }

    #[test]
    fn a_save_does_not_leave_the_workspace() {
        let (_dir, ws) = workspace_with(&[("a.txt", b"one\n")]);
        let refused = ws.save_text("../b.txt", "mine\n", None);
        assert_eq!(refused.unwrap_err().code, "outside_workspace");
    }

    #[cfg(unix)]
    #[test]
    fn a_save_keeps_the_permissions_and_refuses_a_read_only_file() {
        use std::os::unix::fs::PermissionsExt;
        let (dir, ws) = workspace_with(&[
            ("run.sh", b"#!/bin/sh\n"),
            ("locked.txt", b"one\n"),
        ]);
        let mode = |rel: &str| {
            fs::metadata(dir.path().join(rel))
                .unwrap()
                .permissions()
                .mode()
                & 0o777
        };
        let set = |rel: &str, mode: u32| {
            fs::set_permissions(
                dir.path().join(rel),
                fs::Permissions::from_mode(mode),
            )
            .unwrap()
        };
        set("run.sh", 0o750);
        ws.save_text("run.sh", "#!/bin/sh\necho hi\n", None)
            .unwrap();
        assert_eq!(mode("run.sh"), 0o750);

        set("locked.txt", 0o444);
        let refused = ws.save_text("locked.txt", "mine\n", None);
        assert_eq!(refused.unwrap_err().code, "permission_denied");
        assert_eq!(
            fs::read_to_string(dir.path().join("locked.txt")).unwrap(),
            "one\n"
        );
        assert_eq!(names_in(&dir, ""), ["locked.txt", "run.sh"]);
    }

    /// What `git check-attr -z text eol` prints for a file with these
    /// values of the two attributes.
    fn attributes(text: &str, eol: &str) -> String {
        format!("a.txt\0text\0{text}\0a.txt\0eol\0{eol}\0")
    }

    #[test]
    fn the_attributes_of_a_file_decide_its_line_break_before_the_settings() {
        use LineBreak::{Crlf, Lf};
        let autocrlf = "core.autocrlf true\n";
        // `-text`: git leaves the line breaks alone.
        let of = |text, eol, config| {
            line_break_of(&attributes(text, eol), config, false)
        };
        assert_eq!(of("unset", "unspecified", autocrlf), None);
        assert_eq!(of("unset", "crlf", autocrlf), None);
        // `eol` decides, with and without `text`.
        assert_eq!(of("set", "lf", autocrlf), Some(Lf));
        assert_eq!(of("auto", "crlf", ""), Some(Crlf));
        assert_eq!(of("unspecified", "crlf", "core.eol lf\n"), Some(Crlf));
    }

    #[test]
    fn the_settings_of_git_decide_the_line_break_of_other_files() {
        use LineBreak::{Crlf, Lf};
        let of = |text, config, on_windows| {
            line_break_of(&attributes(text, "unspecified"), config, on_windows)
        };
        // `core.autocrlf` counts for every file git may convert.
        assert_eq!(
            of("unspecified", "core.autocrlf true\n", false),
            Some(Crlf)
        );
        assert_eq!(of("unspecified", "core.autocrlf input\n", true), Some(Lf));
        assert_eq!(of("set", "core.autocrlf\n", false), Some(Crlf));
        // It comes before `core.eol`, and the value git reads last counts.
        assert_eq!(
            of("set", "core.eol lf\ncore.autocrlf true\n", false),
            Some(Crlf)
        );
        assert_eq!(
            of("auto", "core.autocrlf true\ncore.autocrlf false\n", false),
            Some(Lf)
        );
        // With `core.autocrlf` off, only a file with `text` has a line
        // break by `core.eol`, and by the system when that is not set.
        assert_eq!(of("unspecified", "core.autocrlf false\n", true), None);
        assert_eq!(of("unspecified", "core.eol crlf\n", false), None);
        assert_eq!(of("set", "core.eol crlf\n", false), Some(Crlf));
        assert_eq!(of("auto", "core.eol lf\n", true), Some(Lf));
        assert_eq!(of("set", "core.eol native\n", true), Some(Crlf));
        assert_eq!(of("set", "", false), Some(Lf));
        // Output that is not from `git check-attr` says nothing.
        assert_eq!(line_break_of("", "", true), None);
    }

    #[test]
    fn git_is_asked_for_the_line_break_of_a_file() {
        let (dir, ws) = workspace_with(&[
            (
                ".gitattributes",
                b"*.bat text eol=crlf\n*.sh eol=lf\n*.dat -text\n",
            ),
            ("run.bat", b"echo one\r\n"),
            ("run.sh", b"echo one\n"),
            ("one.dat", b"one\n"),
        ]);
        // Before the folder is a repository, git says nothing.
        assert_eq!(git_line_break(&ws, "run.bat"), None);
        let made = std::process::Command::new("git")
            .arg("-C")
            .arg(dir.path())
            .args(["init", "-q"])
            .status()
            .expect("git is installed");
        assert!(made.success());
        assert_eq!(git_line_break(&ws, "run.bat"), Some(LineBreak::Crlf));
        assert_eq!(git_line_break(&ws, "run.sh"), Some(LineBreak::Lf));
        assert_eq!(git_line_break(&ws, "one.dat"), None);
    }

    #[cfg(unix)]
    #[test]
    fn a_save_through_a_symbolic_link_writes_the_file_it_points_to() {
        let (dir, ws) = workspace_with(&[("real/a.txt", b"one\n")]);
        let link = dir.path().join("link.txt");
        std::os::unix::fs::symlink(dir.path().join("real/a.txt"), &link)
            .unwrap();
        ws.save_text("link.txt", "mine\n", None).unwrap();
        assert!(fs::symlink_metadata(&link)
            .unwrap()
            .file_type()
            .is_symlink());
        assert_eq!(
            fs::read_to_string(dir.path().join("real/a.txt")).unwrap(),
            "mine\n"
        );
        assert_eq!(names_in(&dir, "real"), ["a.txt"]);
    }
}
