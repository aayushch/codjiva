//! The app's self-check mode.
//!
//! When the environment variable `CODJIVA_SELFCHECK` names a folder, the
//! interface runs a short scripted tour of itself in the real window, saves
//! screenshots and a report into that folder, and the app quits. The tour
//! runs in the window the app opens first. It exists
//! because the interface runs in a different web engine on each operating
//! system, and this is the only test that exercises the real one.
//!
//!   - `CODJIVA_SELFCHECK`: folder to write report.json and the screenshots
//!     into.
//!   - `CODJIVA_SELFCHECK_WORKSPACE`: folder to open as the workspace during
//!     the tour.
//!   - `CODJIVA_SELFCHECK_VISUALISE`: a file of that workspace to run a
//!     Visualise job on.
//!   - `CODJIVA_SELFCHECK_INSTRUCTIONS`: the instructions to give that job.
//!   - `CODJIVA_SELFCHECK_CANCEL_AFTER`: seconds after which the tour cancels
//!     that job, to check that cancelling works; the job then makes no
//!     version.
//!   - `CODJIVA_SELFCHECK_ANIMATE`: a file of that workspace to run an Animate
//!     job on.
//!   - `CODJIVA_SELFCHECK_LENGTH`: the length to ask for the film, in seconds;
//!     60 when not set.
//!   - `CODJIVA_SELFCHECK_FEEDBACK`: feedback to send about the film once it
//!     is made.
//!   - `CODJIVA_SELFCHECK_COMPOSE`: files of that workspace, separated by
//!     commas, whose visuals are joined into a pipeline; each must already
//!     have a visual.
//!   - `CODJIVA_SELFCHECK_COMPOSE_FILM`: set to 1 to make that pipeline a film,
//!     not a still pipeline.
//!   - `CODJIVA_SELFCHECK_LARGE`: a file of that workspace of more than
//!     2 MiB, to check the reader for large files with.
//!   - `CODJIVA_SELFCHECK_GROW`: set to 1 to also add lines to the end of
//!     that file while it is open, as a program that writes a log does.
//!     This changes the file.
//!   - `CODJIVA_SELFCHECK_EDIT`: set to 1 to also change that file in the
//!     source view and save it. This changes the file. Together with
//!     `CODJIVA_SELFCHECK_STORM`, the file also has a change that is not
//!     saved while every file under `src/` changes.
//!   - `CODJIVA_SELFCHECK_STORM`: set to 1 for a workspace in which every
//!     file has a film. The tour then measures how long the app takes to
//!     answer while the folder opens and while a command changes every
//!     file under `src/`. This changes the files.
//!   - `CODJIVA_SELFCHECK_TERMINAL`: set to 1 to check the terminal panel
//!     with the user's own shell, in place of the tour of the app's views.
//!     The tour runs commands in that shell, among them one that prints
//!     without end, and measures how long the app takes to answer
//!     meanwhile.
//!   - `CODJIVA_SELFCHECK_COPY`: set to 1 to also copy that file to the
//!     system clipboard. This replaces what the clipboard holds.
//!   - `CODJIVA_SELFCHECK_LSP`: a source file of that workspace whose
//!     language has a language server installed on this computer. The
//!     tour then checks the language server with that file, in place of
//!     the tour of the app's views, and measures how long the app takes
//!     to answer meanwhile. With `CODJIVA_SELFCHECK_STORM` as well, the
//!     tour also adds a line to every file with the same ending while
//!     the server is running. This changes the files.
//!   - `CODJIVA_SELFCHECK_WINDOWS`: a second folder. The tour then checks
//!     the windows of the app, in place of the tour of the app's views.
//!     It opens that folder in a second window, changes a file in each of
//!     the two folders, changes settings and the layout, types into a
//!     file of the second folder without saving, and closes the second
//!     window. This changes files of both folders. The interface of
//!     every window but the first does what the tour tells it (see
//!     `selfcheck_note_set`). When the app starts with both folders open,
//!     because `windows.json` in its config folder lists them, the tour
//!     checks that and uses the second window the app opened. At its
//!     end, the tour closes every window (see `selfcheck_close_all`).
//!     With `CODJIVA_SELFCHECK_STORM` as well, the variable can name
//!     several folders, separated by commas, each a folder in which
//!     every file has a film. The tour then opens each of them in a
//!     window of its own, changes every file under `src/` of all the
//!     folders at the same time, and measures how long the app takes to
//!     answer in every window meanwhile.
//!   - `CODJIVA_SELFCHECK_MEMORY`: set to 1 for a folder made by
//!     `scripts/memory-workspace.py`. The tour then does what a user
//!     does, one step after another, in place of the tour of the app's
//!     views, and records the time at which each step ended.
//!     `scripts/selfcheck.sh` reads the memory of the app's processes
//!     from outside the app meanwhile. The app itself measures nothing.
//!
//! The job runs with whatever agent the app would use. Setting
//! `CODJIVA_REPLAY_DIR` as well makes that a recorded session, so the whole
//! pipeline is exercised without calling an agent.

