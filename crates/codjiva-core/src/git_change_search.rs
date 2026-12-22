//! Finding text in the lines a change added or removed.
//!
//! The sidebar lists the files of a commit, the files that are not
//! committed, or the files that differ between two branches. The user can
//! search the changed lines of all of those files at once. A line that the
//! change left as it was is not searched.
//!
//! Git compares the two states with `git diff -U0`, which prints only the
//! changed lines. Its output is read while git runs and is never held as a
//! whole, so a change of any size takes little memory. A file that git does
//! not track is not in that output. Such a file is read from disk, and all
//! of its lines count as added.

use crate::blame::git;
use crate::error::{AppError, Result};
use crate::git_changes::{is_hash, shown_path, uncommitted};
use crate::git_diff::{parse_hunks, TEXT_LIMIT};
use crate::git_status::FileStatus;
use crate::workspace::Workspace;
use codjiva_nav::{
    hits_in_line, text_pattern, TextHit, TextPattern, TextQuery, MAX_TEXT_HITS,
};
use serde::{Deserialize, Serialize};
use std::io::{BufRead, BufReader, Read};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{sync_channel, Receiver, RecvTimeoutError};
use std::time::Duration;

/// The change whose lines are searched.
#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ChangeTarget {
    /// The commit with the full hash `commit`, compared with its first
    /// parent.
    Commit { commit: String },
    /// The changes that are not committed.
    Uncommitted,
    /// The difference between two commits, given as full hashes.
    Compare { from: String, to: String },
}

/// One place where the text stands in a changed line.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangeHit {
    /// `path` is the path of the file as `ChangedFile::path` has it.
    #[serde(flatten)]
    pub hit: TextHit,
    /// True when the line was removed. `hit.line` is then a line of the old
    /// version of the file. Otherwise the line was added, and `hit.line` is
    /// a line of the new version.
    pub removed: bool,
}

/// What a search of the changed lines found.
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangeHits {
    /// The places, file by file. In a file they are in the order of its
    /// changes, and the removed lines of a change come before the added
    /// ones.
    pub hits: Vec<ChangeHit>,
    /// True when the search stopped at [`MAX_TEXT_HITS`] places and there
    /// may be more.
    pub truncated: bool,
}

/// How many bytes of the output of git are handed on at a time.
const BLOCK_BYTES: usize = 64 * 1024;

/// How many of those blocks can wait to be searched. Git waits when there
/// are more, so at most 1 MB of its output is in memory.
const BLOCKS_WAITING: usize = 16;

/// How often a search that waits for git looks whether it was cancelled.
const CANCEL_CHECK: Duration = Duration::from_millis(50);

/// The changed lines of `target` that hold `text`. Capital and small letters
/// count as the same.
///
/// Setting `cancel` to true from another thread ends the search early and
/// stops git. The answer then holds what was found until then.
pub fn search(
    ws: &Workspace,
    target: &ChangeTarget,
    text: &str,
    cancel: &AtomicBool,
) -> Result<ChangeHits> {
    let mut found = ChangeHits::default();
    if text.is_empty() {
        return Ok(found);
    }
    let query = TextQuery {
        text: text.to_string(),
        ..TextQuery::default()
    };
    let pattern = text_pattern(&query)
        .map_err(|reason| AppError::new("bad_pattern", reason))?;
    let prefix = git(ws, &["rev-parse", "--show-prefix"]).ok_or_else(failed)?;
    let prefix = prefix.trim_end_matches(['\n', '\r']);
    let revisions = revisions_of(ws, target)?;
    if let Some(revisions) = &revisions {
        search_patch(ws, revisions, prefix, &pattern, cancel, &mut found)?;
    }
    if matches!(target, ChangeTarget::Uncommitted) {
        let every_new_file = revisions.is_none();
        search_new_files(ws, every_new_file, &pattern, cancel, &mut found);
    }
    Ok(found)
}

fn failed() -> AppError {
    AppError::new("search_failed", "Git could not search these changes.")
}

