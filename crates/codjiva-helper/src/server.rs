//! The sessions of the windows that show a folder of this machine.
//!
//! The app connects, loses the connection and connects again. The sessions
//! stay meanwhile, with their terminals, commands and jobs. What is said
//! while the connection is gone is handled in one of three ways.
//!   - The answers of calls and the reports of jobs wait in the queue of the
//!     connection and are sent later.
//!   - The output of terminals is kept up to a bound (see `terminals.rs`).
//!   - Events are left out, and the app is told that some were (`MISSED`).
//!     Files can change all the time, and the app only needs to know that it
//!     has to look again.
//!
//! When the connection has been gone for as long as the user allows, every
//! session is ended and the program ends.

use crate::commands::{self, Reports};
use crate::folders;
use crate::models::Models;
use crate::terminals::Terminals;
use codjiva_core::agents::api::relay::OfferedProvider;
use codjiva_core::error::{AppError, Result};
use codjiva_core::jobs::{new_job_id, Validator};
use codjiva_core::settings::Settings;
use codjiva_core::terminal::Output;
use codjiva_remote::connection::{Broken, Connection, Handler};
use codjiva_remote::message::{
    Call, Greeting, Part, Told, EVENTS, MISSED, URGENT_EVENTS,
};
use codjiva_remote::queue::PIECE_BYTES;
use codjiva_session::{Event, Session, Shared};
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::{BTreeSet, HashMap};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex, Weak};
use std::time::{Duration, Instant};
use tokio::sync::oneshot;

/// How long the sessions are kept without a connection, until the app has
/// said what the user chose in Settings.
const KEEP: Duration = Duration::from_secs(3 * 60 * 60);

/// How long the program waits for its first connection. It is started by the
/// connection that needs it, so a longer wait means that it was lost at once.
const FIRST_WAIT: Duration = Duration::from_secs(60);

/// How long a job waits for the app to return a self-test report. Only the
/// time with a connection counts. The app gives its own jobs as long.
const VALIDATION_WAIT: Duration = Duration::from_secs(90);

/// How often a job that waits for a self-test looks whether there is a
/// connection.
const VALIDATION_LOOK: Duration = Duration::from_secs(1);

struct State {
    connected: bool,
    /// True once the app has greeted for the first time.
    was_connected: bool,
    /// When the connection was lost, or when the program started.
    since: Instant,
    /// How long the sessions are kept without a connection.
    keep: Duration,
    /// The windows for which events were left out.
    missed: BTreeSet<String>,
}

pub struct Server {
    connection: Arc<Connection>,
    shared: Arc<Shared>,
    runtime: tokio::runtime::Handle,
    sessions: Mutex<HashMap<String, Arc<Session>>>,
    terminals: Terminals,
    /// The models that are reached through the app.
    models: Arc<Models>,
    /// The self-tests the app was asked to run, by their tokens.
    validations: Mutex<HashMap<String, oneshot::Sender<Value>>>,
    state: Mutex<State>,
    /// Wakes `wait_for_end`.
    changed: Condvar,
    greeting: Greeting,
}

/// Passes what arrives on a connection to its server.
struct Heard(Weak<Server>);

impl Handler for Heard {
    fn on_message(&self, stream: u64, message: Vec<u8>) {
        if let Some(server) = self.0.upgrade() {
            let runtime = server.runtime.clone();
            runtime.spawn(server.answer(stream, message));
        }
    }

    fn on_open(&self, _hello: Vec<u8>) {
        if let Some(server) = self.0.upgrade() {
            server.opened();
        }
    }

    fn on_broken(&self, _why: Broken) {
        if let Some(server) = self.0.upgrade() {
            server.lost();
        }
    }
}

/// How the messages about a call are sent.
#[derive(Clone, Copy)]
enum Way {
    /// The answer is the only message.
    Answer,
    /// The answer is the only message, and it is a part of a file that the
    /// user scrolls through.
    OnScreen,
    /// The call reports while it runs, or after its answer. All its messages
    /// go the same way, so that they arrive in order.
    InOrder,
}

impl Way {
    fn of(command: &str) -> Way {
        match command {
            "nav_references"
            | "nav_references_version"
            | "text_search"
            | "job_start"
            | "thread_ask"
            | "syntax_generate"
            | "syntax_refine" => Way::InOrder,
            "file_chunk" | "file_paint" | "file_filter_rows" | "table_rows" => {
                Way::OnScreen
            }
            _ => Way::Answer,
        }
    }
}

