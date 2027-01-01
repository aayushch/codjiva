//! Folders on remote machines.
//!
//! A window that shows a folder of a remote machine calls the commands of the
//! interface on that machine: `remote_call` passes a call on, and its answer
//! and its reports come back (see `codjiva_remote::machine`). The interface
//! decides which commands are passed on (see `ui/src/lib/ipc/tauri.ts`). A
//! window that shows a folder of the user's own disk never comes here.
//!
//! The windows that show folders of the same machine share its connection.
//! The connection is closed when none of them is left.

mod askpass;
mod helpers;

pub use askpass::answered_ssh;

use crate::windows::{self, WindowState};
use crate::AppState;
use askpass::{Ask, Askpasses, Question};
use codjiva_core::address::Address;
use codjiva_core::agents::api::catalog;
use codjiva_core::agents::api::relay::{ModelRequest, OfferedProvider, Relay};
use codjiva_core::error::{AppError, Result};
use codjiva_core::jobs::new_job_id;
use codjiva_core::settings;
use codjiva_remote::machine::{Machine, Owner, Sink, Status};
use codjiva_remote::message::{Part, Told};
use codjiva_remote::ssh::{self, Failure};
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;
use tauri::ipc::{Channel, InvokeResponseBody, JavaScriptChannelId};
use tauri::{AppHandle, Manager, WebviewWindow};
use tokio::sync::oneshot;

/// The event that tells a window what the connection to its machine does. Its
/// payload is a `Status`.
const STATUS: &str = "remote-status";

/// The event that shows a question of `ssh` in a window. Its payload is an
/// `Asked`. The interface answers with the command `remote_answer`.
const ASKED: &str = "remote-asked";

/// The event that takes a question back, because `ssh` does not wait for the
/// answer any more. Its payload is the token of the question.
const ASK_DROPPED: &str = "remote-ask-dropped";

/// How long the app waits until a machine has taken over something it was
/// told. A machine that takes longer gets it later.
const TOLD_WAIT: Duration = Duration::from_secs(5);

/// How long the end of the app waits for the remote machines.
const END_WAIT: Duration = Duration::from_secs(3);

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Asked {
    token: String,
    text: String,
    /// See `Question::kind`.
    kind: String,
}

/// The folder of a remote machine that a window shows.
pub struct RemoteFolder {
    pub machine: Arc<Machine>,
    pub address: Address,
}

/// What a window needs to know of a folder of a remote machine that was
/// opened, beside what it needs to know of every folder.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenedThere {
    #[serde(flatten)]
    opened: Value,
    machine: String,
    /// The text that opens the folder again, such as
    /// `ssh://build-server/home/ada/shop`.
    address: String,
    status: Status,
}

/// The machines that are connected, and the questions the user was asked.
pub struct Remotes {
    /// The name the folder of the program on each machine has. It is another
    /// one for every start of the app, so that two running apps do not take
    /// each other's program.
    run: String,
    machines: Mutex<HashMap<String, Arc<Machine>>>,
    /// The questions that wait for an answer, by their tokens.
    questions: Mutex<HashMap<String, oneshot::Sender<Option<String>>>>,
    askpasses: Mutex<Option<Arc<Askpasses>>>,
    /// The conversations with models that agents on the machines have.
    relay: Relay,
}

impl Default for Remotes {
    fn default() -> Remotes {
        Remotes {
            run: new_job_id(),
            machines: Mutex::default(),
            questions: Mutex::default(),
            askpasses: Mutex::default(),
            relay: Relay::default(),
        }
    }
}

impl Remotes {
    fn machines(&self) -> MutexGuard<'_, HashMap<String, Arc<Machine>>> {
        self.machines
            .lock()
            .expect("the machines lock is not poisoned")
    }

    fn questions(
        &self,
    ) -> MutexGuard<'_, HashMap<String, oneshot::Sender<Option<String>>>> {
        self.questions
            .lock()
            .expect("the questions lock is not poisoned")
    }
}

