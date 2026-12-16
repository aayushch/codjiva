//! One connection to a language server: the messages that go to it and the
//! messages that come from it.
//!
//! A language server reads messages from its standard input and writes
//! messages to its standard output. Each message is a JSON object with a
//! header in front that gives its length in bytes (`Content-Length`).
//! There are three kinds.
//!   - A request has a `method` and an `id`, and the other side answers
//!     it with a message that has the same `id`.
//!   - A notification has a `method` and no `id`, and is not answered.
//!   - An answer has an `id` and a `result` or an `error`.
//!
//! Which threads there are, for each connection.
//!   - One thread reads the messages of the server (`read_loop`). Reading
//!     waits until there is something to read. This thread gives each
//!     message to the [`Handler`] and to the code that waits for an
//!     answer, so neither of them may wait for another answer of the same
//!     server.
//!   - One thread writes the messages for the server (`write_loop`). A
//!     server that is busy does not read, and a write then waits. With a
//!     thread of its own, that wait is never the wait of a caller.
//!   - One thread reads what the server prints for people, on its
//!     standard error, and keeps the last lines of it (`error_loop`).
//!
//! A server that stops reading. The messages that wait to be written are
//! counted in bytes. When more than [`OUTBOX_LIMIT`] bytes wait, the
//! connection is closed and the server is ended, and the [`Handler`] is
//! told that the server is gone.

use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::io::{BufRead, BufReader, Read, Write};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicUsize, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// The connection is closed when more bytes than this wait to be written
/// to the server. A server reads a message as soon as it is free, so this
/// much can only wait when the server has stopped reading. The largest
/// message the app sends is the text of a file of 2 MiB, so the number
/// leaves room for a few dozen of them.
const OUTBOX_LIMIT: usize = 64 * 1024 * 1024;

/// A message of the server that is longer than this is read and dropped.
/// The largest answers that were measured for files of up to 2 MiB were
/// 4.3 MB (a completion list of rust-analyzer) and 1.9 MB (10,000
/// references), so an answer of this size is not one the app can use.
const MESSAGE_LIMIT: usize = 64 * 1024 * 1024;

/// How many of the last lines a server printed for people are kept, and
/// how many characters of each. They are shown when the server ends by
/// itself, to say why.
const ERROR_LINES_KEPT: usize = 20;
const ERROR_LINE_CHARS: usize = 300;

/// How long a server gets to end by itself after it was asked to, before
/// it is ended by force. The servers that were tried end within 100 ms.
const SHUTDOWN_GRACE: Duration = Duration::from_secs(2);

/// Why a request has no result.
#[derive(Debug, Clone, PartialEq)]
pub enum Failure {
    /// The server answered with an error.
    Refused { code: i64, message: String },
    /// The server did not answer in the time the caller gave.
    TimedOut,
    /// The connection is closed: the server has ended or was ended.
    Closed,
}

/// The answer to a request: its result, or why there is none.
pub type Answer = std::result::Result<Value, Failure>;

/// What a connection tells the code that owns it. Every function is
/// called on the thread that reads the messages of the server, so none of
/// them may wait for an answer of that server.
pub trait Handler: Send + Sync + 'static {
    /// The server sent a notification.
    fn notification(&self, method: &str, params: Value);
    /// The server sent a request. The result is sent back as its answer.
    /// With `None`, the server is told that the method is not known.
    fn request(&self, method: &str, params: Value) -> Option<Value>;
    /// Every message that has arrived so far has been handed over. A
    /// server often sends several messages at once, and this is called
    /// once after all of them.
    fn idle(&self);
    /// The server has ended, or the connection was closed. `why` says
    /// what is known about it, for a person to read.
    fn exited(&self, why: String);
}

/// The code that takes the answer to one request.
type Taker = Box<dyn FnOnce(Answer) + Send>;

struct Shared {
    /// Where the thread that writes takes its messages from. `None` once
    /// the connection is closed.
    outbox: Mutex<Option<mpsc::Sender<Vec<u8>>>>,
    /// How many bytes wait to be written.
    waiting_bytes: AtomicUsize,
    /// The requests that have no answer yet, by their `id`.
    takers: Mutex<HashMap<i64, Taker>>,
    next_id: AtomicI64,
    /// The process of the server. `None` for a connection that was not
    /// made by starting a program, and once the process has been waited
    /// for.
    child: Mutex<Option<Child>>,
    closed: AtomicBool,
    /// The last lines the server printed on its standard error.
    error_lines: Mutex<VecDeque<String>>,
}

