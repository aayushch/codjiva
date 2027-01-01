//! The windows of the app.
//!
//! The app is one process with one or more windows. Each window shows one
//! folder, or the welcome screen while no folder is open in it. A folder is
//! open in at most one window: opening a folder that another window shows
//! brings that window to the front (see `workspace_focus`).
//!
//! What belongs to a window. A `WindowState` holds the session of a window
//! (`codjiva_session::Session`): the folder that is open in it and
//! everything that runs for that folder, such as the watcher of its files,
//! its terminals, its commands, its language servers and its searches. A
//! command of the interface works with the `WindowState` of
//! the window it was called from (see `of`), and an event about a folder
//! is sent only to the window that shows the folder (see `tell`). The
//! settings, the syntaxes and the agents are shared by all windows and
//! stay in `AppState`.
//!
//! Closing. A window that is closed ends what runs for its folder (see
//! `closed`). When the last window is closed, the app ends on Windows and
//! Linux. On macOS the app keeps running without a window, and a click on
//! its icon in the Dock opens a window again (see `reopen`).
//!
//! Changes that are not saved. A window whose interface holds such changes
//! is not closed, and the app does not quit, before the interface of that
//! window has asked the user about them (see `settle`). On macOS that
//! also holds when the system tells the app to end (see `terminate.rs`).
//!
//! The next start. The folders of the open windows and the layout of each
//! window are kept in `windows.json` (see `save_list`), and the next start
//! of the app opens those windows again (see `open_saved`).
//!
//! A second start. When the app is started while it is running, no second
//! process stays: the running app is told of the start and opens a window
//! for it (see `single_instance` and `started_again`). Two processes
//! would each write `windows.json` and the settings without knowing of
//! the other.

use crate::remote::{self, RemoteFolder};
use crate::AppState;
use codjiva_core::address::Address;
use codjiva_core::error::{AppError, Result};
use codjiva_core::settings::{self, Layout, SavedWindow, Settings};
use codjiva_core::workspace::Workspace;
use codjiva_remote::machine::Machine;
use codjiva_session::{Event, Session};
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};
use tokio::sync::oneshot;

/// The label of the first window the app opens. The windows after it have
/// the labels `window-2`, `window-3` and so on. The self-check runs its
/// tour in the window with this label.
pub const FIRST_LABEL: &str = "main";

/// How far to the right and below the window in front a new window is
/// placed, in points, so that the new window does not cover it exactly and
/// the title bars of both can be seen.
const NEW_WINDOW_OFFSET: f64 = 28.0;

/// The event a window gets when it is about to be closed, or the app is
/// about to end, while its interface holds changes that are not saved. Its
/// payload is an `UnsavedAsk`. The interface asks the user what to do with
/// the changes and answers with the command `unsaved_settled`.
const UNSAVED_ASKED: &str = "unsaved-asked";

/// The event a window gets when another window changed the settings. Its
/// payload is the new settings, with the layout of the window that gets
/// the event.
const SETTINGS_CHANGED: &str = "settings-changed";

/// The event that tells the interface of a window to show the dialog that
/// picks a folder.
#[cfg(target_os = "macos")]
const MENU_OPEN_FOLDER: &str = "menu-open-folder";

/// The event that tells the interface of a window to show the dialog that
/// opens a folder on a remote machine.
#[cfg(target_os = "macos")]
const MENU_OPEN_REMOTE: &str = "menu-open-remote";

/// The event that tells the interface of a window to load itself again.
#[cfg(target_os = "macos")]
const MENU_RELOAD: &str = "menu-reload";

/// What belongs to one window.
pub struct WindowState {
    /// The label Tauri knows the window by.
    pub label: String,
    /// A number that is greater for a window that was opened later. The
    /// windows are kept in `windows.json` in this order.
    order: u64,
    /// The folder that is open in the window, and what runs for that folder.
    /// No folder is open while the window shows the welcome screen.
    pub session: Arc<Session>,
    /// The folder of a remote machine that the window shows. `session` has
    /// no open folder then.
    remote: Mutex<Option<RemoteFolder>>,
    /// True while the interface of the window holds changes of files that
    /// are not saved (see `unsaved_set`).
    unsaved: AtomicBool,
    /// The folder the interface of the window opens when it starts (see
    /// `workspace_last`). It is set for a window that the app opens for a
    /// folder, until the interface has opened or closed a folder.
    start: Mutex<Option<String>>,
    /// How the panels of the window are laid out. Every window has a
    /// layout of its own.
    layout: Mutex<Layout>,
}

impl WindowState {
    fn new(
        label: String,
        order: u64,
        session: Arc<Session>,
        start: Option<String>,
        layout: Layout,
    ) -> WindowState {
        WindowState {
            label,
            order,
            session,
            remote: Mutex::new(None),
            unsaved: AtomicBool::new(false),
            start: Mutex::new(start),
            layout: Mutex::new(layout),
        }
    }