/// Tells the windows of a machine what happens to it.
struct Windows(AppHandle);

impl Owner for Windows {
    fn status(&self, machine: &str, status: &Status) {
        let state = self.0.state::<AppState>();
        for window in state.windows.all() {
            if window.machine().is_some_and(|m| m.name == machine) {
                windows::tell(&self.0, &window.label, STATUS, status);
            }
        }
        // A change of the settings or the syntaxes while there was no
        // connection was not told. The first connection is told by `connect`.
        let windows = state.windows.all();
        let is_used = windows
            .iter()
            .any(|window| window.machine().is_some_and(|m| m.name == machine));
        if is_used && matches!(status, Status::Connected { .. }) {
            tell_all(&self.0, |state, machine| {
                send_settings(state, machine);
                send_syntaxes(state, machine);
            });
        }
    }

    fn told(&self, machine: &str, told: Told) {
        match told.event.as_str() {
            "helper-model" => {
                let asked = serde_json::from_value(told.payload);
                if let Ok(asked) = asked {
                    let work =
                        ask_model(self.0.clone(), machine.to_string(), asked);
                    tauri::async_runtime::spawn(work);
                }
            }
            "helper-model-over" => {
                let state = self.0.state::<AppState>();
                let conversation = told.payload.as_str().unwrap_or_default();
                state.remotes.relay.forget(conversation);
            }
            event => {
                windows::tell(&self.0, &told.window, event, told.payload);
            }
        }
    }
}

/// Calls a command on `machine` and waits for its answer, but not longer than
/// `TOLD_WAIT`. It must not be called on a thread of the connection.
fn tell_machine(machine: &Machine, command: &str, args: Value) {
    let answer = ask_machine(machine, "", command, args);
    let _ = tauri::async_runtime::block_on(async {
        tokio::time::timeout(TOLD_WAIT, answer).await
    });
}

/// The providers of models that the user has set up with a key. A remote
/// machine learns their names and never the keys.
fn offered_providers(state: &AppState) -> Vec<OfferedProvider> {
    let settings = state.settings();
    let keys = &state.jobs.keys;
    let offered = catalog::backends(&settings, keys).into_iter();
    offered
        .map(|backend| backend.info())
        .map(|info| {
            let provider = catalog::spec(&info.id)
                .and_then(|spec| catalog::provider(spec, &settings, keys));
            let price = provider.ok().and_then(|provider| provider.price());
            OfferedProvider { info, price }
        })
        .collect()
}

/// Sends the settings that the program on `machine` needs. Reading the keys
/// can make the operating system ask the user for permission.
fn send_settings(state: &AppState, machine: &Machine) {
    let settings = state.settings();
    let args = json!({
        "keepSeconds": u64::from(settings.remote_keep_hours) * 60 * 60,
        "settings": settings,
        "providers": offered_providers(state),
    });
    tell_machine(machine, "helper_settings", args);
}

/// Sends the syntaxes of the user and the list that says which log gets which
/// syntax. The program on the machine colours the logs there with them.
fn send_syntaxes(state: &AppState, machine: &Machine) {
    let Ok(entries) = std::fs::read_dir(state.shared.syntaxes.dir()) else {
        return;
    };
    let files: HashMap<String, String> = entries
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name().into_string().ok()?;
            Some((name, std::fs::read_to_string(entry.path()).ok()?))
        })
        .collect();
    tell_machine(machine, "helper_syntaxes", json!({ "files": files }));
}

/// Tells every machine something on a thread of its own.
fn tell_all(app: &AppHandle, tell: fn(&AppState, &Machine)) {
    let app = app.clone();
    std::thread::spawn(move || {
        let state = app.state::<AppState>();
        for machine in connected(&state) {
            tell(&state, &machine);
        }
    });
}

fn connected(state: &AppState) -> Vec<Arc<Machine>> {
    let machines = state.remotes.machines();
    let is_there = |machine: &&Arc<Machine>| {
        matches!(machine.status(), Status::Connected { .. })
    };
    machines.values().filter(is_there).cloned().collect()
}