/// One connection to a language server. Cloning it gives another handle
/// to the same connection.
#[derive(Clone)]
pub struct Client {
    shared: Arc<Shared>,
}

impl Client {
    /// Starts `command` as a language server and connects to it.
    pub fn start(
        mut command: Command,
        handler: Arc<dyn Handler>,
    ) -> std::io::Result<Client> {
        let mut child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()?;
        let input = child.stdin.take().expect("the input is a pipe");
        let output = child.stdout.take().expect("the output is a pipe");
        let errors = child.stderr.take().expect("the errors are a pipe");
        let client =
            Client::connect(Box::new(output), Box::new(input), handler);
        *client
            .shared
            .child
            .lock()
            .expect("the lock is not poisoned") = Some(child);
        let shared = Arc::clone(&client.shared);
        spawn_named("lsp-errors", move || error_loop(errors, &shared));
        Ok(client)
    }

    /// Connects to a language server that is reached through `from`, which
    /// gives its messages, and `to`, which takes the messages for it.
    /// The tests use it with a server that runs inside the test.
    pub fn connect(
        from: Box<dyn Read + Send>,
        to: Box<dyn Write + Send>,
        handler: Arc<dyn Handler>,
    ) -> Client {
        let (sender, receiver) = mpsc::channel::<Vec<u8>>();
        let shared = Arc::new(Shared {
            outbox: Mutex::new(Some(sender)),
            waiting_bytes: AtomicUsize::new(0),
            takers: Mutex::new(HashMap::new()),
            next_id: AtomicI64::new(1),
            child: Mutex::new(None),
            closed: AtomicBool::new(false),
            error_lines: Mutex::new(VecDeque::new()),
        });
        let client = Client {
            shared: Arc::clone(&shared),
        };
        let writing = Arc::clone(&shared);
        spawn_named("lsp-write", move || write_loop(to, receiver, &writing));
        let reading = client.clone();
        spawn_named("lsp-read", move || read_loop(from, &reading, handler));
        client
    }

    /// Sends a notification.
    pub fn notify(&self, method: &str, params: Value) {
        self.send(
            json!({ "jsonrpc": "2.0", "method": method, "params": params }),
        );
    }

