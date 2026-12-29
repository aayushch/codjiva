//! Which agent does the work, and stopping it.

use crate::session::Session;
use crate::shared::Shared;
use codjiva_core::agents::replay::ReplayBackend;
use codjiva_core::agents::{definition, detect_cli_agents, Backend};
use codjiva_core::error::{AppError, Result};
use codjiva_core::jobs::{self, JobKind};
use codjiva_core::settings::Settings;
use codjiva_core::threads::AskOptions;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio_util::sync::CancellationToken;

/// Makes the agents that reach a model through the API of its provider, with
/// the given settings. The program that has the user's keys gives this
/// function (see [`Shared::new`]).
pub type ApiAgents =
    Box<dyn Fn(&Settings) -> Vec<Arc<dyn Backend>> + Send + Sync>;

/// The agents that could run jobs.
pub(crate) struct Agents {
    /// The command-line agents found on this machine. `None` until they are
    /// first looked for.
    cli: Mutex<Option<Vec<Arc<dyn Backend>>>>,
    api: ApiAgents,
}

impl Agents {
    pub(crate) fn new(api: ApiAgents) -> Agents {
        Agents {
            cli: Mutex::new(None),
            api,
        }
    }
}

/// The agent that runs the next job: the one chosen in Settings if it is
/// usable, otherwise the first usable one.
fn choose_backend(
    backends: &[Arc<dyn Backend>],
    wanted: Option<&str>,
) -> Result<Arc<dyn Backend>> {
    let usable: Vec<&Arc<dyn Backend>> =
        backends.iter().filter(|b| b.info().ok).collect();
    let chosen = wanted
        .and_then(|id| usable.iter().find(|b| b.info().id == id))
        .or_else(|| usable.first());
    chosen.map(|b| Arc::clone(b)).ok_or_else(|| {
        let hint = backends
            .iter()
            .map(|b| b.info().note)
            .find(|n| !n.is_empty())
            .unwrap_or_default();
        AppError::new(
            "no_agent",
            format!("No agent is available to run this. {hint}")
                .trim()
                .to_string(),
        )
    })
}

impl Shared {
    /// Everything that could run jobs: the command-line agents first, then
    /// the API providers.
    ///
    /// Command-line agents are looked for on first use and again when
    /// `refresh` is true, for example after the user installed one. API
    /// providers are built from the current settings and keys on every call,
    /// so a key or model the user just changed takes effect at once.
    ///
    /// Looking for agents starts programs and waits for them.
    pub fn backends(
        &self,
        settings: &Settings,
        refresh: bool,
    ) -> Vec<Arc<dyn Backend>> {
        let mut cached = self
            .agents
            .cli
            .lock()
            .expect("the agents lock is not poisoned");
        if refresh || cached.is_none() {
            let mut found: Vec<Arc<dyn Backend>> = Vec::new();
            // A recorded session stands in for an agent when this variable
            // names its folder. The app's self-check and work on the
            // interface use it.
            if let Some(dir) = std::env::var_os("CODJIVA_REPLAY_DIR") {
                found.push(Arc::new(ReplayBackend::new(
                    &PathBuf::from(dir),
                    Duration::from_millis(60),
                )));
            }
            let (definitions, _problems) =
                definition::load_definitions(&self.config_dir);
            let overrides = &settings.agent_paths;
            for backend in
                detect_cli_agents(&definitions, &self.env(), overrides)
            {
                found.push(Arc::new(backend));
            }
            *cached = Some(found);
        }
        let mut all = cached.clone().unwrap_or_default();
        all.extend((self.agents.api)(settings));
        all
    }

    /// Finds the agent that runs the next job and the model it is asked for.
    /// The model is `None` when Settings names none for that agent.
    pub(crate) async fn agent_for_next_job(
        self: &Arc<Self>,
        settings: &Settings,
    ) -> Result<(Arc<dyn Backend>, Option<String>)> {
        let shared = Arc::clone(self);
        let detect_settings = settings.clone();
        let backends = tokio::task::spawn_blocking(move || {
            shared.backends(&detect_settings, false)
        })
        .await
        .map_err(|e| {
            AppError::new("detect_failed", "Could not look for agents.")
                .with_detail(e)
        })?;
        let backend = choose_backend(&backends, settings.agent.as_deref())?;
        let model = settings
            .models
            .get(&backend.info().id)
            .cloned()
            .filter(|m| !m.trim().is_empty());
        Ok((backend, model))
    }

    /// The agent that answers a question or writes a syntax, and how it is
    /// asked. The model and the effort are those of a job that makes a still
    /// visual, so that a question about a visual continues the conversation
    /// that drew it with the same model.
    pub(crate) async fn agent_for_question(
        self: &Arc<Self>,
    ) -> Result<(Arc<dyn Backend>, AskOptions)> {
        let settings = self.settings();
        let (backend, model) = self.agent_for_next_job(&settings).await?;
        let options = AskOptions {
            model,
            effort: jobs::effort_for(settings.effort, JobKind::Visualise)
                .map(|effort| effort.as_str().to_string()),
            customizations: settings.agent_customizations,
        };
        Ok((backend, options))
    }
}

impl Session {
    /// Registers work of an agent that can be stopped under `id`, and returns
    /// the token that [`Session::stop_agent`] triggers for that id.
    /// [`Session::forget`] removes it when the work has ended.
    pub(crate) fn track(&self, id: &str) -> CancellationToken {
        let cancel = CancellationToken::new();
        self.running
            .lock()
            .expect("the jobs lock is not poisoned")
            .insert(id.to_string(), cancel.clone());
        cancel
    }

    pub(crate) fn forget(&self, id: &str) {
        self.running
            .lock()
            .expect("the jobs lock is not poisoned")
            .remove(id);
    }

    /// Asks a running job or question to stop. A job reports `cancelled` when
    /// it has. A question then fails with the error `cancelled`.
    pub fn stop_agent(&self, id: &str) {
        let running =
            self.running.lock().expect("the jobs lock is not poisoned");
        if let Some(cancel) = running.get(id) {
            cancel.cancel();
        }
    }

    /// Stops every job and question of this session that is still running. It
    /// is called when the window is closed: nobody would see the result, and
    /// a self-test that a job asks of a window that is gone would keep the
    /// jobs of the other windows waiting for it.
    pub fn stop_agents(&self) {
        let running =
            self.running.lock().expect("the jobs lock is not poisoned");
        for cancel in running.values() {
            cancel.cancel();
        }
    }
}