    /// The folder that is open in the window, or the error the interface
    /// shows when a command needs one and none is open.
    pub fn workspace(&self) -> Result<Arc<Workspace>> {
        self.session.workspace()
    }

    /// The remote machine whose folder the window shows, if it shows one.
    pub fn machine(&self) -> Option<Arc<Machine>> {
        let remote =
            self.remote.lock().expect("the remote lock is not poisoned");
        remote.as_ref().map(|folder| Arc::clone(&folder.machine))
    }

    /// Fails when the open folder is on a remote machine, for a command that
    /// needs its files on this computer. `doing` completes the sentence
    /// "Codjiva cannot …".
    pub fn must_be_here(&self, doing: &str) -> Result<()> {
        let Some(machine) = self.machine() else {
            return Ok(());
        };
        Err(AppError::new(
            "not_here",
            format!("Codjiva cannot {doing} for a folder on {}.", machine.name),
        ))
    }

    /// Makes `folder` the folder of a remote machine that the window shows,
    /// and returns the one it showed before.
    pub fn show_remote(
        &self,
        folder: Option<RemoteFolder>,
    ) -> Option<RemoteFolder> {
        let mut remote =
            self.remote.lock().expect("the remote lock is not poisoned");
        std::mem::replace(&mut *remote, folder)
    }

    /// The text that names the open folder in the lists the app keeps: its
    /// path, or its address when it is on a remote machine.
    pub fn folder(&self) -> Result<String> {
        let remote =
            self.remote.lock().expect("the remote lock is not poisoned");
        if let Some(folder) = remote.as_ref() {
            return Ok(folder.address.to_string());
        }
        drop(remote);
        Ok(self.workspace()?.root().to_string_lossy().into_owned())
    }

    /// A copy of the layout of the window.
    pub fn layout(&self) -> Layout {
        self.layout
            .lock()
            .expect("the layout lock is not poisoned")
            .clone()
    }

    /// Makes `layout` the layout of the window. Returns true when it is
    /// another layout than the window had.
    pub fn set_layout(&self, layout: &Layout) -> bool {
        let mut kept =
            self.layout.lock().expect("the layout lock is not poisoned");
        let changed = *kept != *layout;
        *kept = layout.clone();
        changed
    }

    /// The folder the interface of the window opens when it starts. That
    /// is the folder that is open in the window, for an interface that is
    /// loaded again. Without an open folder, it is the folder the window
    /// was opened for, if there is one.
    pub fn start_folder(&self) -> Option<String> {
        if let Ok(open) = self.folder() {
            return Some(open);
        }
        self.start
            .lock()
            .expect("the start lock is not poisoned")
            .clone()
    }

    /// Forgets the folder the window was opened for. It is called when the
    /// interface has opened or closed a folder, after which the folder of
    /// the window is the one in `session`.
    pub fn started(&self) {
        *self.start.lock().expect("the start lock is not poisoned") = None;
    }

    /// What `windows.json` keeps of the window, or nothing for a window
    /// that has no folder.
    fn saved(&self) -> Option<SavedWindow> {
        Some(SavedWindow {
            folder: self.start_folder()?,
            layout: self.layout(),
        })
    }
}

/// The windows of the app and what they share, as a part of `AppState`.
#[derive(Default)]
pub struct Windows {
    /// The state of every window that is open, the window that was
    /// opened first first.
    open: RwLock<Vec<Arc<WindowState>>>,
    /// How many windows the app has opened since it started.
    opened: Mutex<u64>,
    /// The questions about changes that are not saved which a window has
    /// been asked and has not answered (see `settle`).
    asks: Mutex<Vec<Ask>>,
    /// True from the moment the app was told to end. The windows that are
    /// closed after that stay in `windows.json`, so that the next start
    /// opens them again.
    ending: AtomicBool,
    /// Held while `windows.json` is written, so that two threads do not
    /// write it at the same time and leave the older list in it.
    saving: Mutex<()>,
    /// The threads that end what ran for a window that was closed (see
    /// `closed`). The app waits for them when it ends, so that none of
    /// those programs is left running (see `end_all`).
    closing: Mutex<Vec<std::thread::JoinHandle<()>>>,
}

/// A question about changes that are not saved which the window `label`
/// was asked. `answer` gives the answer to the `settle` that waits for it.
struct Ask {
    token: String,
    label: String,
    answer: oneshot::Sender<bool>,
}

/// What the event `UNSAVED_ASKED` carries. `token` names the question for
/// the answer. `lost` is the sentence that says what happens to the
/// changes, when it is not the usual one.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct UnsavedAsk {
    token: String,
    lost: Option<String>,
}

impl Windows {
    /// The state of every open window, the window that was opened first
    /// first.
    pub fn all(&self) -> Vec<Arc<WindowState>> {
        self.open
            .read()
            .expect("the windows lock is not poisoned")
            .clone()
    }

