//! The commands that list, show, switch, export and delete artifacts.

use crate::remote;
use codjiva_core::artifacts::{self, ArtifactDetail, ArtifactSummary};
use codjiva_core::error::{AppError, Result};
use codjiva_core::guard::{self, RevertResult, Violation};
use codjiva_core::relocate::{self, Relocated};
use std::path::PathBuf;
use tauri::WebviewWindow;
use tauri_plugin_opener::OpenerExt;

/// Every artifact of the open workspace, each with what its last check
/// found about whether it is stale. The list is made on a thread of its
/// own, because the first call reads the files of every artifact.
#[tauri::command]
pub async fn artifact_list(
    window: WebviewWindow,
) -> Result<Vec<ArtifactSummary>> {
    crate::off_thread(window, |workspace| Ok(artifacts::list(&workspace))).await
}

/// Works out whether the artifact `id` is stale now, and returns the
/// artifact with the answer (see `artifacts::check`). It runs on a thread
/// of its own, because it may read the artifact's source files.
#[tauri::command]
pub async fn artifact_check(
    id: String,
    window: WebviewWindow,
) -> Result<ArtifactSummary> {
    crate::off_thread(window, move |workspace| {
        artifacts::check(&workspace, &id)
    })
    .await
}

#[tauri::command]
pub async fn artifact_detail(
    id: String,
    version: Option<u32>,
    window: WebviewWindow,
) -> Result<ArtifactDetail> {
    crate::off_thread(window, move |workspace| {
        artifacts::detail(&workspace, &id, version)
    })
    .await
}

#[tauri::command]
pub async fn artifact_set_current(
    id: String,
    version: u32,
    window: WebviewWindow,
) -> Result<()> {
    crate::off_thread(window, move |workspace| {
        artifacts::set_current(&workspace, &id, version)
    })
    .await
}

#[tauri::command]
pub async fn artifact_delete(id: String, window: WebviewWindow) -> Result<()> {
    crate::off_thread(window, move |workspace| {
        artifacts::delete(&workspace, &id)
    })
    .await
}

/// The files that the file `path`, which artifacts name and which is
/// gone, may be now (see `relocate::candidates`). It runs on a thread of
/// its own, because it reads the files that have the same name.
#[tauri::command]
pub async fn artifact_file_candidates(
    path: String,
    window: WebviewWindow,
) -> Result<Vec<String>> {
    crate::off_thread(window, move |workspace| {
        Ok(relocate::candidates(&workspace, &path))
    })
    .await
}

/// Makes the artifacts and the discussions that name the file or folder
/// `from`, which is gone, name `to` instead, where the user says it is now
/// (see `relocate::locate`). It runs on a thread of its own, because it
/// reads and writes the files of those artifacts and discussions.
#[tauri::command]
pub async fn artifact_locate(
    from: String,
    to: String,
    window: WebviewWindow,
) -> Result<Relocated> {
    crate::off_thread(window, move |workspace| {
        relocate::locate(&workspace, &from, &to)
    })
    .await
}

/// The path inside the open workspace of the file or folder at the full
/// path `path`, which the user chose in a dialog of the operating system.
/// Fails with the code `outside_workspace` for a path that is not inside
/// the workspace. It runs on a thread of its own, because it asks the file
/// system where the path leads.
#[tauri::command]
pub async fn workspace_relative(
    path: String,
    window: WebviewWindow,
) -> Result<String> {
    crate::off_main(window, move |_, _, win| {
        win.must_be_here("pick a file in the dialog of this computer")?;
        let workspace = win.workspace()?;
        // The dialog can give a path through a symbolic link, such as
        // /tmp on macOS, while the workspace knows its folder by the path
        // the link leads to.
        let chosen = PathBuf::from(&path);
        let real = std::fs::canonicalize(&chosen).unwrap_or(chosen);
        workspace
            .relative(&real)
            .filter(|inside| !inside.is_empty())
            .ok_or_else(|| {
                AppError::new(
                    "outside_workspace",
                    "That is not inside the open folder.",
                )
            })
    })
    .await
}

/// Copies a version's self-contained page to a path the user chose in a save
/// dialog.
#[tauri::command]
pub async fn artifact_export(
    id: String,
    version: Option<u32>,
    dest_path: String,
    window: WebviewWindow,
) -> Result<()> {
    crate::off_main(window, move |_, _, win| {
        let dest = PathBuf::from(dest_path);
        if win.machine().is_some() {
            return remote::export(win, &id, version, &dest);
        }
        artifacts::export(&*win.workspace()?, &id, version, &dest)
    })
    .await
}

/// Opens a version's page in the user's default browser.
#[tauri::command]
pub async fn artifact_open_in_browser(
    id: String,
    version: u32,
    window: WebviewWindow,
) -> Result<()> {
    crate::off_main(window, move |app, _, win| {
        let page = if win.machine().is_some() {
            // The browser needs a file on this computer.
            let name = format!("codjiva-{id}-{version}.html");
            let copy = std::env::temp_dir().join(name);
            remote::export(win, &id, Some(version), &copy)?;
            copy
        } else {
            artifacts::version_dir(&*win.workspace()?, &id, version)?
                .join("index.html")
        };
        app.opener()
            .open_path(page.to_string_lossy(), None::<&str>)
            .map_err(|e| {
                AppError::new(
                    "open_failed",
                    "Could not open the artifact in a browser.",
                )
                .with_detail(e)
            })
    })
    .await
}

/// Shows a version's folder in the operating system's file manager.
#[tauri::command]
pub async fn artifact_reveal(
    id: String,
    version: u32,
    window: WebviewWindow,
) -> Result<()> {
    crate::off_main(window, move |app, _, win| {
        win.must_be_here("show an item in the file manager")?;
        let dir = artifacts::version_dir(&*win.workspace()?, &id, version)?;
        app.opener()
            .reveal_item_in_dir(dir.join("index.html"))
            .map_err(|e| {
                AppError::new(
                    "reveal_failed",
                    "Could not show that folder in the file manager.",
                )
                .with_detail(e)
            })
    })
    .await
}

/// Restores files that a job reported as changed while it ran to their last
/// committed content, where git can restore them.
#[tauri::command]
pub async fn guard_revert(
    violations: Vec<Violation>,
    window: WebviewWindow,
) -> Result<Vec<RevertResult>> {
    crate::off_thread(window, move |workspace| {
        Ok(guard::revert(&workspace, &violations))
    })
    .await
}
