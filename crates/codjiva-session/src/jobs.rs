//! Jobs, questions and what is worked out before a job starts.

use crate::session::Session;
use codjiva_core::agents::Backend;
use codjiva_core::companions::{self, FolderInfo, IgnoreCheck, Suggestion};
use codjiva_core::compose::{self, ArtifactPorts, Join};
use codjiva_core::error::{AppError, Result};
use codjiva_core::jobs::{self, JobContext, JobEvent, JobRequest};
use codjiva_core::suggest;
use codjiva_core::threads::{self, AskEvent, AskRequest, ThreadView};
use codjiva_core::timing::{self, Estimate, JobShape, Timing};
use codjiva_core::workspace::Workspace;
use serde::Serialize;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio_util::sync::CancellationToken;

/// How long a request waits for the list of files, which is made in the
/// background when a folder is opened.
const INDEX_WAIT: Duration = Duration::from_secs(5);

/// What the compose dialog starts from: the ports of the chosen artifacts and
/// the joins the app proposes between them.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ComposeProposal {
    pub parts: Vec<ArtifactPorts>,
    pub joins: Vec<Join>,
}

/// Waits until the list of files of `workspace` is complete, but not longer
/// than `INDEX_WAIT`.
fn wait_for_index(workspace: &Workspace) {
    let began = Instant::now();
    while !workspace.index_complete() && began.elapsed() < INDEX_WAIT {
        std::thread::sleep(Duration::from_millis(25));
    }
}

/// Works out what `request` is like for an estimate of its time: how much
/// code the agent `backend` would read, and with which model. `model` is the
/// model Settings names for the agent. Without one, the agent's own default
/// model is recorded.
async fn shape_of(
    workspace: &Arc<Workspace>,
    request: &JobRequest,
    backend: &Arc<dyn Backend>,
    model: Option<String>,
) -> Result<JobShape> {
    let info = backend.info();
    let model = model.or(info.default_model);
    let workspace = Arc::clone(workspace);
    let request = request.clone();
    // Measuring the code reads every file the agent would read.
    tokio::task::spawn_blocking(move || {
        timing::shape(&workspace, &request, &info.id, model)
    })
    .await
    .map_err(|e| {
        AppError::new("estimate_failed", "Could not measure the code.")
            .with_detail(e)
    })
}

impl Session {
    /// Suggests companion files for a film of `rel_path`, best first. The
    /// search reads many files.
    pub fn suggest_companions(
        &self,
        rel_path: &str,
    ) -> Result<Vec<Suggestion>> {
        let workspace = self.workspace()?;
        wait_for_index(&workspace);
        let settings = self.shared.settings();
        let ignored = companions::IgnoreList::new(&settings.companion_ignore);
        Ok(companions::suggest(
            &workspace,
            rel_path,
            &workspace.indexed_files(),
            settings.max_companion_files as usize,
            &ignored,
        ))
    }

    /// Reports what the ignore patterns `patterns` match among the code files
    /// of the open folder, and which of `paths` they match. With no folder
    /// open, only the patterns that cannot be read are reported. Nothing is
    /// saved.
    pub fn check_companion_ignore(
        &self,
        patterns: &[String],
        paths: &[String],
    ) -> IgnoreCheck {
        let files = self
            .open_workspace()
            .map(|workspace| workspace.indexed_files())
            .unwrap_or_default();
        companions::check_ignore(patterns, &files, paths)
    }

    /// Describes a folder for a Visualise job on the whole folder: its code
    /// files, their size and an estimate of the tokens an agent would read.
    pub fn folder_info(&self, rel_path: &str) -> Result<FolderInfo> {
        let workspace = self.workspace()?;
        workspace.resolve(rel_path.trim_matches('/'))?;
        wait_for_index(&workspace);
        Ok(companions::folder_info(
            &workspace,
            rel_path,
            &workspace.indexed_files(),
        ))
    }

    /// Reads the ports of the given artifacts and proposes joins between
    /// them.
    pub fn propose_compose(
        &self,
        artifact_ids: &[String],
    ) -> Result<ComposeProposal> {
        let workspace = self.workspace()?;
        let parts = compose::artifact_ports(&workspace, artifact_ids)?;
        let joins = compose::propose_joins(&workspace, &parts);
        Ok(ComposeProposal { parts, joins })
    }

    /// Estimates how long the job `request` would take if it were started
    /// now, with the agent and the model that would run it. Returns `None`
    /// when no agent is available. Nothing is started and nothing is saved.
    pub async fn estimate_job(
        &self,
        request: JobRequest,
    ) -> Result<Option<Estimate>> {
        let workspace = self.workspace()?;
        let settings = self.shared.settings();
        let agent = self.shared.agent_for_next_job(&settings).await;
        let Ok((backend, model)) = agent else {
            return Ok(None);
        };
        let shape = shape_of(&workspace, &request, &backend, model).await?;
        let history = timing::load(&self.shared.config_dir);
        Ok(Some(timing::estimate(&shape, &history)))
    }