    /// Sends a request. `taker` is called with the answer on the thread
    /// that reads the messages of the server, or at once on this thread
    /// when the connection is closed. Returns the `id` of the request.
    pub fn request_then(
        &self,
        method: &str,
        params: Value,
        taker: impl FnOnce(Answer) + Send + 'static,
    ) -> i64 {
        let id = self.shared.next_id.fetch_add(1, Ordering::SeqCst);
        if self.is_closed() {
            taker(Err(Failure::Closed));
            return id;
        }
        self.shared
            .takers
            .lock()
            .expect("the lock is not poisoned")
            .insert(id, Box::new(taker));
        self.send(json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        }));
        // The connection can have closed between the check and the insert.
        // The request would then never be answered.
        if self.is_closed() {
            self.fail(id, Failure::Closed);
        }
        id
    }

    /// Sends a request and waits for its answer, for at most `limit`. A
    /// request that is not answered in that time is cancelled at the
    /// server. It must not be called on the thread that reads the
    /// messages of the server.
    pub fn request(
        &self,
        method: &str,
        params: Value,
        limit: Duration,
    ) -> Answer {
        let (sender, receiver) = mpsc::sync_channel::<Answer>(1);
        let id = self.request_then(method, params, move |answer| {
            let _ = sender.send(answer);
        });
        match receiver.recv_timeout(limit) {
            Ok(answer) => answer,
            Err(_) => {
                self.shared
                    .takers
                    .lock()
                    .expect("the lock is not poisoned")
                    .remove(&id);
                self.notify("$/cancelRequest", json!({ "id": id }));
                Err(Failure::TimedOut)
            }
        }
    }

    /// True once the server has ended or the connection was closed.
    pub fn is_closed(&self) -> bool {
        self.shared.closed.load(Ordering::SeqCst)
    }

    /// Asks the server to end, and ends it by force if it has not ended
    /// after [`SHUTDOWN_GRACE`]. The call returns at once.
    pub fn end(&self) {
        if self.is_closed() {
            return;
        }
        let asking = self.clone();
        self.request_then("shutdown", Value::Null, move |_| {
            asking.notify("exit", Value::Null);
        });
        let waiting = self.clone();
        spawn_named("lsp-end", move || {
            let began = Instant::now();
            while !waiting.is_closed() && began.elapsed() < SHUTDOWN_GRACE {
                std::thread::sleep(Duration::from_millis(25));
            }
            waiting.kill();
        });
    }

    /// Ends the server by force and closes the connection.
    pub fn kill(&self) {
        self.close();
        let mut child =
            self.shared.child.lock().expect("the lock is not poisoned");
        if let Some(child) = child.as_mut() {
            let _ = child.kill();
        }
    }

    /// Answers the request `id` as a server does that does not know its
    /// method. The tests use it to answer at a time they pick.
    #[cfg(test)]
    pub fn answer_for_test(&self, id: i64) {
        let message = "Method not found".to_string();
        self.fail(
            id,
            Failure::Refused {
                code: -32601,
                message,
            },
        );
    }

    /// Closes the connection: nothing more is written, and every request
    /// that waits is answered with [`Failure::Closed`].
    fn close(&self) {
        self.shared.closed.store(true, Ordering::SeqCst);
        // Dropping the sender ends the thread that writes, which closes
        // the input of the server.
        self.shared
            .outbox
            .lock()
            .expect("the lock is not poisoned")
            .take();
        let takers: Vec<Taker> = self
            .shared
            .takers
            .lock()
            .expect("the lock is not poisoned")
            .drain()
            .map(|(_, taker)| taker)
            .collect();
        for taker in takers {
            taker(Err(Failure::Closed));
        }
    }

    /// Answers the request `id` with `failure`, if it still waits.
    fn fail(&self, id: i64, failure: Failure) {
        let taker = self
            .shared
            .takers
            .lock()
            .expect("the lock is not poisoned")
            .remove(&id);
        if let Some(taker) = taker {
            taker(Err(failure));
        }
    }

    /// Puts `message` in the queue of the thread that writes.
    fn send(&self, message: Value) {
        let body = serde_json::to_vec(&message).expect("a JSON value");
        let mut bytes =
            format!("Content-Length: {}\r\n\r\n", body.len()).into_bytes();
        bytes.extend_from_slice(&body);
        let size = bytes.len();
        let waiting =
            self.shared.waiting_bytes.fetch_add(size, Ordering::SeqCst) + size;
        if waiting > OUTBOX_LIMIT {
            // The server has stopped reading.
            self.kill();
            return;
        }
        let outbox =
            self.shared.outbox.lock().expect("the lock is not poisoned");
        if let Some(sender) = outbox.as_ref() {
            let _ = sender.send(bytes);
        }
    }

    /// What is known about why the server ended: how it exited, and the
    /// last lines it printed on its standard error.
    fn why_ended(&self) -> String {
        let mut child =
            self.shared.child.lock().expect("the lock is not poisoned");
        let status = child.take().and_then(|mut child| child.wait().ok());
        let exit = match status {
            Some(status) => match status.code() {
                Some(code) => format!("It ended with exit code {code}."),
                None => "It was ended by a signal.".to_string(),
            },
            None => "The connection to it closed.".to_string(),
        };
        let lines: Vec<String> = self
            .shared
            .error_lines
            .lock()
            .expect("the lock is not poisoned")
            .iter()
            .cloned()
            .collect();
        if lines.is_empty() {
            exit
        } else {
            format!("{exit} Its last output:\n{}", lines.join("\n"))
        }
    }
}

fn spawn_named(name: &str, work: impl FnOnce() + Send + 'static) {
    std::thread::Builder::new()
        .name(name.to_string())
        .spawn(work)
        .expect("a thread can be started");
}

/// Writes the messages of the queue to the server until the queue is
/// closed or the server does not take a message.
fn write_loop(
    mut to: Box<dyn Write + Send>,
    queue: mpsc::Receiver<Vec<u8>>,
    shared: &Shared,
) {
    for bytes in queue {
        let size = bytes.len();
        let written = to.write_all(&bytes).and_then(|()| to.flush());
        shared.waiting_bytes.fetch_sub(size, Ordering::SeqCst);
        if written.is_err() {
            break;
        }
    }
}

/// Keeps the last lines the server prints on its standard error.
fn error_loop(errors: impl Read, shared: &Shared) {
    for line in BufReader::new(errors).lines() {
        let Ok(line) = line else { break };
        let line: String = line.chars().take(ERROR_LINE_CHARS).collect();
        let mut lines =
            shared.error_lines.lock().expect("the lock is not poisoned");
        lines.push_back(line);
        if lines.len() > ERROR_LINES_KEPT {
            lines.pop_front();
        }
    }
}

