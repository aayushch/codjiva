//! A remote machine as the app sees it.
//!
//! All windows that show a folder of the same machine share one [`Machine`],
//! and so one connection. Calls go out over it, and their answers come back
//! (see `message`).
//!
//! When the connection breaks, a thread makes a new one. It asks the user
//! nothing: with a key or an ssh agent the connection is there again without
//! a word. When the machine wants something only the user can give, such as a
//! password, the thread stops, and the user is shown a button that calls
//! [`Machine::connect`].
//!
//! Calls that are made while there is no connection wait. They are sent when
//! it is there again. They fail when what they were about is gone: the
//! Codjiva program on the machine has ended, with the folders that were open
//! in it.

use crate::connection::{Broken, Connection, Handler};
use crate::message::{
    Call, Greeting, Part, Told, EVENTS, FIRST_CALL, URGENT_EVENTS,
};
use crate::ssh::{self, Askpass, Failure, Helpers, Starting};
use serde::Serialize;
use serde_json::Value;
use std::collections::HashMap;
use std::path::PathBuf;
use std::process::Child;
use std::sync::{Arc, Condvar, Mutex, MutexGuard, Weak};
use std::time::Duration;

/// How long the thread that makes the connection again waits before each try.
/// The last value is used for every later try.
const WAITS: &[u64] = &[0, 1, 2, 5, 10, 30];

/// How long a new connection waits for the greeting of the program.
const GREETING_WAIT: Duration = Duration::from_secs(20);

/// The state of the connection, as the interface shows it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "state", rename_all = "camelCase")]
pub enum Status {
    /// The first connection is being made.
    Connecting,
    /// `survives` is false when what runs on the machine ends with the
    /// connection (see `Greeting::survives`).
    Connected { survives: bool },
    /// The connection broke, and a new one is being made.
    Reconnecting,
    /// A new connection needs the user. `why` is what `ssh` said.
    NeedsUser { why: String },
    /// There is no connection, and what ran on the machine is gone.
    Ended { why: String },
}

/// Who is told what happens to a machine. The functions are called on the
/// threads of the connection, so they must return at once.
pub trait Owner: Send + Sync + 'static {
    fn status(&self, machine: &str, status: &Status);
    fn told(&self, machine: &str, told: Told);
}

/// Gets every message about a call.
pub type Sink = Box<dyn Fn(Part) + Send + Sync>;

struct Pending {
    window: String,
    sink: Arc<Sink>,
    /// True for a call that goes on reporting after its answer.
    reports: bool,
}

struct State {
    status: Status,
    /// The connection to the program that runs now. A program that was
    /// started again gets a new one, because it knows none of the messages.
    connection: Arc<Connection>,
    /// Counts the connections above. What the older ones say is not heard.
    number: u64,
    /// What the program that runs now said of itself.
    greeting: Option<Greeting>,
    pending: HashMap<u64, Pending>,
    next: u64,
    child: Option<Child>,
    /// True while a thread makes the connection again.
    retrying: bool,
}

pub struct Machine {
    /// What the user would type after the command `ssh`.
    pub name: String,
    program: PathBuf,
    /// The folder of the program on the machine. It is the same for every
    /// connection, so that each one reaches the same program.
    run: String,
    helpers: Arc<dyn Helpers>,
    owner: Arc<dyn Owner>,
    state: Mutex<State>,
    /// Wakes the ones that wait for a greeting or for the time of the next
    /// try.
    changed: Condvar,
    starting: Starting,
    /// Held while a connection is being made, so that only one is.
    connecting: Mutex<()>,
}

/// Passes on what the connection `number` of a machine says.
struct Heard {
    machine: Weak<Machine>,
    number: u64,
}

impl Handler for Heard {
    fn on_message(&self, stream: u64, message: Vec<u8>) {
        if let Some(machine) = self.machine.upgrade() {
            machine.heard(self.number, stream, message);
        }
    }

    fn on_open(&self, hello: Vec<u8>) {
        let greeting = serde_json::from_slice(&hello).ok();
        if let Some(machine) = self.machine.upgrade() {
            machine.greeted(self.number, greeting);
        }
    }

    fn on_broken(&self, why: Broken) {
        if let Some(machine) = self.machine.upgrade() {
            machine.broken(self.number, why);
        }
    }
}

/// The error of a call whose folder is gone, as the interface gets it.
fn gone(machine: &str) -> Part {
    let error = serde_json::json!({
        "code": "connection_lost",
        "message": format!("The connection to {machine} is gone."),
    });
    Part::Failed(error.to_string().into_bytes())
}

