//! The commits of the current branch, the files one commit changed, and the
//! files with changes that are not committed, read from git.
//!
//! The sidebar lists the commits, and then the files of the one the user
//! chose, in place of the file tree. The diff view shows one of those files
//! at a time. Each file comes with the two versions the diff view compares
//! (see `Side` in `git_diff`), so the interface does not work them out.
//!
//! Only git is asked: `git log` for the commits of the branch, `git show`
//! for the author and the message of a commit, `git diff` and
//! `git diff-tree` for the files it changed, and `git status` for the
//! changes that are not committed. Nothing is written.

use crate::blame::git;
use crate::error::{AppError, Result};
use crate::git_diff::Side;
use crate::git_status::{status_of, FileStatus};
use crate::lang;
use crate::workspace::Workspace;
use serde::Serialize;

/// One file of a `ChangeSet`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangedFile {
    /// The path of the file as the interface shows it, with `/` separators.
    /// It is the path from the workspace folder. A file of the repository
    /// that is outside the workspace folder starts with `../`.
    pub path: String,
    /// The path the file had before, written like `path`, when the change
    /// gave the file another name.
    pub from: Option<String>,
    pub status: FileStatus,
    /// The version before the change. `None` when the change created the
    /// file.
    pub old: Option<Side>,
    /// The version after the change. `None` when the change deleted the
    /// file.
    pub new: Option<Side>,
    /// The path inside the workspace at which a file with this name is on
    /// disk now. `None` when there is no such file, or when the file is
    /// outside the workspace folder.
    pub file: Option<String>,
    /// The name of the syntax highlighter for the file, worked out from its
    /// name. Empty when the name says nothing.
    pub highlighter: String,
}

/// A set of changed files: the files of one commit, or the files with
/// changes that are not committed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangeSet {
    /// The full hash of the commit. `None` for the changes that are not
    /// committed. `author`, `summary` and `body` are then empty and `time`
    /// is 0.
    pub commit: Option<String>,
    /// The name of the commit's author.
    pub author: String,
    /// When the author made the commit, in seconds since the start of 1970
    /// in UTC.
    pub time: i64,
    /// The first line of the commit message.
    pub summary: String,
    /// The commit message after its first line, without the empty lines
    /// around it.
    pub body: String,
    /// The changed files, ordered by `path`.
    pub files: Vec<ChangedFile>,
}

/// The path from the workspace folder to a file of the repository.
///
/// `prefix` is the path of the workspace folder from the root of the
/// repository, with a slash at its end, or empty when the workspace is the
/// root. `root_path` is the path of the file from the root.
///   - A file inside the workspace folder gets its path without `prefix`.
///   - Any other file gets one `../` for each folder of `prefix` that is not
///     above the file, and then the rest of its own path.
pub(crate) fn shown_path(prefix: &str, root_path: &str) -> String {
    if let Some(inside) = root_path.strip_prefix(prefix) {
        return inside.to_string();
    }
    let folders: Vec<&str> =
        prefix.split('/').filter(|p| !p.is_empty()).collect();
    let parts: Vec<&str> = root_path.split('/').collect();
    let shared = folders
        .iter()
        .zip(parts.iter())
        .take_while(|(folder, part)| folder == part)
        .count();
    let mut path = "../".repeat(folders.len() - shared);
    path.push_str(&parts[shared..].join("/"));
    path
}

/// The path inside the workspace of the file at `root_path`, when a file is
/// there on disk now. `prefix` and `root_path` are as for `shown_path`.
fn file_on_disk(
    ws: &Workspace,
    prefix: &str,
    root_path: &str,
) -> Option<String> {
    let inside = root_path.strip_prefix(prefix)?;
    let full = ws.resolve(inside).ok()?;
    full.is_file().then(|| inside.to_string())
}

/// The name of the syntax highlighter for the file at `path`, or an empty
/// text when the name of the file says nothing.
fn highlighter_of(path: &str) -> String {
    let name = path.rsplit('/').next().unwrap_or(path);
    lang::of_file_name(name)
        .map(|language| language.highlighter.to_string())
        .unwrap_or_default()
}