/// The settings or the keys have changed.
pub fn settings_changed(app: &AppHandle) {
    tell_all(app, send_settings);
}

/// The syntaxes have changed. This waits until every machine has them.
pub fn syntaxes_changed(app: &AppHandle) {
    let state = app.state::<AppState>();
    for machine in connected(&state) {
        send_syntaxes(&state, &machine);
    }
}

/// A request to a model from the agent loop on a remote machine.
#[derive(serde::Deserialize)]
struct ModelAsked {
    token: String,
    request: ModelRequest,
}

/// Sends a request to a model with the user's key, and gives the reply to the
/// machine that asked.
async fn ask_model(app: AppHandle, machine: String, asked: ModelAsked) {
    let state = app.state::<AppState>();
    let with_key = app.clone();
    let id = asked.request.provider.clone();
    // Reading the key can make the operating system ask the user.
    let provider = off_main(move || {
        let state = with_key.state::<AppState>();
        let spec = catalog::spec(&id)?;
        catalog::provider(spec, &state.settings(), &state.jobs.keys)
    })
    .await;
    let reply = match provider {
        Ok(provider) => {
            let relay = &state.remotes.relay;
            relay.answer(asked.request, provider.as_ref()).await
        }
        Err(error) => Err(error),
    };
    let known = state.remotes.machines().get(&machine).cloned();
    if let Some(machine) = known {
        let args = json!({ "token": asked.token, "reply": reply });
        let nobody: Sink = Box::new(|_| {});
        machine.call("", "helper_model_answer", args, false, nobody);
    }
}

fn home() -> PathBuf {
    let variable = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
    PathBuf::from(std::env::var_os(variable).unwrap_or_default())
}

/// Shows a question of `ssh` in its window and waits for the answer. `gone`
/// returns when `ssh` does not wait for the answer any more, for example
/// because the security key it asked for was touched. The question is then
/// taken off the screen.
fn ask_user(
    app: &AppHandle,
    question: Question,
    gone: Box<dyn FnOnce() + Send>,
) -> Option<String> {
    let state = app.state::<AppState>();
    let token = new_job_id();
    let (answer, answered) = oneshot::channel();
    state.remotes.questions().insert(token.clone(), answer);
    let asked = Asked {
        token: token.clone(),
        text: question.text,
        kind: question.kind,
    };
    windows::tell(app, &question.window, ASKED, asked);
    let app = app.clone();
    std::thread::spawn(move || {
        gone();
        let state = app.state::<AppState>();
        let was_open = state.remotes.questions().remove(&token).is_some();
        if was_open {
            windows::tell(&app, &question.window, ASK_DROPPED, token);
        }
    });
    answered.blocking_recv().ok().flatten()
}

/// What `ssh` needs to ask the user in the window `window`.
fn askpass(app: &AppHandle, window: &str) -> Result<ssh::Askpass> {
    let state = app.state::<AppState>();
    let mut askpasses = state
        .remotes
        .askpasses
        .lock()
        .expect("the askpass lock is not poisoned");
    if askpasses.is_none() {
        let asker = app.clone();
        let ask: Ask =
            Arc::new(move |question, gone| ask_user(&asker, question, gone));
        *askpasses = Some(Arc::new(Askpasses::listen(ask)?));
    }
    let listening = askpasses.as_ref().expect("it was made above");
    listening.for_window(window)
}

