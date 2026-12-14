//! The branches of the repository of the workspace: the list of them, the
//! files that differ between two of them, and the switch to one of them.
//!
//! The Branches tab of the sidebar shows the list. Its menu compares two
//! branches and switches to a branch.
//!
//! Reading asks git only: `git for-each-ref` for the list, `git rev-parse`
//! for the commit a branch points to, and `git diff` for the files that
//! differ. `switch` is the one function of this module that changes the
//! repository: it runs `git switch`, which checks out another branch.

use crate::blame::git;
use crate::error::{AppError, Result};
use crate::git_changes::{is_hash, parse_names, ChangedFile};
use crate::workspace::Workspace;
use serde::Serialize;
use std::process::{Command, Stdio};

/// What the full name of a local branch starts with.
const LOCAL: &str = "refs/heads/";
/// What the full name of a remote-tracking branch starts with.
const REMOTE: &str = "refs/remotes/";

/// One branch of the repository.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Branch {
    /// The full name git has for the branch, such as `refs/heads/main` or
    /// `refs/remotes/origin/main`. `compare` and `switch` take this name.
    pub refname: String,
    /// The name as the interface shows it: `main` for a local branch, and
    /// `origin/main` for a remote-tracking branch.
    pub name: String,
    /// True for a remote-tracking branch, which is the copy this
    /// repository keeps of a branch of another repository.
    pub remote: bool,
    /// True for the branch that is checked out.
    pub current: bool,
    /// The full hash of the newest commit of the branch.
    pub commit: String,
    /// When that commit was committed, in seconds since the start of 1970
    /// in UTC.
    pub time: i64,
    /// The name of the author of that commit.
    pub author: String,
    /// The first line of the message of that commit.
    pub summary: String,
}

/// The format `list` gives `git for-each-ref`. The fields of a branch have
/// the byte 0x1f between them, and the byte 0x1e ends the branch. The
/// fields are: a `*` for the branch that is checked out, the full name,
/// the name another reference points to (see `parse_list`), the hash of
/// the newest commit, the time of that commit, its author and the first
/// line of its message.
const LIST_FORMAT: &str = "--format=%(HEAD)%1f%(refname)%1f%(symref)%1f\
    %(objectname)%1f%(committerdate:unix)%1f%(authorname)%1f\
    %(contents:subject)%1e";

/// Reads the output of `git for-each-ref` with the format `LIST_FORMAT`.
///
/// A reference that only points to another reference is left out. Git
/// keeps one such reference for a remote, `refs/remotes/origin/HEAD`,
/// which names the default branch of the remote and is not a branch
/// itself.
fn parse_list(output: &str) -> Vec<Branch> {
    output
        .split('\x1e')
        .filter_map(|record| {
            let mut fields =
                record.trim_start_matches(['\n', '\r']).split('\x1f');
            let head = fields.next()?;
            let refname = fields.next()?;
            let points_to = fields.next()?;
            let commit = fields.next().filter(|hash| is_hash(hash))?;
            let time = fields.next()?;
            let author = fields.next()?;
            let summary = fields.next().unwrap_or("");
            if !points_to.is_empty() {
                return None;
            }
            let local = refname.strip_prefix(LOCAL);
            let name = local.or_else(|| refname.strip_prefix(REMOTE))?;
            Some(Branch {
                refname: refname.to_string(),
                name: name.to_string(),
                remote: local.is_none(),
                current: head == "*",
                commit: commit.to_string(),
                time: time.parse().unwrap_or(0),
                author: author.to_string(),
                summary: summary.to_string(),
            })
        })
        .collect()
}

/// The branches of the repository: the local branches first and then the
/// remote-tracking branches. Each of the two groups is ordered by the time
/// of the newest commit, with the newest first. The branch that is checked
/// out is the first of all.
///
/// Returns `None` when git cannot say: git is not installed, or the
/// workspace folder is not inside a repository. A repository without a
/// commit has an empty list.
pub fn list(ws: &Workspace) -> Option<Vec<Branch>> {
    let output = git(
        ws,
        &[
            "for-each-ref",
            "--sort=-committerdate",
            LIST_FORMAT,
            LOCAL,
            REMOTE,
        ],
    )?;
    let mut branches = parse_list(&output);
    // The sort keeps the order git gave inside each group.
    branches.sort_by_key(|branch| (!branch.current, branch.remote));
    Some(branches)
}

/// The name `refname` has without `refs/heads/` or `refs/remotes/`, and
/// whether it is a remote-tracking branch. Returns `None` when `refname`
/// starts with neither.
fn short_name(refname: &str) -> Option<(&str, bool)> {
    if let Some(name) = refname.strip_prefix(LOCAL) {
        return Some((name, false));
    }
    refname.strip_prefix(REMOTE).map(|name| (name, true))
}