/// The hash git gives the tree without any file. A commit without a parent
/// is compared with it, so that every line of the commit counts as added.
fn empty_tree(ws: &Workspace) -> Result<String> {
    git(ws, &["hash-object", "-t", "tree", "--stdin"])
        .map(|hash| hash.trim().to_string())
        .ok_or_else(failed)
}

/// What `git diff` is given to compare the two states of `target`. `None`
/// for the changes that are not committed in a repository without a commit,
/// because there is nothing to compare them with.
fn revisions_of(
    ws: &Workspace,
    target: &ChangeTarget,
) -> Result<Option<Vec<String>>> {
    // Anything but a full hash is refused, so that a value from the
    // interface can never be read by git as an option.
    let checked = |hash: &str| {
        if is_hash(hash) {
            return Ok(hash.to_string());
        }
        Err(AppError::new(
            "bad_revision",
            "That is not a commit git can show.",
        ))
    };
    let exists = |revision: &str| {
        git(ws, &["rev-parse", "--verify", "--quiet", revision]).is_some()
    };
    match target {
        ChangeTarget::Commit { commit } => {
            let commit = checked(commit)?;
            let mut parent = format!("{commit}^");
            if !exists(&parent) {
                parent = empty_tree(ws)?;
            }
            Ok(Some(vec![parent, commit, "--".to_string()]))
        }
        ChangeTarget::Compare { from, to } => {
            Ok(Some(vec![checked(from)?, checked(to)?, "--".to_string()]))
        }
        ChangeTarget::Uncommitted => {
            if !exists("HEAD") {
                return Ok(None);
            }
            // As in the list of these files, a file outside the workspace
            // folder is left out.
            Ok(Some(vec!["HEAD".into(), "--".into(), ".".into()]))
        }
    }
}

/// Adds the places of `pattern` in line `line` of the file at `path` to
/// `found`. Returns false when `found` is full, and the search then ends.
fn add_line(
    found: &mut ChangeHits,
    path: &str,
    line: u32,
    removed: bool,
    code: &[u8],
    pattern: &TextPattern,
) -> bool {
    let code = String::from_utf8_lossy(code);
    for hit in hits_in_line(path, line, &code, pattern) {
        if found.hits.len() == MAX_TEXT_HITS {
            found.truncated = true;
            return false;
        }
        found.hits.push(ChangeHit { hit, removed });
    }
    true
}

/// Searches the files that `git diff HEAD` does not have: those git does not
/// track. With `every_new_file`, which is for a repository without a commit,
/// the files that were added to the index are searched as well.
///
/// A file that is not text, and a file that is larger than the diff view
/// shows ([`TEXT_LIMIT`]), is left out.
fn search_new_files(
    ws: &Workspace,
    every_new_file: bool,
    pattern: &TextPattern,
    cancel: &AtomicBool,
    found: &mut ChangeHits,
) {
    let files = uncommitted(ws).map(|set| set.files).unwrap_or_default();
    for file in files {
        if found.truncated || cancel.load(Ordering::SeqCst) {
            return;
        }
        let wanted = file.status == FileStatus::Untracked
            || (every_new_file && file.status == FileStatus::Added);
        if !wanted {
            continue;
        }
        let Ok(full) = ws.resolve(&file.path) else {
            continue;
        };
        let fits = std::fs::metadata(&full).is_ok_and(|meta| {
            meta.is_file() && meta.len() <= TEXT_LIMIT as u64
        });
        if !fits {
            continue;
        }
        let Ok(bytes) = std::fs::read(&full) else {
            continue;
        };
        if bytes.contains(&0) {
            continue;
        }
        for (index, code) in bytes.split(|byte| *byte == b'\n').enumerate() {
            let line = index as u32 + 1;
            if !add_line(found, &file.path, line, false, code, pattern) {
                return;
            }
        }
    }
}

/// Stops git when the search ends, also when it ends before git is done.
struct Running(Child);