use crate::capture::{self, Rect};
use crate::windows;
use crate::AppState;
use codjiva_core::address::Address;
use codjiva_core::error::{AppError, Result};
use codjiva_core::settings;
use serde::Serialize;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::{AppHandle, Manager, WebviewWindow};

fn out_dir() -> Option<PathBuf> {
    std::env::var_os("CODJIVA_SELFCHECK").map(PathBuf::from)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SelfCheckConfig {
    workspace: Option<String>,
    visualise: Option<String>,
    instructions: Option<String>,
    animate: Option<String>,
    feedback: Option<String>,
    cancel_after: Option<f64>,
    compose: Vec<String>,
    compose_film: bool,
    length: Option<u32>,
    large: Option<String>,
    copy: bool,
    grow: bool,
    edit: bool,
    storm: bool,
    terminal: bool,
    lsp: Option<String>,
    windows: Option<String>,
    memory: bool,
}

/// Returns the self-check settings, or `None` when the app was started
/// normally. Every window but the first gets `None` too, so that the tour
/// runs only in the first window.
#[tauri::command]
pub fn selfcheck_config(window: WebviewWindow) -> Option<SelfCheckConfig> {
    out_dir()?;
    if window.label() != crate::windows::FIRST_LABEL {
        return None;
    }
    // The web engine stops drawing frames in a window that is hidden behind
    // others, which would stall the film the tour plays, so the window is
    // brought to the front first.
    let _ = window.set_focus();
    Some(SelfCheckConfig {
        workspace: std::env::var("CODJIVA_SELFCHECK_WORKSPACE").ok(),
        visualise: std::env::var("CODJIVA_SELFCHECK_VISUALISE").ok(),
        instructions: std::env::var("CODJIVA_SELFCHECK_INSTRUCTIONS").ok(),
        animate: std::env::var("CODJIVA_SELFCHECK_ANIMATE")
            .ok()
            .filter(|v| !v.is_empty()),
        feedback: std::env::var("CODJIVA_SELFCHECK_FEEDBACK")
            .ok()
            .filter(|v| !v.is_empty()),
        cancel_after: std::env::var("CODJIVA_SELFCHECK_CANCEL_AFTER")
            .ok()
            .and_then(|v| v.parse().ok()),
        copy: std::env::var("CODJIVA_SELFCHECK_COPY").is_ok_and(|v| v == "1"),
        grow: std::env::var("CODJIVA_SELFCHECK_GROW").is_ok_and(|v| v == "1"),
        edit: std::env::var("CODJIVA_SELFCHECK_EDIT").is_ok_and(|v| v == "1"),
        storm: std::env::var("CODJIVA_SELFCHECK_STORM").is_ok_and(|v| v == "1"),
        terminal: std::env::var("CODJIVA_SELFCHECK_TERMINAL")
            .is_ok_and(|v| v == "1"),
        memory: std::env::var("CODJIVA_SELFCHECK_MEMORY")
            .is_ok_and(|v| v == "1"),
        large: std::env::var("CODJIVA_SELFCHECK_LARGE")
            .ok()
            .filter(|v| !v.is_empty()),
        lsp: std::env::var("CODJIVA_SELFCHECK_LSP")
            .ok()
            .filter(|v| !v.is_empty()),
        windows: std::env::var("CODJIVA_SELFCHECK_WINDOWS")
            .ok()
            .filter(|v| !v.is_empty()),
        compose_film: std::env::var("CODJIVA_SELFCHECK_COMPOSE_FILM")
            .is_ok_and(|v| v == "1"),
        length: std::env::var("CODJIVA_SELFCHECK_LENGTH")
            .ok()
            .and_then(|v| v.parse().ok()),
        compose: std::env::var("CODJIVA_SELFCHECK_COMPOSE")
            .ok()
            .map(|v| {
                v.split(',')
                    .map(|f| f.trim().to_string())
                    .filter(|f| !f.is_empty())
                    .collect()
            })
            .unwrap_or_default(),
    })
}

/// The error of a command of this file that is called while the app is
/// not running its self-check.
fn not_in_selfcheck() -> AppError {
    AppError::new("not_in_selfcheck", "The app is not running its self-check.")
}

/// Saves a screenshot of the window, or of `rect` within it, as `<name>.png` in
/// the self-check folder. With `label`, the screenshot is of the window
/// with that label, and not of the window that asks.
#[tauri::command]
pub async fn selfcheck_capture(
    name: String,
    rect: Option<Rect>,
    label: Option<String>,
    window: WebviewWindow,
) -> Result<String> {
    let dir = out_dir().ok_or_else(not_in_selfcheck)?;
    let shown = match label {
        Some(label) => window
            .app_handle()
            .get_webview_window(&label)
            .ok_or_else(|| {
                AppError::new("no_window", "The window is closed.")
            })?,
        None => window,
    };
    let png = capture::capture_png(&shown, rect, None).await?;
    let safe: String = name
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .collect();
    let path = dir.join(format!("{safe}.png"));
    std::fs::create_dir_all(&dir)
        .and_then(|_| std::fs::write(&path, png))
        .map_err(|e| AppError::io("save the screenshot", e))?;
    Ok(path.to_string_lossy().into_owned())
}

/// Appends a comment line to a file of the open workspace, as a stand-in for
/// the user editing it, so the tour can check that the app notices. It only
/// works during a self-check, whose workspace is a throwaway copy.
#[tauri::command]
pub async fn selfcheck_edit_file(
    rel_path: String,
    window: WebviewWindow,
) -> Result<()> {
    crate::off_main(window, move |_, _, win| {
        out_dir().ok_or_else(|| {
            AppError::new(
                "not_in_selfcheck",
                "The app is not running its self-check.",
            )
        })?;
        let path = file_of(win, &rel_path)?;
        let mut text = std::fs::read_to_string(&path)
            .map_err(|e| AppError::io("read the file", e))?;
        text.push_str("\n// edited by the self-check\n");
        std::fs::write(&path, text)
            .map_err(|e| AppError::io("change the file", e))
    })
    .await
}

/// Adds `text` to the end of a file of the open workspace, as a program
/// that writes a log does, so the tour can check what the app does with a
/// file that grows. It only works during a self-check.
#[tauri::command]
pub async fn selfcheck_append(
    rel_path: String,
    text: String,
    window: WebviewWindow,
) -> Result<()> {
    crate::off_main(window, move |_, _, win| {
        out_dir().ok_or_else(|| {
            AppError::new(
                "not_in_selfcheck",
                "The app is not running its self-check.",
            )
        })?;
        let path = file_of(win, &rel_path)?;
        std::fs::OpenOptions::new()
            .append(true)
            .open(&path)
            .and_then(|mut file| {
                std::io::Write::write_all(&mut file, text.as_bytes())
            })
            .map_err(|e| AppError::io("add to the file", e))
    })
    .await
}

/// Writes the first byte of a file of the open workspace again, with the
/// value it has. The file then has the same size and the same text, and a
/// new time of its last change, as a file has that a program wrote over
/// in place. The tour checks with it what the app does with a log file
/// that changed in another way than by being added to. It only works
/// during a self-check.
#[tauri::command]
pub async fn selfcheck_overwrite(
    rel_path: String,
    window: WebviewWindow,
) -> Result<()> {
    use std::io::{Read, Seek, SeekFrom, Write};
    crate::off_main(window, move |_, _, win| {
        out_dir().ok_or_else(|| {
            AppError::new(
                "not_in_selfcheck",
                "The app is not running its self-check.",
            )
        })?;
        let path = file_of(win, &rel_path)?;
        let write = || -> std::io::Result<()> {
            let mut file = std::fs::OpenOptions::new()
                .read(true)
                .write(true)
                .open(&path)?;
            let mut first = [0u8; 1];
            file.read_exact(&mut first)?;
            file.seek(SeekFrom::Start(0))?;
            file.write_all(&first)
        };
        write().map_err(|e| AppError::io("write over the file", e))
    })
    .await
}

/// Writes `report` as `report.json` into the self-check folder.
fn write_report(report: &serde_json::Value) {
    if let Some(dir) = out_dir() {
        let _ = std::fs::create_dir_all(&dir);
        let _ = std::fs::write(
            dir.join("report.json"),
            serde_json::to_string_pretty(report).unwrap_or_default(),
        );
    }
}

/// Ends the app with `code`.
fn end_app(app: &AppHandle, code: i32) {
    app.exit(code);
    // The request to quit is handled by the window's event loop. A window that
    // the system has put to rest in the background can leave that request
    // waiting, and the script that started the self-check would then wait for
    // nothing. The report is already saved, so the process is ended directly if
    // it is still here a few seconds later.
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_secs(4));
        std::process::exit(code);
    });
}