impl Machine {
    /// A machine without a connection. `program` is the program `ssh`, and
    /// `run` a name that no other running app uses.
    pub fn new(
        name: String,
        program: PathBuf,
        run: String,
        helpers: Arc<dyn Helpers>,
        owner: Arc<dyn Owner>,
    ) -> Arc<Machine> {
        Arc::new_cyclic(|machine: &Weak<Machine>| {
            let heard = Heard {
                machine: machine.clone(),
                number: 1,
            };
            Machine {
                name,
                program,
                run,
                helpers,
                owner,
                state: Mutex::new(State {
                    status: Status::Connecting,
                    connection: Connection::new(Arc::new(heard)),
                    number: 1,
                    greeting: None,
                    pending: HashMap::new(),
                    next: FIRST_CALL,
                    child: None,
                    retrying: false,
                }),
                changed: Condvar::new(),
                starting: Starting::default(),
                connecting: Mutex::new(()),
            }
        })
    }

    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().expect("the machine lock is not poisoned")
    }

    pub fn status(&self) -> Status {
        self.state().status.clone()
    }

    fn set_status(&self, status: Status) {
        let mut state = self.state();
        if state.status == status {
            return;
        }
        state.status = status.clone();
        drop(state);
        self.changed.notify_all();
        self.owner.status(&self.name, &status);
    }

    /// Makes a connection, and returns when it is there. With `askpass`, the
    /// user is asked for what `ssh` needs. This can take long, so it is called
    /// on a thread of its own.
    pub fn connect(
        self: &Arc<Self>,
        askpass: Option<&Askpass>,
    ) -> Result<(), Failure> {
        let _one = self
            .connecting
            .lock()
            .expect("the connecting lock is not poisoned");
        if matches!(self.status(), Status::Connected { .. }) {
            return Ok(());
        }
        let ready = ssh::start(
            &self.program,
            &self.name,
            &self.run,
            askpass,
            self.helpers.as_ref(),
            &self.starting,
        )?;
        let version = env!("CARGO_PKG_VERSION");
        let hello = Greeting {
            version: version.to_string(),
            run: String::new(),
            survives: true,
        };
        let hello = serde_json::to_vec(&hello).expect("a greeting is JSON");
        let mut state = self.state();
        end_child(state.child.replace(ready.child));
        let before = state.number;
        let connection = Arc::clone(&state.connection);
        drop(state);
        connection.attach(ready.reader, ready.writer, hello.clone());
        self.wait_for_greeting(before)
    }

    /// Waits until the program has greeted on the connection that was just
    /// made. When the program turns out to be another one than before, the
    /// connection `before` is given up, and this fails. The next try then
    /// starts anew.
    fn wait_for_greeting(self: &Arc<Self>, before: u64) -> Result<(), Failure> {
        let version = env!("CARGO_PKG_VERSION");
        let (state, waited) = self
            .changed
            .wait_timeout_while(self.state(), GREETING_WAIT, |state| {
                let greeted = matches!(state.status, Status::Connected { .. });
                let is_open = state.child.is_some();
                !greeted && is_open && state.number == before
            })
            .expect("the machine lock is not poisoned");
        if waited.timed_out() {
            let text = "Codjiva on the remote machine did not answer.";
            return Err(Failure::Unreachable(text.to_string()));
        }
        if state.number != before {
            let text = "Codjiva on the remote machine was started again.";
            return Err(Failure::Unreachable(text.to_string()));
        }
        if !matches!(state.status, Status::Connected { .. }) {
            let text = "The connection was closed before Codjiva answered.";
            return Err(Failure::Unreachable(text.to_string()));
        }
        let theirs = state.greeting.as_ref().map(|one| one.version.as_str());
        if theirs != Some(version) {
            let text = format!(
                "Codjiva on the remote machine has the version {}, and this \
                 app has {version}.",
                theirs.unwrap_or("unknown")
            );
            drop(state);
            self.give_up(&text);
            return Err(Failure::Unusable(text));
        }
        Ok(())
    }

    /// Stops a connection that is being made, for example because the user
    /// has closed the question for the password.
    pub fn stop_connecting(&self) {
        let pid = *self.starting.lock().expect("the lock is not poisoned");
        if let Some(pid) = pid {
            end_process(pid);
        }
    }

    /// Calls the command `command` for the window `window`. Every message
    /// about the call goes to `sink`. Returns the stream of the call.
    /// `reports` says that messages follow the answer, as for a terminal.
    pub fn call(
        &self,
        window: &str,
        command: &str,
        args: Value,
        reports: bool,
        sink: Sink,
    ) -> u64 {
        let call = Call {
            window: window.to_string(),
            command: command.to_string(),
            args,
        };
        let message = serde_json::to_vec(&call).expect("a call is JSON");
        let mut state = self.state();
        if matches!(state.status, Status::Ended { .. }) {
            drop(state);
            sink(gone(&self.name));
            return 0;
        }
        let stream = state.next;
        state.next += 1;
        let pending = Pending {
            window: window.to_string(),
            sink: Arc::new(sink),
            reports,
        };
        state.pending.insert(stream, pending);
        let is_small = message.len() <= crate::queue::PIECE_BYTES;
        if is_small {
            state.connection.send_urgent(stream, message);
        } else {
            state.connection.send(stream, message);
        }
        stream
    }

    /// The window `window` is closed or shows another folder. What runs for
    /// it on the machine is ended, and nobody waits for its calls any more.
    /// `done` gets the answer when that has happened.
    pub fn window_closed(&self, window: &str, done: Sink) {
        let mut state = self.state();
        state.pending.retain(|_, pending| pending.window != window);
        drop(state);
        self.call(window, "helper_window_closed", Value::Null, false, done);
    }

    /// Ends the connection for good. The program on the machine ends as well
    /// when no window has a folder open there.
    pub fn close(self: &Arc<Self>) {
        self.give_up("The connection was closed.");
        end_child(self.state().child.take());
    }

    fn heard(&self, number: u64, stream: u64, message: Vec<u8>) {
        if stream == EVENTS || stream == URGENT_EVENTS {
            let is_current = self.state().number == number;
            let told = serde_json::from_slice::<Told>(&message).ok();
            if let Some(told) = told.filter(|_| is_current) {
                self.owner.told(&self.name, told);
            }
            return;
        }
        let Some(part) = Part::decode(message) else {
            return;
        };
        let mut state = self.state();
        if state.number != number {
            return;
        }
        let Some(pending) = state.pending.get(&stream) else {
            return;
        };
        let sink = Arc::clone(&pending.sink);
        let is_last = match part {
            Part::Failed(_) => true,
            Part::Answer(_) => !pending.reports,
            Part::Json(_) | Part::Bytes(_) => false,
        };
        if is_last {
            state.pending.remove(&stream);
        }
        drop(state);
        sink(part);
    }

    fn greeted(&self, number: u64, greeting: Option<Greeting>) {
        let Some(greeting) = greeting else {
            return;
        };
        let mut state = self.state();
        if state.number != number {
            return;
        }
        let survives = greeting.survives;
        state.greeting = Some(greeting);
        drop(state);
        self.set_status(Status::Connected { survives });
    }

    fn broken(self: &Arc<Self>, number: u64, why: Broken) {
        let mut state = self.state();
        if state.number != number {
            return;
        }
        let was_open = matches!(state.status, Status::Connected { .. });
        end_child(state.child.take());
        self.changed.notify_all();
        if let Broken::Hopeless(why) = why {
            drop(state);
            self.give_up(&why);
            return;
        }
        if !was_open || state.retrying {
            return;
        }
        state.retrying = true;
        drop(state);
        self.set_status(Status::Reconnecting);
        let this = Arc::clone(self);
        std::thread::Builder::new()
            .name("remote-reconnect".to_string())
            .spawn(move || this.try_again_and_again())
            .expect("a thread can be started");
    }

    /// Makes the connection again, without asking the user anything.
    fn try_again_and_again(self: &Arc<Self>) {
        for tries in 0.. {
            let wait = WAITS[tries.min(WAITS.len() - 1)];
            let state = self.state();
            let (state, _) = self
                .changed
                .wait_timeout_while(state, Duration::from_secs(wait), |s| {
                    s.status == Status::Reconnecting
                })
                .expect("the machine lock is not poisoned");
            let is_wanted = state.status == Status::Reconnecting;
            drop(state);
            if !is_wanted {
                break;
            }
            match self.connect(None) {
                Ok(()) => break,
                Err(Failure::NeedsUser(why)) => {
                    self.set_status(Status::NeedsUser { why });
                    break;
                }
                Err(Failure::Unusable(why)) => {
                    self.give_up(&why);
                    break;
                }
                Err(Failure::Unreachable(_)) => {}
            }
        }
        let mut state = self.state();
        state.retrying = false;
        // The connection can have broken again before the line above.
        let broke_again = state.status == Status::Reconnecting;
        drop(state);
        if broke_again {
            self.give_up("The connection broke again and again.");
        }
    }

    /// What ran on the machine is gone. Every call that waits fails, and the
    /// next connection starts anew.
    fn give_up(self: &Arc<Self>, why: &str) {
        let mut state = self.state();
        state.number += 1;
        let heard = Heard {
            machine: Arc::downgrade(self),
            number: state.number,
        };
        state.connection = Connection::new(Arc::new(heard));
        state.greeting = None;
        let pending = std::mem::take(&mut state.pending);
        drop(state);
        self.set_status(Status::Ended {
            why: why.to_string(),
        });
        self.changed.notify_all();
        for pending in pending.into_values() {
            (pending.sink)(gone(&self.name));
        }
    }
}

/// Ends the process of a session. It is waited for on a thread of its own.
fn end_child(child: Option<Child>) {
    let Some(mut child) = child else {
        return;
    };
    std::thread::spawn(move || {
        let _ = child.kill();
        let _ = child.wait();
    });
}

#[cfg(unix)]
fn end_process(pid: u32) {
    unsafe { libc::kill(pid as libc::pid_t, libc::SIGTERM) };
}

#[cfg(windows)]
fn end_process(pid: u32) {
    let _ = std::process::Command::new("taskkill")
        .args(["/PID", &pid.to_string(), "/T", "/F"])
        .output();
}