impl Drop for Running {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

/// Searches the output of `git diff` for `revisions`.
fn search_patch(
    ws: &Workspace,
    revisions: &[String],
    prefix: &str,
    pattern: &TextPattern,
    cancel: &AtomicBool,
    found: &mut ChangeHits,
) -> Result<()> {
    // The options name everything that the settings of the user could change
    // about the output. The way of comparing is the one the diff view uses
    // (`file_diff`), so that both have the same changed lines.
    let mut child = Command::new("git")
        .arg("-C")
        .arg(ws.root())
        .args(["-c", "core.quotePath=false"])
        .args(["--no-optional-locks", "diff", "--no-color"])
        .args(["--no-ext-diff", "--no-textconv", "--no-relative"])
        .args(["--diff-algorithm=histogram", "-U0", "-M"])
        .args(["--submodule=short", "--src-prefix=a/", "--dst-prefix=b/"])
        .args(revisions)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| failed())?;
    let mut output = child.stdout.take().ok_or_else(failed)?;
    let mut running = Running(child);
    // Reading from git can wait for a long time, so it is done on a thread
    // of its own, and this thread can look at `cancel` meanwhile. The other
    // thread ends when git ends, or when `blocks` is dropped.
    let (sender, blocks) = sync_channel::<Vec<u8>>(BLOCKS_WAITING);
    std::thread::spawn(move || {
        let mut block = vec![0; BLOCK_BYTES];
        while let Ok(count) = output.read(&mut block) {
            if count == 0 || sender.send(block[..count].to_vec()).is_err() {
                break;
            }
        }
    });
    let mut lines = BufReader::new(Blocks {
        blocks,
        cancel,
        rest: Vec::new(),
        at: 0,
    });
    let mut patch = Patch::new(prefix);
    let mut line = Vec::new();
    while read_line(&mut lines, &mut line) {
        let Some((path, number, removed)) = patch.next(&line) else {
            continue;
        };
        if !add_line(found, path, number, removed, &line[1..], pattern) {
            return Ok(());
        }
    }
    if cancel.load(Ordering::SeqCst) {
        return Ok(());
    }
    let ended = running.0.wait().map_err(|_| failed())?;
    if !ended.success() {
        return Err(failed());
    }
    Ok(())
}

/// The output of git as it arrives from the thread that reads it. It ends
/// when git has printed everything, and when `cancel` becomes true.
struct Blocks<'a> {
    blocks: Receiver<Vec<u8>>,
    cancel: &'a AtomicBool,
    /// The block that is being handed out, and how much of it was.
    rest: Vec<u8>,
    at: usize,
}

impl Read for Blocks<'_> {
    fn read(&mut self, into: &mut [u8]) -> std::io::Result<usize> {
        while self.at == self.rest.len() {
            if self.cancel.load(Ordering::SeqCst) {
                return Ok(0);
            }
            match self.blocks.recv_timeout(CANCEL_CHECK) {
                Ok(block) => (self.rest, self.at) = (block, 0),
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => return Ok(0),
            }
        }
        let count = into.len().min(self.rest.len() - self.at);
        into[..count].copy_from_slice(&self.rest[self.at..self.at + count]);
        self.at += count;
        Ok(count)
    }
}

/// Reads the next line of `from` into `line`, without its line feed. Returns
/// false at the end. Of a line longer than [`TEXT_LIMIT`] only the start is
/// kept: the diff view does not show a file that large.
fn read_line(from: &mut impl BufRead, line: &mut Vec<u8>) -> bool {
    line.clear();
    let mut read_any = false;
    loop {
        let Ok(bytes) = from.fill_buf() else {
            return read_any;
        };
        if bytes.is_empty() {
            return read_any;
        }
        read_any = true;
        let feed = bytes.iter().position(|byte| *byte == b'\n');
        let part = &bytes[..feed.unwrap_or(bytes.len())];
        let room = TEXT_LIMIT.saturating_sub(line.len());
        line.extend_from_slice(&part[..part.len().min(room)]);
        let used = part.len() + usize::from(feed.is_some());
        from.consume(used);
        if feed.is_some() {
            return true;
        }
    }
}

