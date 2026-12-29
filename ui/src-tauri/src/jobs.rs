//! The commands that start, cancel and report on jobs, and the bridge that lets
//! a job have its result checked in the app's own web engine.

use crate::capture::{self, Rect};
use crate::windows;
use crate::{remote, AppState};
use async_trait::async_trait;
use codjiva_core::agents::api::catalog::{self, ProviderStatus};
use codjiva_core::agents::api::keys::{Keys, MemoryKeyStore, OsKeyStore};
use codjiva_core::agents::AgentInfo;
use codjiva_core::companions::{FolderInfo, IgnoreCheck, Suggestion};
use codjiva_core::error::{AppError, Result};
use codjiva_core::jobs::{self, JobEvent, JobRequest, Validator};
use codjiva_core::suggest;
use codjiva_core::timing::Estimate;
use codjiva_session::{ApiAgents, ComposeProposal};
use serde::Serialize;
use serde_json::Value;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::ipc::Channel;
use tauri::{AppHandle, State, WebviewWindow};
use tokio::sync::oneshot;

/// How long a job waits for the window to return a self-test report. The
/// self-test itself is given 60 seconds; the rest covers loading the page.
const VALIDATION_WAIT: Duration = Duration::from_secs(90);

/// The width in pixels of the picture of a frame that is given to an agent with
/// feedback. It is wide enough to read every label and small enough to be cheap
/// for a model to look at.
const FEEDBACK_IMAGE_WIDTH: f64 = 1440.0;

/// What the job commands of all windows share: the user's API keys, and the
/// self-tests a window has been asked to run.
pub struct JobState {
    pub(crate) keys: Arc<Keys>,
    /// Self-tests in progress, by the token sent to the window. The sender
    /// delivers the report back to the waiting job.
    validations: Arc<Mutex<HashMap<String, oneshot::Sender<Value>>>>,
    /// Held by the one job whose self-test the window is running. The window
    /// runs one self-test at a time, so a job that needs one while several
    /// jobs run waits here for its turn.
    validation_turn: Arc<tokio::sync::Mutex<()>>,
}

impl Default for JobState {
    fn default() -> Self {
        // The automated self-check, and anyone who sets CODJIVA_KEYS=memory,
        // gets a key store that lives only in memory, so the user's real
        // credentials are never read or changed.
        let in_memory = std::env::var_os("CODJIVA_SELFCHECK").is_some()
            || std::env::var("CODJIVA_KEYS").is_ok_and(|v| v == "memory");
        let keys = if in_memory {
            Keys::new(Box::new(MemoryKeyStore::default()))
        } else {
            Keys::new(Box::new(OsKeyStore))
        };
        JobState {
            keys: Arc::new(keys),
            validations: Arc::new(Mutex::new(HashMap::new())),
            validation_turn: Arc::new(tokio::sync::Mutex::new(())),
        }
    }
}

impl JobState {
    /// Makes the agents that reach a model through the API of its provider
    /// with the user's keys (see `codjiva_session::ApiAgents`).
    pub(crate) fn api_agents(&self) -> ApiAgents {
        let keys = Arc::clone(&self.keys);
        Box::new(move |settings| catalog::backends(settings, &keys))
    }

    /// The validator that checks a built version in a hidden frame of the
    /// window `window`, which is the window that shows the folder of the
    /// version.
    pub(crate) fn validator(
        &self,
        app: &AppHandle,
        window: &str,
    ) -> Arc<dyn Validator> {
        Arc::new(WindowValidator {
            app: app.clone(),
            window: window.to_string(),
            pending: Arc::clone(&self.validations),
            turn: Arc::clone(&self.validation_turn),
        })
    }
}

/// Lists the agents that could run jobs, with what is known about each.
#[tauri::command]
pub async fn agents_detect(
    refresh: Option<bool>,
    app: AppHandle,
) -> Result<Vec<AgentInfo>> {
    // Detection starts programs and waits for them, so it runs off the
    // interface's thread.
    tauri::async_runtime::spawn_blocking(move || {
        use tauri::Manager;
        let state = app.state::<AppState>();
        state
            .shared
            .backends(&state.settings(), refresh.unwrap_or(false))
            .iter()
            .map(|b| b.info())
            .collect()
    })
    .await
    .map_err(|e| {
        AppError::new("detect_failed", "Could not look for agents.")
            .with_detail(e)
    })
}