    /// The state of the window `label`, or the error for a window that is
    /// closed.
    pub fn of(&self, label: &str) -> Result<Arc<WindowState>> {
        self.all()
            .into_iter()
            .find(|window| window.label == label)
            .ok_or_else(|| AppError::new("no_window", "The window is closed."))
    }

    /// Adds the state of a new window, which opens `start` when its
    /// interface starts, and returns it. `session` makes the session of the
    /// window from the label of the window.
    fn add(
        &self,
        start: Option<String>,
        layout: Layout,
        session: impl FnOnce(&str) -> Arc<Session>,
    ) -> Arc<WindowState> {
        let mut opened =
            self.opened.lock().expect("the count lock is not poisoned");
        *opened += 1;
        let label = if *opened == 1 {
            FIRST_LABEL.to_string()
        } else {
            format!("window-{}", *opened)
        };
        let session = session(&label);
        let window =
            Arc::new(WindowState::new(label, *opened, session, start, layout));
        self.open
            .write()
            .expect("the windows lock is not poisoned")
            .push(Arc::clone(&window));
        window
    }

    /// Takes the state of the window `label` out of the open windows and
    /// returns it, with whether another window is still open.
    fn remove(&self, label: &str) -> Option<(Arc<WindowState>, bool)> {
        let mut open =
            self.open.write().expect("the windows lock is not poisoned");
        let at = open.iter().position(|window| window.label == label)?;
        let window = open.remove(at);
        Some((window, !open.is_empty()))
    }
}

/// The state of the window a command was called from.
pub fn of(window: &WebviewWindow) -> Result<Arc<WindowState>> {
    window.state::<AppState>().windows.of(window.label())
}

/// Sends the event `event` to the interface of the window `label`, and to
/// no other window. A send fails when the window is gone. There is then
/// nobody to tell.
pub fn tell<S: Serialize + Clone>(
    app: &AppHandle,
    label: &str,
    event: &str,
    payload: S,
) {
    let _ = app.emit_to(label, event, payload);
}

/// Opens a new window. With `start`, the interface of the window opens
/// that folder when it starts. Without it, the window shows the welcome
/// screen. `layout` is how its panels are laid out.
///
/// The window is made like the window in `tauri.conf.json`, and placed a
/// little to the right of and below the window in front, if there is one.
///
/// This must not be called from a command that is not `async`, because
/// making a window there does not return on Windows.
pub fn open(
    app: &AppHandle,
    start: Option<String>,
    layout: Layout,
) -> Result<()> {
    let state = app.state::<AppState>();
    let front = front_window(app);
    let window = state.windows.add(start, layout, |label| {
        let validator = state.jobs.validator(app, label);
        let teller = app.clone();
        let label = label.to_string();
        let tell_window = move |event: &Event| {
            tell(&teller, &label, event.name(), event);
        };
        Session::new(
            Arc::clone(&state.shared),
            Arc::new(tell_window),
            validator,
        )
    });
    let made = build(app, &window.label, front.as_ref());
    if let Err(error) = made {
        state.windows.remove(&window.label);
        return Err(AppError::new(
            "window_failed",
            "Could not open a new window.",
        )
        .with_detail(error));
    }
    Ok(())
}

/// Makes the window `label` and its webview.
fn build(
    app: &AppHandle,
    label: &str,
    front: Option<&WebviewWindow>,
) -> tauri::Result<()> {
    let Some(first) = app.config().app.windows.first() else {
        return Err(tauri::Error::WindowNotFound);
    };
    let mut config = first.clone();
    config.label = label.to_string();
    if let Some((x, y)) = front.and_then(place_beside) {
        config.x = Some(x);
        config.y = Some(y);
    }
    tauri::WebviewWindowBuilder::from_config(app, &config)?.build()?;
    Ok(())
}

/// Where a new window is placed so that it does not cover `front`
/// exactly: `NEW_WINDOW_OFFSET` to the right of and below it, in points.
fn place_beside(front: &WebviewWindow) -> Option<(f64, f64)> {
    let at = front.outer_position().ok()?;
    let scale = front.scale_factor().ok()?;
    let x = f64::from(at.x) / scale + NEW_WINDOW_OFFSET;
    let y = f64::from(at.y) / scale + NEW_WINDOW_OFFSET;
    Some((x, y))
}

/// The window a new window is placed beside, and whose layout a new window
/// starts with: the window that has the keyboard focus. When none has it,
/// the window that was opened last.
fn front_window(app: &AppHandle) -> Option<WebviewWindow> {
    let windows = app.webview_windows();
    let focused = windows
        .values()
        .find(|window| window.is_focused().unwrap_or(false));
    if let Some(focused) = focused {
        return Some(focused.clone());
    }
    let last = app.state::<AppState>().windows.all().pop()?;
    windows.get(&last.label).cloned()
}