/// Follows the output of `git diff` line by line, and knows which file and
/// which line of it each changed line is.
struct Patch<'a> {
    /// See [`shown_path`].
    prefix: &'a str,
    /// The file the lines belong to, as `ChangedFile::path` has it.
    path: String,
    /// The number of the next removed and of the next added line.
    old_line: u32,
    new_line: u32,
    /// How many lines of the old and of the new version the current run of
    /// changes still has. While one of them is above 0, a line is a line of
    /// code, whatever it looks like. Otherwise it is a header.
    old_left: u32,
    new_left: u32,
}

impl<'a> Patch<'a> {
    fn new(prefix: &'a str) -> Self {
        Patch {
            prefix,
            path: String::new(),
            old_line: 0,
            new_line: 0,
            old_left: 0,
            new_left: 0,
        }
    }

    /// Reads the next line. For a changed line it returns the path of the
    /// file, the number of the line, and true for a removed line or false
    /// for an added one. For any other line it returns `None`.
    fn next(&mut self, line: &[u8]) -> Option<(&str, u32, bool)> {
        if self.old_left == 0 && self.new_left == 0 {
            self.header(line);
            return None;
        }
        match line.first()? {
            b'-' => {
                let number = self.old_line;
                self.old_line += 1;
                self.old_left = self.old_left.saturating_sub(1);
                Some((&self.path, number, true))
            }
            b'+' => {
                let number = self.new_line;
                self.new_line += 1;
                self.new_left = self.new_left.saturating_sub(1);
                Some((&self.path, number, false))
            }
            // A line that is the same in both versions. Git prints one
            // between two changes when the setting `diff.interHunkContext`
            // asks for it.
            b' ' => {
                self.old_line += 1;
                self.new_line += 1;
                self.old_left = self.old_left.saturating_sub(1);
                self.new_left = self.new_left.saturating_sub(1);
                None
            }
            // `\ No newline at end of file`.
            _ => None,
        }
    }

    /// Reads a line between two runs of changes.
    ///   - `--- a/app/total.go` names the old version of the next file, and
    ///     `+++ b/app/total.go` the new version. The path of a deleted file
    ///     is taken from the first, because the second is `/dev/null`.
    ///   - `@@ -12,2 +14 @@` starts a run of changes.
    fn header(&mut self, line: &[u8]) {
        let line = String::from_utf8_lossy(line);
        if let Some(name) = line.strip_prefix("--- ") {
            self.take_path(name, "a/");
        } else if let Some(name) = line.strip_prefix("+++ ") {
            self.take_path(name, "b/");
        } else if let Some(hunk) = parse_hunks(&line).first() {
            self.old_line = hunk.old_start;
            self.new_line = hunk.new_start;
            self.old_left = hunk.old_lines;
            self.new_left = hunk.new_lines;
        }
    }

    fn take_path(&mut self, name: &str, side: &str) {
        let name = unquoted(name);
        if let Some(path) = name.strip_prefix(side) {
            self.path = shown_path(self.prefix, path);
        }
    }
}

