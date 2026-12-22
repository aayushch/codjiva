//! The Tauri shell: the windows of the app and the commands their
//! interfaces call.
//!
//! Each command is a thin wrapper over one function of `codjiva-core`. This
//! file owns only what needs Tauri: the shared state, the events sent to the
//! interface, and the URL scheme that serves artifacts to the sandboxed frame.
//!
//! The app can have several windows, each with a folder of its own (see
//! `windows.rs`). A command works with the folder of the window it was
//! called from. It gets that window from Tauri as the argument `window`.

mod artifacts;
mod blame;
mod capture;
mod format;
mod git_branches;
mod git_diff;
mod git_status;
mod jobs;
mod logs;
mod lsp;
mod nav;
mod protocol;
mod selfcheck;
mod terminal;
#[cfg(target_os = "macos")]
mod terminate;
mod threads;
mod windows;

use codjiva_core::edit::{self, LineBreak, Piece, Saved};
use codjiva_core::error::{AppError, Result};
use codjiva_core::lines::{ChunkMatches, FileChunk, FindSummary, LinesInfo};
use codjiva_core::log_kept::LOGS_ON_SCREEN;
use codjiva_core::names;
use codjiva_core::poll::{FilePoll, Seen, POLL_EVERY};
use codjiva_core::relocate::{self, Relocated};
use codjiva_core::settings::{
    self, Bookmark, RecentWorkspace, Settings, WorkspaceSession,
};
use codjiva_core::store::{self, GitignoreChoice, StoreStatus};
use codjiva_core::syntax::SyntaxStore;
use codjiva_core::watch::DirWatcher;
use codjiva_core::workspace::{
    FileContent, FileHit, FileInfo, FollowedLines, ImageContent, TreeEntry,
    Workspace,
};
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, RwLock};
use tauri::{AppHandle, Manager, State, WebviewWindow};
use tauri_plugin_clipboard_manager::ClipboardExt;
use tauri_plugin_opener::OpenerExt;
use windows::WindowState;

/// What the commands of all windows share. What belongs to one window, such
/// as the folder that is open in it, is in the `WindowState` of that window
/// (see `windows`).
pub struct AppState {
    config_dir: PathBuf,
    /// The windows that are open, each with its folder.
    windows: windows::Windows,
    settings: RwLock<Settings>,
    /// The syntaxes that colour the lines of logs (see `logs.rs`).
    syntaxes: SyntaxStore,
    /// Watches the folder of the syntax files (see `logs::watch_syntaxes`).
    syntax_watcher: Mutex<Option<DirWatcher>>,
    jobs: jobs::JobState,
}

impl AppState {
    /// A copy of the current settings.
    pub fn settings(&self) -> Settings {
        self.settings
            .read()
            .expect("the settings lock is not poisoned")
            .clone()
    }
}

/// Facts about the running app that the interface needs once, at start.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AppInfo {
    name: &'static str,
    version: &'static str,
    /// `macos`, `windows` or `linux`. The interface uses it for the title bar
    /// layout and for the form of artifact URLs.
    platform: &'static str,
    runtime_version: &'static str,
    dot_dir: &'static str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct WorkspaceInfo {
    root: String,
    name: String,
    store: StoreStatus,
}

/// The title of a window in which the folder called `folder` is open.
///
/// On macOS it is the name of the folder alone. The window does not draw its
/// title there (`hiddenTitle` in tauri.conf.json), so the title is only shown
/// in lists of the windows of this app: the menu of the app's icon in the
/// Dock, the Window menu and Mission Control. All their entries are windows
/// of Codjiva.
///
/// On Windows and Linux the title also names the app, because the taskbar and
/// the window switcher list the windows of every app together.
fn window_title(folder: &str) -> String {
    if cfg!(target_os = "macos") {
        return folder.to_string();
    }
    format!("{folder} — {}", names::APP_NAME)
}

#[tauri::command]
fn app_info() -> AppInfo {
    AppInfo {
        name: names::APP_NAME,
        version: env!("CARGO_PKG_VERSION"),
        platform: std::env::consts::OS,
        runtime_version: codjiva_build::RUNTIME_VERSION,
        dot_dir: names::DOT_DIR,
    }
}