/// Reads the output of `git diff --name-status -z` for two commits. `old`
/// names the commit the files are compared from and `new` the commit they
/// are compared to, each as `Side::commit` writes a commit. They become
/// the `commit` of the old and of the new version of every file.
///
/// The output is a list of fields that each end with a NUL byte. The first
/// field of a file is its status: a letter, and for a renamed or copied
/// file a number after it. The next field is the path of the file from the
/// root of the repository. A renamed or copied file has two paths, the
/// earlier one first.
pub(crate) fn parse_names(
    ws: &Workspace,
    output: &str,
    prefix: &str,
    old: &str,
    new: &str,
) -> Vec<ChangedFile> {
    let mut files = Vec::new();
    let mut fields = output.split('\0');
    while let Some(letters) = fields.next() {
        let Some(letter) = letters.chars().next() else {
            continue;
        };
        let Some(first) = fields.next() else {
            break;
        };
        let renamed = letter == 'R';
        // A copied file is listed as a new file. Its second path is its own.
        let (before, path) = if renamed || letter == 'C' {
            let Some(second) = fields.next() else {
                break;
            };
            (first, second)
        } else {
            (first, first)
        };
        let status = match letter {
            'A' | 'C' => FileStatus::Added,
            'D' => FileStatus::Deleted,
            'R' => FileStatus::Renamed,
            _ => FileStatus::Modified,
        };
        files.push(ChangedFile {
            path: shown_path(prefix, path),
            from: renamed.then(|| shown_path(prefix, before)),
            status,
            old: (status != FileStatus::Added).then(|| Side {
                commit: Some(old.to_string()),
                path: before.to_string(),
            }),
            new: (status != FileStatus::Deleted).then(|| Side {
                commit: Some(new.to_string()),
                path: path.to_string(),
            }),
            file: file_on_disk(ws, prefix, path),
            highlighter: highlighter_of(path),
        });
    }
    files.sort_by(|a, b| a.path.cmp(&b.path));
    files
}

/// True for the full hash of a commit: 40 digits of base 16.
pub(crate) fn is_hash(text: &str) -> bool {
    text.len() == 40 && text.chars().all(|c| c.is_ascii_hexdigit())
}

/// The files the commit with the full hash `commit` changed, with its
/// author and its message.
///
/// A commit is compared with its first parent. For a merge, that is the
/// branch the other branch was merged into. A commit without a parent
/// lists every file it has as added.
pub fn of_commit(ws: &Workspace, commit: &str) -> Result<ChangeSet> {
    // Anything but a full hash is refused, so that a value from the
    // interface can never be read by git as an option.
    if !is_hash(commit) {
        return Err(AppError::new(
            "bad_revision",
            "That is not a commit git can show.",
        ));
    }
    let unreadable =
        || AppError::new("no_such_commit", "Git could not read that commit.");
    let prefix =
        git(ws, &["rev-parse", "--show-prefix"]).ok_or_else(unreadable)?;
    let prefix = prefix.trim_end_matches(['\n', '\r']);
    // The fields are the hashes of the parents, the author, the time, the
    // first line of the message and the rest of the message, with the byte
    // 0x1f between them.
    let head = git(
        ws,
        &[
            "show",
            "--no-patch",
            "--format=%P%x1f%an%x1f%at%x1f%s%x1f%b",
            commit,
        ],
    )
    .ok_or_else(unreadable)?;
    let mut fields = head.splitn(5, '\x1f');
    let parents = fields.next().unwrap_or("");
    let author = fields.next().unwrap_or("").to_string();
    let time = fields.next().unwrap_or("").parse().unwrap_or(0);
    let summary = fields.next().unwrap_or("").to_string();
    let body = fields.next().unwrap_or("").trim().to_string();

    let before = format!("{commit}^");
    let names = if parents.trim().is_empty() {
        git(
            ws,
            &[
                "diff-tree",
                "--root",
                "-r",
                "--no-commit-id",
                "--name-status",
                "-z",
                commit,
            ],
        )
    } else {
        git(ws, &["diff", "--name-status", "-z", "-M", &before, commit])
    }
    .ok_or_else(unreadable)?;
    Ok(ChangeSet {
        commit: Some(commit.to_string()),
        author,
        time,
        summary,
        body,
        files: parse_names(ws, &names, prefix, &before, commit),
    })
}

