//! The commands of code navigation in the source view: what a name is and
//! where it is defined, where it is used, what a file defines, and which
//! definitions have a name like the one the user typed. The command that
//! finds text in the files of the workspace is here too.
//!
//! A language server of the user's is asked first, when one is running
//! for the file and has read the project (see `codjiva_core::lsp`). It
//! knows the types of the code, so it names the one definition a name
//! means and only the uses of that definition. When no server can answer
//! at once, the navigation of the app answers, as it does without a
//! server. A click gets its whole answer from one of the two. The answer
//! says which (`Basis::Server` of a lookup, `server` of the last report
//! of a search), and it is not replaced later.
//!
//! The diff view shows versions of a file that can be in a commit and not
//! on disk. `nav_lookup_version` and `nav_references_version` answer for a
//! name in such a version. They never ask a language server, because a
//! server knows only the files as they are now.

use crate::windows;
use codjiva_core::error::{AppError, Result};
use codjiva_core::git_diff::{self, Side};
use codjiva_core::nav::{
    self, Basis, Lookup, OutlineEntry, Parsed, RefsEvent, SymbolHit, TextEvent,
    TextQuery,
};
use codjiva_core::workspace::Workspace;
use serde::Deserialize;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::ipc::Channel;
use tauri::WebviewWindow;

/// What the navigation commands share: three switches, each of which stops a
/// search that is running.
///   - `search` stops the search for references. Only one such search runs
///     at a time, because the interface shows the references of one name.
///   - `text_search` stops the search for text in the files of the
///     workspace. Only one such search runs at a time, because the
///     interface shows the results of one query.
///
///   - `change_search` stops the search for text in the lines a change added
///     or removed. The sidebar shows the results of one such search.
///
/// The three kinds of search do not stop each other.
///
/// `version` is the last version of a file in a commit that a name was
/// looked up in, with its text read and parsed. A click on a name in the
/// diff view asks for the name and then for its references, and the user
/// usually clicks several names of one version, so the text is read from
/// git and parsed once for all of them. Only this one version is kept.
#[derive(Default)]
pub struct NavState {
    search: Mutex<Arc<AtomicBool>>,
    text_search: Mutex<Arc<AtomicBool>>,
    change_search: Mutex<Arc<AtomicBool>>,
    version: Mutex<Option<(Side, Arc<Parsed>)>>,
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

    /// Stops the running search in changed lines, if there is one, and
    /// returns the switch of a new one.
    pub fn next_change_search(&self) -> Arc<AtomicBool> {
        next_switch(&self.change_search)
    }