/// The machine `name`, which is made when the app does not know it yet.
fn machine(app: &AppHandle, name: &str) -> Arc<Machine> {
    let state = app.state::<AppState>();
    let mut machines = state.remotes.machines();
    if let Some(machine) = machines.get(name) {
        return Arc::clone(machine);
    }
    let updater = app.config().plugins.0.get("updater");
    let key = updater.and_then(|updater| updater["pubkey"].as_str());
    let helpers = helpers::ReleasedHelpers {
        folder: state.shared.config_dir.join("helpers"),
        key: key.unwrap_or_default().to_string(),
        runtime: tauri::async_runtime::handle().inner().clone(),
    };
    // The self-check gives a program that stands in for `ssh`.
    let program = std::env::var_os("CODJIVA_SSH").unwrap_or("ssh".into());
    let machine = Machine::new(
        name.to_string(),
        PathBuf::from(program),
        state.remotes.run.clone(),
        Arc::new(helpers),
        Arc::new(Windows(app.clone())),
    );
    machines.insert(name.to_string(), Arc::clone(&machine));
    machine
}

/// Forgets the machine `name` when no window shows a folder of it.
fn forget_unused(app: &AppHandle, name: &str) {
    let state = app.state::<AppState>();
    let windows = state.windows.all();
    let is_used = windows
        .iter()
        .any(|window| window.machine().is_some_and(|m| m.name == name));
    if is_used {
        return;
    }
    let unused = state.remotes.machines().remove(name);
    if let Some(unused) = unused {
        unused.close();
    }
}

fn error_of(failure: Failure) -> AppError {
    let code = match failure {
        Failure::NeedsUser(_) => "remote_refused",
        Failure::Unreachable(_) => "remote_unreachable",
        Failure::Unusable(_) => "remote_unusable",
    };
    AppError::new(code, "Could not connect to the remote machine.")
        .with_detail(failure.text())
}

/// Connects to the machine `name`, and asks in the window `window` for what
/// `ssh` needs.
fn connect(app: &AppHandle, name: &str, window: &str) -> Result<Arc<Machine>> {
    let machine = machine(app, name);
    let askpass = askpass(app, window)?;
    if let Err(failure) = machine.connect(Some(&askpass)) {
        forget_unused(app, name);
        return Err(error_of(failure));
    }
    let state = app.state::<AppState>();
    send_settings(&state, &machine);
    send_syntaxes(&state, &machine);
    Ok(machine)
}

async fn off_main<T: Send + 'static>(
    work: impl FnOnce() -> Result<T> + Send + 'static,
) -> Result<T> {
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|error| AppError::new("failed", error.to_string()))?
}

/// Calls a command on `machine` and waits for its answer.
async fn ask_machine(
    machine: &Machine,
    window: &str,
    command: &str,
    args: Value,
) -> std::result::Result<Vec<u8>, Value> {
    let (answer, answered) = oneshot::channel();
    let answer = Mutex::new(Some(answer));
    let sink: Sink = Box::new(move |part| {
        let waiting = answer.lock().expect("the lock is not poisoned").take();
        if let Some(waiting) = waiting {
            let _ = waiting.send(part);
        }
    });
    machine.call(window, command, args, false, sink);
    match answered.await {
        Ok(Part::Answer(json)) => Ok(json),
        Ok(Part::Failed(json)) => Err(serde_json::from_slice(&json)
            .unwrap_or_else(|_| json!({ "code": "failed", "message": "" }))),
        _ => Err(json!({
            "code": "connection_lost",
            "message": format!("The connection to {} is gone.", machine.name),
        })),
    }
}

/// The error `value` of a remote machine as an error of the app.
fn app_error(value: Value) -> AppError {
    let text = |key: &str| value[key].as_str().unwrap_or_default().to_string();
    let error = AppError::new("remote_failed", text("message"));
    match value["detail"].as_str() {
        Some(detail) => error.with_detail(detail),
        None => error,
    }
}

