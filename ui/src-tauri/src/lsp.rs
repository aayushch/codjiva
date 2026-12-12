//! The commands for the language servers of the user: the errors and
//! warnings of the file on screen, what a name is, and what can be typed
//! next. Each is a thin wrapper over `codjiva_core::lsp` (see the comment
//! at the top of that file for which servers there are, when one runs and
//! which threads there are).
//!
//! The language servers belong to the folder that is open in a window.
//! They are ended when another folder is opened in the window, when the
//! folder is closed, when the window is closed and when the app ends (see
//! `end` and its callers in `lib.rs` and `windows.rs`).
//!
//! Where a name is defined and where it is used is also asked of a
//! language server. That is part of the navigation commands (see
//! `nav.rs`).

use codjiva_core::error::{AppError, Result};
use codjiva_core::lsp::{
    Change, Completions, Hover, Lsp, Opened, ServerStatus,
};
use codjiva_core::workspace::Workspace;
use tauri::{AppHandle, Manager, WebviewWindow};

use crate::windows::{self, WindowState};
use crate::AppState;

/// The event that tells the interface which diagnostics changed and what
/// state the servers are in. Its payload is a `Report` of the core.
pub const LSP_CHANGED: &str = "lsp-changed";

/// Makes the language servers of the workspace `ws`, which the caller is
/// about to make the folder of the window `win`, and looks for the
/// installed servers on a thread of its own. Looking for them reads the
/// environment of the user's login shell, which can take a few seconds the
/// first time, and starts each program that is found once.
pub fn begin(app: &AppHandle, win: &WindowState, ws: &Workspace) {
    let emitter = app.clone();
    let label = win.label.clone();
    let lsp = Lsp::new(
        ws.root(),
        Box::new(move |report| {
            windows::tell(&emitter, &label, LSP_CHANGED, report);
        }),
    );
    let old = win
        .lsp
        .lock()
        .expect("the lock is not poisoned")
        .replace(lsp.clone());
    if let Some(old) = old {
        old.close_all();
    }
    let app = app.clone();
    std::thread::Builder::new()
        .name("lsp-detect".to_string())
        .spawn(move || {
            let env = app.state::<AppState>().jobs.env();
            lsp.detect(&env);
        })
        .expect("a thread can be started");
}

/// Ends the language servers of the folder that is open in the window
/// `win`.
pub fn end(win: &WindowState) {
    let old = win.lsp.lock().expect("the lock is not poisoned").take();
    if let Some(old) = old {
        old.close_all();
    }
}

/// The language servers of the folder that is open in the window `win`.
pub fn of(win: &WindowState) -> Result<Lsp> {
    win.lsp
        .lock()
        .expect("the lock is not poisoned")
        .clone()
        .ok_or_else(|| AppError::new("no_workspace", "Open a folder first."))
}

/// The state of the language server of every family of languages, for
/// the settings and for the source view.
#[tauri::command]
pub async fn lsp_status(window: WebviewWindow) -> Result<Vec<ServerStatus>> {
    crate::off_main(window, |_, _, win| Ok(of(win)?.status())).await
}

/// Tells the language server of the file's language that the file at
/// `rel_path` is shown with the text `text`. The server is started if it
/// does not run, which is why this can take a moment. The answer says
/// whether a server knows the file now.
#[tauri::command]
pub async fn lsp_open(
    rel_path: String,
    text: String,
    window: WebviewWindow,
) -> Result<Opened> {
    crate::off_main(window, move |_, _, win| {
        win.workspace()?.resolve(&rel_path)?;
        Ok(of(win)?.open(&rel_path, &text))
    })
    .await
}

/// Tells the language server that the text of the file changed.
/// `version` is the number the interface gives the text after the
/// changes.
///
/// The interface waits for the answer of this command before it sends
/// the next change or asks about the file, so that the server gets
/// everything in the order it happened.
#[tauri::command]
pub async fn lsp_change(
    rel_path: String,
    version: i32,
    changes: Vec<Change>,
    window: WebviewWindow,
) -> Result<()> {
    crate::off_main(window, move |_, _, win| {
        of(win)?.change(&rel_path, version, changes);
        Ok(())
    })
    .await
}

/// Tells the language server that the file was saved.
#[tauri::command]
pub async fn lsp_save(rel_path: String, window: WebviewWindow) -> Result<()> {
    crate::off_main(window, move |_, _, win| {
        of(win)?.save(&rel_path);
        Ok(())
    })
    .await
}

/// Tells the language server that the file is no longer shown and has no
/// changes that are not saved.
#[tauri::command]
pub async fn lsp_close(rel_path: String, window: WebviewWindow) -> Result<()> {
    crate::off_main(window, move |_, _, win| {
        of(win)?.close(&rel_path);
        Ok(())
    })
    .await
}

/// What the language server says about the name at a place of a file,
/// or nothing. The line is counted from 1 and the column from 0, in
/// UTF-16 code units, in the text the server was last told.
#[tauri::command]
pub async fn lsp_hover(
    rel_path: String,
    line: u32,
    column: u32,
    window: WebviewWindow,
) -> Result<Option<Hover>> {
    crate::off_main(window, move |_, _, win| {
        Ok(of(win)?.hover(&rel_path, line, column))
    })
    .await
}

/// What can be typed at a place of a file. `prefix` is the part of a
/// name the user has typed in front of the place, and `trigger` the
/// character typed last when the server wants to be asked after it.
#[tauri::command]
pub async fn lsp_completion(
    rel_path: String,
    line: u32,
    column: u32,
    prefix: String,
    trigger: Option<String>,
    window: WebviewWindow,
) -> Result<Completions> {
    crate::off_main(window, move |_, _, win| {
        Ok(of(win)?.completion(
            &rel_path,
            line,
            column,
            &prefix,
            trigger.as_deref(),
        ))
    })
    .await
}