/// Opens the folder at `path` in the window that asks, in place of the
/// folder that was open in it. What ran for that folder is ended. The
/// title of the window becomes the name of the folder, which is how the
/// user tells the windows apart in the lists of the operating system.
#[tauri::command]
async fn workspace_open(
    path: String,
    window: WebviewWindow,
) -> Result<WorkspaceInfo> {
    let titled = window.clone();
    off_main(window, move |app, state, win| {
        let ws = Arc::new(Workspace::open(Path::new(&path))?);
        ws.start_indexing();
        win.commands.stop_all();
        win.terminals.close_all();
        lsp::begin(app, win, &ws);
        format::begin(win, &ws);
        let root = ws.root().to_string_lossy().into_owned();
        // Recent workspaces are a convenience. Failing to record one must
        // not stop the folder opening.
        let _ =
            settings::remember_workspace(&state.config_dir, &root, ws.name());

        let emitter = app.clone();
        let label = win.label.clone();
        let indexed = Arc::clone(&ws);
        let servers = lsp::of(win)?;
        let watcher = DirWatcher::new(ws.root(), move |changes| {
            // A file the user treats as a log is written to many times a
            // second. Its changes are left out here, so that they start
            // none of the work below. The source view follows the log file
            // it shows by itself (see `file_watch`).
            let changes = changes.without(|path| indexed.is_log_file(path));
            if changes.paths.is_empty() {
                return;
            }
            // The quick-open list is read again when a file was added,
            // removed or renamed. When only the content of files changed,
            // the navigation index reads those files again. Both happen on
            // background threads.
            indexed.files_changed(&changes);
            let git = codjiva_core::git_status::has_unignored(
                &indexed,
                &changes.paths,
            );
            let changed = FsChanged { changes, git };
            windows::tell(&emitter, &label, "fs-changed", &changed);
            servers.files_changed(&changed.changes);
        })?;
        // The watches of log files are looked at on a thread of their own,
        // which tells the interface what they found.
        let emitter = app.clone();
        let label = win.label.clone();
        let watched = Arc::downgrade(&ws);
        ws.watches_start(move |found| {
            // A folder that was closed, or that another folder took the
            // place of, can still be in use by a running command for a
            // moment. What its watches find is not told to the interface,
            // which shows the other folder by then.
            let open = emitter
                .state::<AppState>()
                .windows
                .of(&label)
                .and_then(|window| window.workspace())
                .ok();
            let same = open
                .zip(watched.upgrade())
                .is_some_and(|(open, mine)| Arc::ptr_eq(&open, &mine));
            if same {
                windows::tell(&emitter, &label, logs::WATCHES_CHANGED, found);
            }
        });
        win.followed
            .lock()
            .expect("the followed files lock is not poisoned")
            .clear();
        *win.watcher
            .lock()
            .expect("the watcher lock is not poisoned") = Some(watcher);

        let info = WorkspaceInfo {
            root,
            name: ws.name().to_string(),
            store: store::status(&ws)?,
        };
        let _ = titled.set_title(&window_title(ws.name()));
        *win.workspace
            .write()
            .expect("the workspace lock is not poisoned") = Some(ws);
        win.started();
        windows::save_list(state);
        Ok(info)
    })
    .await
}

/// Closes the folder that is open in the window that asks, and ends what
/// ran for it. The window then shows the welcome screen, and the next
/// start of the app does not open the folder again.
#[tauri::command]
async fn workspace_close(window: WebviewWindow) -> Result<()> {
    let titled = window.clone();
    off_main(window, move |_, state, win| {
        win.end_programs();
        *win.watcher
            .lock()
            .expect("the watcher lock is not poisoned") = None;
        win.followed
            .lock()
            .expect("the followed files lock is not poisoned")
            .clear();
        *win.workspace
            .write()
            .expect("the workspace lock is not poisoned") = None;
        win.started();
        let _ = titled.set_title(names::APP_NAME);
        windows::save_list(state);
        Ok(())
    })
    .await
}

/// The path of the folder the interface of a window opens when it starts
/// (see `WindowState::start_folder`). Nothing for a window that starts
/// with the welcome screen.
#[tauri::command]
async fn workspace_last(window: WebviewWindow) -> Result<Option<String>> {
    off_main(window, |_, _, win| Ok(win.start_folder())).await
}

#[tauri::command]
async fn workspace_recent(
    window: WebviewWindow,
) -> Result<Vec<RecentWorkspace>> {
    off_main(window, |_, state, _| {
        Ok(settings::recent_workspaces(&state.config_dir))
    })
    .await
}

/// The file tabs that were open in the open workspace when it was last used.
#[tauri::command]
async fn workspace_session_get(
    window: WebviewWindow,
) -> Result<WorkspaceSession> {
    off_main(window, |_, state, win| {
        let root = win.workspace()?.root().to_string_lossy().into_owned();
        Ok(settings::workspace_session(&state.config_dir, &root))
    })
    .await
}

/// Keeps the file tabs that are open in the open workspace, for the next time
/// the same folder is opened.
#[tauri::command]
async fn workspace_session_set(
    session: WorkspaceSession,
    window: WebviewWindow,
) -> Result<()> {
    off_main(window, move |_, state, win| {
        let root = win.workspace()?.root().to_string_lossy().into_owned();
        settings::remember_session(&state.config_dir, &root, &session)
    })
    .await
}

#[tauri::command]
async fn tree_children(
    rel_path: String,
    show_ignored: bool,
    window: WebviewWindow,
) -> Result<Vec<TreeEntry>> {
    off_thread(window, move |workspace| {
        workspace.children(&rel_path, show_ignored)
    })
    .await
}