/// Opens the folder at `address` in the window `win`.
pub async fn open(
    address: Address,
    window: WebviewWindow,
) -> Result<OpenedThere> {
    let app = window.app_handle().clone();
    let win = windows::of(&window)?;
    let label = win.label.clone();
    let (connecting, name) = (app.clone(), address.machine.clone());
    let machine = off_main(move || connect(&connecting, &name, &label)).await?;
    let args = json!({ "path": address.path });
    let opened =
        ask_machine(&machine, &win.label, "workspace_open", args).await;
    let opened = match opened {
        Ok(json) => json,
        Err(error) => {
            forget_unused(&app, &address.machine);
            return Err(app_error(error));
        }
    };
    let opened: Value = serde_json::from_slice(&opened).unwrap_or_default();
    off_main(move || {
        let state = app.state::<AppState>();
        // The path the machine gives has no links and no `..` in it.
        let address = Address {
            machine: address.machine,
            path: opened["root"].as_str().unwrap_or(&address.path).into(),
        };
        let folder = opened["name"].as_str().unwrap_or_default().to_string();
        let address_text = address.to_string();
        let _ = settings::remember_workspace(
            &state.shared.config_dir,
            &address_text,
            &folder,
        );
        win.session.close_folder();
        let machine_name = machine.name.clone();
        let status = machine.status();
        let before = win.show_remote(Some(RemoteFolder { machine, address }));
        leave(&app, &win, before, false);
        let title = format!("{folder} — {machine_name}");
        let _ = window.set_title(&crate::window_title(&title));
        win.started();
        windows::save_list(&state);
        Ok(OpenedThere {
            opened,
            machine: machine_name,
            address: address_text,
            status,
        })
    })
    .await
}

/// The window `win` does not show the folder `before` any more. With `ended`,
/// it shows no folder of that machine now, and what ran for it there is
/// ended. Without it, the window shows another folder of a remote machine.
fn leave(
    app: &AppHandle,
    win: &WindowState,
    before: Option<RemoteFolder>,
    ended: bool,
) {
    let Some(before) = before else {
        return;
    };
    let now = win.machine();
    let same = now.is_some_and(|now| Arc::ptr_eq(&now, &before.machine));
    if !ended && same {
        return;
    }
    let closed = close_window(&before.machine, &win.label);
    let app = app.clone();
    let name = before.machine.name.clone();
    // The connection is closed only after the machine knows that the window
    // is closed, so that its program does not wait for the app to come back.
    tauri::async_runtime::spawn(async move {
        let _ = tokio::time::timeout(TOLD_WAIT, closed).await;
        let _ = off_main(move || {
            forget_unused(&app, &name);
            Ok(())
        })
        .await;
    });
}

/// Ends what runs for the window `window` on `machine`. The receiver gets a
/// word when that has happened.
fn close_window(machine: &Machine, window: &str) -> oneshot::Receiver<()> {
    let (done, closed) = oneshot::channel();
    let done = Mutex::new(Some(done));
    let sink: Sink = Box::new(move |_| {
        let done = done.lock().expect("the lock is not poisoned").take();
        if let Some(done) = done {
            let _ = done.send(());
        }
    });
    machine.window_closed(window, sink);
    closed
}

/// The window `win` shows a folder of the user's own disk now, or none, or it
/// was closed.
pub fn left(app: &AppHandle, win: &WindowState) {
    let before = win.show_remote(None);
    leave(app, win, before, true);
}

/// The app ends. The program on every machine is told that no window needs it
/// any more, so that it ends too and does not wait for the app to come back.
/// A machine that does not answer within `END_WAIT` keeps its program for as
/// long as after a lost connection.
pub fn end_all(app: &AppHandle) {
    let state = app.state::<AppState>();
    let mut closing = Vec::new();
    for window in state.windows.all() {
        if let Some(before) = window.show_remote(None) {
            let closed = close_window(&before.machine, &window.label);
            let status = before.machine.status();
            if matches!(status, Status::Connected { .. }) {
                closing.push(closed);
            }
        }
    }
    let machines = std::mem::take(&mut *state.remotes.machines());
    tauri::async_runtime::block_on(async {
        let until = tokio::time::Instant::now() + END_WAIT;
        for closed in closing {
            let _ = tokio::time::timeout_at(until, closed).await;
        }
    });
    for machine in machines.into_values() {
        machine.close();
    }
}

/// The machines the ssh config of the user names.
#[tauri::command]
pub async fn remote_machines() -> Result<Vec<String>> {
    off_main(|| Ok(ssh::machines(&home()))).await
}

