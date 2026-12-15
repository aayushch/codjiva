//! The commands of the Branches tab of the sidebar: the list of the
//! branches, the files that differ between two branches, and the switch to
//! a branch.

use crate::windows;
use codjiva_core::error::{AppError, Result};
use codjiva_core::git_branches::{self, Branch, Comparison};
use tauri::WebviewWindow;

/// The error for a git command whose thread stopped before it answered.
fn stopped(error: tauri::Error) -> AppError {
    AppError::new("git_failed", "Could not ask git about the branches.")
        .with_detail(error)
}

/// The branches of the repository of the open workspace (see
/// `git_branches::list`). Returns nothing when git cannot say, for example
/// for a folder that is not inside a repository.
#[tauri::command]
pub async fn git_branches(
    window: WebviewWindow,
) -> Result<Option<Vec<Branch>>> {
    // Git runs off the interface's thread, as in every command of this
    // file.
    tauri::async_runtime::spawn_blocking(move || {
        let workspace = windows::of(&window)?.workspace()?;
        Ok(git_branches::list(&workspace))
    })
    .await
    .map_err(stopped)?
}

/// The files that differ between the branches `base` and `head`, which are
/// full names as `git_branches` gives them in `refname`. With
/// `since_split`, only what `head` changed since the two branches parted is
/// listed, as a pull request of `head` into `base` shows it (see
/// `git_branches::compare`).
#[tauri::command]
pub async fn git_compare_branches(
    base: String,
    head: String,
    since_split: Option<bool>,
    window: WebviewWindow,
) -> Result<Comparison> {
    tauri::async_runtime::spawn_blocking(move || {
        let workspace = windows::of(&window)?.workspace()?;
        let since_split = since_split.unwrap_or(false);
        git_branches::compare(&workspace, &base, &head, since_split)
    })
    .await
    .map_err(stopped)?
}

/// Checks out the branch `refname`, a full name as `git_branches` gives it
/// (see `git_branches::switch`). The command answers when git has ended,
/// which can take long in a large repository.
#[tauri::command]
pub async fn git_switch_branch(
    refname: String,
    window: WebviewWindow,
) -> Result<()> {
    tauri::async_runtime::spawn_blocking(move || {
        let workspace = windows::of(&window)?.workspace()?;
        git_branches::switch(&workspace, &refname)
    })
    .await
    .map_err(stopped)?
}