/// The layout a new window starts with: the layout of the window in
/// front. Without a window, the layout in the settings, which is the
/// layout a window saved last.
fn layout_for_new(app: &AppHandle) -> Layout {
    let state = app.state::<AppState>();
    let front = front_window(app)
        .and_then(|window| state.windows.of(window.label()).ok());
    match front {
        Some(front) => front.layout(),
        None => state.settings().layout,
    }
}

/// Opens a new window that shows the welcome screen. The window is made on
/// a thread of its own, so this can be called from any thread.
pub fn open_empty(app: &AppHandle) {
    let app = app.clone();
    std::thread::spawn(move || {
        let layout = layout_for_new(&app);
        // A window that cannot be made leaves the app as it was. There is
        // no window to show the error in.
        let _ = open(&app, None, layout);
    });
}

/// Shows the folder at `path` in a window: brings the window to the front
/// that has the folder open, or opens a new window for the folder when no
/// window has it. The window is made on a thread of its own, so this can
/// be called from any thread.
pub fn show_folder(app: &AppHandle, path: PathBuf) {
    let app = app.clone();
    std::thread::spawn(move || {
        if focus_folder(&app, &path, None) {
            return;
        }
        let layout = layout_for_new(&app);
        let start = Some(path.to_string_lossy().into_owned());
        let _ = open(&app, start, layout);
    });
}

/// Brings the window to the front that has the folder at `path` open, or
/// that was opened for it and has not opened it yet. The window `except`
/// is not looked at. Returns whether there is such a window.
pub fn focus_folder(
    app: &AppHandle,
    path: &Path,
    except: Option<&str>,
) -> bool {
    // An address is compared as it is. Only the remote machine knows whether
    // two paths lead to the same folder there.
    let resolved = |folder: &str| {
        if Address::parse(folder).is_some() {
            return Some(PathBuf::from(folder));
        }
        std::fs::canonicalize(folder).ok()
    };
    let Some(wanted) = resolved(&path.to_string_lossy()) else {
        return false;
    };
    let state = app.state::<AppState>();
    let having = state.windows.all().into_iter().find(|window| {
        let other = except != Some(window.label.as_str());
        let same = window
            .start_folder()
            .and_then(|folder| resolved(&folder))
            .is_some_and(|folder| folder == wanted);
        other && same
    });
    let Some(having) = having else {
        return false;
    };
    if let Some(window) = app.get_webview_window(&having.label) {
        focus(&window);
    }
    true
}

/// Brings `window` to the front and gives it the keyboard focus, also
/// when it is minimised or hidden.
fn focus(window: &WebviewWindow) {
    let _ = window.unminimize();
    let _ = window.show();
    let _ = window.set_focus();
}

/// Opens the windows the app starts with.
///   - The windows that had a folder open when the app last stopped are
///     opened again, each with its folder and its layout.
///   - A folder that was named on the command line is opened in a window
///     of its own, unless one of those windows has it.
///   - When that gives no window, one window with the welcome screen is
///     opened.
pub fn open_saved(app: &AppHandle) -> Result<()> {
    let state = app.state::<AppState>();
    let layout = state.settings().layout;
    let mut windows =
        settings::saved_windows(&state.shared.config_dir, &layout);
    let here = std::env::current_dir().unwrap_or_default();
    if let Some(folder) = folder_argument(std::env::args().skip(1), &here) {
        let folder = folder.to_string_lossy().into_owned();
        if !windows.iter().any(|window| window.folder == folder) {
            windows.push(SavedWindow {
                folder,
                layout: layout.clone(),
            });
        }
    }
    if windows.is_empty() {
        return open(app, None, layout);
    }
    for window in windows {
        open(app, Some(window.folder), window.layout)?;
    }
    Ok(())
}

/// The folder that the arguments of a start of the app name: the first
/// argument that is the path of a folder, as the operating system
/// resolves it. A path that does not start at the root is read from the
/// folder `from`, which is the folder the app was started in. Other
/// arguments are not looked at.
pub fn folder_argument(
    arguments: impl Iterator<Item = String>,
    from: &Path,
) -> Option<PathBuf> {
    arguments
        .filter_map(|argument| std::fs::canonicalize(from.join(argument)).ok())
        .find(|path| path.is_dir())
}

/// True when a second start of the app is passed on to the app that is
/// running (see `started_again`). That is not done in two cases:
///   - In a build for development, so that a developer can run the app
///     they are working on beside the app they have installed.
///   - During the self-check, which must run in a process of its own.
pub fn single_instance() -> bool {
    let for_development = cfg!(debug_assertions);
    let in_selfcheck = std::env::var_os("CODJIVA_SELFCHECK").is_some();
    !for_development && !in_selfcheck
}