/// Reads the output of `git status --porcelain=v1 -z` into the files with
/// changes that are not committed.
///
/// The output is a list of records that each end with a NUL byte. A record
/// is the two status letters, a space and the path from the root of the
/// repository. The record of a renamed or copied file is followed by one
/// more record, which holds only the earlier path.
///
/// The old version of a file is the one the last commit has, and the new
/// version is the file on disk. A path that does not start with `prefix`
/// is outside the workspace and is left out. A path with a slash at its end
/// is a folder that git does not look into, and is left out as well.
fn parse_status(
    ws: &Workspace,
    output: &str,
    prefix: &str,
) -> Vec<ChangedFile> {
    let mut files = Vec::new();
    let mut records = output.split('\0');
    while let Some(record) = records.next() {
        let mut letters = record.chars();
        let (Some(index), Some(tree), Some(' ')) =
            (letters.next(), letters.next(), letters.next())
        else {
            continue;
        };
        let path = letters.as_str();
        let moved = index == 'R' || index == 'C' || tree == 'R' || tree == 'C';
        let before = if moved { records.next() } else { None };
        let Some(status) = status_of(index, tree) else {
            continue;
        };
        let Some(inside) = path.strip_prefix(prefix) else {
            continue;
        };
        if inside.is_empty() || inside.ends_with('/') {
            continue;
        }
        let renamed = status == FileStatus::Renamed;
        let in_head = match status {
            FileStatus::Added | FileStatus::Untracked => None,
            FileStatus::Renamed => before,
            _ => Some(path),
        };
        files.push(ChangedFile {
            path: inside.to_string(),
            from: before
                .filter(|_| renamed)
                .map(|before| shown_path(prefix, before)),
            status,
            old: in_head.map(|path| Side {
                commit: Some("HEAD".to_string()),
                path: path.to_string(),
            }),
            new: (status != FileStatus::Deleted).then(|| Side {
                commit: None,
                path: inside.to_string(),
            }),
            file: file_on_disk(ws, prefix, path),
            highlighter: highlighter_of(path),
        });
    }
    files.sort_by(|a, b| a.path.cmp(&b.path));
    files
}

/// The files of the workspace with changes that are not committed, each
/// compared with the last commit. Every file of a folder that git does not
/// track is listed by itself.
///
/// Returns `None` when git cannot say: git is not installed, or the
/// workspace folder is not inside a repository.
pub fn uncommitted(ws: &Workspace) -> Option<ChangeSet> {
    let prefix = git(ws, &["rev-parse", "--show-prefix"])?;
    let output = git(
        ws,
        &[
            "--no-optional-locks",
            "status",
            "--porcelain=v1",
            "-z",
            "--untracked-files=all",
            "--",
            ".",
        ],
    )?;
    Some(ChangeSet {
        commit: None,
        author: String::new(),
        time: 0,
        summary: String::new(),
        body: String::new(),
        files: parse_status(ws, &output, prefix.trim_end_matches(['\n', '\r'])),
    })
}

/// One commit in the list of commits of the current branch.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LogEntry {
    /// The full hash of the commit.
    pub commit: String,
    /// The name of the commit's author.
    pub author: String,
    /// When the author made the commit, in seconds since the start of 1970
    /// in UTC.
    pub time: i64,
    /// The first line of the commit message.
    pub summary: String,
    /// True for a commit that joins two or more lines of history: one with
    /// more than one parent.
    pub merge: bool,
}

/// A part of the list of commits of the current branch, newest first.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Log {
    /// The name of the branch that is checked out. When no branch is
    /// checked out, it is the start of the hash of the commit that is.
    pub branch: String,
    pub commits: Vec<LogEntry>,
    /// True when the branch has older commits than the last one of
    /// `commits`.
    pub more: bool,
}

/// The most commits one call of `log` returns.
const LOG_PAGE_LIMIT: usize = 1000;