/// What the interface shows about a file. The file is asked about on a
/// thread of its own, because a disk can take long to answer.
#[tauri::command]
async fn file_info(
    rel_path: String,
    window: WebviewWindow,
) -> Result<FileInfo> {
    off_thread(window, move |workspace| workspace.file_info(&rel_path)).await
}

/// The text of a file for the source view and the preview. The file is
/// read on a thread of its own, because a disk can take long to answer and
/// the stamp of the text is a hash of the whole file.
#[tauri::command]
async fn file_read(
    rel_path: String,
    window: WebviewWindow,
) -> Result<FileContent> {
    off_thread(window, move |workspace| workspace.read_text(&rel_path)).await
}

/// Writes the text the user edited in the source view to its file, on a
/// thread of its own. `base` is the stamp of the text the edit started
/// from. With a `base`, a file that changed on disk since then is not
/// written (see `Workspace::save_text`).
#[tauri::command]
async fn file_save(
    rel_path: String,
    text: String,
    base: Option<String>,
    window: WebviewWindow,
) -> Result<Saved> {
    off_main(window, move |_, _, win| {
        let saved =
            win.workspace()?
                .save_text(&rel_path, &text, base.as_deref())?;
        tell_servers(win, &rel_path);
        Ok(saved)
    })
    .await
}

/// Writes the changed text of a large file, on a thread of its own, and
/// answers with what `file_open` would say of the file after that.
/// `pieces` is the changed text in order: lines of the file on disk by
/// their numbers, and text the user put in. `stamp` is the stamp
/// `file_open` gave for the file those numbers count in, and `bytes` the
/// size it gave. A file that changed on disk since then is not written
/// (see `Workspace::save_pieces`).
#[tauri::command]
async fn file_save_pieces(
    rel_path: String,
    pieces: Vec<Piece>,
    stamp: String,
    bytes: u64,
    window: WebviewWindow,
) -> Result<LinesInfo> {
    off_main(window, move |_, _, win| {
        let saved = win
            .workspace()?
            .save_pieces(&rel_path, &pieces, &stamp, bytes)?;
        tell_servers(win, &rel_path);
        Ok(saved)
    })
    .await
}

/// Tells the language servers of the window `win` that the file at
/// `rel_path` was saved. A save is not told by the watcher of the folder
/// when the folder of the file is not expanded in the file tree.
fn tell_servers(win: &windows::WindowState, rel_path: &str) {
    // The file is saved, so a folder that was closed meanwhile, which has
    // no servers, is no error.
    if let Ok(servers) = lsp::of(win) {
        servers.file_written(rel_path);
    }
}

/// The line break git is set up to put in the working tree for a file, or
/// `None` when git does not say (see `edit::git_line_break`). Git is run on
/// a thread of its own.
#[tauri::command]
async fn git_line_ending(
    rel_path: String,
    window: WebviewWindow,
) -> Result<Option<LineBreak>> {
    off_thread(window, move |workspace| {
        workspace.resolve(&rel_path)?;
        Ok(edit::git_line_break(&workspace, &rel_path))
    })
    .await
}

/// Runs `work` with the folder that is open in `window` on a thread of its
/// own, and not on the thread of the interface. The commands for large
/// files use it, because they read files of any size. `artifact_list` and
/// `artifact_check` use it, because they read the files of artifacts and
/// their source files.
async fn off_thread<T: Send + 'static>(
    window: WebviewWindow,
    work: impl FnOnce(Arc<Workspace>) -> Result<T> + Send + 'static,
) -> Result<T> {
    tauri::async_runtime::spawn_blocking(move || {
        work(windows::of(&window)?.workspace()?)
    })
    .await
    .map_err(|e| AppError::new("failed", e.to_string()))?
}

/// Runs `work` on a thread of its own, and not on the thread of the
/// interface. `work` gets the app, the state all windows share, and the
/// state of `window`, which is the window the command was called from. A
/// command uses it when it reads or writes a file, lists a folder or
/// starts a program, and needs more of the state than the open workspace.
///
/// Two commands that use `off_main` or `off_thread` can run at the same
/// time, and in another order than they were called in. The interface
/// therefore calls the commands whose order matters one at a time, in the
/// order of the calls (see `ui/src/lib/ipc/lane.ts`). `workspace_open` and
/// `workspace_session_set` are two of them.
async fn off_main<T: Send + 'static>(
    window: WebviewWindow,
    work: impl FnOnce(&AppHandle, &AppState, &WindowState) -> Result<T>
        + Send
        + 'static,
) -> Result<T> {
    tauri::async_runtime::spawn_blocking(move || {
        let app = window.app_handle();
        let win = windows::of(&window)?;
        work(app, &app.state::<AppState>(), &win)
    })
    .await
    .map_err(|e| AppError::new("failed", e.to_string()))?
}

/// What the source view needs to know of a large file before it reads
/// chunks of it. The core reads the file once to map its chunks.
#[tauri::command]
async fn file_open(
    rel_path: String,
    window: WebviewWindow,
) -> Result<LinesInfo> {
    off_thread(window, move |workspace| workspace.open_lines(&rel_path)).await
}