/// The app was started again while it is running. `arguments` are the
/// arguments of that start, the path of the program first, and `from` is
/// the folder it was started in. The process of that start has ended.
///   - With a folder among the arguments, that folder is shown: the window
///     that has it open is brought to the front, or a new window opens it.
///   - Without one, a new window with the welcome screen is opened on
///     Windows and Linux, where starting the app again is how the user
///     asks for another window from the taskbar or the launcher.
///   - Without one on macOS, the window in front is brought to the front,
///     as a click on the icon in the Dock does. A window with the welcome
///     screen is opened when no window is open.
pub fn started_again(app: &AppHandle, arguments: Vec<String>, from: &str) {
    let folder =
        folder_argument(arguments.into_iter().skip(1), Path::new(from));
    if let Some(folder) = folder {
        return show_folder(app, folder);
    }
    if cfg!(target_os = "macos") {
        reopen(app, false);
    } else {
        open_empty(app);
    }
}

/// Writes the windows that have a folder to `windows.json`, the window
/// that was opened first first. This writes a file, so it is called on a
/// background thread.
pub fn save_list(state: &AppState) {
    let _saving = state
        .windows
        .saving
        .lock()
        .expect("the saving lock is not poisoned");
    let mut open = state.windows.all();
    open.sort_by_key(|window| window.order);
    let list: Vec<SavedWindow> =
        open.iter().filter_map(|window| window.saved()).collect();
    // The list is a convenience for the next start. Failing to write it
    // must not stop what the user is doing.
    let _ = settings::remember_windows(&state.shared.config_dir, &list);
}

/// The window `label` was closed. What runs for its folder is ended on a
/// thread of its own, because that waits for programs to end.
///
/// The window is taken out of `windows.json`, so that the next start does
/// not open it, in every case but two:
///   - It was the last window. Its folder is then the one the next start
///     opens.
///   - The app is ending. Every window that is open then is opened again
///     by the next start.
pub fn closed(app: &AppHandle, label: &str) {
    let state = app.state::<AppState>();
    let Some((window, others_open)) = state.windows.remove(label) else {
        return;
    };
    state
        .windows
        .asks
        .lock()
        .expect("the asks lock is not poisoned")
        .retain(|ask| ask.label != label);
    window.session.stop_agents();
    remote::left(app, &window);
    let ending = state.windows.ending.load(Ordering::SeqCst);
    let saver = app.clone();
    let thread = std::thread::spawn(move || {
        window.session.close_folder();
        if others_open && !ending {
            save_list(&saver.state::<AppState>());
        }
    });
    let mut closing = state
        .windows
        .closing
        .lock()
        .expect("the closing lock is not poisoned");
    closing.retain(|thread| !thread.is_finished());
    closing.push(thread);
}

/// The app ends. What runs for the folder of every open window is ended,
/// and the threads that do the same for the windows that were closed
/// before are waited for.
pub fn end_all(app: &AppHandle) {
    let state = app.state::<AppState>();
    for window in state.windows.all() {
        window.session.end_programs();
    }
    remote::end_all(app);
    let closing = std::mem::take(
        &mut *state
            .windows
            .closing
            .lock()
            .expect("the closing lock is not poisoned"),
    );
    for thread in closing {
        let _ = thread.join();
    }
}

/// The user clicked the icon of the app in the Dock of macOS.
///   - With no window open, a window with the welcome screen is opened.
///   - With windows that are all minimised or hidden, the window that was
///     opened last is brought to the front.
///   - With a window on screen, nothing is done, because macOS brings the
///     app to the front by itself.
pub fn reopen(app: &AppHandle, has_visible_windows: bool) {
    if has_visible_windows {
        return;
    }
    match front_window(app) {
        Some(window) => focus(&window),
        None => open_empty(app),
    }
}

/// Asks the interface of the window `label` what to do with its changes
/// that are not saved, and returns whether the thing that would lose them
/// may go on. `lost` is the sentence of the question that says what
/// happens to the changes, when it is not the usual one.
///   - A window without such changes is not asked, and the answer is true.
///   - The answer is true when the user saved the changes or chose to
///     drop them.
///   - The answer is false when the user chose "Cancel", when a file
///     could not be saved, and when the window was closed meanwhile.
///
/// The window is brought to the front first, so that the user sees which
/// window asks.
async fn settle(app: &AppHandle, label: &str, lost: Option<String>) -> bool {
    let state = app.state::<AppState>();
    let Ok(window) = state.windows.of(label) else {
        return true;
    };
    if !window.unsaved.load(Ordering::SeqCst) {
        return true;
    }
    let token = codjiva_core::jobs::new_job_id();
    let (answer, answered) = oneshot::channel();
    state
        .windows
        .asks
        .lock()
        .expect("the asks lock is not poisoned")
        .push(Ask {
            token: token.clone(),
            label: label.to_string(),
            answer,
        });
    if let Some(shown) = app.get_webview_window(label) {
        focus(&shown);
    }
    tell(app, label, UNSAVED_ASKED, UnsavedAsk { token, lost });
    answered.await.unwrap_or(false)
}