/// The full hash of the newest commit of the branch with the full name
/// `refname`.
///
/// `refname` comes from the interface, so it is checked before git reads
/// it as a revision. It must start with `refs/heads/` or `refs/remotes/`,
/// and `git check-ref-format` must accept it, which rules out the signs
/// that have a meaning in a revision, such as `..`, `^` and `:`.
fn tip(ws: &Workspace, refname: &str) -> Result<String> {
    let bad =
        || AppError::new("bad_revision", "That is not a branch git can read.");
    short_name(refname).ok_or_else(bad)?;
    git(ws, &["check-ref-format", refname]).ok_or_else(bad)?;
    let commit = format!("{refname}^{{commit}}");
    git(ws, &["rev-parse", "--verify", "--quiet", &commit])
        .map(|hash| hash.trim().to_string())
        .filter(|hash| is_hash(hash))
        .ok_or_else(|| {
            AppError::new(
                "no_such_branch",
                "Git has no branch with that name any more.",
            )
        })
}

/// One of the two branches of a `Comparison`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Tip {
    /// The full name of the branch (see `Branch::refname`).
    pub refname: String,
    /// The name as the interface shows it (see `Branch::name`).
    pub name: String,
    /// The full hash of the newest commit the branch had when the two
    /// branches were compared.
    pub commit: String,
}

/// The files that differ between two branches.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Comparison {
    /// The branch the files are compared from. Its version of a file is
    /// the old version.
    pub base: Tip,
    /// The branch the files are compared to. Its version of a file is the
    /// new version.
    pub head: Tip,
    /// The files that differ, ordered by `path`. A file that only `head`
    /// has counts as added, and a file that only `base` has counts as
    /// deleted.
    pub files: Vec<ChangedFile>,
}

/// The files that differ between the newest commit of the branch `base`
/// and the newest commit of the branch `head`, as `git diff base head`
/// lists them. `base` and `head` are full names (see `Branch::refname`).
///
/// The two commits are compared as they are. The commit at which the two
/// branches parted is not looked for. So when both branches have commits
/// the other one lacks, the files of both sets of commits are listed.
///
/// Every file of the repository that differs is listed, also when the
/// workspace is a folder inside the repository.
pub fn compare(ws: &Workspace, base: &str, head: &str) -> Result<Comparison> {
    let unreadable = || {
        AppError::new("compare_failed", "Git could not compare the branches.")
    };
    let old = tip(ws, base)?;
    let new = tip(ws, head)?;
    let prefix =
        git(ws, &["rev-parse", "--show-prefix"]).ok_or_else(unreadable)?;
    let prefix = prefix.trim_end_matches(['\n', '\r']);
    let names = git(ws, &["diff", "--name-status", "-z", "-M", &old, &new])
        .ok_or_else(unreadable)?;
    let side = |refname: &str, commit: &str| Tip {
        refname: refname.to_string(),
        name: short_name(refname)
            .map(|(name, _)| name)
            .unwrap_or(refname)
            .to_string(),
        commit: commit.to_string(),
    };
    Ok(Comparison {
        base: side(base, &old),
        head: side(head, &new),
        files: parse_names(ws, &names, prefix, &old, &new),
    })
}