/// The folders in the folder `path` of the machine `machine`, for the dialog
/// that picks a folder. Without a `path`, the home folder of the user there.
/// The answer also has the address that opens the folder.
/// The machine is connected first, when it is not.
#[tauri::command]
pub async fn remote_folders(
    machine: String,
    path: Option<String>,
    window: WebviewWindow,
) -> std::result::Result<Value, Value> {
    let to_value = |error: AppError| json!(error);
    let app = window.app_handle().clone();
    let label = window.label().to_string();
    let connected = off_main(move || connect(&app, &machine, &label))
        .await
        .map_err(to_value)?;
    let args = json!({ "path": path });
    let json = ask_machine(&connected, "", "helper_folders", args).await?;
    let mut listed: Value = serde_json::from_slice(&json).unwrap_or_default();
    let address = Address {
        machine: connected.name.clone(),
        path: listed["path"].as_str().unwrap_or("/").to_string(),
    };
    listed["address"] = json!(address.to_string());
    Ok(listed)
}

/// The user closed the dialog that connects to `machine`. A connection that
/// is being made is stopped, and one that nobody needs is closed.
#[tauri::command]
pub async fn remote_dismiss(
    machine: String,
    window: WebviewWindow,
) -> Result<()> {
    let app = window.app_handle().clone();
    off_main(move || {
        let state = app.state::<AppState>();
        let known = state.remotes.machines().get(&machine).cloned();
        if let Some(known) = known {
            known.stop_connecting();
        }
        forget_unused(&app, &machine);
        Ok(())
    })
    .await
}

/// Connects the machine of the window again, and asks the user for what `ssh`
/// needs.
#[tauri::command]
pub async fn remote_reconnect(window: WebviewWindow) -> Result<()> {
    let app = window.app_handle().clone();
    off_main(move || {
        let win = windows::of(&window)?;
        let Some(machine) = win.machine() else {
            return Ok(());
        };
        let askpass = askpass(&app, &win.label)?;
        machine.connect(Some(&askpass)).map_err(error_of)
    })
    .await
}

/// The answer of the user to the question `token` of `ssh`. Without an
/// `answer`, the user closed the question.
#[tauri::command]
pub async fn remote_answer(
    token: String,
    answer: Option<String>,
    window: WebviewWindow,
) -> Result<()> {
    let state = window.state::<AppState>();
    let waiting = state.remotes.questions().remove(&token);
    if let Some(waiting) = waiting {
        let _ = waiting.send(answer);
    }
    Ok(())
}

/// The last report of what the command `command` started, when it is gone with
/// the connection. The interface then shows a job as failed and a terminal as
/// ended.
fn end_of(command: &str, last: &Part) -> Option<Value> {
    let Part::Failed(json) = last else {
        return None;
    };
    let error: Value = serde_json::from_slice(json).unwrap_or_default();
    match command {
        "job_start" => Some(json!({
            "type": "failed",
            "code": error["code"],
            "message": error["message"],
        })),
        "terminal_open" => Some(json!({ "exit": null })),
        _ => None,
    }
}

