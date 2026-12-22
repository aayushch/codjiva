//! The commands that list the changes of a file, list the files of a commit
//! and the files with changes that are not committed, and compare two
//! versions of a file, for the diff view.

use crate::windows;
use codjiva_core::error::{AppError, Result};
use codjiva_core::git_change_search::{self, ChangeHits, ChangeTarget};
use codjiva_core::git_changes::{self, ChangeSet, Log};
use codjiva_core::git_diff::{self, FileDiff, FileHistory, Side};
use tauri::WebviewWindow;

/// The error for a git command whose thread stopped before it answered.
fn stopped(error: tauri::Error) -> AppError {
    AppError::new("git_failed", "Could not ask git about that file.")
        .with_detail(error)
}

/// The changes of a file of the open workspace, newest first: the changes
/// that are not committed, when there are any, and then the commits that
/// changed the file. Returns nothing when git cannot say, for example for a
/// folder that is not inside a repository.
#[tauri::command]
pub async fn git_file_history(
    rel_path: String,
    window: WebviewWindow,
) -> Result<Option<FileHistory>> {
    // Git reads the history of the file, so it runs off the interface's
    // thread.
    tauri::async_runtime::spawn_blocking(move || {
        let workspace = windows::of(&window)?.workspace()?;
        workspace.resolve(&rel_path)?;
        Ok(git_diff::file_history(&workspace, &rel_path))
    })
    .await
    .map_err(stopped)?
}

/// The versions `old` and `new` of a file, and the lines in which they
/// differ. Without `old`, every line of `new` counts as added. Without
/// `new`, every line of `old` counts as removed. The interface passes the
/// two versions of one entry of `git_file_history`, or of one file of
/// `git_commit_changes` or `git_uncommitted_changes`. With
/// `ignore_whitespace`, lines that differ only in spaces, tabs or line
/// endings count as unchanged. With `words`, the answer also says which
/// parts of the changed lines differ.
#[tauri::command]
pub async fn git_file_diff(
    old: Option<Side>,
    new: Option<Side>,
    ignore_whitespace: Option<bool>,
    words: Option<bool>,
    window: WebviewWindow,
) -> Result<FileDiff> {
    tauri::async_runtime::spawn_blocking(move || {
        let workspace = windows::of(&window)?.workspace()?;
        git_diff::file_diff(
            &workspace,
            old.as_ref(),
            new.as_ref(),
            ignore_whitespace.unwrap_or(false),
            words.unwrap_or(false),
        )
    })
    .await
    .map_err(stopped)?
}

/// The files the commit with the full hash `commit` changed, with its author
/// and its message.
#[tauri::command]
pub async fn git_commit_changes(
    commit: String,
    window: WebviewWindow,
) -> Result<ChangeSet> {
    tauri::async_runtime::spawn_blocking(move || {
        let workspace = windows::of(&window)?.workspace()?;
        git_changes::of_commit(&workspace, &commit)
    })
    .await
    .map_err(stopped)?
}

/// The files of the open workspace with changes that are not committed.
/// Returns nothing when git cannot say, for example for a folder that is not
/// inside a repository.
#[tauri::command]
pub async fn git_uncommitted_changes(
    window: WebviewWindow,
) -> Result<Option<ChangeSet>> {
    tauri::async_runtime::spawn_blocking(move || {
        let workspace = windows::of(&window)?.workspace()?;
        Ok(git_changes::uncommitted(&workspace))
    })
    .await
    .map_err(stopped)?
}

/// The places where `text` stands in the lines `target` added or removed.
/// One such search runs at a time in a window: a new call stops the one that
/// is running, which then answers with only a part of its places. A call
/// with an empty `text` only stops the running search.
#[tauri::command]
pub async fn git_change_search(
    target: ChangeTarget,
    text: String,
    window: WebviewWindow,
) -> Result<ChangeHits> {
    tauri::async_runtime::spawn_blocking(move || {
        let win = windows::of(&window)?;
        let workspace = win.workspace()?;
        let cancel = win.nav.next_change_search();
        git_change_search::search(&workspace, &target, &text, &cancel)
    })
    .await
    .map_err(stopped)?
}

/// At most `limit` commits of the branch that is checked out, newest first,
/// after leaving out the `skip` newest ones. Returns nothing when git cannot
/// say, for example for a folder that is not inside a repository.
#[tauri::command]
pub async fn git_log(
    skip: usize,
    limit: usize,
    window: WebviewWindow,
) -> Result<Option<Log>> {
    tauri::async_runtime::spawn_blocking(move || {
        let workspace = windows::of(&window)?.workspace()?;
        Ok(git_changes::log(&workspace, skip, limit))
    })
    .await
    .map_err(stopped)?
}

/// The name of the branch that is checked out in the repository of the open
/// workspace, or the start of the hash of the commit that is checked out
/// when no branch is. Returns nothing when git cannot say, for example for
/// a folder that is not inside a repository.
#[tauri::command]
pub async fn git_branch(window: WebviewWindow) -> Result<Option<String>> {
    tauri::async_runtime::spawn_blocking(move || {
        let workspace = windows::of(&window)?.workspace()?;
        Ok(git_changes::branch(&workspace))
    })
    .await
    .map_err(stopped)?
}

/// The hash of the commit that is checked out (see `git_changes::head`).
#[tauri::command]
pub async fn git_head(window: WebviewWindow) -> Result<Option<String>> {
    tauri::async_runtime::spawn_blocking(move || {
        let workspace = windows::of(&window)?.workspace()?;
        Ok(git_changes::head(&workspace))
    })
    .await
    .map_err(stopped)?
}