/// Lists the API providers with what each still needs before it can run a job.
#[tauri::command]
pub async fn api_providers(app: AppHandle) -> Result<Vec<ProviderStatus>> {
    // Reading a key can make the operating system show a permission prompt and
    // wait for the user, so it runs off the interface's thread.
    tauri::async_runtime::spawn_blocking(move || {
        use tauri::Manager;
        let state = app.state::<AppState>();
        catalog::statuses(&state.settings(), &state.jobs.keys)
    })
    .await
    .map_err(|e| {
        AppError::new("keys_failed", "Could not read the API keys.")
            .with_detail(e)
    })
}

/// Saves the key of one provider in the operating system's credential store.
#[tauri::command]
pub async fn api_key_set(
    provider_id: String,
    key: String,
    app: AppHandle,
) -> Result<()> {
    tauri::async_runtime::spawn_blocking(move || {
        use tauri::Manager;
        let spec = catalog::spec(&provider_id)?;
        let state = app.state::<AppState>();
        state.jobs.keys.save(spec.id, &key)?;
        remote::settings_changed(&app);
        Ok(())
    })
    .await
    .map_err(|e| {
        AppError::new("keys_failed", "Could not save the API key.")
            .with_detail(e)
    })?
}

/// Removes the saved key of one provider.
#[tauri::command]
pub async fn api_key_clear(provider_id: String, app: AppHandle) -> Result<()> {
    tauri::async_runtime::spawn_blocking(move || {
        use tauri::Manager;
        let spec = catalog::spec(&provider_id)?;
        let state = app.state::<AppState>();
        state.jobs.keys.forget(spec.id)?;
        remote::settings_changed(&app);
        Ok(())
    })
    .await
    .map_err(|e| {
        AppError::new("keys_failed", "Could not remove the API key.")
            .with_detail(e)
    })?
}

/// Sends one very small request to a provider and returns the name of the model
/// that answered. It tells the user whether the key, the model and the address
/// work before a job depends on them.
#[tauri::command]
pub async fn api_check(
    provider_id: String,
    state: State<'_, AppState>,
) -> Result<String> {
    let spec = catalog::spec(&provider_id)?;
    catalog::check(spec, &state.settings(), &state.jobs.keys).await
}

/// Suggests companion files for a film of `rel_path`, best first.
#[tauri::command]
pub async fn companions_suggest(
    rel_path: String,
    window: WebviewWindow,
) -> Result<Vec<Suggestion>> {
    // The search reads many files, so it runs off the interface's thread.
    tauri::async_runtime::spawn_blocking(move || {
        windows::of(&window)?.session.suggest_companions(&rel_path)
    })
    .await
    .map_err(|e| {
        AppError::new("suggest_failed", "Could not look for companion files.")
            .with_detail(e)
    })?
}

/// Reports what the ignore patterns `patterns` match among the code files of
/// the open workspace, and which of `paths` they match. With no workspace open,
/// only the patterns that cannot be read are reported. Nothing is saved.
#[tauri::command]
pub async fn companions_ignore_check(
    patterns: Vec<String>,
    paths: Vec<String>,
    window: WebviewWindow,
) -> Result<IgnoreCheck> {
    tauri::async_runtime::spawn_blocking(move || {
        let win = windows::of(&window)?;
        Ok(win.session.check_companion_ignore(&patterns, &paths))
    })
    .await
    .map_err(|e| {
        AppError::new("ignore_check_failed", "Could not try those patterns.")
            .with_detail(e)
    })?
}

/// Reads the ports of the given artifacts and proposes joins between them.
#[tauri::command]
pub async fn compose_propose(
    artifact_ids: Vec<String>,
    window: WebviewWindow,
) -> Result<ComposeProposal> {
    crate::off_main(window, move |_, _, win| {
        win.session.propose_compose(&artifact_ids)
    })
    .await
}

/// Describes a folder for a Visualise job on the whole folder: its code files,
/// their size and an estimate of the tokens an agent would read.
#[tauri::command]
pub async fn folder_info(
    rel_path: String,
    window: WebviewWindow,
) -> Result<FolderInfo> {
    tauri::async_runtime::spawn_blocking(move || {
        windows::of(&window)?.session.folder_info(&rel_path)
    })
    .await
    .map_err(|e| {
        AppError::new("folder_failed", "Could not read that folder.")
            .with_detail(e)
    })?
}