/// Reads the output of `git log` with the format of `log`: each commit
/// starts with the byte 0x1e, and its fields are the hash, the hashes of
/// the parents, the author, the time and the first line of the message,
/// with the byte 0x1f between them.
fn parse_log(output: &str) -> Vec<LogEntry> {
    output
        .split('\x1e')
        .skip(1)
        .filter_map(|record| {
            let mut fields =
                record.trim_end_matches(['\n', '\r']).split('\x1f');
            let commit = fields.next().filter(|hash| is_hash(hash))?;
            let parents = fields.next()?;
            let author = fields.next()?;
            let time = fields.next()?;
            let summary = fields.next().unwrap_or("");
            Some(LogEntry {
                commit: commit.to_string(),
                author: author.to_string(),
                time: time.parse().unwrap_or(0),
                summary: summary.to_string(),
                merge: parents.split_whitespace().count() > 1,
            })
        })
        .collect()
}

/// At most `limit` commits of the branch that is checked out, newest first,
/// after leaving out the `skip` newest ones. The interface asks for the
/// list in parts, as the user scrolls down it.
///
/// When the workspace is a folder inside the repository, only the commits
/// that changed something in that folder are listed. Git then also leaves
/// out a merge that brought nothing new into the folder. When the
/// workspace is the root of the repository, every commit is listed.
///
/// Returns `None` when git cannot say: git is not installed, or the
/// workspace folder is not inside a repository. A repository without a
/// commit has an empty list.
pub fn log(ws: &Workspace, skip: usize, limit: usize) -> Option<Log> {
    let prefix = git(ws, &["rev-parse", "--show-prefix"])?;
    let inside = !prefix.trim_end_matches(['\n', '\r']).is_empty();
    let limit = limit.clamp(1, LOG_PAGE_LIMIT);
    // One commit more than asked for is read, to learn whether there are
    // older ones.
    let count = format!("{}", limit + 1);
    let skipped = format!("{skip}");
    let mut args = vec![
        "log",
        "--format=%x1e%H%x1f%P%x1f%an%x1f%at%x1f%s",
        "-n",
        &count,
        "--skip",
        &skipped,
    ];
    if inside {
        args.extend(["--", "."]);
    }
    let mut commits = parse_log(&git(ws, &args).unwrap_or_default());
    let more = commits.len() > limit;
    commits.truncate(limit);
    Some(Log {
        branch: branch(ws).unwrap_or_default(),
        commits,
        more,
    })
}

/// The full hash of the commit that is checked out in the repository of
/// the workspace. It is another one after a commit, a checkout or a change
/// of the last commit. Returns `None` when git cannot say (see [`branch`]).
pub fn head(ws: &Workspace) -> Option<String> {
    git(ws, &["rev-parse", "HEAD"])
        .map(|hash| hash.trim().to_string())
        .filter(|hash| !hash.is_empty())
}

