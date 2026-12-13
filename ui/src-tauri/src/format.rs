//! The commands for the formatter programs of the user: which ones are
//! installed, and formatting the text of a file. Each is a thin wrapper
//! over `codjiva_core::format` (see the comment at the top of that file
//! for which formatters there are and how one is run).
//!
//! The formatters belong to the folder that is open in a window, because
//! a project can bring its own, such as `node_modules/.bin/prettier`.
//! They are looked for when the interface first asks for them after the
//! folder was opened. No program keeps running between two commands.

use std::sync::Arc;

use codjiva_core::error::{AppError, Result};
use codjiva_core::format::{FamilyFormatters, Formatted, Formatters};
use codjiva_core::workspace::Workspace;
use tauri::WebviewWindow;

use crate::windows::WindowState;

/// Makes the formatters of the workspace `ws`, which the caller is about
/// to make the folder of the window `win`. Nothing is looked for yet.
pub fn begin(win: &WindowState, ws: &Workspace) {
    *win.formatters.lock().expect("the lock is not poisoned") =
        Some(Arc::new(Formatters::new(ws.root())));
}

/// The formatters of the folder that is open in the window `win`.
fn of(win: &WindowState) -> Result<Arc<Formatters>> {
    win.formatters
        .lock()
        .expect("the lock is not poisoned")
        .clone()
        .ok_or_else(|| AppError::new("no_workspace", "Open a folder first."))
}

/// The installed formatters of every family of languages, for the
/// settings and for the source view. The first call after a folder was
/// opened starts each formatter that is found once, to ask for its
/// version.
#[tauri::command]
pub async fn format_status(
    window: WebviewWindow,
) -> Result<Vec<FamilyFormatters>> {
    crate::off_main(window, |_, state, win| {
        Ok(of(win)?.status(&state.jobs.env()))
    })
    .await
}

/// Formats `text`, the text of the file at `rel_path` as the editor has
/// it, and returns the lines that differ. The file on disk is not read
/// and not written.
///   - `first_line` and `last_line` are the lines to format, counted from
///     1. Without them the whole text is formatted.
///   - `formatter` is the name of the formatter the user picked for the
///     language of the file, if they picked one.
/// The error says why the text was not formatted.
#[tauri::command]
pub async fn format_text(
    rel_path: String,
    text: String,
    first_line: Option<usize>,
    last_line: Option<usize>,
    formatter: Option<String>,
    window: WebviewWindow,
) -> Result<Formatted> {
    crate::off_main(window, move |_, state, win| {
        win.workspace()?.resolve(&rel_path)?;
        let lines = first_line.zip(last_line);
        of(win)?.format(
            &state.jobs.env(),
            &rel_path,
            &text,
            lines,
            formatter.as_deref(),
        )
    })
    .await
}
