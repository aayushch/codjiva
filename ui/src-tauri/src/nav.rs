//! The commands of code navigation in the source view: what a name is and
//! where it is defined, where it is used, what a file defines, and which
//! definitions have a name like the one the user typed. The command that
//! finds text in the files of the workspace is here too.

use crate::AppState;
use codjiva_core::error::{AppError, Result};
use codjiva_core::nav::{
    self, Lookup, OutlineEntry, RefsEvent, SymbolHit, TextEvent, TextQuery,
};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager, State};

/// What the navigation commands share: two switches, each of which stops a
/// search that is running.
///   - `search` stops the search for references. Only one such search runs
///     at a time, because the interface shows the references of one name.
///   - `text_search` stops the search for text in the files of the
///     workspace. Only one such search runs at a time, because the
///     interface shows the results of one query.
///
/// The two kinds of search do not stop each other.
#[derive(Default)]
pub struct NavState {
    search: Mutex<Arc<AtomicBool>>,
    text_search: Mutex<Arc<AtomicBool>>,
}

/// Sets the switch in `slot` to true, which stops the search that reads it,
/// puts a new switch in `slot` and returns it.
fn next_switch(slot: &Mutex<Arc<AtomicBool>>) -> Arc<AtomicBool> {
    let mut switch = slot.lock().expect("the lock is not poisoned");
    switch.store(true, Ordering::SeqCst);
    *switch = Arc::new(AtomicBool::new(false));
    Arc::clone(&switch)
}

impl NavState {
    /// Stops the running search for references, if there is one, and
    /// returns the switch of a new one.
    fn next_search(&self) -> Arc<AtomicBool> {
        next_switch(&self.search)
    }

    /// Stops the running search for text, if there is one, and returns the
    /// switch of a new one.
    fn next_text_search(&self) -> Arc<AtomicBool> {
        next_switch(&self.text_search)
    }
}

fn failed(error: impl ToString) -> AppError {
    AppError::new("navigation_failed", "Could not read the code for that.")
        .with_detail(error)
}

/// Says what the name at a place of a file is and where it is defined. The
/// line is counted from 1 and the column from 0, in UTF-16 code units.
/// `declaration` asks for prototypes before bodies. Returns nothing when
/// there is no name at that place.
#[tauri::command]
pub async fn nav_lookup(
    rel_path: String,
    line: u32,
    column: u32,
    declaration: Option<bool>,
    app: AppHandle,
) -> Result<Option<Lookup>> {
    // A lookup reads and parses files, so it runs off the interface's thread.
    tauri::async_runtime::spawn_blocking(move || {
        let workspace = app.state::<AppState>().workspace()?;
        workspace.resolve(&rel_path)?;
        Ok(nav::lookup(
            workspace.nav(),
            &rel_path,
            line,
            column,
            declaration.unwrap_or(false),
        ))
    })
    .await
    .map_err(failed)?
}

/// Searches for the uses of the name at a place of a file, and sends them to
/// `on_event` as they are found. The command returns when the search has
/// ended. A search that is still running when this is called again, or when
/// `nav_cancel` is called, ends early.
#[tauri::command]
pub async fn nav_references(
    rel_path: String,
    line: u32,
    column: u32,
    on_event: Channel<RefsEvent>,
    app: AppHandle,
) -> Result<()> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let workspace = state.workspace()?;
        workspace.resolve(&rel_path)?;
        let cancel = state.nav.next_search();
        nav::references(
            workspace.nav(),
            &rel_path,
            line,
            column,
            &cancel,
            &mut |event| {
                // A search that was stopped has been replaced by another
                // one, and its results must not be mixed into that one's.
                if !cancel.load(Ordering::SeqCst) {
                    let _ = on_event.send(event);
                }
            },
        );
        Ok(())
    })
    .await
    .map_err(failed)?
}

/// Stops the running search for references, if there is one.
#[tauri::command]
pub fn nav_cancel(state: State<'_, AppState>) {
    state.nav.next_search();
}

/// Lists what a file defines, in the order of the file, for the outline of
/// the file. Returns nothing for a file that has no outline, such as a file
/// whose language has no parser (see `Index::outline` in the nav crate).
#[tauri::command]
pub async fn nav_outline(
    rel_path: String,
    app: AppHandle,
) -> Result<Option<Vec<OutlineEntry>>> {
    // An outline reads and parses a file, so it runs off the interface's
    // thread.
    tauri::async_runtime::spawn_blocking(move || {
        let workspace = app.state::<AppState>().workspace()?;
        workspace.resolve(&rel_path)?;
        Ok(workspace.nav().outline(&rel_path))
    })
    .await
    .map_err(failed)?
}

/// Lists definitions whose name contains `query`, best first.
#[tauri::command]
pub async fn nav_symbols(
    query: String,
    limit: Option<usize>,
    app: AppHandle,
) -> Result<Vec<SymbolHit>> {
    crate::off_thread(app, move |workspace| {
        Ok(workspace.nav().search(&query, limit.unwrap_or(50).min(200)))
    })
    .await
}

/// Lists the files of the workspace again and brings the navigation index
/// up to date with them. The interface calls this when the window comes to
/// the front, because the user may have changed files in another program
/// meanwhile.
#[tauri::command]
pub fn nav_refresh(state: State<'_, AppState>) -> Result<()> {
    state.workspace()?.start_indexing();
    Ok(())
}

/// Searches the files of the open workspace for what `query` describes, and
/// sends the matches to `on_event` as they are found. The command returns
/// when the search has ended. A search that is still running when this is
/// called again, or when `text_search_cancel` is called, ends early.
///
/// Fails with the code `bad_pattern` when the query is a regular expression
/// that cannot be read. Fails with the code `bad_glob` when a glob pattern
/// of the files to include or to exclude cannot be read. The message of
/// either error names the mistake.
#[tauri::command]
pub async fn text_search(
    query: TextQuery,
    on_event: Channel<TextEvent>,
    app: AppHandle,
) -> Result<()> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let workspace = state.workspace()?;
        // A new query replaces the one that is being searched for, also when
        // the new one cannot be read.
        let cancel = state.nav.next_text_search();
        let pattern = nav::text_pattern(&query).map_err(|reason| {
            AppError::new(
                "bad_pattern",
                format!("That regular expression cannot be read: {reason}."),
            )
        })?;
        let filter = nav::file_filter(&query).map_err(|bad| {
            AppError::new(
                "bad_glob",
                format!(
                    "The file pattern \"{}\" cannot be read: {}.",
                    bad.pattern, bad.reason
                ),
            )
        })?;
        nav::search_text(
            workspace.nav(),
            &workspace.indexed_files(),
            &pattern,
            &filter,
            &cancel,
            &mut |event| {
                // A search that was stopped has been replaced by another
                // one, and its results must not be mixed into that one's.
                if !cancel.load(Ordering::SeqCst) {
                    let _ = on_event.send(event);
                }
            },
        );
        Ok(())
    })
    .await
    .map_err(failed)?
}

/// Stops the running search for text, if there is one.
#[tauri::command]
pub fn text_search_cancel(state: State<'_, AppState>) {
    state.nav.next_text_search();
}
