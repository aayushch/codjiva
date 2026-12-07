//! The Tauri shell: the app window and the commands its interface calls.
//!
//! Each command is a thin wrapper over one function of `codjiva-core`. This
//! file owns only what needs Tauri: the shared state, the events sent to the
//! interface, and the URL scheme that serves artifacts to the sandboxed frame.

mod artifacts;
mod blame;
mod capture;
mod git_diff;
mod git_status;
mod jobs;
mod logs;
mod nav;
mod protocol;
mod selfcheck;
mod threads;

use codjiva_core::error::{AppError, Result};
use codjiva_core::lines::{ChunkMatches, FileChunk, FindSummary, LinesInfo};
use codjiva_core::names;
use codjiva_core::poll::{FilePoll, Seen, POLL_EVERY};
use codjiva_core::settings::{
    self, Bookmark, RecentWorkspace, Settings, WorkspaceSession,
};
use codjiva_core::spool::Commands;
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
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_clipboard_manager::ClipboardExt;
use tauri_plugin_opener::OpenerExt;

/// Everything the commands share. One workspace is open at a time.
pub struct AppState {
    config_dir: PathBuf,
    workspace: RwLock<Option<Arc<Workspace>>>,
    watcher: Mutex<Option<DirWatcher>>,
    /// The log file the source view follows, by its path inside the
    /// workspace, and the thread that looks at it. `None` while no file is
    /// followed (see `file_watch`).
    followed: Mutex<Option<(String, FilePoll)>>,
    /// The commands whose output is written to a file for the log view
    /// (see `logs::log_command_start`). They are stopped when another
    /// folder is opened, when the folder is closed, and when the app
    /// ends.
    commands: Arc<Commands>,
    settings: RwLock<Settings>,
    /// The syntaxes that colour the lines of logs (see `logs.rs`).
    syntaxes: SyntaxStore,
    /// Watches the folder of the syntax files (see `logs::watch_syntaxes`).
    syntax_watcher: Mutex<Option<DirWatcher>>,
    jobs: jobs::JobState,
    nav: nav::NavState,
}