/// The name of a file as a header of `git diff` has it, read back into the
/// name itself.
///   - A name with a space is followed by a tab, which is removed.
///   - A name with a quote, a backslash or a control character is written in
///     quotes, with `\"`, `\\`, `\t` and the like, or with `\` and three
///     digits of base 8 for a byte.
fn unquoted(name: &str) -> String {
    let name = name.strip_suffix('\t').unwrap_or(name);
    let inside = name
        .strip_prefix('"')
        .and_then(|rest| rest.strip_suffix('"'));
    let Some(inside) = inside else {
        return name.to_string();
    };
    let mut bytes = Vec::with_capacity(inside.len());
    let mut rest = inside.bytes().peekable();
    while let Some(byte) = rest.next() {
        if byte != b'\\' {
            bytes.push(byte);
            continue;
        }
        let Some(escaped) = rest.next() else {
            break;
        };
        let plain = match escaped {
            b'a' => 0x07,
            b'b' => 0x08,
            b't' => b'\t',
            b'n' => b'\n',
            b'v' => 0x0b,
            b'f' => 0x0c,
            b'r' => b'\r',
            b'0'..=b'7' => {
                let mut value = u32::from(escaped - b'0');
                for _ in 0..2 {
                    let digit = rest.next_if(|one| (b'0'..=b'7').contains(one));
                    value = value * 8 + u32::from(digit.unwrap_or(b'0') - b'0');
                }
                value as u8
            }
            other => other,
        };
        bytes.push(plain);
    }
    String::from_utf8_lossy(&bytes).into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::Path;

    fn run(dir: &Path, args: &[&str]) -> String {
        let output = Command::new("git")
            .arg("-C")
            .arg(dir)
            .args(["-c", "user.name=Ada Writer"])
            .args(["-c", "user.email=ada@example.com"])
            .args(["-c", "commit.gpgsign=false"])
            .args(args)
            .output()
            .expect("git is installed");
        assert!(output.status.success(), "git {args:?} failed");
        String::from_utf8_lossy(&output.stdout).trim().to_string()
    }

    /// The places as short texts: the path, `-` or `+`, the line and the
    /// column.
    fn found(ws: &Workspace, target: &ChangeTarget, text: &str) -> Vec<String> {
        let never = AtomicBool::new(false);
        search(ws, target, text, &never)
            .unwrap()
            .hits
            .iter()
            .map(|one| {
                let sign = if one.removed { '-' } else { '+' };
                let hit = &one.hit;
                format!("{} {sign}{}:{}", hit.path, hit.line, hit.column)
            })
            .collect()
    }

    /// A repository with two commits, and the hash of each.
    fn repository() -> (tempfile::TempDir, String, String) {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        fs::create_dir_all(root.join("app")).unwrap();
        fs::write(root.join("app/a.go"), "price top\nold Price\nend price\n")
            .unwrap();
        fs::write(root.join("app/gone.go"), "price one\nprice two\n").unwrap();
        fs::write(root.join("notes.md"), "one\n").unwrap();
        run(root, &["init", "-q"]);
        run(root, &["add", "."]);
        run(root, &["commit", "-q", "-m", "first"]);
        let first = run(root, &["rev-parse", "HEAD"]);
        // The second line looks like a header of `git diff` once git has put
        // a `+` in front of it.
        fs::write(
            root.join("app/a.go"),
            "price top\nnew Price\n++ b/price\nend price\n",
        )
        .unwrap();
        run(root, &["rm", "-q", "app/gone.go"]);
        fs::write(root.join("notes.md"), "one\nprice\n").unwrap();
        fs::write(root.join("app/é b.go"), "a price\n").unwrap();
        run(root, &["add", "."]);
        run(root, &["commit", "-q", "-m", "second"]);
        let second = run(root, &["rev-parse", "HEAD"]);
        (dir, first, second)
    }

    #[test]
    fn only_the_changed_lines_of_a_commit_are_searched() {
        let (dir, _, second) = repository();
        let ws = Workspace::open(&dir.path().join("app")).unwrap();
        let target = ChangeTarget::Commit { commit: second };
        assert_eq!(
            found(&ws, &target, "price"),
            [
                "a.go -2:4",
                "a.go +2:4",
                "a.go +3:5",
                "gone.go -1:0",
                "gone.go -2:0",
                "é b.go +1:2",
                "../notes.md +2:0",
            ]
        );
        assert!(found(&ws, &target, "").is_empty());
        assert!(found(&ws, &target, "pr.ce").is_empty());
    }

    #[test]
    fn every_line_of_the_first_commit_is_searched() {
        let (dir, first, _) = repository();
        let ws = Workspace::open(dir.path()).unwrap();
        let target = ChangeTarget::Commit { commit: first };
        assert_eq!(found(&ws, &target, "price").len(), 5);
    }

    #[test]
    fn two_commits_are_compared_in_either_direction() {
        let (dir, first, second) = repository();
        let ws = Workspace::open(dir.path()).unwrap();
        let there = ChangeTarget::Compare {
            from: first.clone(),
            to: second.clone(),
        };
        let back = ChangeTarget::Compare {
            from: second,
            to: first,
        };
        assert_eq!(found(&ws, &there, "new"), ["app/a.go +2:0"]);
        assert_eq!(found(&ws, &back, "new"), ["app/a.go -2:0"]);
    }

    #[test]
    fn changes_that_are_not_committed_include_untracked_files() {
        let (dir, _, _) = repository();
        let root = dir.path();
        fs::write(root.join("app/a.go"), "price top\nPRICE\n").unwrap();
        fs::write(root.join("app/fresh.go"), "x\nprice\n").unwrap();
        fs::write(root.join("app/data.bin"), b"price\0").unwrap();
        fs::write(root.join("outside.md"), "price\n").unwrap();
        let ws = Workspace::open(&root.join("app")).unwrap();
        assert_eq!(
            found(&ws, &ChangeTarget::Uncommitted, "price"),
            [
                "a.go -2:4",
                "a.go -3:5",
                "a.go -4:4",
                "a.go +2:0",
                "fresh.go +2:0"
            ]
        );
    }

    #[test]
    fn a_repository_without_a_commit_has_only_new_files() {
        let dir = tempfile::tempdir().unwrap();
        run(dir.path(), &["init", "-q"]);
        fs::write(dir.path().join("a.go"), "price\n").unwrap();
        fs::write(dir.path().join("b.go"), "price\n").unwrap();
        run(dir.path(), &["add", "a.go"]);
        let ws = Workspace::open(dir.path()).unwrap();
        assert_eq!(
            found(&ws, &ChangeTarget::Uncommitted, "price"),
            ["a.go +1:0", "b.go +1:0"]
        );
    }

    #[test]
    fn the_settings_of_the_user_do_not_change_what_is_found() {
        let (dir, _, second) = repository();
        let root = dir.path();
        for (key, value) in [
            ("diff.noprefix", "true"),
            ("diff.interHunkContext", "10"),
            ("diff.context", "5"),
            ("color.ui", "always"),
            ("diff.relative", "true"),
        ] {
            run(root, &["config", key, value]);
        }
        let ws = Workspace::open(&root.join("app")).unwrap();
        let target = ChangeTarget::Commit { commit: second };
        assert_eq!(found(&ws, &target, "price").len(), 7);
    }

    #[test]
    fn a_search_stops_at_its_limit_and_when_it_is_cancelled() {
        let (dir, _, _) = repository();
        let many = "price\n".repeat(MAX_TEXT_HITS + 10);
        fs::write(dir.path().join("app/a.go"), many).unwrap();
        let ws = Workspace::open(dir.path()).unwrap();
        let target = ChangeTarget::Uncommitted;
        let never = AtomicBool::new(false);
        let all = search(&ws, &target, "price", &never).unwrap();
        assert_eq!(all.hits.len(), MAX_TEXT_HITS);
        assert!(all.truncated);
        let cancelled = AtomicBool::new(true);
        let none = search(&ws, &target, "price", &cancelled).unwrap();
        assert!(none.hits.is_empty() && !none.truncated);
    }

    #[test]
    fn only_a_full_hash_is_read_as_a_commit() {
        let (dir, _, _) = repository();
        let ws = Workspace::open(dir.path()).unwrap();
        let target = ChangeTarget::Commit {
            commit: "--output=x".to_string(),
        };
        let never = AtomicBool::new(false);
        let refused = search(&ws, &target, "price", &never).unwrap_err();
        assert_eq!(refused.code, "bad_revision");
    }

    #[test]
    fn a_name_in_quotes_is_read_back() {
        assert_eq!(unquoted("b/plain.go"), "b/plain.go");
        assert_eq!(unquoted("b/a b.go\t"), "b/a b.go");
        assert_eq!(unquoted(r#""b/a\"b\\c\td.go""#), "b/a\"b\\c\td.go");
        assert_eq!(unquoted(r#""b/\303\251.go""#), "b/é.go");
    }
}