/// Makes `rel_paths` the files of the open workspace that the user treats
/// as logs. The changes of such a file are left out of the event
/// `fs-changed` (see `workspace_open`).
#[tauri::command]
fn log_files_set(rel_paths: Vec<String>, window: WebviewWindow) -> Result<()> {
    windows::of(&window)?.workspace()?.set_log_files(rel_paths);
    Ok(())
}

/// What the event `file-changed` carries: the path of the followed file
/// inside the workspace, and whether the file is gone.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct FileChanged {
    rel_path: String,
    gone: bool,
}

/// With `on` true, starts to follow the log file at `rel_path`. With `on`
/// false, stops following it, and does nothing when it is not followed.
///
/// At most `LOGS_ON_SCREEN` files are followed, one for each side of a split
/// editor area. When another one is added, the file that was added first is
/// no longer followed.
///
/// The app looks at the size of a followed file and at the time of its last
/// change every `POLL_EVERY`, and sends the event `file-changed` when either
/// is another one. The interface then asks `file_follow` what happened to the
/// file.
#[tauri::command]
async fn file_watch(
    rel_path: String,
    on: bool,
    window: WebviewWindow,
) -> Result<()> {
    off_main(window, move |app, _, win| {
        let workspace = win.workspace()?;
        let mut followed = win
            .followed
            .lock()
            .expect("the followed files lock is not poisoned");
        followed.retain(|(of, _)| *of != rel_path);
        if on {
            let path = workspace.resolve(&rel_path)?;
            let named = rel_path.clone();
            let emitter = app.clone();
            let label = win.label.clone();
            let poll = FilePoll::start(path, POLL_EVERY, move |seen| {
                let changed = FileChanged {
                    rel_path: named.clone(),
                    gone: seen == Seen::Gone,
                };
                windows::tell(&emitter, &label, "file-changed", changed);
            });
            followed.push((rel_path, poll));
            if followed.len() > LOGS_ON_SCREEN {
                followed.remove(0);
            }
        }
        let on_screen: Vec<&str> =
            followed.iter().map(|(of, _)| of.as_str()).collect();
        workspace.pin_lines(&on_screen)
    })
    .await
}

/// What happened to a log file since `file_open` or this command told the
/// interface of it last. `stamp` is the stamp `file_open` gave. A file
/// that was only added to is mapped from where its map ended. A file that
/// changed in any other way is not read.
#[tauri::command]
async fn file_follow(
    rel_path: String,
    stamp: String,
    window: WebviewWindow,
) -> Result<FollowedLines> {
    off_thread(window, move |workspace| {
        workspace.follow_lines(&rel_path, &stamp)
    })
    .await
}

/// Chunk `chunk` of a large file, counted from 0. `stamp` is the stamp
/// `file_open` gave for the file. With `from`, the text of the answer
/// starts at that byte of the file, for a chunk that has grown since the
/// interface read it.
#[tauri::command]
async fn file_chunk(
    rel_path: String,
    chunk: u64,
    stamp: String,
    from: Option<u64>,
    window: WebviewWindow,
) -> Result<FileChunk> {
    off_thread(window, move |workspace| {
        workspace.read_chunk(&rel_path, chunk, &stamp, from)
    })
    .await
}

/// How many places each chunk of a large file holds `query` at, as the file
/// was when `file_open` gave the stamp `stamp` for it. `ticket` is a number
/// the interface counts up for each search it starts, and a search stops
/// when a later one has been started.
#[tauri::command]
async fn file_find(
    rel_path: String,
    query: String,
    match_case: bool,
    ticket: u64,
    stamp: String,
    window: WebviewWindow,
) -> Result<Arc<FindSummary>> {
    off_thread(window, move |workspace| {
        workspace.find_in_file(&rel_path, &query, match_case, ticket, &stamp)
    })
    .await
}

/// The places `query` stands at in chunk `chunk` of a large file, as the
/// file was when `file_find` gave the stamp `stamp` for it.
#[tauri::command]
async fn file_find_chunk(
    rel_path: String,
    query: String,
    match_case: bool,
    chunk: u64,
    stamp: String,
    window: WebviewWindow,
) -> Result<ChunkMatches> {
    off_thread(window, move |workspace| {
        workspace.find_in_chunk(&rel_path, &query, match_case, chunk, &stamp)
    })
    .await
}

/// The bookmarks `marks` of a large file, each put on the line that has its
/// text now.
#[tauri::command]
async fn file_anchor(
    rel_path: String,
    marks: Vec<Bookmark>,
    window: WebviewWindow,
) -> Result<Vec<Bookmark>> {
    off_thread(window, move |workspace| {
        workspace.anchor_bookmarks(&rel_path, &marks)
    })
    .await
}