impl AppState {
    /// The open workspace, or the error the interface shows when a command
    /// needs one and none is open.
    pub fn workspace(&self) -> Result<Arc<Workspace>> {
        self.workspace
            .read()
            .expect("the workspace lock is not poisoned")
            .clone()
            .ok_or_else(|| {
                AppError::new("no_workspace", "Open a folder first.")
            })
    }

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

#[tauri::command]
fn workspace_open(
    path: String,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<WorkspaceInfo> {
    let ws = Arc::new(Workspace::open(Path::new(&path))?);
    ws.start_indexing();
    state.commands.stop_all();
    let root = ws.root().to_string_lossy().into_owned();
    // Recent workspaces are a convenience. Failing to record one must not stop
    // the folder opening.
    let _ = settings::remember_workspace(&state.config_dir, &root, ws.name());
    let _ = settings::remember_last_workspace(&state.config_dir, Some(&root));

    let emitter = app.clone();
    let indexed = Arc::clone(&ws);
    let watcher = DirWatcher::new(ws.root(), move |changes| {
        // A file the user treats as a log is written to many times a
        // second. Its changes are left out here, so that they start none
        // of the work below. The source view follows the log file it
        // shows by itself (see `file_watch`).
        let changes = changes.without(|path| indexed.is_log_file(path));
        if changes.paths.is_empty() {
            return;
        }
        // The quick-open list is read again when a file was added,
        // removed or renamed. When only the content of files changed, the
        // navigation index reads those files again. Both happen on
        // background threads.
        indexed.files_changed(&changes);
        let git =
            codjiva_core::git_status::has_unignored(&indexed, &changes.paths);
        let _ = emitter.emit("fs-changed", FsChanged { changes, git });
    })?;
    // The watches of log files are looked at on a thread of their own,
    // which tells the interface what they found.
    let emitter = app.clone();
    let watched = Arc::downgrade(&ws);
    ws.watches_start(move |found| {
        // A folder that was closed, or that another folder took the place
        // of, can still be in use by a running command for a moment. What
        // its watches find is not told to the interface, which shows the
        // other folder by then.
        let open = emitter.state::<AppState>().workspace().ok();
        let same = open
            .zip(watched.upgrade())
            .is_some_and(|(open, mine)| Arc::ptr_eq(&open, &mine));
        if same {
            let _ = emitter.emit(logs::WATCHES_CHANGED, found);
        }
    });
    *state
        .followed
        .lock()
        .expect("the followed file lock is not poisoned") = None;
    *state
        .watcher
        .lock()
        .expect("the watcher lock is not poisoned") = Some(watcher);

    let info = WorkspaceInfo {
        root,
        name: ws.name().to_string(),
        store: store::status(&ws)?,
    };
    *state
        .workspace
        .write()
        .expect("the workspace lock is not poisoned") = Some(ws);
    Ok(info)
}

#[tauri::command]
fn workspace_close(state: State<'_, AppState>) {
    state.commands.stop_all();
    // The user closed the folder, so the next start of the app shows the
    // welcome screen and does not open it again.
    let _ = settings::remember_last_workspace(&state.config_dir, None);
    *state
        .watcher
        .lock()
        .expect("the watcher lock is not poisoned") = None;
    *state
        .followed
        .lock()
        .expect("the followed file lock is not poisoned") = None;
    *state
        .workspace
        .write()
        .expect("the workspace lock is not poisoned") = None;
}

/// The path of the folder that was open when the app last stopped, for the
/// interface to open again at the start. Nothing when the user had closed
/// the folder, or the folder no longer exists.
#[tauri::command]
fn workspace_last(state: State<'_, AppState>) -> Option<String> {
    settings::last_workspace(&state.config_dir)
}

#[tauri::command]
fn workspace_recent(state: State<'_, AppState>) -> Vec<RecentWorkspace> {
    settings::recent_workspaces(&state.config_dir)
}

/// The file tabs that were open in the open workspace when it was last used.
#[tauri::command]
fn workspace_session_get(
    state: State<'_, AppState>,
) -> Result<WorkspaceSession> {
    let root = state.workspace()?.root().to_string_lossy().into_owned();
    Ok(settings::workspace_session(&state.config_dir, &root))
}

/// Keeps the file tabs that are open in the open workspace, for the next time
/// the same folder is opened.
#[tauri::command]
fn workspace_session_set(
    session: WorkspaceSession,
    state: State<'_, AppState>,
) -> Result<()> {
    let root = state.workspace()?.root().to_string_lossy().into_owned();
    settings::remember_session(&state.config_dir, &root, &session)
}

#[tauri::command]
fn tree_children(
    rel_path: String,
    show_ignored: bool,
    state: State<'_, AppState>,
) -> Result<Vec<TreeEntry>> {
    state.workspace()?.children(&rel_path, show_ignored)
}

#[tauri::command]
fn file_info(rel_path: String, state: State<'_, AppState>) -> Result<FileInfo> {
    state.workspace()?.file_info(&rel_path)
}

#[tauri::command]
fn file_read(
    rel_path: String,
    state: State<'_, AppState>,
) -> Result<FileContent> {
    state.workspace()?.read_text(&rel_path)
}

/// Runs `work` with the open workspace on a thread of its own, and not on the
/// thread of the interface. The commands for large files use it, because
/// they read files of any size. `artifact_list` and `artifact_check` use
/// it, because they read the files of artifacts and their source files.
async fn off_thread<T: Send + 'static>(
    app: AppHandle,
    work: impl FnOnce(Arc<Workspace>) -> Result<T> + Send + 'static,
) -> Result<T> {
    tauri::async_runtime::spawn_blocking(move || {
        work(app.state::<AppState>().workspace()?)
    })
    .await
    .map_err(|e| AppError::new("failed", e.to_string()))?
}

/// What the source view needs to know of a large file before it reads
/// chunks of it. The core reads the file once to map its chunks.
#[tauri::command]
async fn file_open(rel_path: String, app: AppHandle) -> Result<LinesInfo> {
    off_thread(app, move |workspace| workspace.open_lines(&rel_path)).await
}

/// Makes `rel_paths` the files of the open workspace that the user treats
/// as logs. The changes of such a file are left out of the event
/// `fs-changed` (see `workspace_open`).
#[tauri::command]
fn log_files_set(
    rel_paths: Vec<String>,
    state: State<'_, AppState>,
) -> Result<()> {
    state.workspace()?.set_log_files(rel_paths);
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

/// With `on` true, starts to follow the log file at `rel_path`, in place
/// of the file that was followed before. With `on` false, stops following
/// that file, and does nothing when another file is followed.
///
/// The app looks at the size of the followed file and at the time of its
/// last change every `POLL_EVERY`, and sends the event `file-changed` when
/// either is another one. The interface then asks `file_follow` what
/// happened to the file.
#[tauri::command]
fn file_watch(
    rel_path: String,
    on: bool,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<()> {
    let workspace = state.workspace()?;
    let mut followed = state
        .followed
        .lock()
        .expect("the followed file lock is not poisoned");
    if !on {
        if followed.as_ref().is_some_and(|(of, _)| *of == rel_path) {
            *followed = None;
            workspace.pin_lines(None)?;
        }
        return Ok(());
    }
    workspace.pin_lines(Some(&rel_path))?;
    let path = workspace.resolve(&rel_path)?;
    let named = rel_path.clone();
    let poll = FilePoll::start(path, POLL_EVERY, move |seen| {
        let changed = FileChanged {
            rel_path: named.clone(),
            gone: seen == Seen::Gone,
        };
        let _ = app.emit("file-changed", changed);
    });
    *followed = Some((rel_path, poll));
    Ok(())
}

/// What happened to a log file since `file_open` or this command told the
/// interface of it last. `stamp` is the stamp `file_open` gave. A file
/// that was only added to is mapped from where its map ended. A file that
/// changed in any other way is not read.
#[tauri::command]
async fn file_follow(
    rel_path: String,
    stamp: String,
    app: AppHandle,
) -> Result<FollowedLines> {
    off_thread(app, move |workspace| {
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
    app: AppHandle,
) -> Result<FileChunk> {
    off_thread(app, move |workspace| {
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
    app: AppHandle,
) -> Result<Arc<FindSummary>> {
    off_thread(app, move |workspace| {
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
    app: AppHandle,
) -> Result<ChunkMatches> {
    off_thread(app, move |workspace| {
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
    app: AppHandle,
) -> Result<Vec<Bookmark>> {
    off_thread(app, move |workspace| {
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
async fn file_copy(rel_path: String, app: AppHandle) -> Result<u64> {
    let clipboard = app.clone();
    off_thread(app, move |workspace| {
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
fn file_image(
    rel_path: String,
    state: State<'_, AppState>,
) -> Result<ImageContent> {
    state.workspace()?.read_image(&rel_path)
}

#[tauri::command]
fn files_search(
    query: String,
    limit: Option<usize>,
    state: State<'_, AppState>,
) -> Result<Vec<FileHit>> {
    Ok(state
        .workspace()?
        .search_files(&query, limit.unwrap_or(50).min(200)))
}

/// The paths of the files of the workspace whose file name is one of `names`.
#[tauri::command]
fn files_named(
    names: Vec<String>,
    state: State<'_, AppState>,
) -> Result<Vec<String>> {
    Ok(state.workspace()?.files_named(&names))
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
fn watch_dirs(dirs: Vec<String>, state: State<'_, AppState>) -> Result<()> {
    state.workspace()?;
    if let Some(watcher) = state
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
fn store_ensure(state: State<'_, AppState>) -> Result<StoreStatus> {
    store::ensure(&*state.workspace()?)
}

#[tauri::command]
fn gitignore_add(state: State<'_, AppState>) -> Result<StoreStatus> {
    store::add_to_gitignore(&*state.workspace()?)
}

#[tauri::command]
fn gitignore_keep_tracked(state: State<'_, AppState>) -> Result<StoreStatus> {
    store::record_choice(&*state.workspace()?, GitignoreChoice::Tracked)
}

#[tauri::command]
fn gitignore_stop_asking(state: State<'_, AppState>) -> Result<StoreStatus> {
    store::stop_asking_about_gitignore(&*state.workspace()?)
}

#[tauri::command]
fn settings_get(state: State<'_, AppState>) -> Settings {
    state
        .settings
        .read()
        .expect("the settings lock is not poisoned")
        .clone()
}

#[tauri::command]
fn settings_set(
    settings: Settings,
    state: State<'_, AppState>,
) -> Result<Settings> {
    settings.save(&state.config_dir)?;
    *state
        .settings
        .write()
        .expect("the settings lock is not poisoned") = settings.clone();
    Ok(settings)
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
fn open_external(
    rel_path: String,
    line: Option<u32>,
    state: State<'_, AppState>,
) -> Result<()> {
    let ws = state.workspace()?;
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
                    "Could not start \"{program}\". Check the external editor \
                     command in Settings."
                ),
            )
            .with_detail(e)
        })
}

/// Shows a workspace file or folder in the operating system's file manager.
#[tauri::command]
fn reveal(
    rel_path: String,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<()> {
    let path = state.workspace()?.resolve(&rel_path)?;
    app.opener().reveal_item_in_dir(path).map_err(|e| {
        AppError::new(
            "reveal_failed",
            "Could not show that item in the file manager.",
        )
        .with_detail(e)
    })
}

/// The id of the "Open Folder…" item of the File menu.
#[cfg(target_os = "macos")]
const MENU_OPEN_FOLDER: &str = "open-folder";

/// The menu bar on macOS: the menu Tauri makes by default, with
/// "Open Folder…" added as the first item of its File menu. Windows and
/// Linux have no menu bar, and the folder is opened there with the button
/// in the title bar or with Ctrl+O.
#[cfg(target_os = "macos")]
fn menu_bar(
    handle: &AppHandle,
) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    use tauri::menu::{Menu, MenuItem, MenuItemKind, PredefinedMenuItem};
    let menu = Menu::default(handle)?;
    for item in menu.items()? {
        let MenuItemKind::Submenu(submenu) = item else {
            continue;
        };
        if submenu.text()? != "File" {
            continue;
        }
        let open = MenuItem::with_id(
            handle,
            MENU_OPEN_FOLDER,
            "Open Folder…",
            true,
            Some("CmdOrCtrl+O"),
        )?;
        let line = PredefinedMenuItem::separator(handle)?;
        submenu.prepend_items(&[&open, &line])?;
    }
    Ok(menu)
}

pub fn run() {
    let config_dir = settings::config_dir();
    let loaded = Settings::load(&config_dir).unwrap_or_default();
    let builder = tauri::Builder::default();
    // A click on "Open Folder…" is passed to the interface, which shows the
    // folder dialog as it does for its own button.
    #[cfg(target_os = "macos")]
    let builder = builder.menu(menu_bar).on_menu_event(|handle, event| {
        if event.id().as_ref() == MENU_OPEN_FOLDER {
            let _ = handle.emit("menu-open-folder", ());
        }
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
        .manage(AppState {
            syntaxes: SyntaxStore::new(&config_dir),
            syntax_watcher: Mutex::new(None),
            config_dir,
            workspace: RwLock::new(None),
            watcher: Mutex::new(None),
            followed: Mutex::new(None),
            commands: Arc::new(Commands::default()),
            settings: RwLock::new(loaded),
            jobs: jobs::JobState::default(),
            nav: nav::NavState::default(),
        })
        .register_asynchronous_uri_scheme_protocol(
            names::SCHEME,
            |ctx, request, responder| {
                let app = ctx.app_handle().clone();
                // Building and reading pages can take a moment, so it is done
                // off the main thread.
                std::thread::spawn(move || {
                    let state = app.state::<AppState>();
                    responder.respond(protocol::respond(
                        &state,
                        request.uri().path(),
                    ));
                });
            },
        )
        .setup(|app| {
            logs::watch_syntaxes(app.handle());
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
            git_diff::git_log,
            git_diff::git_branch,
            git_diff::git_head,
            nav::nav_lookup,
            nav::nav_references,
            nav::nav_cancel,
            nav::nav_outline,
            nav::nav_symbols,
            nav::nav_refresh,
            nav::text_search,
            nav::text_search_cancel,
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
        ])
        .build(tauri::generate_context!())
        .expect("the app starts")
        // A command whose output the log view follows leads a process
        // group of its own, so it would keep running after the app. It is
        // stopped when the app ends.
        .run(|handle, event| {
            if let tauri::RunEvent::Exit = event {
                handle.state::<AppState>().commands.stop_all();
            }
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