/// The user asked to close the window `label` while its interface holds
/// changes that are not saved. The window is closed once the user has
/// saved the changes or chosen to drop them, and stays open otherwise.
pub fn close_after_asking(app: &AppHandle, label: &str) {
    let app = app.clone();
    let label = label.to_string();
    tauri::async_runtime::spawn(async move {
        if !settle(&app, &label, None).await {
            return;
        }
        if let Some(window) = app.get_webview_window(&label) {
            // `destroy` closes the window without asking again.
            let _ = window.destroy();
        }
    });
}

/// True when the interface of the window `label` holds changes that are
/// not saved.
pub fn has_unsaved(app: &AppHandle, label: &str) -> bool {
    app.state::<AppState>()
        .windows
        .of(label)
        .is_ok_and(|window| window.unsaved.load(Ordering::SeqCst))
}

/// Asks every window but `except` about its changes that are not saved,
/// one window after the other, and returns whether all of them may be
/// lost (see `settle`). The windows after one that answers false are not
/// asked.
async fn settle_all(
    app: &AppHandle,
    except: Option<&str>,
    lost: Option<String>,
) -> bool {
    let labels: Vec<String> = app
        .state::<AppState>()
        .windows
        .all()
        .into_iter()
        .map(|window| window.label.clone())
        .filter(|label| except != Some(label.as_str()))
        .collect();
    for label in labels {
        if !settle(app, &label, lost.clone()).await {
            return false;
        }
    }
    true
}

/// Ends the app, as "Quit" in the menu bar of macOS asks for. Every
/// window with changes that are not saved asks the user about them first,
/// and the app keeps running when the user answers "Cancel" in one of
/// them.
pub fn quit(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        if settle_all(&app, None, None).await {
            app.exit(0);
        }
    });
}

/// True when the app may end at once: it is ending already, or no window
/// holds changes that are not saved.
#[cfg(target_os = "macos")]
pub fn may_end(app: &AppHandle) -> bool {
    let state = app.state::<AppState>();
    let ending = state.windows.ending.load(Ordering::SeqCst);
    let unsaved = state
        .windows
        .all()
        .iter()
        .any(|window| window.unsaved.load(Ordering::SeqCst));
    ending || !unsaved
}

/// Records that the app is ending (see `Windows::ending`).
pub fn ending(app: &AppHandle) {
    app.state::<AppState>()
        .windows
        .ending
        .store(true, Ordering::SeqCst);
}

/// The interface of a window says whether it holds changes of files that
/// are not saved. While it does, the window is not closed and the app
/// does not quit before the user was asked about them (see `settle`). The
/// command only stores a flag.
#[tauri::command]
pub fn unsaved_set(unsaved: bool, window: WebviewWindow) {
    if let Ok(window) = of(&window) {
        window.unsaved.store(unsaved, Ordering::SeqCst);
    }
}

/// The answer of the interface to the question `token` of the event
/// `UNSAVED_ASKED`. `go_on` is true when the user saved the changes or
/// chose to drop them, and false when the changes must be kept.
#[tauri::command]
pub fn unsaved_settled(
    token: String,
    go_on: bool,
    state: tauri::State<'_, AppState>,
) {
    let mut asks = state
        .windows
        .asks
        .lock()
        .expect("the asks lock is not poisoned");
    let Some(at) = asks.iter().position(|ask| ask.token == token) else {
        return;
    };
    let ask = asks.remove(at);
    let _ = ask.answer.send(go_on);
}

/// Asks every other window about its changes that are not saved, before
/// the window that calls this ends the app, as it does to install an
/// update or to restart after one. Returns whether the app may end (see
/// `settle_all`). `lost` is the sentence of the question that says what
/// happens to the changes.
#[tauri::command]
pub async fn unsaved_settle_others(
    lost: Option<String>,
    window: WebviewWindow,
) -> Result<bool> {
    let app = window.app_handle().clone();
    Ok(settle_all(&app, Some(window.label()), lost).await)
}

/// Opens a new window that shows the welcome screen, with the layout of
/// the window in front.
#[tauri::command]
pub async fn window_new(app: AppHandle) -> Result<()> {
    tauri::async_runtime::spawn_blocking(move || {
        let layout = layout_for_new(&app);
        open(&app, None, layout)
    })
    .await
    .map_err(|e| AppError::new("failed", e.to_string()))?
}

/// Brings the window to the front that has the folder at `path` open, when
/// that is another window than the one that asks. Returns whether there
/// is such a window. The interface calls this before it opens a folder,
/// and does not open the folder when the answer is true.
#[tauri::command]
pub async fn workspace_focus(
    path: String,
    window: WebviewWindow,
) -> Result<bool> {
    tauri::async_runtime::spawn_blocking(move || {
        let app = window.app_handle();
        Ok(focus_folder(app, Path::new(&path), Some(window.label())))
    })
    .await
    .map_err(|e| AppError::new("failed", e.to_string()))?
}