/// Saves a picture of `rect` of the window for a feedback job, and returns its
/// path relative to the workspace. Returns `None` on systems where the app
/// cannot take such a picture; the feedback is then sent without one.
#[tauri::command]
pub async fn feedback_capture(
    rect: Rect,
    window: WebviewWindow,
) -> Result<Option<String>> {
    let win = windows::of(&window)?;
    let Ok(png) =
        capture::capture_png(&window, Some(rect), Some(FEEDBACK_IMAGE_WIDTH))
            .await
    else {
        return Ok(None);
    };
    if win.machine().is_some() {
        return remote::save_feedback_picture(&win, &png).await;
    }
    win.session.save_feedback_picture(&png)
}

/// What the window is sent when a job needs a version checked.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ValidateRequest {
    token: String,
    artifact_id: String,
    version: u32,
}

/// Asks the window `window` to load a built version in a hidden frame, run
/// its self-test there and send the report back.
///
/// One self-test runs at a time in the whole app, also when the jobs
/// belong to different windows: a job that needs one waits for `turn`.
struct WindowValidator {
    app: AppHandle,
    window: String,
    pending: Arc<Mutex<HashMap<String, oneshot::Sender<Value>>>>,
    turn: Arc<tokio::sync::Mutex<()>>,
}

#[async_trait]
impl Validator for WindowValidator {
    async fn validate(&self, artifact_id: &str, version: u32) -> Result<Value> {
        // The time limit below starts only when the window is free to run this
        // self-test. The time spent waiting for the self-tests of other jobs
        // does not count against it.
        let _turn = self.turn.lock().await;
        let token = jobs::new_job_id();
        let (tx, rx) = oneshot::channel();
        self.pending
            .lock()
            .expect("the validations lock is not poisoned")
            .insert(token.clone(), tx);
        windows::tell(
            &self.app,
            &self.window,
            "validate-request",
            ValidateRequest {
                token: token.clone(),
                artifact_id: artifact_id.to_string(),
                version,
            },
        );
        // A window that is closed while its job waits here does not
        // answer. The job is cancelled then (see `Session::stop_agents`), and
        // the wait below ends after `VALIDATION_WAIT` at the latest.
        let report = match tokio::time::timeout(VALIDATION_WAIT, rx).await {
            Ok(Ok(report)) => Ok(report),
            _ => Err(AppError::new(
                "validation_timeout",
                "The self-test did not finish. The result was not shown \
                 because it could not be checked.",
            )),
        };
        self.pending
            .lock()
            .expect("the validations lock is not poisoned")
            .remove(&token);
        report
    }
}

/// Estimates how long the job `request` would take (see
/// `Session::estimate_job`).
#[tauri::command]
pub async fn job_estimate(
    request: JobRequest,
    window: WebviewWindow,
) -> Result<Option<Estimate>> {
    let win = windows::of(&window)?;
    win.session.estimate_job(request).await
}

/// Starts a job and returns its id at once. Everything the job does arrives on
/// `on_event` (see `Session::start_job`).
#[tauri::command]
pub async fn job_start(
    request: JobRequest,
    on_event: Channel<JobEvent>,
    window: WebviewWindow,
) -> Result<String> {
    let win = windows::of(&window)?;
    win.session
        .start_job(request, move |event| {
            let _ = on_event.send(event);
        })
        .await
}

/// The kept answer to which kind of artifact suits the file at `rel_path`, or
/// `None` when the agent was never asked about the file as it is now.
#[tauri::command]
pub async fn suggest_cached(
    rel_path: String,
    window: WebviewWindow,
) -> Result<Option<suggest::Suggestion>> {
    crate::off_thread(window, move |workspace| {
        Ok(suggest::cached(&workspace, &rel_path))
    })
    .await
}

/// Asks the agent that would run the next job which kind of artifact suits
/// the file at `rel_path` (see `Session::suggest_views`).
#[tauri::command]
pub async fn suggest_views(
    rel_path: String,
    window: WebviewWindow,
) -> Result<suggest::Suggestion> {
    let win = windows::of(&window)?;
    win.session.suggest_views(&rel_path).await
}

/// Asks a running job of this window to stop. The job reports `cancelled` on
/// its event channel when it has. A question in a discussion is stopped in
/// the same way, with the id the interface gave it (see
/// `threads::thread_ask`).
#[tauri::command]
pub fn job_cancel(job_id: String, window: WebviewWindow) {
    if let Ok(win) = windows::of(&window) {
        win.session.stop_agent(&job_id);
    }
}

/// Delivers a self-test report from the window to the job that asked for it.
#[tauri::command]
pub fn job_validated(token: String, report: Value, state: State<'_, AppState>) {
    if let Some(sender) = state
        .jobs
        .validations
        .lock()
        .expect("the validations lock is not poisoned")
        .remove(&token)
    {
        let _ = sender.send(report);
    }
}
