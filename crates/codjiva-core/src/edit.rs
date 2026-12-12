//! Saving the text of a file that the user changed in the source view.
//!
//! A stamp says which bytes a text was read from. [`Workspace::read_text`]
//! returns the stamp of the file it read, and the interface hands that
//! stamp back when it saves. [`Workspace::save_text`] writes only when the
//! file on disk still has that stamp, so a change that an agent, git or
//! another program made in the meantime is not written over.
//!
//! A file of more than 2 MiB is not held by the interface as one text (see
//! `lines.rs`). Its changed text is saved with [`Workspace::save_pieces`],
//! which is given the changed lines and copies every other line from the
//! file on disk.
//!
//! [`git_line_break`] says which line break git is set up to put in the
//! working tree for a file. The interface asks it for a file whose own
//! lines do not decide the line break, when the setting
//! `Settings::line_ending` leaves the choice to git.

use crate::blame::git;
use crate::lines::{FileMap, LinesInfo};
use crate::workspace::{hash_bytes, Workspace};
use crate::{AppError, Result};
use serde::{Deserialize, Serialize};
use std::fs::{self, File};
use std::io::{self, Read, Seek, SeekFrom, Write};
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

/// One part of the changed text of a large file, for
/// [`Workspace::save_pieces`]. The parts are written one after the other.
#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Piece {
    /// Lines of the file as it is on disk: `lines` lines from the line
    /// `first` on, with lines counted from 0. Their bytes are copied as
    /// they are, with their line breaks. With `bare` true, the line break
    /// of the last of these lines is left out.
    File {
        first: u64,
        lines: u64,
        #[serde(default)]
        bare: bool,
    },
    /// Text that is written as it is. It holds the line breaks of its
    /// lines.
    Text { text: String },
}

/// How many bytes are copied from the old file to the new one in one
/// step.
const COPY_STEP_BYTES: usize = 1024 * 1024;

/// For each of `pieces`, the byte of `file` at which its lines start and
/// the byte after their end, or `None` for a piece that is text. `map` is
/// the map of `file`.
///
/// Fails when a piece names lines the file does not have, or no line.
fn ranges_of(
    map: &FileMap,
    file: &mut File,
    pieces: &[Piece],
) -> Result<Vec<Option<(u64, u64)>>> {
    let doing = "save that file";
    // The lines whose first byte has to be found: the first line of every
    // piece of the file, and the line after its last.
    let mut wanted = Vec::new();
    for piece in pieces {
        let Piece::File { first, lines, .. } = piece else {
            continue;
        };
        let end = first.checked_add(*lines);
        if *lines == 0 || end.is_none_or(|end| end > map.lines()) {
            return Err(AppError::new(
                "failed",
                "The changed text names lines the file does not have.",
            ));
        }
        wanted.push(*first);
        wanted.push(first + lines);
    }
    wanted.sort_unstable();
    wanted.dedup();
    let starts = map
        .starts_of(file, &wanted)
        .map_err(|e| AppError::io(doing, e))?;
    let start_of = |line: u64| {
        let at = wanted.binary_search(&line).expect("the line was asked for");
        starts[at]
    };
    let mut ranges = Vec::with_capacity(pieces.len());
    for piece in pieces {
        let Piece::File { first, lines, bare } = piece else {
            ranges.push(None);
            continue;
        };
        let start = start_of(*first);
        let mut end = start_of(first + lines);
        if *bare {
            // The last two bytes say which line break the last line has.
            let len = (end - start).min(2);
            let mut tail = vec![0u8; len as usize];
            file.seek(SeekFrom::Start(end - len))
                .and_then(|_| file.read_exact(&mut tail))
                .map_err(|e| AppError::io(doing, e))?;
            if tail.ends_with(b"\r\n") {
                end -= 2;
            } else if tail.ends_with(b"\n") {
                end -= 1;
            }
        }
        ranges.push(Some((start, end)));
    }
    Ok(ranges)
}

