//! Models that are reached through an API, for agents on this machine.
//!
//! The user's key is on the user's own computer. A request is sent to the app
//! as the event `helper-model`, and the app answers with the command
//! `helper_model_answer` (see `codjiva_core::agents::api::relay`). While the
//! connection is gone, a request waits.

use crate::commands::{read_args, to_json};
use codjiva_core::agents::api::backend::ApiBackend;
use codjiva_core::agents::api::provider::Reply;
use codjiva_core::agents::api::relay::{
    Caller, ModelRequest, OfferedProvider, RelayProvider,
};
use codjiva_core::agents::Backend;
use codjiva_core::error::{AppError, Result};
use codjiva_core::jobs::new_job_id;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};
use tokio::sync::oneshot;

/// Sends an event with its name and its content to the app.
type Asks = Box<dyn Fn(&str, Value) + Send + Sync>;

/// The requests that wait for a reply, by their tokens.
type Waiting = HashMap<String, oneshot::Sender<Result<Reply>>>;

#[derive(Default)]
pub struct Models {
    offered: Mutex<Vec<OfferedProvider>>,
    waiting: Mutex<Waiting>,
    asks: OnceLock<Asks>,
}

/// Passes the requests of the agent loop to the app.
struct ThroughApp(Arc<Models>);

#[async_trait::async_trait]
impl Caller for ThroughApp {
    async fn call(&self, request: ModelRequest) -> Result<Reply> {
        let gone =
            || AppError::new("connection_lost", "The app did not answer.");
        let token = new_job_id();
        let (answer, answered) = oneshot::channel();
        self.0
            .waiting
            .lock()
            .expect("the models lock is not poisoned")
            .insert(token.clone(), answer);
        let asks = self.0.asks.get().ok_or_else(gone)?;
        asks(
            "helper-model",
            json!({ "token": token, "request": request }),
        );
        answered.await.map_err(|_| gone())?
    }

    fn forget(&self, conversation: String) {
        if let Some(asks) = self.0.asks.get() {
            asks("helper-model-over", json!(conversation));
        }
    }
}

impl Models {
    /// Says how events are sent to the app. It is called once.
    pub fn asks_with(&self, asks: Asks) {
        let _ = self.asks.set(asks);
    }

    /// The providers the user has set up now.
    pub fn offer(&self, providers: Vec<OfferedProvider>) {
        *self
            .offered
            .lock()
            .expect("the models lock is not poisoned") = providers;
    }

    /// An agent for every provider the user has set up.
    pub fn backends(self: &Arc<Self>) -> Vec<Arc<dyn Backend>> {
        let offered = self
            .offered
            .lock()
            .expect("the models lock is not poisoned")
            .clone();
        let agent = |offered: OfferedProvider| {
            let info = offered.info.clone();
            let provider = RelayProvider {
                offered,
                caller: Arc::new(ThroughApp(Arc::clone(self))),
            };
            Arc::new(ApiBackend::new(info, Arc::new(provider)))
                as Arc<dyn Backend>
        };
        offered.into_iter().map(agent).collect()
    }

    /// The app has the reply of a model.
    pub fn answered(&self, args: Value) -> Result<Vec<u8>> {
        #[derive(serde::Deserialize)]
        struct Args {
            token: String,
            reply: std::result::Result<Reply, AppError>,
        }
        let args: Args = read_args(args)?;
        let waiting = self
            .waiting
            .lock()
            .expect("the models lock is not poisoned")
            .remove(&args.token);
        if let Some(waiting) = waiting {
            let _ = waiting.send(args.reply);
        }
        to_json(&())
    }
}