/// The settings for the interface of the window `window`: the settings all
/// windows share, with the layout of that window.
pub fn settings_of(state: &AppState, window: &WindowState) -> Settings {
    Settings {
        layout: window.layout(),
        ..state.settings()
    }
}

/// Tells every window but `from` that the settings changed, each with the
/// settings as `settings_of` gives them for that window.
pub fn tell_settings(app: &AppHandle, from: &str) {
    let state = app.state::<AppState>();
    for window in state.windows.all() {
        if window.label != from {
            let settings = settings_of(&state, &window);
            tell(app, &window.label, SETTINGS_CHANGED, settings);
        }
    }
}

/// The ids of the items this file adds to the menu bar of macOS.
#[cfg(target_os = "macos")]
mod item {
    pub const NEW_WINDOW: &str = "new-window";
    pub const OPEN_FOLDER: &str = "open-folder";
    pub const OPEN_REMOTE: &str = "open-remote";
    pub const RELOAD: &str = "reload";
    pub const QUIT: &str = "quit";
}

/// The menu bar on macOS: the menu Tauri makes by default, with these
/// changes.
///   - "New Window" and "Open Folder…" are the first items of its File
///     menu.
///   - "Reload Window" is the first item of its View menu.
///   - "Quit" of the menu with the name of the app is an item of this
///     file. The item Tauri makes ends the app at once, so the windows
///     could not ask about changes that are not saved (see `quit`).
///
/// Windows and Linux have no menu bar. A new window is opened there with
/// the button in the title bar or with Ctrl+Shift+N, and a folder with
/// the button in the title bar or with Ctrl+O. Ctrl+Shift+R reloads the
/// window.
#[cfg(target_os = "macos")]
pub fn menu_bar(
    handle: &AppHandle,
) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    use tauri::menu::{Menu, MenuItem, MenuItemKind, PredefinedMenuItem};
    let menu = Menu::default(handle)?;
    let submenus: Vec<_> = menu
        .items()?
        .into_iter()
        .filter_map(|item| match item {
            MenuItemKind::Submenu(submenu) => Some(submenu),
            _ => None,
        })
        .collect();
    // The first menu of the menu bar is the one with the name of the app.
    // Its last item is "Quit".
    if let Some(app_menu) = submenus.first() {
        if let Some(MenuItemKind::Predefined(quit)) = app_menu.items()?.pop() {
            app_menu.remove(&quit)?;
        }
        let name = &handle.package_info().name;
        let quit = MenuItem::with_id(
            handle,
            item::QUIT,
            format!("Quit {name}"),
            true,
            Some("CmdOrCtrl+Q"),
        )?;
        app_menu.append(&quit)?;
    }
    for submenu in &submenus {
        if submenu.text()? == "View" {
            let reload = MenuItem::with_id(
                handle,
                item::RELOAD,
                "Reload Window",
                true,
                Some("CmdOrCtrl+R"),
            )?;
            let line = PredefinedMenuItem::separator(handle)?;
            submenu.prepend_items(&[&reload, &line])?;
        }

        if submenu.text()? != "File" {
            continue;
        }
        let new_window = MenuItem::with_id(
            handle,
            item::NEW_WINDOW,
            "New Window",
            true,
            Some("CmdOrCtrl+Shift+N"),
        )?;
        let open_folder = MenuItem::with_id(
            handle,
            item::OPEN_FOLDER,
            "Open Folder…",
            true,
            Some("CmdOrCtrl+O"),
        )?;
        let open_remote = MenuItem::with_id(
            handle,
            item::OPEN_REMOTE,
            "Open Remote Folder…",
            true,
            None::<&str>,
        )?;
        let line = PredefinedMenuItem::separator(handle)?;
        submenu.prepend_items(&[
            &new_window,
            &open_folder,
            &open_remote,
            &line,
        ])?;
    }
    Ok(menu)
}

/// Does what the item `id` of the menu bar of macOS stands for.
#[cfg(target_os = "macos")]
pub fn on_menu(app: &AppHandle, id: &str) {
    match id {
        item::NEW_WINDOW => open_empty(app),
        item::OPEN_FOLDER => open_folder_asked(app),
        item::OPEN_REMOTE => open_remote_asked(app),
        item::RELOAD => {
            if let Some(front) = front_window(app) {
                tell(app, front.label(), MENU_RELOAD, ());
            }
        }
        item::QUIT => quit(app),
        _ => {}
    }
}

/// The user chose "Open Folder…" in the menu bar of macOS.
///   - With a window open, the interface of the window in front shows the
///     dialog that picks a folder, as it does for its own button.
///   - With no window open, the app shows that dialog itself, and opens a
///     window for the folder the user picks.
#[cfg(target_os = "macos")]
fn open_folder_asked(app: &AppHandle) {
    use tauri_plugin_dialog::DialogExt;
    if let Some(front) = front_window(app) {
        focus(&front);
        tell(app, front.label(), MENU_OPEN_FOLDER, ());
        return;
    }
    let opener = app.clone();
    app.dialog()
        .file()
        .set_title("Open folder")
        .pick_folder(move |picked| {
            let path = picked.and_then(|picked| picked.into_path().ok());
            if let Some(path) = path {
                show_folder(&opener, path);
            }
        });
}