/// Checks out the branch with the full name `refname` (see
/// `Branch::refname`), which changes the files of the repository on disk.
///   - For a local branch it runs `git switch` with the name of the branch.
///   - For a remote-tracking branch such as `origin/topic` it runs
///     `git switch --track origin/topic`. Git then makes a local branch
///     `topic` that follows the remote-tracking branch, and checks it out.
///
/// Git decides whether the switch can be made. It refuses, for example,
/// when a file with changes that are not committed would be overwritten,
/// and when a local branch with the name of the remote-tracking branch
/// already exists. The error then has what git printed as its `detail`.
///
/// Git is not stopped after a time limit, unlike the commands that only
/// read. A checkout that is stopped halfway leaves the files of two
/// branches mixed on disk.
pub fn switch(ws: &Workspace, refname: &str) -> Result<()> {
    // The commit is not needed. The call checks `refname` and that the
    // branch exists.
    tip(ws, refname)?;
    let (name, remote) = short_name(refname).ok_or_else(|| {
        AppError::new("bad_revision", "That is not a branch git can read.")
    })?;
    // Git would read a name that starts with a dash as an option.
    if name.starts_with('-') {
        return Err(AppError::new(
            "bad_revision",
            "Git cannot switch to a branch whose name starts with a dash.",
        ));
    }
    let mut command = Command::new("git");
    command.arg("-C").arg(ws.root()).arg("switch");
    if remote {
        command.arg("--track");
    } else {
        // Without this option git may look for a remote-tracking branch
        // of the same name when the local branch is gone.
        command.arg("--no-guess");
    }
    let output = command
        .arg(name)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .output()
        .map_err(|error| AppError::io("start git", error))?;
    if output.status.success() {
        return Ok(());
    }
    let said = String::from_utf8_lossy(&output.stderr).trim().to_string();
    Err(AppError::new(
        "switch_failed",
        format!("Git did not switch to {name}."),
    )
    .with_detail(said))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git_diff::file_diff;
    use crate::git_status::FileStatus;
    use std::fs;
    use std::path::Path;

    /// Runs git in `dir` with a fixed author, and fails the test when git
    /// fails. Returns what git printed, without the line break at its end.
    fn run(dir: &Path, args: &[&str]) -> String {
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
        String::from_utf8_lossy(&output.stdout).trim().to_string()
    }

    /// The texts of the file `topic` deletes and of the file it adds.
    /// They have no line in common, so git does not take the two for one
    /// file that was renamed.
    const GONE: &str = "package app\n\nvar G = 1\nvar H = 2\nvar I = 3\n";
    const FRESH: &str = "// A new file.\nfunc Fresh() int { return 7 }\n";

    /// A repository with three branches.
    ///   - `main` has `app/keep.go`, `app/gone.go` and `notes.md`.
    ///   - `topic` starts at `main`. It changes `app/keep.go`, deletes
    ///     `app/gone.go` and adds `app/fresh.go`.
    ///   - `origin/review` is a remote-tracking branch at the commit of
    ///     `topic`. `origin/HEAD` points to it, as it does after a clone.
    ///     The remote `origin` is set up with an address that is never
    ///     read, because git makes a branch follow `origin/review` only
    ///     when the repository has a remote of that name.
    /// `main` is checked out.
    fn repository() -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        fs::create_dir_all(root.join("app")).unwrap();
        fs::write(root.join("app/keep.go"), "package app\n\nvar A = 1\n")
            .unwrap();
        fs::write(root.join("app/gone.go"), GONE).unwrap();
        fs::write(root.join("notes.md"), "one\n").unwrap();
        run(root, &["init", "-q", "-b", "main"]);
        run(root, &["add", "."]);
        run(root, &["commit", "-q", "-m", "Add the app"]);
        run(root, &["switch", "-q", "-c", "topic"]);
        fs::write(root.join("app/keep.go"), "package app\n\nvar A = 2\n")
            .unwrap();
        run(root, &["rm", "-q", "app/gone.go"]);
        fs::write(root.join("app/fresh.go"), FRESH).unwrap();
        run(root, &["add", "."]);
        run(root, &["commit", "-q", "-m", "Raise the limit"]);
        let topic = run(root, &["rev-parse", "HEAD"]);
        run(
            root,
            &["remote", "add", "origin", "https://example.com/app.git"],
        );
        run(root, &["update-ref", "refs/remotes/origin/review", &topic]);
        run(
            root,
            &[
                "symbolic-ref",
                "refs/remotes/origin/HEAD",
                "refs/remotes/origin/review",
            ],
        );
        run(root, &["switch", "-q", "main"]);
        dir
    }

    #[test]
    fn the_branches_are_listed_with_the_checked_out_one_first() {
        let dir = repository();
        let ws = Workspace::open(dir.path()).unwrap();
        let branches = list(&ws).expect("a repository");
        let brief: Vec<(&str, bool, bool)> = branches
            .iter()
            .map(|one| (one.name.as_str(), one.remote, one.current))
            .collect();
        // `origin/HEAD` only points to `origin/review` and is left out.
        assert_eq!(
            brief,
            vec![
                ("main", false, true),
                ("topic", false, false),
                ("origin/review", true, false),
            ]
        );
        assert_eq!(branches[0].refname, "refs/heads/main");
        assert_eq!(branches[0].summary, "Add the app");
        assert_eq!(branches[0].author, "Ada Writer");
        assert!(branches[0].time > 0);
        assert_eq!(branches[1].summary, "Raise the limit");
        assert_eq!(branches[2].refname, "refs/remotes/origin/review");
        assert_eq!(branches[2].commit, branches[1].commit);

        // A folder outside a repository has no list.
        let plain = tempfile::tempdir().unwrap();
        assert_eq!(list(&Workspace::open(plain.path()).unwrap()), None);
    }

    #[test]
    fn a_repository_without_a_commit_has_no_branches() {
        let dir = tempfile::tempdir().unwrap();
        run(dir.path(), &["init", "-q", "-b", "main"]);
        let ws = Workspace::open(dir.path()).unwrap();
        assert_eq!(list(&ws), Some(Vec::new()));
    }

    #[test]
    fn two_branches_are_compared_file_by_file() {
        let dir = repository();
        // The workspace is a subfolder of the repository.
        let ws = Workspace::open(&dir.path().join("app")).unwrap();
        let found =
            compare(&ws, "refs/heads/main", "refs/remotes/origin/review")
                .unwrap();
        assert_eq!(found.base.name, "main");
        assert_eq!(found.head.name, "origin/review");
        let brief: Vec<(&str, FileStatus)> = found
            .files
            .iter()
            .map(|file| (file.path.as_str(), file.status))
            .collect();
        assert_eq!(
            brief,
            vec![
                ("fresh.go", FileStatus::Added),
                ("gone.go", FileStatus::Deleted),
                ("keep.go", FileStatus::Modified),
            ]
        );
        // The old version of a file is the one `base` has and the new
        // version the one `head` has.
        let kept = &found.files[2];
        assert_eq!(
            kept.old.as_ref().unwrap().commit.as_deref(),
            Some(found.base.commit.as_str())
        );
        let diff =
            file_diff(&ws, kept.old.as_ref(), kept.new.as_ref(), false, false)
                .unwrap();
        assert_eq!(diff.old_text, "package app\n\nvar A = 1\n");
        assert_eq!(diff.new_text, "package app\n\nvar A = 2\n");
        // `main` is checked out, so the file `topic` deleted is on disk
        // and the file it added is not.
        assert_eq!(found.files[1].file.as_deref(), Some("gone.go"));
        assert_eq!(found.files[0].file, None);

        // The other way round, the added file is the deleted one.
        let back = compare(&ws, "refs/heads/topic", "refs/heads/main").unwrap();
        assert_eq!(back.files[0].status, FileStatus::Deleted);
        assert_eq!(back.files[1].status, FileStatus::Added);

        // A branch compared with a branch at the same commit has no file.
        let same =
            compare(&ws, "refs/heads/topic", "refs/remotes/origin/review")
                .unwrap();
        assert!(same.files.is_empty());
    }

    #[test]
    fn only_the_full_name_of_a_branch_is_read() {
        let dir = repository();
        let ws = Workspace::open(dir.path()).unwrap();
        let bad = [
            "main",
            "--output=/tmp/x",
            "refs/tags/v1",
            "refs/heads/main..topic",
            "refs/heads/main^",
            "refs/heads/main:notes.md",
        ];
        for name in bad {
            assert_eq!(
                compare(&ws, name, "refs/heads/topic").unwrap_err().code,
                "bad_revision",
                "{name}"
            );
            assert_eq!(switch(&ws, name).unwrap_err().code, "bad_revision");
        }
        assert_eq!(
            compare(&ws, "refs/heads/absent", "refs/heads/topic")
                .unwrap_err()
                .code,
            "no_such_branch"
        );
        assert_eq!(
            switch(&ws, "refs/heads/absent").unwrap_err().code,
            "no_such_branch"
        );
    }

    #[test]
    fn a_switch_checks_out_the_branch() {
        let dir = repository();
        let root = dir.path();
        let ws = Workspace::open(root).unwrap();
        switch(&ws, "refs/heads/topic").unwrap();
        assert_eq!(run(root, &["branch", "--show-current"]), "topic");
        assert!(root.join("app/fresh.go").is_file());
        assert!(!root.join("app/gone.go").exists());
        let branches = list(&ws).unwrap();
        assert_eq!(branches[0].name, "topic");
        assert!(branches[0].current);

        // A remote-tracking branch gets a local branch that follows it.
        switch(&ws, "refs/remotes/origin/review").unwrap();
        assert_eq!(run(root, &["branch", "--show-current"]), "review");
        assert_eq!(
            run(root, &["rev-parse", "--abbrev-ref", "review@{upstream}"]),
            "origin/review"
        );

        // Git refuses the second time, because `review` exists now.
        let again = switch(&ws, "refs/remotes/origin/review").unwrap_err();
        assert_eq!(again.code, "switch_failed");
        assert!(again.detail.unwrap().contains("review"));
    }

    #[test]
    fn git_refuses_a_switch_that_would_overwrite_a_change() {
        let dir = repository();
        let root = dir.path();
        let ws = Workspace::open(root).unwrap();
        // `topic` changes this file as well.
        fs::write(root.join("app/keep.go"), "package app\n\nvar A = 9\n")
            .unwrap();
        let refused = switch(&ws, "refs/heads/topic").unwrap_err();
        assert_eq!(refused.code, "switch_failed");
        assert_eq!(refused.message, "Git did not switch to topic.");
        // What git printed names the file.
        assert!(refused.detail.unwrap().contains("app/keep.go"));
        assert_eq!(run(root, &["branch", "--show-current"]), "main");
        assert_eq!(
            fs::read_to_string(root.join("app/keep.go")).unwrap(),
            "package app\n\nvar A = 9\n"
        );
    }
}