/// Runs the command `command` on the machine whose folder the window shows.
/// What it reports while it runs is sent to `on_event`: JSON as it is, and
/// the output of a terminal as raw bytes.
#[tauri::command]
pub async fn remote_call(
    command: String,
    args: Value,
    on_event: Option<JavaScriptChannelId>,
    window: WebviewWindow,
) -> std::result::Result<tauri::ipc::Response, Value> {
    let win = windows::of(&window).map_err(|error| json!(error))?;
    let Some(machine) = win.machine() else {
        let error = AppError::new("no_workspace", "Open a folder first.");
        return Err(json!(error));
    };
    let (answer, answered) = oneshot::channel();
    let answer = Mutex::new(Some(answer));
    let on_event: Option<Channel<InvokeResponseBody>> =
        on_event.map(|id| id.channel_on(window.as_ref().clone()));
    let reports = on_event.is_some();
    let called = command.clone();
    let sink: Sink = Box::new(move |part| match part {
        Part::Json(json) => {
            let json = String::from_utf8(json).unwrap_or_default();
            if let Some(on_event) = &on_event {
                let _ = on_event.send(InvokeResponseBody::Json(json));
            }
        }
        Part::Bytes(bytes) => {
            if let Some(on_event) = &on_event {
                let _ = on_event.send(InvokeResponseBody::Raw(bytes));
            }
        }
        last => {
            let waiting =
                answer.lock().expect("the lock is not poisoned").take();
            if let Some(waiting) = waiting {
                let _ = waiting.send(last);
                return;
            }
            // The call was answered before, and what it started is gone now.
            let end = end_of(&called, &last);
            if let Some((on_event, end)) = on_event.as_ref().zip(end) {
                let json = end.to_string();
                let _ = on_event.send(InvokeResponseBody::Json(json));
            }
        }
    });
    machine.call(&win.label, &command, args, reports, sink);
    match answered.await {
        Ok(Part::Answer(json)) => {
            let json = String::from_utf8(json).unwrap_or_default();
            Ok(tauri::ipc::Response::new(json))
        }
        Ok(Part::Failed(json)) => {
            Err(serde_json::from_slice(&json).unwrap_or_default())
        }
        _ => Err(json!({
            "code": "connection_lost",
            "message": format!("The connection to {} is gone.", machine.name),
        })),
    }
}

/// The page of a version of an artifact of the folder the window `win` shows,
/// when that folder is on a remote machine. It waits for the machine.
pub fn artifact_page(
    win: &WindowState,
    id: &str,
    version: u32,
) -> Option<String> {
    let machine = win.machine()?;
    let args = json!({ "id": id, "version": version });
    let asked = ask_machine(&machine, &win.label, "artifact_page", args);
    let json = tauri::async_runtime::block_on(asked).ok()?;
    serde_json::from_slice(&json).ok()
}

/// Asks the machine of the window `win` and reads its answer. It must not be
/// called when the window shows a folder of this computer.
async fn answer_of<T: serde::de::DeserializeOwned>(
    win: &WindowState,
    command: &str,
    args: Value,
) -> Result<T> {
    let machine = win
        .machine()
        .ok_or_else(|| AppError::new("no_workspace", "Open a folder first."))?;
    let json = ask_machine(&machine, &win.label, command, args)
        .await
        .map_err(app_error)?;
    serde_json::from_slice(&json).map_err(|error| {
        AppError::new("failed", "The answer could not be read.")
            .with_detail(error)
    })
}

/// The whole text of the file at `rel_path`, when the open folder is on a
/// remote machine, and `None` when it is not.
pub async fn file_text(
    win: &WindowState,
    rel_path: &str,
) -> Result<Option<String>> {
    if win.machine().is_none() {
        return Ok(None);
    }
    let args = json!({ "relPath": rel_path });
    answer_of(win, "file_text", args).await.map(Some)
}

/// Saves a picture that goes with the feedback for a job on the machine, and
/// returns the path of its file inside the open folder.
pub async fn save_feedback_picture(
    win: &WindowState,
    png: &[u8],
) -> Result<Option<String>> {
    use base64::Engine;
    let png = base64::engine::general_purpose::STANDARD.encode(png);
    answer_of(win, "feedback_picture", json!({ "png": png })).await
}

/// Copies the page of an artifact from the machine into the file `dest` of
/// this computer. Without a `version`, the current one. It waits for the
/// machine.
pub fn export(
    win: &WindowState,
    id: &str,
    version: Option<u32>,
    dest: &std::path::Path,
) -> Result<()> {
    let args = json!({ "id": id, "version": version });
    let page: String =
        tauri::async_runtime::block_on(answer_of(win, "artifact_page", args))?;
    std::fs::write(dest, page)
        .map_err(|error| AppError::io("export the artifact", error))
}