/// The user chose "Open Remote Folder…" in the menu bar of macOS. The window
/// in front shows the dialog for it. With no window open, a window with the
/// welcome screen is opened, which has a button for that dialog.
#[cfg(target_os = "macos")]
fn open_remote_asked(app: &AppHandle) {
    match front_window(app) {
        Some(front) => {
            focus(&front);
            tell(app, front.label(), MENU_OPEN_REMOTE, ());
        }
        None => open_empty(app),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use codjiva_session::Shared;

    fn layout(sidebar_width: u32) -> Layout {
        Layout {
            sidebar_width,
            ..Layout::default()
        }
    }

    /// Fails every self-test, because the tests have no window to run it in.
    struct NoWindow;

    #[async_trait::async_trait]
    impl codjiva_core::jobs::Validator for NoWindow {
        async fn validate(&self, _: &str, _: u32) -> Result<serde_json::Value> {
            Err(AppError::new("no_window", "There is no window."))
        }
    }

    /// Adds a window whose session tells nobody anything.
    fn add(
        windows: &Windows,
        start: Option<String>,
        layout: Layout,
    ) -> Arc<WindowState> {
        windows.add(start, layout, |_| {
            let shared = Shared::new(
                PathBuf::new(),
                Settings::default(),
                Box::new(|_| Vec::new()),
            );
            Session::new(shared, Arc::new(|_| {}), Arc::new(NoWindow))
        })
    }

    #[test]
    fn windows_get_labels_in_the_order_they_are_opened() {
        let windows = Windows::default();
        let first = add(&windows, None, layout(280));
        let second = add(&windows, Some("/code/shop".into()), layout(300));
        assert_eq!(first.label, FIRST_LABEL);
        assert_eq!(second.label, "window-2");
        assert_eq!(windows.of("window-2").unwrap().layout(), layout(300));
        assert!(windows.of("window-3").is_err());

        // A label is not given again after its window was closed.
        let (closed, others_open) = windows.remove(FIRST_LABEL).unwrap();
        assert_eq!(closed.label, FIRST_LABEL);
        assert!(others_open);
        assert_eq!(add(&windows, None, layout(280)).label, "window-3");

        // Closing the last window says that no other window is open.
        windows.remove("window-3").unwrap();
        let (_, others_open) = windows.remove("window-2").unwrap();
        assert!(!others_open);
        assert!(windows.remove("window-2").is_none());
    }

    #[test]
    fn a_window_is_saved_with_the_folder_it_was_opened_for() {
        let windows = Windows::default();
        let empty = add(&windows, None, layout(280));
        let shop = add(&windows, Some("/code/shop".into()), layout(300));
        assert_eq!(empty.saved(), None);
        assert_eq!(
            shop.saved(),
            Some(SavedWindow {
                folder: "/code/shop".into(),
                layout: layout(300),
            })
        );

        // The layout that is saved is the one the window has now.
        assert!(shop.set_layout(&layout(410)));
        assert!(!shop.set_layout(&layout(410)));
        assert_eq!(shop.saved().unwrap().layout, layout(410));

        // A window whose interface closed its folder has no folder to
        // open at the next start.
        shop.started();
        assert_eq!(shop.saved(), None);
    }

    #[test]
    fn the_first_argument_that_is_a_folder_is_the_folder_to_open() {
        let dir = tempfile::tempdir().unwrap();
        let folder = dir.path().join("shop");
        let file = dir.path().join("notes.txt");
        std::fs::create_dir_all(&folder).unwrap();
        std::fs::write(&file, "").unwrap();
        let arguments = |list: &[&Path]| {
            list.iter()
                .map(|path| path.to_string_lossy().into_owned())
                .collect::<Vec<_>>()
                .into_iter()
        };
        let resolved = std::fs::canonicalize(&folder).unwrap();

        let elsewhere = Path::new("/");
        assert_eq!(folder_argument(arguments(&[]), elsewhere), None);
        assert_eq!(folder_argument(arguments(&[&file]), elsewhere), None);
        assert_eq!(
            folder_argument(
                arguments(&[Path::new("--flag"), &file, &folder]),
                elsewhere
            ),
            Some(resolved.clone())
        );

        // A path that does not start at the root is read from the folder
        // the app was started in.
        assert_eq!(
            folder_argument(arguments(&[Path::new("shop")]), dir.path()),
            Some(resolved)
        );
        assert_eq!(
            folder_argument(arguments(&[Path::new("shop")]), elsewhere),
            None
        );
    }
}