/// The name of the branch that is checked out in the repository of the
/// workspace. When no branch is checked out, it is the start of the hash of
/// the commit that is checked out.
///
/// Returns `None` when git cannot say: git is not installed, the workspace
/// folder is not inside a repository, or the repository has no commit yet.
pub fn branch(ws: &Workspace) -> Option<String> {
    let name = git(ws, &["rev-parse", "--abbrev-ref", "HEAD"])
        .map(|name| name.trim().to_string())
        .unwrap_or_default();
    // Git answers `HEAD` when no branch is checked out.
    let branch = if name.is_empty() || name == "HEAD" {
        git(ws, &["rev-parse", "--short", "HEAD"])
            .map(|hash| hash.trim().to_string())
            .unwrap_or_default()
    } else {
        name
    };
    (!branch.is_empty()).then_some(branch)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git_diff::file_diff;
    use std::fs;
    use std::path::Path;
    use std::process::Command;

    /// Runs git in `dir` with a fixed author, and fails the test when git
    /// fails.
    fn run(dir: &Path, args: &[&str]) {
        let output = Command::new("git")
            .arg("-C")
            .arg(dir)
            .args([
                "-c",
                "user.name=Ada Writer",
                "-c",
                "user.email=ada@example.com",
                "-c",
                "commit.gpgsign=false",
            ])
            .args(args)
            .output()
            .expect("git is installed");
        assert!(output.status.success(), "git {args:?} failed");
    }

    /// The full hash of the commit that `HEAD` names in `dir`.
    fn head(dir: &Path) -> String {
        let output = Command::new("git")
            .arg("-C")
            .arg(dir)
            .args(["rev-parse", "HEAD"])
            .output()
            .expect("git is installed");
        String::from_utf8_lossy(&output.stdout).trim().to_string()
    }

    #[test]
    fn a_path_is_written_from_the_workspace_folder() {
        assert_eq!(shown_path("", "app/a.go"), "app/a.go");
        assert_eq!(shown_path("app/", "app/a.go"), "a.go");
        assert_eq!(shown_path("app/", "docs/a.md"), "../docs/a.md");
        assert_eq!(shown_path("app/web/", "app/api/a.go"), "../api/a.go");
        assert_eq!(shown_path("app/web/", "README.md"), "../../README.md");
    }

    /// The texts of the file the second commit deletes and of the file it
    /// adds. They have no line in common, so git does not take the two for
    /// one file that was renamed.
    const GONE: &str = "package app\n\nvar G = 1\nvar H = 2\nvar I = 3\n";
    const FRESH: &str = "// A new file.\nfunc Fresh() int { return 7 }\n";

    /// A repository with two commits. The second one changes `keep.go`,
    /// renames `old.go` to `new.go`, deletes `gone.go`, adds `fresh.go`,
    /// and changes `notes.md` outside the folder `app`.
    fn repository() -> (tempfile::TempDir, String) {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        fs::create_dir_all(root.join("app")).unwrap();
        fs::write(root.join("app/keep.go"), "package app\n\nvar A = 1\n")
            .unwrap();
        fs::write(root.join("app/old.go"), "package app\n\nfunc Old() {}\n")
            .unwrap();
        fs::write(root.join("app/gone.go"), GONE).unwrap();
        fs::write(root.join("notes.md"), "one\n").unwrap();
        run(root, &["init", "-q"]);
        run(root, &["add", "."]);
        run(root, &["commit", "-q", "-m", "Add the app"]);
        fs::write(root.join("app/keep.go"), "package app\n\nvar A = 2\n")
            .unwrap();
        run(root, &["mv", "app/old.go", "app/new.go"]);
        run(root, &["rm", "-q", "app/gone.go"]);
        fs::write(root.join("app/fresh.go"), FRESH).unwrap();
        fs::write(root.join("notes.md"), "one\ntwo\n").unwrap();
        run(root, &["add", "."]);
        run(
            root,
            &["commit", "-q", "-m", "Tidy the app", "-m", "Second part."],
        );
        let hash = head(root);
        (dir, hash)
    }

    #[test]
    fn the_files_of_a_commit_are_listed_with_their_versions() {
        let (dir, hash) = repository();
        // The workspace is a subfolder of the repository.
        let ws = Workspace::open(&dir.path().join("app")).unwrap();
        let set = of_commit(&ws, &hash).unwrap();
        assert_eq!(set.commit.as_deref(), Some(hash.as_str()));
        assert_eq!(set.author, "Ada Writer");
        assert_eq!(set.summary, "Tidy the app");
        assert_eq!(set.body, "Second part.");
        let brief: Vec<(&str, FileStatus, Option<&str>)> = set
            .files
            .iter()
            .map(|file| (file.path.as_str(), file.status, file.file.as_deref()))
            .collect();
        assert_eq!(
            brief,
            vec![
                ("../notes.md", FileStatus::Modified, None),
                ("fresh.go", FileStatus::Added, Some("fresh.go")),
                ("gone.go", FileStatus::Deleted, None),
                ("keep.go", FileStatus::Modified, Some("keep.go")),
                ("new.go", FileStatus::Renamed, Some("new.go")),
            ]
        );
        let renamed = &set.files[4];
        assert_eq!(renamed.from.as_deref(), Some("old.go"));
        assert_eq!(renamed.old.as_ref().unwrap().path, "app/old.go");
        assert_eq!(renamed.new.as_ref().unwrap().path, "app/new.go");
        assert_eq!(renamed.highlighter, "go");

        // A deleted file has no new version: every line counts as removed.
        let gone = &set.files[2];
        assert_eq!(gone.new, None);
        let diff =
            file_diff(&ws, gone.old.as_ref(), None, false, false).unwrap();
        assert_eq!(diff.old_text, GONE);
        assert_eq!(diff.new_text, "");
        assert_eq!((diff.hunks[0].old_start, diff.hunks[0].old_lines), (1, 5));
        assert_eq!(diff.hunks[0].new_lines, 0);

        // A file outside the workspace folder is compared as well.
        let notes = &set.files[0];
        let diff = file_diff(
            &ws,
            notes.old.as_ref(),
            notes.new.as_ref(),
            false,
            false,
        )
        .unwrap();
        assert_eq!(diff.old_text, "one\n");
        assert_eq!(diff.new_text, "one\ntwo\n");

        // The first commit has no parent: every file is added.
        let first = Command::new("git")
            .arg("-C")
            .arg(dir.path())
            .args(["rev-parse", "HEAD^"])
            .output()
            .unwrap();
        let first = String::from_utf8_lossy(&first.stdout).trim().to_string();
        let set = of_commit(&ws, &first).unwrap();
        assert_eq!(set.files.len(), 4);
        assert!(
            set.files
                .iter()
                .all(|file| file.status == FileStatus::Added
                    && file.old.is_none())
        );
    }

    #[test]
    fn only_a_full_hash_is_read_as_a_commit() {
        let (dir, hash) = repository();
        let ws = Workspace::open(dir.path()).unwrap();
        assert_eq!(
            of_commit(&ws, "--output=/tmp/x").unwrap_err().code,
            "bad_revision"
        );
        assert_eq!(
            of_commit(&ws, &hash[..12]).unwrap_err().code,
            "bad_revision"
        );
        let missing = "1".repeat(40);
        assert_eq!(
            of_commit(&ws, &missing).unwrap_err().code,
            "no_such_commit"
        );
    }

    #[test]
    fn the_files_that_are_not_committed_are_listed() {
        let (dir, _) = repository();
        let root = dir.path();
        fs::write(root.join("app/keep.go"), "package app\n\nvar A = 3\n")
            .unwrap();
        fs::remove_file(root.join("app/fresh.go")).unwrap();
        fs::create_dir_all(root.join("app/extra")).unwrap();
        fs::write(root.join("app/extra/one.go"), "package extra\n").unwrap();
        fs::write(root.join("app/extra/two.go"), "package extra\n").unwrap();
        run(root, &["mv", "app/new.go", "app/newer.go"]);
        fs::write(root.join("notes.md"), "three\n").unwrap();

        let ws = Workspace::open(&root.join("app")).unwrap();
        let set = uncommitted(&ws).expect("a repository");
        assert_eq!(set.commit, None);
        let brief: Vec<(&str, FileStatus)> = set
            .files
            .iter()
            .map(|file| (file.path.as_str(), file.status))
            .collect();
        assert_eq!(
            brief,
            vec![
                ("extra/one.go", FileStatus::Untracked),
                ("extra/two.go", FileStatus::Untracked),
                ("fresh.go", FileStatus::Deleted),
                ("keep.go", FileStatus::Modified),
                ("newer.go", FileStatus::Renamed),
            ]
        );
        let untracked = &set.files[0];
        assert_eq!(untracked.old, None);
        assert_eq!(untracked.new.as_ref().unwrap().commit, None);

        let deleted = &set.files[2];
        assert_eq!(deleted.new, None);
        assert_eq!(deleted.old.as_ref().unwrap().path, "app/fresh.go");

        let renamed = &set.files[4];
        assert_eq!(renamed.from.as_deref(), Some("new.go"));
        assert_eq!(renamed.old.as_ref().unwrap().path, "app/new.go");
        assert_eq!(renamed.new.as_ref().unwrap().path, "newer.go");

        let kept = &set.files[3];
        let diff =
            file_diff(&ws, kept.old.as_ref(), kept.new.as_ref(), false, false)
                .unwrap();
        assert_eq!(diff.old_text, "package app\n\nvar A = 2\n");
        assert_eq!(diff.new_text, "package app\n\nvar A = 3\n");
    }

    #[test]
    fn the_commits_of_the_branch_are_listed_in_parts() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        fs::create_dir_all(root.join("app")).unwrap();
        fs::create_dir_all(root.join("docs")).unwrap();
        fs::write(root.join("app/a.go"), "package app\n").unwrap();
        run(root, &["init", "-q", "-b", "main"]);
        run(root, &["add", "."]);
        run(root, &["commit", "-q", "-m", "Add the app"]);
        fs::write(root.join("docs/a.md"), "one\n").unwrap();
        run(root, &["add", "."]);
        run(root, &["commit", "-q", "-m", "Add the docs"]);
        // A branch with one commit is merged with a commit of its own.
        run(root, &["checkout", "-q", "-b", "side"]);
        fs::write(root.join("app/b.go"), "package app\n").unwrap();
        run(root, &["add", "."]);
        run(root, &["commit", "-q", "-m", "Add b"]);
        run(root, &["checkout", "-q", "main"]);
        run(
            root,
            &["merge", "-q", "--no-ff", "-m", "Merge side", "side"],
        );

        let ws = Workspace::open(root).unwrap();
        let all = log(&ws, 0, 50).expect("a repository");
        assert_eq!(all.branch, "main");
        assert_eq!(branch(&ws).as_deref(), Some("main"));
        assert!(!all.more);
        // The two commits in the middle were made within one second, so
        // git may list them in either order.
        let mut brief: Vec<(&str, bool)> = all
            .commits
            .iter()
            .map(|one| (one.summary.as_str(), one.merge))
            .collect();
        assert_eq!(brief[0], ("Merge side", true));
        assert_eq!(brief[3], ("Add the app", false));
        brief[1..3].sort();
        assert_eq!(brief[1..3], [("Add b", false), ("Add the docs", false)]);
        assert!(all.commits.iter().all(|one| one.author == "Ada Writer"));

        // The list is read in parts, which together are the whole list.
        let first = log(&ws, 0, 2).unwrap();
        assert_eq!(first.commits.len(), 2);
        assert!(first.more);
        let second = log(&ws, 2, 2).unwrap();
        assert!(!second.more);
        let parts: Vec<LogEntry> =
            first.commits.into_iter().chain(second.commits).collect();
        assert_eq!(parts, all.commits);
        assert!(log(&ws, 4, 2).unwrap().commits.is_empty());

        // A folder inside the repository lists the commits that changed
        // something in it.
        let docs = Workspace::open(&root.join("docs")).unwrap();
        let only: Vec<String> = log(&docs, 0, 50)
            .unwrap()
            .commits
            .into_iter()
            .map(|one| one.summary)
            .collect();
        assert_eq!(only, vec!["Add the docs"]);

        // Without a branch, the start of the hash stands for it.
        run(root, &["checkout", "-q", "--detach"]);
        let detached = log(&ws, 0, 1).unwrap();
        assert!(all.commits[0].commit.starts_with(&detached.branch));
        assert!(detached.branch.len() >= 7);
        assert_eq!(branch(&ws), Some(detached.branch));

        // A folder outside a repository has no branch.
        let plain = tempfile::tempdir().unwrap();
        assert_eq!(branch(&Workspace::open(plain.path()).unwrap()), None);
    }

    #[test]
    fn a_repository_without_a_commit_has_an_empty_list() {
        let dir = tempfile::tempdir().unwrap();
        run(dir.path(), &["init", "-q", "-b", "main"]);
        let ws = Workspace::open(dir.path()).unwrap();
        let none = log(&ws, 0, 10).expect("a repository");
        assert!(none.commits.is_empty());
        assert!(!none.more);
        let outside = tempfile::tempdir().unwrap();
        let ws = Workspace::open(outside.path()).unwrap();
        assert_eq!(log(&ws, 0, 10), None);
    }

    #[test]
    fn a_folder_that_is_not_a_repository_has_no_changes() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("a.go"), "package a\n").unwrap();
        let ws = Workspace::open(dir.path()).unwrap();
        assert_eq!(uncommitted(&ws), None);
    }
}