/// Puts the whole text of a file on the system clipboard, as the file is on
/// disk, and returns how many bytes it has. The viewer for large files
/// calls this when the user copies the whole file.
///
/// The file may be of any size. The app sets no limit of its own: when the
/// file cannot be read, or the operating system does not take the text, the
/// error says what the operating system reported, and how large the file
/// is. An operating system refuses a text that is too large for its
/// clipboard, and the clipboard is then empty.
///
/// The text does not pass through the window. The core reads it and gives
/// it to the clipboard, so the file is in the memory of the app once while
/// it is copied.
#[tauri::command]
async fn file_copy(
    rel_path: String,
    app: AppHandle,
    window: WebviewWindow,
) -> Result<u64> {
    let clipboard = app.clone();
    off_thread(window, move |workspace| {
        let text = workspace.read_whole_text(&rel_path)?;
        let bytes = text.len() as u64;
        clipboard.clipboard().write_text(text).map_err(|error| {
            let megabytes = bytes as f64 / (1024.0 * 1024.0);
            AppError::new(
                "clipboard_failed",
                format!(
                    "Could not copy the file ({megabytes:.1} MB) to the \
                     clipboard: {error}"
                ),
            )
        })?;
        Ok(bytes)
    })
    .await
}

/// An image file of the open workspace, for the viewer to show.
#[tauri::command]
async fn file_image(
    rel_path: String,
    window: WebviewWindow,
) -> Result<ImageContent> {
    off_thread(window, move |workspace| workspace.read_image(&rel_path)).await
}

#[tauri::command]
async fn files_search(
    query: String,
    limit: Option<usize>,
    window: WebviewWindow,
) -> Result<Vec<FileHit>> {
    off_thread(window, move |workspace| {
        Ok(workspace.search_files(&query, limit.unwrap_or(50).min(200)))
    })
    .await
}

/// The paths of the files of the workspace whose file name is one of `names`.
#[tauri::command]
async fn files_named(
    names: Vec<String>,
    window: WebviewWindow,
) -> Result<Vec<String>> {
    off_thread(window, move |workspace| Ok(workspace.files_named(&names))).await
}

/// What the event `fs-changed` carries: one report of changes on disk, and
/// whether one of the changed files is a file git does not ignore. The
/// interface asks git for the changed files again only for such a report.
#[derive(Clone, serde::Serialize)]
struct FsChanged {
    #[serde(flatten)]
    changes: codjiva_core::watch::Changes,
    git: bool,
}

/// Replaces the set of folders watched for changes. The interface sends the
/// folders that are expanded in the file tree, and the folders of the
/// source files of the artifacts on screen. `""` is the workspace root.
/// The command does not run on the thread of the interface, because the
/// names in every added folder are read.
#[tauri::command(async)]
fn watch_dirs(dirs: Vec<String>, window: WebviewWindow) -> Result<()> {
    let win = windows::of(&window)?;
    win.workspace()?;
    if let Some(watcher) = win
        .watcher
        .lock()
        .expect("the watcher lock is not poisoned")
        .as_mut()
    {
        watcher.set(&dirs);
    }
    Ok(())
}

#[tauri::command]
async fn store_ensure(window: WebviewWindow) -> Result<StoreStatus> {
    off_thread(window, |workspace| store::ensure(&workspace)).await
}

#[tauri::command]
async fn gitignore_add(window: WebviewWindow) -> Result<StoreStatus> {
    off_thread(window, |workspace| store::add_to_gitignore(&workspace)).await
}

#[tauri::command]
async fn gitignore_keep_tracked(window: WebviewWindow) -> Result<StoreStatus> {
    off_thread(window, |workspace| {
        store::record_choice(&workspace, GitignoreChoice::Tracked)
    })
    .await
}

#[tauri::command]
async fn gitignore_stop_asking(window: WebviewWindow) -> Result<StoreStatus> {
    off_thread(window, |workspace| {
        store::stop_asking_about_gitignore(&workspace)
    })
    .await
}