/// Writes the tour's report and quits the app. The exit code is 0 when every
/// check passed.
#[tauri::command]
pub async fn selfcheck_done(report: serde_json::Value, app: AppHandle) {
    let ok = report
        .get("ok")
        .and_then(serde_json::Value::as_bool)
        .unwrap_or(false);
    // The report is written on a thread of its own. The app ends when it
    // is written, or when it could not be written.
    let _ = tauri::async_runtime::spawn_blocking(move || write_report(&report))
        .await;
    let code = if ok { 0 } else { 1 };
    end_app(&app, code);
}

/// How long `selfcheck_close_all` waits for the app to end after its last
/// window was closed, and for a window to open after the click on the
/// icon in the Dock.
const CLOSE_ALL_WAIT: std::time::Duration = std::time::Duration::from_secs(3);

/// Ends the tour of the windows: writes `report`, closes every window of
/// the app, and checks what the app does without a window.
///   - On Windows and Linux the app ends when its last window is closed.
///     The report is on disk by then, and nothing more is checked.
///   - On macOS the app keeps running. This is checked, and also that a
///     window with the welcome screen opens when the app is told that
///     its icon in the Dock was clicked. Both checks are added to the
///     report, and the app is ended.
#[tauri::command]
pub async fn selfcheck_close_all(
    mut report: serde_json::Value,
    app: AppHandle,
) -> Result<()> {
    out_dir().ok_or_else(not_in_selfcheck)?;
    tauri::async_runtime::spawn_blocking(move || {
        write_report(&report);
        for window in app.webview_windows().values() {
            let _ = window.close();
        }
        std::thread::sleep(CLOSE_ALL_WAIT);
        let left = app.webview_windows().len();
        let mut added = vec![serde_json::json!({
            "name": "the app keeps running when its last window is closed",
            "ok": left == 0,
            "detail": format!("{left} windows"),
        })];
        windows::reopen(&app, false);
        std::thread::sleep(CLOSE_ALL_WAIT);
        let state = app.state::<AppState>();
        let opened = state.windows.all();
        let empty = opened.len() == 1 && opened[0].folder().is_err();
        added.push(serde_json::json!({
            "name": "a click on the icon in the Dock opens a window with \
                     the welcome screen",
            "ok": empty,
            "detail": format!("{} windows", opened.len()),
        }));
        let passed = added.iter().all(|check| check["ok"] == true);
        if let Some(checks) = report["checks"].as_array_mut() {
            checks.extend(added);
        }
        let ok = report["ok"] == true && passed;
        report["ok"] = serde_json::Value::Bool(ok);
        write_report(&report);
        end_app(&app, if ok { 0 } else { 1 });
    })
    .await
    .map_err(|e| AppError::new("failed", e.to_string()))
}

