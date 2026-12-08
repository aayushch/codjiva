//! The commands that list, show, switch, export and delete artifacts.

use codjiva_core::artifacts::{self, ArtifactDetail, ArtifactSummary};
use codjiva_core::error::{AppError, Result};
use codjiva_core::guard::{self, RevertResult, Violation};
use std::path::PathBuf;
use tauri::AppHandle;
use tauri_plugin_opener::OpenerExt;

/// Every artifact of the open workspace, each with what its last check
/// found about whether it is stale. The list is made on a thread of its
/// own, because the first call reads the files of every artifact.
#[tauri::command]
pub async fn artifact_list(app: AppHandle) -> Result<Vec<ArtifactSummary>> {
    crate::off_thread(app, |workspace| Ok(artifacts::list(&workspace))).await
}

/// Works out whether the artifact `id` is stale now, and returns the
/// artifact with the answer (see `artifacts::check`). It runs on a thread
/// of its own, because it may read the artifact's source files.
#[tauri::command]
pub async fn artifact_check(
    id: String,
    app: AppHandle,
) -> Result<ArtifactSummary> {
    crate::off_thread(app, move |workspace| artifacts::check(&workspace, &id))
        .await
}

#[tauri::command]
pub async fn artifact_detail(
    id: String,
    version: Option<u32>,
    app: AppHandle,
) -> Result<ArtifactDetail> {
    crate::off_thread(app, move |workspace| {
        artifacts::detail(&workspace, &id, version)
    })
    .await
}

#[tauri::command]
pub async fn artifact_set_current(
    id: String,
    version: u32,
    app: AppHandle,
) -> Result<()> {
    crate::off_thread(app, move |workspace| {
        artifacts::set_current(&workspace, &id, version)
    })
    .await
}

#[tauri::command]
pub async fn artifact_delete(id: String, app: AppHandle) -> Result<()> {
    crate::off_thread(app, move |workspace| artifacts::delete(&workspace, &id))
        .await
}

/// Copies a version's self-contained page to a path the user chose in a save
/// dialog.
#[tauri::command]
pub async fn artifact_export(
    id: String,
    version: Option<u32>,
    dest_path: String,
    app: AppHandle,
) -> Result<()> {
    crate::off_thread(app, move |workspace| {
        artifacts::export(&workspace, &id, version, &PathBuf::from(dest_path))
    })
    .await
}

/// Opens a version's page in the user's default browser.
#[tauri::command]
pub async fn artifact_open_in_browser(
    id: String,
    version: u32,
    app: AppHandle,
) -> Result<()> {
    crate::off_main(app, move |app, state| {
        let page = artifacts::version_dir(&*state.workspace()?, &id, version)?
            .join("index.html");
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
    app: AppHandle,
) -> Result<()> {
    crate::off_main(app, move |app, state| {
        let dir = artifacts::version_dir(&*state.workspace()?, &id, version)?;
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
    app: AppHandle,
) -> Result<Vec<RevertResult>> {
    crate::off_thread(app, move |workspace| {
        Ok(guard::revert(&workspace, &violations))
    })
    .await
}