/// Asks the app to run the self-test of what a job made.
struct AppValidator {
    server: Weak<Server>,
    window: String,
}

#[async_trait::async_trait]
impl Validator for AppValidator {
    async fn validate(&self, artifact_id: &str, version: u32) -> Result<Value> {
        let failed = || {
            AppError::new(
                "validation_timeout",
                "The self-test did not finish. The result was not shown \
                 because it could not be checked.",
            )
        };
        let Some(server) = self.server.upgrade() else {
            return Err(failed());
        };
        let token = new_job_id();
        let (answer, mut answered) = oneshot::channel();
        server.validations().insert(token.clone(), answer);
        // This waits in the queue of the connection while the connection is
        // gone, so the app runs the self-test when it is back.
        server.tell(
            URGENT_EVENTS,
            &self.window,
            "validate-request",
            json!({
                "token": token,
                "artifactId": artifact_id,
                "version": version,
            }),
        );
        let mut waited = Duration::ZERO;
        let report = loop {
            let look = tokio::time::timeout(VALIDATION_LOOK, &mut answered);
            match look.await {
                Ok(Ok(report)) => break Ok(report),
                Ok(Err(_)) => break Err(failed()),
                Err(_) if server.is_connected() => waited += VALIDATION_LOOK,
                Err(_) => {}
            }
            if waited >= VALIDATION_WAIT {
                break Err(failed());
            }
        };
        server.validations().remove(&token);
        report
    }
}

impl Server {
    /// A server that keeps its settings and syntaxes in the folder `config`.
    /// `survives` says whether the program goes on when the user is logged
    /// out (see `start.rs`).
    pub fn new(
        config: PathBuf,
        survives: bool,
        runtime: tokio::runtime::Handle,
    ) -> Arc<Server> {
        let models = Arc::new(Models::default());
        let api_agents = Arc::clone(&models);
        let shared = Shared::new(
            config,
            Settings::default(),
            Box::new(move |_| api_agents.backends()),
        );
        let server = Arc::new_cyclic(|server: &Weak<Server>| Server {
            connection: Connection::new(Arc::new(Heard(server.clone()))),
            shared,
            models,
            runtime,
            sessions: Mutex::default(),
            terminals: Terminals::default(),
            validations: Mutex::default(),
            state: Mutex::new(State {
                connected: false,
                was_connected: false,
                since: Instant::now(),
                keep: KEEP,
                missed: BTreeSet::new(),
            }),
            changed: Condvar::new(),
            greeting: Greeting {
                version: env!("CARGO_PKG_VERSION").to_string(),
                run: new_job_id(),
                survives,
            },
        });
        let asking = Arc::downgrade(&server);
        server.models.asks_with(Box::new(move |event, payload| {
            if let Some(server) = asking.upgrade() {
                server.tell(EVENTS, "", event, payload);
            }
        }));
        server
    }