/// True during a self-check in every window but the first. The interface
/// of such a window runs no tour. It does what the tour tells it (see
/// `selfcheck_note_set`).
#[tauri::command]
pub fn selfcheck_second(window: WebviewWindow) -> bool {
    out_dir().is_some() && window.label() != windows::FIRST_LABEL
}

/// What the tour reads of one window of the app.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowSeen {
    label: String,
    /// The folder that is open in the window, if one is.
    folder: Option<String>,
    title: String,
    /// True when the interface of the window said that it holds changes
    /// that are not saved.
    unsaved: bool,
    focused: bool,
}

/// The full path of the file at `rel_path` in the open folder. When the open
/// folder is on a remote machine, `ssh` is replaced during a self-check by a
/// program that runs everything on this computer (`CODJIVA_SSH`), so the file
/// is on this computer as well.
fn file_of(window: &windows::WindowState, rel_path: &str) -> Result<PathBuf> {
    match Address::parse(&window.folder()?) {
        Some(address) => Ok(Path::new(&address.path).join(rel_path)),
        None => window.workspace()?.resolve(rel_path),
    }
}

/// Every window of the app, the window that was opened first first.
#[tauri::command]
pub fn selfcheck_windows(app: AppHandle) -> Vec<WindowSeen> {
    let state = app.state::<AppState>();
    let mut seen = Vec::new();
    for window in state.windows.all() {
        let shown = app.get_webview_window(&window.label);
        let title = shown.as_ref().and_then(|shown| shown.title().ok());
        let focused = shown.and_then(|shown| shown.is_focused().ok());
        seen.push(WindowSeen {
            folder: window.folder().ok(),
            title: title.unwrap_or_default(),
            unsaved: windows::has_unsaved(&app, &window.label),
            focused: focused.unwrap_or(false),
            label: window.label.clone(),
        });
    }
    seen
}

