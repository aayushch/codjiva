//! The commands of code navigation in the source view and the diff view: what
//! a name is and where it is defined, where it is used, what a file defines,
//! and which definitions have a name like the one the user typed. The command
//! that finds text in the files of the workspace is here too. Each is a thin
//! wrapper over a function of `codjiva_session::Session`, which says how it
//! works.

use crate::windows;
use codjiva_core::error::{AppError, Result};
use codjiva_core::git_diff::Side;
use codjiva_core::nav::{
    Lookup, OutlineEntry, RefsEvent, SymbolHit, TextEvent, TextQuery,
};
use codjiva_session::{Session, Shown};
use std::sync::Arc;
use tauri::ipc::Channel;
use tauri::WebviewWindow;

fn failed(error: impl ToString) -> AppError {
    AppError::new("navigation_failed", "Could not read the code for that.")
        .with_detail(error)
}

/// Runs `work` with the session of `window` on a thread of its own, because
/// it reads and parses files.
async fn off_thread<T: Send + 'static>(
    window: WebviewWindow,
    work: impl FnOnce(Arc<Session>) -> Result<T> + Send + 'static,
) -> Result<T> {
    tauri::async_runtime::spawn_blocking(move || {
        work(Arc::clone(&windows::of(&window)?.session))
    })
    .await
    .map_err(failed)?
}

/// What the name at a place of a file is and where it is defined (see
/// `Session::lookup`).
#[tauri::command]
pub async fn nav_lookup(
    rel_path: String,
    line: u32,
    column: u32,
    declaration: Option<bool>,
    shown: Option<Shown>,
    window: WebviewWindow,
) -> Result<Option<Lookup>> {
    off_thread(window, move |session| {
        let declaration = declaration.unwrap_or(false);
        session.lookup(&rel_path, line, column, declaration, shown)
    })
    .await
}

/// Searches for the uses of the name at a place of a file, and sends them to
/// `on_event` as they are found (see `Session::references`).
#[tauri::command]
pub async fn nav_references(
    rel_path: String,
    line: u32,
    column: u32,
    shown: Option<Shown>,
    on_event: Channel<RefsEvent>,
    window: WebviewWindow,
) -> Result<()> {
    off_thread(window, move |session| {
        session.references(&rel_path, line, column, shown, |event| {
            let _ = on_event.send(event);
        })
    })
    .await
}

/// What the name at a place of one version of a file is and where it is
/// defined (see `Session::lookup_version`).
#[tauri::command]
pub async fn nav_lookup_version(
    side: Side,
    line: u32,
    column: u32,
    declaration: Option<bool>,
    window: WebviewWindow,
) -> Result<Option<Lookup>> {
    off_thread(window, move |session| {
        let declaration = declaration.unwrap_or(false);
        session.lookup_version(&side, line, column, declaration)
    })
    .await
}

/// Searches for the uses of the name at a place of one version of a file, and
/// sends them to `on_event` as they are found (see
/// `Session::references_version`).
#[tauri::command]
pub async fn nav_references_version(
    side: Side,
    line: u32,
    column: u32,
    on_event: Channel<RefsEvent>,
    window: WebviewWindow,
) -> Result<()> {
    off_thread(window, move |session| {
        session.references_version(&side, line, column, |event| {
            let _ = on_event.send(event);
        })
    })
    .await
}

/// The files of the workspace that an import in the file at `rel_path` names,
/// best first (see `Session::import`).
#[tauri::command]
pub async fn nav_import(
    rel_path: String,
    specifier: String,
    window: WebviewWindow,
) -> Result<Vec<String>> {
    off_thread(window, move |session| session.import(&rel_path, &specifier))
        .await
}

/// Stops the running search for references, if there is one.
#[tauri::command]
pub fn nav_cancel(window: WebviewWindow) {
    if let Ok(win) = windows::of(&window) {
        win.session.stop_references();
    }
}

/// Lists what a file defines, in the order of the file (see
/// `Session::outline`).
#[tauri::command]
pub async fn nav_outline(
    rel_path: String,
    window: WebviewWindow,
) -> Result<Option<Vec<OutlineEntry>>> {
    off_thread(window, move |session| session.outline(&rel_path)).await
}

/// Lists definitions whose name contains `query`, best first.
#[tauri::command]
pub async fn nav_symbols(
    query: String,
    limit: Option<usize>,
    window: WebviewWindow,
) -> Result<Vec<SymbolHit>> {
    crate::off_thread(window, move |workspace| {
        Ok(workspace.nav().search(&query, limit.unwrap_or(50).min(200)))
    })
    .await
}

/// Lists the files of the workspace again and brings the navigation index
/// up to date with them. The interface calls this when the window comes to
/// the front, because the user may have changed files in another program
/// meanwhile.
#[tauri::command]
pub fn nav_refresh(window: WebviewWindow) -> Result<()> {
    windows::of(&window)?.workspace()?.start_indexing();
    Ok(())
}

/// Searches the files of the open workspace for what `query` describes, and
/// sends the matches to `on_event` as they are found (see
/// `Session::search_text`).
#[tauri::command]
pub async fn text_search(
    query: TextQuery,
    on_event: Channel<TextEvent>,
    window: WebviewWindow,
) -> Result<()> {
    off_thread(window, move |session| {
        session.search_text(&query, |event| {
            let _ = on_event.send(event);
        })
    })
    .await
}

/// Stops the running search for text, if there is one.
#[tauri::command]
pub fn text_search_cancel(window: WebviewWindow) {
    if let Ok(win) = windows::of(&window) {
        win.session.stop_text_search();
    }
}