/// Reads the messages of the server and hands each one over, until the
/// server closes its output.
fn read_loop(
    from: Box<dyn Read + Send>,
    client: &Client,
    handler: Arc<dyn Handler>,
) {
    let mut reader = BufReader::new(from);
    loop {
        match read_message(&mut reader) {
            Ok(Some(message)) => dispatch(client, &handler, message),
            // A message that was too long or was not JSON. The next one
            // is read.
            Ok(None) => {}
            Err(_) => break,
        }
        if reader.buffer().is_empty() {
            handler.idle();
        }
    }
    client.close();
    handler.exited(client.why_ended());
}

/// Reads one message: its header lines, an empty line, and its body.
///
/// Returns `Ok(None)` for a message that is longer than
/// [`MESSAGE_LIMIT`], whose body is read and dropped, and for a body that
/// is not JSON. Returns an error when the server has closed its output or
/// the header cannot be read.
pub(super) fn read_message(
    reader: &mut impl BufRead,
) -> std::io::Result<Option<Value>> {
    let broken =
        |what: &str| std::io::Error::new(std::io::ErrorKind::InvalidData, what);
    let mut length: Option<usize> = None;
    loop {
        let mut line = String::new();
        if reader.read_line(&mut line)? == 0 {
            return Err(std::io::ErrorKind::UnexpectedEof.into());
        }
        let line = line.trim_end();
        if line.is_empty() {
            break;
        }
        if let Some((name, value)) = line.split_once(':') {
            if name.eq_ignore_ascii_case("Content-Length") {
                length = value.trim().parse().ok();
            }
        }
    }
    let length = length.ok_or_else(|| broken("no Content-Length"))?;
    if length > MESSAGE_LIMIT {
        std::io::copy(
            &mut reader.by_ref().take(length as u64),
            &mut std::io::sink(),
        )?;
        return Ok(None);
    }
    let mut body = vec![0; length];
    reader.read_exact(&mut body)?;
    Ok(serde_json::from_slice(&body).ok())
}

/// Hands one message of the server to the code it is for.
fn dispatch(client: &Client, handler: &Arc<dyn Handler>, mut message: Value) {
    let id = message.get("id").cloned();
    let method = message
        .get("method")
        .and_then(Value::as_str)
        .map(str::to_string);
    let params = message
        .get_mut("params")
        .map(Value::take)
        .unwrap_or(Value::Null);
    match (method, id) {
        (Some(method), Some(id)) => {
            let reply = match handler.request(&method, params) {
                Some(result) => {
                    json!({ "jsonrpc": "2.0", "id": id, "result": result })
                }
                None => json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "error": { "code": -32601, "message": "Method not found" },
                }),
            };
            client.send(reply);
        }
        (Some(method), None) => handler.notification(&method, params),
        (None, Some(id)) => {
            let Some(id) = id.as_i64() else { return };
            let taker = client
                .shared
                .takers
                .lock()
                .expect("the lock is not poisoned")
                .remove(&id);
            let Some(taker) = taker else { return };
            let answer = match message.get_mut("error") {
                Some(error) if !error.is_null() => Err(Failure::Refused {
                    code: error
                        .get("code")
                        .and_then(Value::as_i64)
                        .unwrap_or(0),
                    message: error
                        .get("message")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string(),
                }),
                _ => Ok(message
                    .get_mut("result")
                    .map(Value::take)
                    .unwrap_or(Value::Null)),
            };
            taker(answer);
        }
        (None, None) => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    fn framed(body: &str) -> Vec<u8> {
        format!("Content-Length: {}\r\n\r\n{body}", body.len()).into_bytes()
    }

    #[test]
    fn a_message_is_read_by_the_length_its_header_gives() {
        let mut bytes = framed(r#"{"id":1,"result":"é"}"#);
        bytes.extend(framed(r#"{"method":"m"}"#));
        let mut reader = Cursor::new(bytes);
        let first = read_message(&mut reader).unwrap().unwrap();
        assert_eq!(first["result"], "é");
        let second = read_message(&mut reader).unwrap().unwrap();
        assert_eq!(second["method"], "m");
        // The end of the output is an error, which ends the reading.
        assert!(read_message(&mut reader).is_err());
    }

    #[test]
    fn a_body_that_is_not_json_is_skipped_and_the_next_message_is_read() {
        let mut bytes = framed("not json");
        bytes.extend(framed(r#"{"method":"after"}"#));
        let mut reader = Cursor::new(bytes);
        assert!(read_message(&mut reader).unwrap().is_none());
        let next = read_message(&mut reader).unwrap().unwrap();
        assert_eq!(next["method"], "after");
    }

    #[test]
    fn a_header_without_a_length_ends_the_reading() {
        let mut reader = Cursor::new(b"Content-Type: x\r\n\r\n{}".to_vec());
        assert!(read_message(&mut reader).is_err());
    }
}