/// Opens a new window for the folder at `folder`, as the start of the app
/// does for a folder that was open when the app last stopped.
#[tauri::command]
pub async fn selfcheck_window_open(
    folder: String,
    app: AppHandle,
) -> Result<()> {
    out_dir().ok_or_else(not_in_selfcheck)?;
    tauri::async_runtime::spawn_blocking(move || {
        let layout = app.state::<AppState>().settings().layout;
        windows::open(&app, Some(folder), layout)
    })
    .await
    .map_err(|e| AppError::new("failed", e.to_string()))?
}

/// Asks to close the window `label`, as a click on the close button of the
/// window does. A window with changes that are not saved asks the user
/// about them and stays open meanwhile.
#[tauri::command]
pub fn selfcheck_window_close(label: String, app: AppHandle) -> Result<()> {
    out_dir().ok_or_else(not_in_selfcheck)?;
    let window = app
        .get_webview_window(&label)
        .ok_or_else(|| AppError::new("no_window", "The window is closed."))?;
    window.close().map_err(|e| {
        AppError::new("failed", "The window could not be closed.")
            .with_detail(e)
    })
}

/// Asks to end the app, as "Quit" in the menu bar of macOS does. A window
/// with changes that are not saved asks the user about them, and the app
/// keeps running meanwhile.
#[tauri::command]
pub fn selfcheck_quit(app: AppHandle) -> Result<()> {
    out_dir().ok_or_else(not_in_selfcheck)?;
    windows::quit(&app);
    Ok(())
}

/// Tells the app to end as macOS does for "Quit" in the menu of the icon
/// in the Dock, and when the user logs out. Answers false on Windows and
/// Linux, where the system has no such request and nothing is done.
#[tauri::command]
pub fn selfcheck_terminate(app: AppHandle) -> Result<bool> {
    out_dir().ok_or_else(not_in_selfcheck)?;
    #[cfg(target_os = "macos")]
    {
        app.run_on_main_thread(crate::terminate::terminate)
            .map_err(|e| AppError::new("failed", e.to_string()))?;
        Ok(true)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = app;
        Ok(false)
    }
}

/// One window of `windows.json`, as the tour reads it.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowKept {
    folder: String,
    sidebar_width: u32,
}

/// The windows that the next start of the app would open, as they are
/// kept in `windows.json`.
#[tauri::command]
pub async fn selfcheck_saved_windows(
    app: AppHandle,
) -> Result<Vec<WindowKept>> {
    out_dir().ok_or_else(not_in_selfcheck)?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let layout = state.settings().layout;
        settings::saved_windows(&state.shared.config_dir, &layout)
            .into_iter()
            .map(|window| WindowKept {
                folder: window.folder,
                sidebar_width: window.layout.sidebar_width,
            })
            .collect()
    })
    .await
    .map_err(|e| AppError::new("failed", e.to_string()))
}

/// How much memory the process of the app uses, in megabytes, as `ps`
/// reports its resident set size. The web engine draws each window in a
/// process of its own, whose memory is not part of this number. Returns
/// nothing when `ps` cannot be run.
#[tauri::command]
pub async fn selfcheck_memory() -> Option<u64> {
    tauri::async_runtime::spawn_blocking(|| {
        let own = std::process::id().to_string();
        let output = std::process::Command::new("ps")
            .args(["-o", "rss=", "-p", &own])
            .output()
            .ok()?;
        let kilobytes: u64 = String::from_utf8_lossy(&output.stdout)
            .trim()
            .parse()
            .ok()?;
        Some(kilobytes / 1024)
    })
    .await
    .ok()
    .flatten()
}

/// The notes of the tour, by their keys. The tour runs in the first
/// window, and the interface of every other window does what the tour
/// tells it. The two have no other way to reach each other, so each
/// writes notes here and reads the notes of the other: the tour writes
/// what a window is to do, and that window writes what came of it.
static NOTES: Mutex<BTreeMap<String, String>> = Mutex::new(BTreeMap::new());

/// Keeps `value` as the note `key`, for another window to read (see
/// `NOTES`).
#[tauri::command]
pub fn selfcheck_note_set(key: String, value: String) -> Result<()> {
    out_dir().ok_or_else(not_in_selfcheck)?;
    NOTES
        .lock()
        .expect("the notes lock is not poisoned")
        .insert(key, value);
    Ok(())
}

/// The note `key`, or nothing when no window wrote it (see `NOTES`).
#[tauri::command]
pub fn selfcheck_note_get(key: String) -> Option<String> {
    NOTES
        .lock()
        .expect("the notes lock is not poisoned")
        .get(&key)
        .cloned()
}