    /// The text of the version `side` of a file, which must be a version
    /// in a commit, read and parsed. Returns `None` for a version that is
    /// not text or is larger than the diff view compares.
    ///
    /// The version asked for last is kept, so asking for it again reads
    /// nothing. The lock is not held while git reads the version.
    fn version(
        &self,
        workspace: &Workspace,
        side: &Side,
    ) -> Result<Option<Arc<Parsed>>> {
        let kept = self.version.lock().expect("the lock is not poisoned");
        if let Some((of, parsed)) = kept.as_ref() {
            if of == side {
                return Ok(Some(Arc::clone(parsed)));
            }
        }
        drop(kept);
        let Some(text) = git_diff::text_of(workspace, side)? else {
            return Ok(None);
        };
        let parsed = Arc::new(Parsed::new(&side.path, text));
        *self.version.lock().expect("the lock is not poisoned") =
            Some((side.clone(), Arc::clone(&parsed)));
        Ok(Some(parsed))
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
///
/// `shown` is the same place in the text on screen, when the file has
/// changes that are not saved (see `Shown`).
///
/// When a language server names the definitions, the answer has the basis
/// `server`, and its definitions are places in the text the server has.
/// A name that is local to a function is not asked of a server, because
/// the app finds its definition exactly.
#[tauri::command]
pub async fn nav_lookup(
    rel_path: String,
    line: u32,
    column: u32,
    declaration: Option<bool>,
    shown: Option<Shown>,
    window: WebviewWindow,
) -> Result<Option<Lookup>> {
    // A lookup reads and parses files, so it runs off the interface's thread.
    tauri::async_runtime::spawn_blocking(move || {
        let win = windows::of(&window)?;
        let workspace = win.workspace()?;
        workspace.resolve(&rel_path)?;
        let declaration = declaration.unwrap_or(false);
        let found =
            nav::lookup(workspace.nav(), &rel_path, line, column, declaration);
        let Some(found) = found else { return Ok(None) };
        if found.basis == Basis::Scope {
            return Ok(Some(found));
        }
        let at = shown.unwrap_or(Shown { line, column });
        let located = crate::lsp::of(&win).ok().and_then(|lsp| {
            lsp.definition(&rel_path, at.line, at.column, declaration)
        });
        Ok(Some(match located {
            Some(located) => nav::narrowed(
                workspace.nav(),
                &rel_path,
                found,
                &located.places,
            ),
            None => found,
        }))
    })
    .await
    .map_err(failed)?
}

/// A place in the text of a file as it is on screen. The line is counted
/// from 1 and the column from 0, in UTF-16 code units.
///
/// The navigation of the app reads the file on disk, and a language
/// server has the text on screen. While a file has changes that are not
/// saved, a name can be on another line in the two texts, so the
/// interface gives both places.
#[derive(Debug, Clone, Copy, Deserialize)]
pub struct Shown {
    line: u32,
    column: u32,
}

/// Searches for the uses of the name at a place of a file, and sends them to
/// `on_event` as they are found. The command returns when the search has
/// ended. A search that is still running when this is called again, or when
/// `nav_cancel` is called, ends early.
///
/// `shown` is the same place in the text on screen (see `Shown`). When a
/// language server names the uses, the last report has `server` true, and
/// the references are places in the text the server has. A name that is
/// local to a function is not asked of a server.
#[tauri::command]
pub async fn nav_references(
    rel_path: String,
    line: u32,
    column: u32,
    shown: Option<Shown>,
    on_event: Channel<RefsEvent>,
    window: WebviewWindow,
) -> Result<()> {
    tauri::async_runtime::spawn_blocking(move || {
        let win = windows::of(&window)?;
        let workspace = win.workspace()?;
        workspace.resolve(&rel_path)?;
        let cancel = win.nav.next_search();
        let mut report = |event| {
            // A search that was stopped has been replaced by another
            // one, and its results must not be mixed into that one's.
            if !cancel.load(Ordering::SeqCst) {
                let _ = on_event.send(event);
            }
        };
        let index = workspace.nav();
        let local = nav::lookup(index, &rel_path, line, column, false)
            .is_some_and(|found| found.basis == Basis::Scope);
        let at = shown.unwrap_or(Shown { line, column });
        let places = if local {
            None
        } else {
            crate::lsp::of(&win)
                .ok()
                .and_then(|lsp| lsp.references(&rel_path, at.line, at.column))
        };
        match places {
            Some(places) => nav::references_at(
                index,
                &rel_path,
                places,
                &cancel,
                &mut report,
            ),
            None => nav::references(
                index,
                &rel_path,
                line,
                column,
                &cancel,
                &mut report,
            ),
        }
        Ok(())
    })
    .await
    .map_err(failed)?
}

/// Says what the name at a place of one version of a file is and where it
/// is defined, for a click on a name in the diff view. `side` is the
/// version: the file as a commit has it, or the file on disk. The line is
/// counted from 1 and the column from 0, in UTF-16 code units, in the text
/// of that version.
///
/// For a version in a commit, the places in the answer are of two kinds
/// (see `nav::lookup_in`). The uses in the same file, and the definition
/// of a parameter or a local variable, are places in that version. Every
/// other definition is a place in the workspace as it is on disk now.
///
/// Returns nothing when there is no name at that place, and for a version
/// that is not text or is too large.
#[tauri::command]
pub async fn nav_lookup_version(
    side: Side,
    line: u32,
    column: u32,
    declaration: Option<bool>,
    window: WebviewWindow,
) -> Result<Option<Lookup>> {
    // A lookup runs git and parses the version, so it runs off the
    // interface's thread.
    tauri::async_runtime::spawn_blocking(move || {
        let win = windows::of(&window)?;
        let workspace = win.workspace()?;
        let declaration = declaration.unwrap_or(false);
        let index = workspace.nav();
        if side.commit.is_none() {
            workspace.resolve(&side.path)?;
            return Ok(nav::lookup(
                index,
                &side.path,
                line,
                column,
                declaration,
            ));
        }
        let Some(parsed) = win.nav.version(&workspace, &side)? else {
            return Ok(None);
        };
        Ok(nav::lookup_in(
            index,
            &side.path,
            &parsed,
            line,
            column,
            declaration,
        ))
    })
    .await
    .map_err(failed)?
}

/// Searches for the uses of the name at a place of one version of a file
/// (see `nav_lookup_version`), and sends them to `on_event` as they are
/// found. The command returns when the search has ended. It is stopped as
/// a search of `nav_references` is: by another search for references, and
/// by `nav_cancel`.
///
/// For a version in a commit, the uses of a parameter or a local variable
/// are places in that version, and the last report has `exact` true. The
/// uses of any other name are places in the workspace as it is on disk now
/// (see `nav::references_in`).
#[tauri::command]
pub async fn nav_references_version(
    side: Side,
    line: u32,
    column: u32,
    on_event: Channel<RefsEvent>,
    window: WebviewWindow,
) -> Result<()> {
    tauri::async_runtime::spawn_blocking(move || {
        let win = windows::of(&window)?;
        let workspace = win.workspace()?;
        let cancel = win.nav.next_search();
        let mut report = |event| {
            // A search that was stopped has been replaced by another
            // one, and its results must not be mixed into that one's.
            if !cancel.load(Ordering::SeqCst) {
                let _ = on_event.send(event);
            }
        };
        let index = workspace.nav();
        if side.commit.is_none() {
            workspace.resolve(&side.path)?;
            nav::references(
                index,
                &side.path,
                line,
                column,
                &cancel,
                &mut report,
            );
            return Ok(());
        }
        match win.nav.version(&workspace, &side)? {
            Some(parsed) => nav::references_in(
                index,
                &side.path,
                &parsed,
                line,
                column,
                &cancel,
                &mut report,
            ),
            None => report(RefsEvent::Done {
                total: 0,
                files: 0,
                exact: false,
                truncated: false,
                server: false,
            }),
        }
        Ok(())
    })
    .await
    .map_err(failed)?
}

/// The files of the workspace that an import in the file at `rel_path`
/// names, best first. `specifier` is the text of the import as the code
/// writes it, such as `base/Machine.h` in `#include "base/Machine.h"` or
/// `./retry` in `import { again } from './retry'`. Returns an empty list
/// when no file of the workspace fits, as for a header of the system.
///
/// `rel_path` is only used to resolve a relative import and need not be a
/// file on disk: the diff view asks for a file as a commit has it.
#[tauri::command]
pub async fn nav_import(
    rel_path: String,
    specifier: String,
    window: WebviewWindow,
) -> Result<Vec<String>> {
    crate::off_thread(window, move |workspace| {
        let names = workspace.nav().file_names();
        Ok(names
            .resolve(&specifier, &rel_path)
            .into_iter()
            .cloned()
            .collect())
    })
    .await
}

/// Stops the running search for references, if there is one.
#[tauri::command]
pub fn nav_cancel(window: WebviewWindow) {
    if let Ok(win) = windows::of(&window) {
        win.nav.next_search();
    }
}

/// Lists what a file defines, in the order of the file, for the outline of
/// the file. Returns nothing for a file that has no outline, such as a file
/// whose language has no parser (see `Index::outline` in the nav crate).
#[tauri::command]
pub async fn nav_outline(
    rel_path: String,
    window: WebviewWindow,
) -> Result<Option<Vec<OutlineEntry>>> {
    // An outline reads and parses a file, so it runs off the interface's
    // thread.
    tauri::async_runtime::spawn_blocking(move || {
        let workspace = windows::of(&window)?.workspace()?;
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
    window: WebviewWindow,
) -> Result<()> {
    tauri::async_runtime::spawn_blocking(move || {
        let win = windows::of(&window)?;
        let workspace = win.workspace()?;
        // A new query replaces the one that is being searched for, also when
        // the new one cannot be read.
        let cancel = win.nav.next_text_search();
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
pub fn text_search_cancel(window: WebviewWindow) {
    if let Ok(win) = windows::of(&window) {
        win.nav.next_text_search();
    }
}