/// Writes `pieces` to `temporary`, gives that file `permissions` when
/// there are some, and renames it to `target`. `ranges` is what
/// [`ranges_of`] gave for `pieces`, and `source` is the file the lines of
/// the pieces of the file are copied from. The bytes are flushed to the
/// disk before the rename, so that the renamed file is complete.
fn write_pieces_then_rename(
    temporary: &Path,
    target: &Path,
    source: &mut File,
    pieces: &[Piece],
    ranges: &[Option<(u64, u64)>],
    permissions: Option<fs::Permissions>,
) -> io::Result<()> {
    let mut file = File::create(temporary)?;
    let mut buffer = vec![0u8; COPY_STEP_BYTES];
    for (piece, range) in pieces.iter().zip(ranges) {
        if let Piece::Text { text } = piece {
            file.write_all(text.as_bytes())?;
        }
        let Some((start, end)) = range else {
            continue;
        };
        source.seek(SeekFrom::Start(*start))?;
        let mut left = end - start;
        while left > 0 {
            let step = left.min(buffer.len() as u64) as usize;
            source.read_exact(&mut buffer[..step])?;
            file.write_all(&buffer[..step])?;
            left -= step as u64;
        }
    }
    if let Some(permissions) = permissions {
        file.set_permissions(permissions)?;
    }
    file.sync_all()?;
    drop(file);
    fs::rename(temporary, target)
}

impl Workspace {
    /// Writes the changed text of the large file `rel`, and returns what
    /// the source view needs to know of the file after that (see
    /// `Workspace::open_lines`).
    ///
    /// `pieces` is the changed text, in order (see [`Piece`]). `stamp` is
    /// the stamp `open_lines` gave for the file the pieces name lines of,
    /// and `bytes` is the size `open_lines` gave for it.
    ///
    /// The file is written only when it still is that file. Three things
    /// must hold.
    ///   - The map with that stamp is kept.
    ///   - That map is of a file of `bytes` bytes. A map that was made
    ///     longer since, because the file was added to at its end, has the
    ///     same stamp and another size.
    ///   - The file on disk is the file the map was made from (see
    ///     `FileMap::is_of`).
    ///
    /// Otherwise the save fails with the code `changed_on_disk` and the
    /// file stays as it is. So a file that was added to at its end counts
    /// as changed. The pieces do not name the added lines, and a program
    /// that still writes to the file would lose what it writes after the
    /// save.
    ///
    /// A file the user may not write to is not saved, and fails with the
    /// code `permission_denied`.
    ///
    /// The text goes to a temporary file in the same folder, which is then
    /// renamed over the file, as `save_text` does it. The old file is
    /// complete until the rename. The new file has the permissions of the
    /// old one, and a path that is a symbolic link stays a link. The disk
    /// needs room for the new file beside the old one.
    ///
    /// What is read. The chunks that hold the first line of a piece of the
    /// file, or the line after its last, are read once to find where
    /// those lines start. The lines of the pieces of the file are read
    /// once to copy them. The new file is read once to map it.
    pub fn save_pieces(
        &self,
        rel: &str,
        pieces: &[Piece],
        stamp: &str,
        bytes: u64,
    ) -> Result<LinesInfo> {
        let doing = "save that file";
        let path = self.resolve(rel)?;
        // The file a symbolic link points to, so that the rename below
        // replaces that file and not the link.
        let target = fs::canonicalize(&path).unwrap_or(path.clone());
        let Some(map) = self.kept_map(&path, stamp) else {
            return Err(changed_on_disk());
        };
        if map.bytes() != bytes {
            return Err(changed_on_disk());
        }
        let mut source = match File::open(&target) {
            Ok(file) => file,
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                return Err(changed_on_disk());
            }
            Err(e) => return Err(AppError::io(doing, e)),
        };
        if !map.is_of(&mut source) {
            return Err(changed_on_disk());
        }
        let permissions =
            source.metadata().ok().map(|facts| facts.permissions());
        if permissions.as_ref().is_some_and(|p| p.readonly()) {
            return Err(AppError::new(
                "permission_denied",
                "This file is read-only, so it was not saved.",
            ));
        }
        let ranges = ranges_of(&map, &mut source, pieces)?;
        let temporary = temporary_beside(&target);
        let written = write_pieces_then_rename(
            &temporary,
            &target,
            &mut source,
            pieces,
            &ranges,
            permissions,
        );
        if let Err(e) = written {
            // The temporary file is left behind only when the rename did
            // not happen.
            let _ = fs::remove_file(&temporary);
            return Err(AppError::io(doing, e));
        }
        drop(source);
        let map = self.remap(&path)?;
        Ok(Self::lines_info(rel, &path, &map))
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

    /// A piece of the file: `lines` lines from line `first` on.
    fn of_file(first: u64, lines: u64) -> Piece {
        Piece::File {
            first,
            lines,
            bare: false,
        }
    }

    fn text(text: &str) -> Piece {
        Piece::Text {
            text: text.to_string(),
        }
    }