/// The settings for the window that asks: the settings all windows share,
/// with the layout of that window.
#[tauri::command]
fn settings_get(
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> Result<Settings> {
    Ok(windows::settings_of(&state, &*windows::of(&window)?))
}

/// Saves `settings`, which a window changed. Its layout becomes the layout
/// of that window, and the layout a new window starts with when no other
/// window is open. Everything else in it becomes the settings of all
/// windows, and the other windows are told of them.
#[tauri::command]
async fn settings_set(
    settings: Settings,
    window: WebviewWindow,
) -> Result<Settings> {
    off_main(window, move |app, state, win| {
        settings.save(&state.config_dir)?;
        *state
            .settings
            .write()
            .expect("the settings lock is not poisoned") = settings.clone();
        // The layout is kept with the window in `windows.json`, so that
        // the next start gives each window its own layout again.
        if win.set_layout(&settings.layout) {
            windows::save_list(state);
        }
        windows::tell_settings(app, &win.label);
        Ok(settings)
    })
    .await
}

/// Splits a command line into its program and arguments. Double quotes group
/// words that contain spaces. No shell is involved, so nothing else is special.
fn split_command(command: &str) -> Vec<String> {
    let mut parts = Vec::new();
    let mut current = String::new();
    let mut quoted = false;
    let mut started = false;
    for c in command.chars() {
        match c {
            '"' => {
                quoted = !quoted;
                started = true;
            }
            c if c.is_whitespace() && !quoted => {
                if started {
                    parts.push(std::mem::take(&mut current));
                    started = false;
                }
            }
            c => {
                current.push(c);
                started = true;
            }
        }
    }
    if started {
        parts.push(current);
    }
    parts
}

/// Opens a workspace file at a line in the user's own editor, using the command
/// template from Settings. `{file}` is replaced by the file's absolute path and
/// `{line}` by the line number.
#[tauri::command]
async fn open_external(
    rel_path: String,
    line: Option<u32>,
    window: WebviewWindow,
) -> Result<()> {
    off_main(window, move |_, state, win| {
        let ws = win.workspace()?;
        let file = ws.resolve(&rel_path)?;
        let template = state
            .settings
            .read()
            .expect("the settings lock is not poisoned")
            .external_editor_command
            .clone();
        let parts: Vec<String> = split_command(&template)
            .into_iter()
            .map(|part| {
                part.replace("{file}", &file.to_string_lossy())
                    .replace("{line}", &line.unwrap_or(1).to_string())
            })
            .collect();
        let Some((program, args)) = parts.split_first() else {
            return Err(AppError::new(
                "no_editor_command",
                "No external editor command is set. Add one in Settings.",
            ));
        };
        std::process::Command::new(program)
            .args(args)
            .current_dir(ws.root())
            .spawn()
            .map(|_| ())
            .map_err(|e| {
                AppError::new(
                    "editor_failed",
                    format!(
                        "Could not start \"{program}\". Check the external \
                         editor command in Settings."
                    ),
                )
                .with_detail(e)
            })
    })
    .await
}

/// Shows a workspace file or folder in the operating system's file manager.
#[tauri::command]
async fn reveal(rel_path: String, window: WebviewWindow) -> Result<()> {
    off_main(window, move |app, _, win| {
        let path = win.workspace()?.resolve(&rel_path)?;
        app.opener().reveal_item_in_dir(path).map_err(|e| {
            AppError::new(
                "reveal_failed",
                "Could not show that item in the file manager.",
            )
            .with_detail(e)
        })
    })
    .await
}

/// Makes an empty file called `name` in the folder `dir` of the workspace, on
/// a thread of its own, and returns its path. `dir` is empty for the
/// workspace folder itself. Nothing is overwritten (see
/// `Workspace::create_file`).
#[tauri::command]
async fn file_create(
    dir: String,
    name: String,
    window: WebviewWindow,
) -> Result<String> {
    off_thread(window, move |workspace| workspace.create_file(&dir, &name))
        .await
}

/// What `entry_move` answers with.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Moved {
    /// The path the file or folder has now.
    path: String,
    /// The artifacts and discussions that name that path now.
    followed: Relocated,
    /// Why the artifacts and discussions still name the old path, when
    /// writing the new path into them failed. The file or folder itself
    /// has moved in that case too.
    problem: Option<String>,
}

/// Moves a file or folder of the workspace into another folder of the
/// workspace, on a thread of its own. `to_dir` is empty for the workspace
/// folder itself. Nothing is overwritten (see `Workspace::move_entry`).
/// The artifacts and the discussions of what was moved then get its new
/// path (see `relocate::relocate`).
#[tauri::command]
async fn entry_move(
    rel_path: String,
    to_dir: String,
    window: WebviewWindow,
) -> Result<Moved> {
    off_thread(window, move |workspace| {
        let path = workspace.move_entry(&rel_path, &to_dir)?;
        let (followed, problem) =
            match relocate::relocate(&workspace, &rel_path, &path) {
                Ok(followed) => (followed, None),
                Err(error) => (Relocated::default(), Some(error.message)),
            };
        Ok(Moved {
            path,
            followed,
            problem,
        })
    })
    .await
}

/// Moves a file or folder of the workspace to the trash of the operating
/// system, on a thread of its own. A folder goes there with everything in
/// it. The user can take it out of the trash again.
#[tauri::command]
async fn entry_trash(rel_path: String, window: WebviewWindow) -> Result<()> {
    off_thread(window, move |workspace| {
        to_trash(workspace.removable(&rel_path)?)
    })
    .await
}