    /// Starts a job and returns its id at once. Everything the job does is
    /// given to `on_event`.
    ///
    /// When the job ends with a saved version, how long it took is added to
    /// the finished jobs that later estimates are corrected with. A job that
    /// fails or is cancelled is not added, and neither is a job run from a
    /// recorded session, which takes no real time.
    pub async fn start_job(
        self: &Arc<Self>,
        request: JobRequest,
        on_event: impl Fn(JobEvent) + Send + Sync + 'static,
    ) -> Result<String> {
        let workspace = self.workspace()?;
        let settings = self.shared.settings();
        let (backend, model) =
            self.shared.agent_for_next_job(&settings).await?;
        // The shape is read before the job runs, because it says whether a
        // version existed before this job. A job is not held up when the code
        // cannot be measured. Its time is then not recorded.
        let shape = shape_of(&workspace, &request, &backend, model.clone())
            .await
            .ok()
            .filter(|_| backend.info().kind != "replay");

        let job_id = jobs::new_job_id();
        let cancel = self.track(&job_id);

        // Set when the job reports that it saved a version.
        let saved = Arc::new(AtomicBool::new(false));
        let saved_by_job = Arc::clone(&saved);
        let ctx = JobContext {
            workspace,
            backend,
            validator: Arc::clone(&self.validator),
            cancel,
            emit: Arc::new(move |event| {
                if matches!(event, JobEvent::Result { .. }) {
                    saved_by_job.store(true, Ordering::SeqCst);
                }
                on_event(event);
            }),
            model,
            effort: jobs::effort_for(settings.effort, request.kind),
            max_budget_usd: settings.max_budget_usd,
            max_fix_iterations: settings.max_fix_iterations,
            agent_customizations: settings.agent_customizations,
        };
        let finished_id = job_id.clone();
        let began = Instant::now();
        let session = Arc::clone(self);
        tokio::spawn(async move {
            jobs::run(ctx, request, finished_id.clone()).await;
            session.forget(&finished_id);
            let was_saved = saved.load(Ordering::SeqCst);
            if let Some(shape) = shape.filter(|_| was_saved) {
                // An estimate is still made without this job, so a failure to
                // save it is not reported.
                let _ = timing::record(
                    &session.shared.config_dir,
                    Timing {
                        shape,
                        seconds: began.elapsed().as_secs_f64(),
                        at: codjiva_core::util::now_rfc3339(),
                    },
                );
            }
        });
        Ok(job_id)
    }

    /// Asks the agent that would run the next job which kind of artifact
    /// suits the file at `rel_path`, and returns its answer when it has one.
    /// That takes as long as the agent needs to start and to answer.
    ///
    /// The agent's small model is asked when its definition names one,
    /// whatever model Settings names for jobs, because the question is short.
    /// Otherwise the model of a job is asked.
    pub async fn suggest_views(
        &self,
        rel_path: &str,
    ) -> Result<suggest::Suggestion> {
        let workspace = self.workspace()?;
        let settings = self.shared.settings();
        let (backend, model) =
            self.shared.agent_for_next_job(&settings).await?;
        let model = backend.info().quick_model.or(model);
        suggest::ask(
            &workspace,
            backend.as_ref(),
            model,
            settings.agent_customizations,
            rel_path,
            &CancellationToken::new(),
        )
        .await
    }

    /// Puts one question to the agent that would run the next job, and
    /// returns the discussion with the question and the answer added. What
    /// the agent does meanwhile is given to `on_event`. Passing `ask_id` to
    /// [`Session::stop_agent`] stops the question.
    pub async fn ask(
        &self,
        request: &AskRequest,
        ask_id: &str,
        on_event: impl Fn(AskEvent) + Send + Sync,
    ) -> Result<ThreadView> {
        let workspace = self.workspace()?;
        let (backend, options) = self.shared.agent_for_question().await?;
        let cancel = self.track(ask_id);
        let answered = threads::ask(
            &workspace,
            backend.as_ref(),
            &options,
            request,
            &cancel,
            &on_event,
        )
        .await;
        self.forget(ask_id);
        answered
    }

    /// Saves a picture of the window that goes with the feedback for a job,
    /// and returns the path of its file inside the workspace.
    pub fn save_feedback_picture(&self, png: &[u8]) -> Result<Option<String>> {
        let workspace = self.workspace()?;
        let dir = workspace.dot_dir().join("jobs").join("frames");
        let path = dir.join(format!("frame-{}.png", jobs::new_job_id()));
        std::fs::create_dir_all(&dir)
            .and_then(|_| std::fs::write(&path, png))
            .map_err(|e| AppError::io("save the picture of the frame", e))?;
        Ok(workspace.relative(&path))
    }

    /// Builds a version of an artifact again with the runtime of this
    /// program, as a new version, and returns the number of the new version.
    /// No agent runs. See `jobs::rebuild` for when the new version is kept.
    pub async fn rebuild_artifact(
        &self,
        id: &str,
        version: u32,
    ) -> Result<u32> {
        let workspace = self.workspace()?;
        jobs::rebuild(&workspace, self.validator.as_ref(), id, version).await
    }
}
