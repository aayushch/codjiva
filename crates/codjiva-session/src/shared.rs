//! What all sessions of a program share.

use crate::agents::{Agents, ApiAgents};
use codjiva_core::env::ShellEnv;
use codjiva_core::settings::Settings;
use codjiva_core::syntax::SyntaxStore;
use std::path::PathBuf;
use std::sync::{Arc, OnceLock, RwLock};

pub struct Shared {
    /// The folder in which the settings and the other files of the app are.
    pub config_dir: PathBuf,
    /// The syntaxes that colour the lines of logs.
    pub syntaxes: SyntaxStore,
    settings: RwLock<Settings>,
    env: OnceLock<Arc<ShellEnv>>,
    pub(crate) agents: Agents,
}

impl Shared {
    /// `api_agents` makes the agents that reach a model through the API of
    /// its provider.
    pub fn new(
        config_dir: PathBuf,
        settings: Settings,
        api_agents: ApiAgents,
    ) -> Arc<Shared> {
        Arc::new(Shared {
            syntaxes: SyntaxStore::new(&config_dir),
            config_dir,
            settings: RwLock::new(settings),
            env: OnceLock::new(),
            agents: Agents::new(api_agents),
        })
    }

    /// A copy of the current settings.
    pub fn settings(&self) -> Settings {
        self.settings
            .read()
            .expect("the settings lock is not poisoned")
            .clone()
    }

    /// Makes `settings` the current settings. They are not written to disk.
    pub fn set_settings(&self, settings: Settings) {
        *self
            .settings
            .write()
            .expect("the settings lock is not poisoned") = settings;
    }

    /// The environment of the user's login shell, which agents, terminals,
    /// commands and language servers run in. Reading it starts that shell,
    /// which can take a few seconds, so it is done once and only when it is
    /// first needed.
    pub fn env(&self) -> Arc<ShellEnv> {
        Arc::clone(self.env.get_or_init(|| Arc::new(ShellEnv::capture())))
    }
}