/// Moves the file or folder at `path` to the trash of the operating system.
///
/// The work is done on a new thread, and this function waits for it. On
/// Windows the trash is reached through COM, which a thread sets up once
/// in one of two modes. A new thread has no mode yet, so the mode the
/// `trash` crate asks for is always accepted.
///
/// On macOS the file manager of the system moves the item
/// (`NSFileManager`), and the Finder is not asked. Asking the Finder would
/// make macOS ask the user to let Codjiva control the Finder.
fn to_trash(path: std::path::PathBuf) -> Result<()> {
    let failed = |detail: String| {
        AppError::new("trash_failed", "Could not move that to the Trash.")
            .with_detail(detail)
    };
    let moved = std::thread::spawn(move || {
        #[cfg_attr(not(target_os = "macos"), allow(unused_mut))]
        let mut trash = trash::TrashContext::default();
        #[cfg(target_os = "macos")]
        {
            use trash::macos::{DeleteMethod, TrashContextExtMacos};
            trash.set_delete_method(DeleteMethod::NsFileManager);
        }
        trash.delete(&path)
    })
    .join();
    match moved {
        Ok(Ok(())) => Ok(()),
        Ok(Err(error)) => Err(failed(error.to_string())),
        Err(_) => Err(failed("The thread that moves it stopped.".into())),
    }
}