    /// A workspace whose maps have chunks of at most 16 bytes, with the
    /// file `a.txt` that holds `bytes`.
    fn small_chunks(bytes: &[u8]) -> (tempfile::TempDir, Workspace) {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("a.txt"), bytes).unwrap();
        let ws = Workspace::open_with_chunks(dir.path(), 16).unwrap();
        (dir, ws)
    }

    #[test]
    fn a_save_from_pieces_writes_the_lines_of_the_file_and_the_text() {
        // Ten lines of six bytes each, so the chunks of 16 bytes hold two
        // lines each and most pieces start in the middle of a chunk.
        let old: String = (0..10).map(|n| format!("line{n}\n")).collect();
        let (dir, ws) = small_chunks(old.as_bytes());
        let info = ws.open_lines("a.txt").unwrap();
        assert!(info.final_feed);
        assert!(info.chunks.len() > 3);
        let pieces = [
            text("first\n"),
            of_file(0, 3),
            text("changed 3\nadded\n"),
            // Line 4 is removed, and the lines 7 and 5 change places.
            of_file(7, 1),
            of_file(6, 1),
            of_file(5, 1),
            of_file(8, 2),
        ];
        let saved = ws
            .save_pieces("a.txt", &pieces, &info.stamp, info.bytes)
            .unwrap();
        let now = fs::read_to_string(dir.path().join("a.txt")).unwrap();
        assert_eq!(
            now,
            "first\nline0\nline1\nline2\nchanged 3\nadded\nline7\nline6\n\
             line5\nline8\nline9\n"
        );
        // The answer is of the file as it is now, with another stamp.
        assert_eq!(saved.lines, 11);
        assert_eq!(saved.bytes, now.len() as u64);
        assert_ne!(saved.stamp, info.stamp);
        assert_eq!(names_in(&dir, ""), ["a.txt"]);
        // A second save from the new stamp works, and the old stamp does
        // not save any more.
        let again = [of_file(10, 1), of_file(0, 1)];
        let refused = ws.save_pieces("a.txt", &again, &info.stamp, info.bytes);
        assert_eq!(refused.unwrap_err().code, "changed_on_disk");
        ws.save_pieces("a.txt", &again, &saved.stamp, saved.bytes)
            .unwrap();
        assert_eq!(
            fs::read_to_string(dir.path().join("a.txt")).unwrap(),
            "line9\nfirst\n"
        );
    }

    #[test]
    fn a_save_from_pieces_keeps_or_leaves_out_the_last_line_break() {
        let (dir, ws) = small_chunks(b"one\r\ntwo\r\nthree\nfour");
        let path = dir.path().join("a.txt");
        let info = ws.open_lines("a.txt").unwrap();
        assert!(!info.final_feed);
        assert_eq!(info.lines, 4);
        // The last line has no line break, so text that follows it brings
        // one. A line that becomes the last one is written without its
        // line break.
        let pieces = [
            of_file(3, 1),
            text("\r\n"),
            of_file(2, 1),
            Piece::File {
                first: 0,
                lines: 2,
                bare: true,
            },
        ];
        let saved = ws
            .save_pieces("a.txt", &pieces, &info.stamp, info.bytes)
            .unwrap();
        assert_eq!(
            fs::read(&path).unwrap(),
            b"four\r\nthree\none\r\ntwo".to_vec()
        );
        assert!(!saved.final_feed);
        // `bare` leaves out a line feed alone as well, and nothing of a
        // line that has no line break.
        let pieces = [
            Piece::File {
                first: 3,
                lines: 1,
                bare: true,
            },
            text("\n"),
            Piece::File {
                first: 1,
                lines: 1,
                bare: true,
            },
        ];
        ws.save_pieces("a.txt", &pieces, &saved.stamp, saved.bytes)
            .unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"two\nthree".to_vec());
        // No piece at all leaves an empty file.
        let info = ws.open_lines("a.txt").unwrap();
        let saved = ws
            .save_pieces("a.txt", &[], &info.stamp, info.bytes)
            .unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"".to_vec());
        assert_eq!(saved.lines, 1);
    }

    #[test]
    fn a_save_from_pieces_copies_a_line_longer_than_a_chunk_whole() {
        let long = "x".repeat(100);
        let old = format!("a\n{long}\nb\n");
        let (dir, ws) = small_chunks(old.as_bytes());
        let info = ws.open_lines("a.txt").unwrap();
        let pieces = [of_file(2, 1), of_file(1, 1), text("c\n"), of_file(0, 1)];
        ws.save_pieces("a.txt", &pieces, &info.stamp, info.bytes)
            .unwrap();
        assert_eq!(
            fs::read_to_string(dir.path().join("a.txt")).unwrap(),
            format!("b\n{long}\nc\na\n")
        );
    }

    #[test]
    fn a_save_from_pieces_does_not_write_over_a_changed_file() {
        let (dir, ws) = small_chunks(b"one\ntwo\nthree\n");
        let path = dir.path().join("a.txt");
        let info = ws.open_lines("a.txt").unwrap();
        let pieces = [of_file(0, 1), text("mine\n"), of_file(2, 1)];
        // Another program adds to the end of the file.
        let mut file = fs::OpenOptions::new().append(true).open(&path).unwrap();
        file.write_all(b"four\n").unwrap();
        drop(file);
        let refused = ws.save_pieces("a.txt", &pieces, &info.stamp, info.bytes);
        assert_eq!(refused.unwrap_err().code, "changed_on_disk");
        assert_eq!(
            fs::read_to_string(&path).unwrap(),
            "one\ntwo\nthree\nfour\n"
        );
        // The file is opened again, which makes its map longer. The map
        // has the stamp it had, and the save is still refused, because
        // the pieces were made for the shorter file.
        let longer = ws.open_lines("a.txt").unwrap();
        assert_eq!(longer.stamp, info.stamp);
        let refused = ws.save_pieces("a.txt", &pieces, &info.stamp, info.bytes);
        assert_eq!(refused.unwrap_err().code, "changed_on_disk");
        assert_eq!(
            fs::read_to_string(&path).unwrap(),
            "one\ntwo\nthree\nfour\n"
        );
        // Another program writes other bytes of the same number.
        let info = ws.open_lines("a.txt").unwrap();
        fs::write(&path, "ONE\ntwo\nthree\nfour\n").unwrap();
        let refused = ws.save_pieces("a.txt", &pieces, &info.stamp, info.bytes);
        assert_eq!(refused.unwrap_err().code, "changed_on_disk");
        // The file is gone.
        let info = ws.open_lines("a.txt").unwrap();
        fs::remove_file(&path).unwrap();
        let refused = ws.save_pieces("a.txt", &pieces, &info.stamp, info.bytes);
        assert_eq!(refused.unwrap_err().code, "changed_on_disk");
        assert!(!path.exists());
        assert_eq!(names_in(&dir, ""), Vec::<String>::new());
    }

    #[test]
    fn a_save_from_pieces_refuses_lines_the_file_does_not_have() {
        let (dir, ws) = small_chunks(b"one\ntwo\n");
        let info = ws.open_lines("a.txt").unwrap();
        for pieces in [[of_file(1, 2)], [of_file(2, 1)], [of_file(0, 0)]] {
            let refused =
                ws.save_pieces("a.txt", &pieces, &info.stamp, info.bytes);
            assert_eq!(refused.unwrap_err().code, "failed");
        }
        assert_eq!(
            fs::read_to_string(dir.path().join("a.txt")).unwrap(),
            "one\ntwo\n"
        );
        assert_eq!(names_in(&dir, ""), ["a.txt"]);
        let refused = ws.save_pieces("../b.txt", &[], &info.stamp, info.bytes);
        assert_eq!(refused.unwrap_err().code, "outside_workspace");
    }

    #[cfg(unix)]
    #[test]
    fn a_save_from_pieces_keeps_the_permissions_and_a_symbolic_link() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir_all(dir.path().join("real")).unwrap();
        let real = dir.path().join("real/run.sh");
        fs::write(&real, "#!/bin/sh\necho one\n").unwrap();
        fs::set_permissions(&real, fs::Permissions::from_mode(0o750)).unwrap();
        let link = dir.path().join("link.sh");
        std::os::unix::fs::symlink(&real, &link).unwrap();
        let ws = Workspace::open(dir.path()).unwrap();
        let info = ws.open_lines("link.sh").unwrap();
        let pieces = [of_file(0, 1), text("echo two\n")];
        ws.save_pieces("link.sh", &pieces, &info.stamp, info.bytes)
            .unwrap();
        assert!(fs::symlink_metadata(&link)
            .unwrap()
            .file_type()
            .is_symlink());
        assert_eq!(fs::read_to_string(&real).unwrap(), "#!/bin/sh\necho two\n");
        let mode = fs::metadata(&real).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o750);
        assert_eq!(names_in(&dir, "real"), ["run.sh"]);

        // A file the user may not write to stays as it is.
        fs::set_permissions(&real, fs::Permissions::from_mode(0o444)).unwrap();
        let info = ws.open_lines("link.sh").unwrap();
        let refused =
            ws.save_pieces("link.sh", &pieces, &info.stamp, info.bytes);
        assert_eq!(refused.unwrap_err().code, "permission_denied");
        assert_eq!(fs::read_to_string(&real).unwrap(), "#!/bin/sh\necho two\n");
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