    fn state(&self) -> std::sync::MutexGuard<'_, State> {
        self.state.lock().expect("the state lock is not poisoned")
    }

    fn sessions(
        &self,
    ) -> std::sync::MutexGuard<'_, HashMap<String, Arc<Session>>> {
        self.sessions
            .lock()
            .expect("the sessions lock is not poisoned")
    }

    fn validations(
        &self,
    ) -> std::sync::MutexGuard<'_, HashMap<String, oneshot::Sender<Value>>>
    {
        self.validations
            .lock()
            .expect("the validations lock is not poisoned")
    }

    fn is_connected(&self) -> bool {
        self.state().connected
    }

    /// Uses `reader` and `writer` as the connection to the app.
    pub fn attach(
        &self,
        reader: impl Read + Send + 'static,
        writer: impl Write + Send + 'static,
    ) {
        let greeting = serde_json::to_vec(&self.greeting)
            .expect("a greeting is valid JSON");
        self.connection.attach(reader, writer, greeting);
    }

    /// The app has greeted. What was held back meanwhile is sent.
    fn opened(&self) {
        let mut state = self.state();
        state.connected = true;
        state.was_connected = true;
        let missed = std::mem::take(&mut state.missed);
        drop(state);
        self.changed.notify_all();
        for (stream, kept) in self.terminals.back() {
            let part = Part::Bytes(kept);
            self.connection.send_urgent(stream, part.encode());
        }
        for window in missed {
            self.tell(EVENTS, &window, MISSED, Value::Null);
        }
    }

    fn lost(&self) {
        let mut state = self.state();
        state.connected = false;
        state.since = Instant::now();
        drop(state);
        self.terminals.lost();
        self.changed.notify_all();
    }

    /// Waits until the program has to end, and ends every session.
    ///   - The connection has been gone for as long as the user allows.
    ///   - The connection is gone, and no window has a session here.
    ///   - The app has never connected, and `FIRST_WAIT` is over.
    pub fn wait_for_end(&self) {
        let mut state = self.state();
        loop {
            if state.connected {
                state = self
                    .changed
                    .wait(state)
                    .expect("the state lock is not poisoned");
                continue;
            }
            let mut keep = FIRST_WAIT;
            if state.was_connected {
                let nothing_runs = self.sessions().is_empty();
                if nothing_runs {
                    break;
                }
                keep = state.keep;
            }
            let gone = state.since.elapsed();
            if gone >= keep {
                break;
            }
            let left = keep - gone;
            state = self
                .changed
                .wait_timeout(state, left)
                .expect("the state lock is not poisoned")
                .0;
        }
        drop(state);
        let sessions = std::mem::take(&mut *self.sessions());
        for session in sessions.into_values() {
            session.stop_agents();
            session.close_folder();
        }
    }

    /// Sends an event of the window `window`.
    fn tell(
        &self,
        stream: u64,
        window: &str,
        event: &str,
        payload: impl Serialize,
    ) {
        let Ok(payload) = serde_json::to_value(payload) else {
            return;
        };
        let told = Told {
            window: window.to_string(),
            event: event.to_string(),
            payload,
        };
        let Ok(message) = serde_json::to_vec(&told) else {
            return;
        };
        if stream == URGENT_EVENTS {
            self.connection.send_urgent(stream, message);
        } else {
            self.connection.send(stream, message);
        }
    }

    /// A session of this server has something to say.
    fn tell_event(&self, window: &str, event: &Event) {
        let mut state = self.state();
        // The end of a command is told only once, so it is never left out.
        let can_be_left_out = !matches!(event, Event::CommandEnded(_));
        if !state.connected && can_be_left_out {
            state.missed.insert(window.to_string());
            return;
        }
        drop(state);
        let stream = match event {
            Event::FileChanged(_) | Event::CommandEnded(_) => URGENT_EVENTS,
            _ => EVENTS,
        };
        self.tell(stream, window, event.name(), event);
    }

    /// The session of the window `window`. It is made when the window calls
    /// for the first time.
    fn session(self: &Arc<Self>, window: &str) -> Arc<Session> {
        let mut sessions = self.sessions();
        if let Some(session) = sessions.get(window) {
            return Arc::clone(session);
        }
        let server = Arc::downgrade(self);
        let label = window.to_string();
        let tell = move |event: &Event| {
            if let Some(server) = server.upgrade() {
                server.tell_event(&label, event);
            }
        };
        let validator = AppValidator {
            server: Arc::downgrade(self),
            window: window.to_string(),
        };
        let session = Session::new(
            Arc::clone(&self.shared),
            Arc::new(tell),
            Arc::new(validator),
        );
        sessions.insert(window.to_string(), Arc::clone(&session));
        session
    }

    /// Sends a message about the call with the stream `stream`.
    fn send_part(&self, stream: u64, part: Part, way: Way) {
        let message = part.encode();
        let is_small = message.len() <= PIECE_BYTES;
        match way {
            Way::InOrder => self.connection.send(stream, message),
            _ if is_small => self.connection.send_urgent(stream, message),
            Way::OnScreen => self.connection.send_newest(stream, message),
            Way::Answer => self.connection.send(stream, message),
        }
    }

    /// Runs the call in `message` and sends its answer.
    async fn answer(self: Arc<Self>, stream: u64, message: Vec<u8>) {
        let Ok(call) = serde_json::from_slice::<Call>(&message) else {
            return;
        };
        if call.command == "terminal_open" {
            return self.open_terminal(stream, call);
        }
        let way = Way::of(&call.command);
        let part = match self.run(stream, call).await {
            Ok(answer) => Part::Answer(answer),
            Err(error) => failed(&error),
        };
        self.send_part(stream, part, way);
    }

    async fn run(self: &Arc<Self>, stream: u64, call: Call) -> Result<Vec<u8>> {
        match call.command.as_str() {
            "helper_settings" => self.take_settings(call.args),
            "helper_folders" => folders::list(call.args).await,
            "helper_syntaxes" => self.take_syntaxes(call.args),
            "helper_model_answer" => self.models.answered(call.args),
            "job_validated" => {
                #[derive(serde::Deserialize)]
                struct Args {
                    token: String,
                    report: Value,
                }
                let args: Args = commands::read_args(call.args)?;
                let waiting = self.validations().remove(&args.token);
                if let Some(waiting) = waiting {
                    let _ = waiting.send(args.report);
                }
                commands::to_json(&())
            }
            // The window was closed. What ran for it is ended.
            "helper_window_closed" => {
                let session = self.sessions().remove(&call.window);
                if let Some(session) = session {
                    session.stop_agents();
                    let _ = tokio::task::spawn_blocking(move || {
                        session.close_folder();
                    })
                    .await;
                }
                commands::to_json(&())
            }
            command => {
                let server = Arc::downgrade(self);
                let reports: Reports = Arc::new(move |report| {
                    if let Some(server) = server.upgrade() {
                        server.send_part(
                            stream,
                            Part::Json(report),
                            Way::InOrder,
                        );
                    }
                });
                let session = self.session(&call.window);
                commands::call(session, command, call.args, reports).await
            }
        }
    }

    /// Takes over the settings of the app.
    fn take_settings(&self, args: Value) -> Result<Vec<u8>> {
        #[derive(serde::Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Args {
            settings: Settings,
            keep_seconds: u64,
            #[serde(default)]
            providers: Vec<OfferedProvider>,
        }
        let args: Args = commands::read_args(args)?;
        let mut settings = args.settings;
        // The paths of agents are paths on the user's own computer.
        settings.agent_paths.clear();
        self.shared.set_settings(settings);
        self.models.offer(args.providers);
        self.state().keep = Duration::from_secs(args.keep_seconds);
        commands::to_json(&())
    }

    /// Takes over the syntax files of the user. Each call brings all of them.
    fn take_syntaxes(&self, args: Value) -> Result<Vec<u8>> {
        #[derive(serde::Deserialize)]
        struct Args {
            files: HashMap<String, String>,
        }
        let args: Args = commands::read_args(args)?;
        let dir = self.shared.syntaxes.dir();
        let failed = |error| AppError::io("keep the syntaxes", error);
        std::fs::create_dir_all(dir).map_err(failed)?;
        for entry in std::fs::read_dir(dir).map_err(failed)?.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if !args.files.contains_key(&name) {
                let _ = std::fs::remove_file(entry.path());
            }
        }
        for (name, text) in args.files {
            // Only a plain name is taken, so that nothing is written outside
            // of the folder.
            let is_plain = Path::new(&name).file_name()
                == Some(std::ffi::OsStr::new(&name));
            if is_plain {
                std::fs::write(dir.join(name), text).map_err(failed)?;
            }
        }
        commands::to_json(&())
    }

    /// Opens a terminal. Its output and its end are sent on the stream of the
    /// call. A terminal is urgent: the interface confirms what it has drawn,
    /// so no more than `HIGH_WATER` bytes of it are ever on the way.
    fn open_terminal(self: Arc<Self>, stream: u64, call: Call) {
        #[derive(serde::Deserialize)]
        struct Args {
            cols: u16,
            rows: u16,
        }
        #[derive(Serialize)]
        struct Ended {
            exit: Option<u32>,
        }
        let session = self.session(&call.window);
        self.terminals.begin(stream, &session);
        let server = Arc::downgrade(&self);
        let sink = move |output| {
            let Some(server) = server.upgrade() else {
                return;
            };
            let part = match output {
                Output::Data(bytes) => {
                    let now = server.terminals.printed(stream, bytes);
                    now.map(Part::Bytes)
                }
                Output::Exit(exit) => {
                    server.terminals.ended(stream);
                    serde_json::to_vec(&Ended { exit }).ok().map(Part::Json)
                }
            };
            if let Some(part) = part {
                server.connection.send_urgent(stream, part.encode());
            }
        };
        // Starting a shell can read the user's profile first, which takes a
        // moment.
        let runtime = self.runtime.clone();
        runtime.spawn_blocking(move || {
            let opened = commands::read_args::<Args>(call.args)
                .and_then(|args| {
                    let sink = Box::new(sink);
                    session.open_terminal(args.cols, args.rows, sink)
                })
                .and_then(|opened| {
                    self.terminals.started(stream, opened.id);
                    commands::to_json(&opened)
                });
            let part = match opened {
                Ok(answer) => Part::Answer(answer),
                Err(error) => {
                    self.terminals.ended(stream);
                    failed(&error)
                }
            };
            self.connection.send_urgent(stream, part.encode());
        });
    }
}

fn failed(error: &AppError) -> Part {
    Part::Failed(serde_json::to_vec(error).unwrap_or_default())
}