pub fn run() {
    let config_dir = settings::config_dir();
    let loaded = Settings::load(&config_dir).unwrap_or_default();
    let mut builder = tauri::Builder::default();
    // A second start of the app is passed on to the app that is running,
    // and its process ends. The plugin that does this is added before
    // every other plugin, so that the second process ends before it has
    // done anything else.
    if windows::single_instance() {
        builder = builder.plugin(tauri_plugin_single_instance::init(
            |app, arguments, from| {
                windows::started_again(app, arguments, &from);
            },
        ));
    }
    #[cfg(target_os = "macos")]
    let builder =
        builder
            .menu(windows::menu_bar)
            .on_menu_event(|handle, event| {
                windows::on_menu(handle, event.id().as_ref());
            });
    builder
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        // The command `file_copy` puts the text of a large file on the
        // clipboard with this plugin. The window has no permission to use
        // the plugin itself.
        .plugin(tauri_plugin_clipboard_manager::init())
        // The updater reads `latest.json` from the newest release on GitHub
        // and installs a newer version when the interface asks it to. The
        // process plugin restarts the app afterwards.
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .on_window_event(|window, event| match event {
            // A window with changes that are not saved stays open, and
            // its interface asks about them. It is closed when the user
            // has saved them or chosen to drop them.
            tauri::WindowEvent::CloseRequested { api, .. } => {
                let app = window.app_handle();
                if windows::has_unsaved(app, window.label()) {
                    api.prevent_close();
                    windows::close_after_asking(app, window.label());
                }
            }
            tauri::WindowEvent::Destroyed => {
                windows::closed(window.app_handle(), window.label());
            }
            _ => {}
        })
        .manage(AppState {
            syntaxes: SyntaxStore::new(&config_dir),
            syntax_watcher: Mutex::new(None),
            config_dir,
            windows: windows::Windows::default(),
            settings: RwLock::new(loaded),
            jobs: jobs::JobState::default(),
        })
        .register_asynchronous_uri_scheme_protocol(
            names::SCHEME,
            |ctx, request, responder| {
                let app = ctx.app_handle().clone();
                // The page is an artifact of the folder that is open in
                // the window whose frame asks for it.
                let label = ctx.webview_label().to_string();
                // Building and reading pages can take a moment, so it is done
                // off the main thread.
                std::thread::spawn(move || {
                    let state = app.state::<AppState>();
                    responder.respond(protocol::respond(
                        &state,
                        &label,
                        request.uri().path(),
                    ));
                });
            },
        )
        .setup(|app| {
            logs::watch_syntaxes(app.handle());
            #[cfg(target_os = "macos")]
            terminate::install(app.handle());
            windows::open_saved(app.handle())?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            app_info,
            workspace_open,
            workspace_close,
            workspace_recent,
            workspace_last,
            workspace_session_get,
            workspace_session_set,
            tree_children,
            file_info,
            file_read,
            file_save,
            file_save_pieces,
            git_line_ending,
            windows::unsaved_set,
            windows::unsaved_settled,
            windows::unsaved_settle_others,
            windows::window_new,
            windows::workspace_focus,
            file_open,
            file_chunk,
            file_find,
            file_find_chunk,
            file_anchor,
            file_copy,
            log_files_set,
            file_watch,
            file_follow,
            file_image,
            files_search,
            files_named,
            watch_dirs,
            store_ensure,
            gitignore_add,
            gitignore_keep_tracked,
            gitignore_stop_asking,
            settings_get,
            settings_set,
            open_external,
            reveal,
            file_create,
            entry_move,
            entry_trash,
            jobs::agents_detect,
            jobs::job_start,
            jobs::job_estimate,
            jobs::job_cancel,
            jobs::suggest_cached,
            jobs::suggest_views,
            jobs::job_validated,
            jobs::api_providers,
            jobs::api_key_set,
            jobs::api_key_clear,
            jobs::api_check,
            jobs::companions_suggest,
            jobs::companions_ignore_check,
            jobs::feedback_capture,
            jobs::folder_info,
            jobs::compose_propose,
            artifacts::artifact_list,
            artifacts::artifact_check,
            artifacts::artifact_detail,
            artifacts::artifact_set_current,
            artifacts::artifact_delete,
            artifacts::artifact_file_candidates,
            artifacts::artifact_locate,
            artifacts::workspace_relative,
            artifacts::artifact_export,
            artifacts::artifact_open_in_browser,
            artifacts::artifact_reveal,
            artifacts::guard_revert,
            blame::git_blame,
            git_status::git_status,
            git_diff::git_file_history,
            git_diff::git_file_diff,
            git_diff::git_commit_changes,
            git_diff::git_uncommitted_changes,
            git_diff::git_change_search,
            git_diff::git_log,
            git_diff::git_branch,
            git_diff::git_head,
            git_branches::git_branches,
            git_branches::git_compare_branches,
            git_branches::git_switch_branch,
            nav::nav_lookup,
            nav::nav_references,
            nav::nav_lookup_version,
            nav::nav_references_version,
            nav::nav_import,
            nav::nav_cancel,
            nav::nav_outline,
            nav::nav_symbols,
            nav::nav_refresh,
            nav::text_search,
            nav::text_search_cancel,
            lsp::lsp_status,
            lsp::lsp_open,
            lsp::lsp_change,
            lsp::lsp_save,
            lsp::lsp_close,
            lsp::lsp_hover,
            lsp::lsp_completion,
            format::format_status,
            format::format_text,
            threads::thread_list,
            threads::thread_ask,
            threads::thread_delete,
            threads::scope_for_selection,
            threads::artifact_rebuild,
            logs::syntax_list,
            logs::syntax_text,
            logs::log_unpack,
            logs::log_command_start,
            logs::log_command_status,
            logs::log_command_stop,
            terminal::terminal_open,
            terminal::terminal_write,
            terminal::terminal_resize,
            terminal::terminal_ack,
            terminal::terminal_close,
            terminal::clipboard_text,
            terminal::clipboard_has_text,
            logs::log_merge,
            logs::syntax_check,
            logs::syntax_sample,
            logs::syntax_generate,
            logs::syntax_refine,
            logs::syntax_save,
            logs::syntax_delete,
            logs::syntax_associations,
            logs::syntax_associations_set,
            logs::syntax_of,
            logs::file_paint,
            logs::file_filter,
            logs::file_filter_rows,
            logs::file_filter_row,
            logs::file_marks,
            logs::log_fields,
            logs::log_span,
            logs::watches_list,
            logs::watches_set,
            logs::watch_seen,
            logs::table_open,
            logs::table_rows,
            logs::table_stats,
            logs::table_record,
            selfcheck::selfcheck_config,
            selfcheck::selfcheck_capture,
            selfcheck::selfcheck_edit_file,
            selfcheck::selfcheck_append,
            selfcheck::selfcheck_overwrite,
            selfcheck::selfcheck_done,
            selfcheck::selfcheck_close_all,
            selfcheck::selfcheck_second,
            selfcheck::selfcheck_windows,
            selfcheck::selfcheck_window_open,
            selfcheck::selfcheck_window_close,
            selfcheck::selfcheck_quit,
            selfcheck::selfcheck_terminate,
            selfcheck::selfcheck_saved_windows,
            selfcheck::selfcheck_memory,
            selfcheck::selfcheck_note_set,
            selfcheck::selfcheck_note_get,
        ])
        .build(tauri::generate_context!())
        .expect("the app starts")
        .run(|handle, event| match event {
            // A request to end the app with an exit code comes from the
            // app itself: from "Quit" in the menu bar of macOS, from a
            // restart for an update, and from the end of the self-check.
            // The windows that are open then are opened again by the next
            // start.
            tauri::RunEvent::ExitRequested { code: Some(_), .. } => {
                windows::ending(handle);
            }
            // A request without an exit code is made when the last window
            // was closed. On macOS the app keeps running without a
            // window, as apps do there. On Windows and Linux it ends.
            #[cfg(target_os = "macos")]
            tauri::RunEvent::ExitRequested {
                api, code: None, ..
            } => {
                api.prevent_exit();
            }
            #[cfg(target_os = "macos")]
            tauri::RunEvent::Reopen {
                has_visible_windows,
                ..
            } => {
                windows::reopen(handle, has_visible_windows);
            }
            // A command whose output the log view follows leads a process
            // group of its own, so it would keep running after the app.
            // It is stopped when the app ends, and so are the shells of
            // the terminals and the language servers.
            tauri::RunEvent::Exit => {
                windows::end_all(handle);
            }
            _ => {}
        });
}

#[cfg(test)]
mod tests {
    use super::split_command;

    #[test]
    fn splits_a_command_template_and_keeps_quoted_words_together() {
        assert_eq!(
            split_command("code -g {file}:{line}"),
            vec!["code", "-g", "{file}:{line}"]
        );
        assert_eq!(
            split_command(
                "\"/Applications/My Editor/bin/edit\"  --line {line} {file}"
            ),
            vec![
                "/Applications/My Editor/bin/edit",
                "--line",
                "{line}",
                "{file}"
            ]
        );
        assert!(split_command("   ").is_empty());
    }
}
