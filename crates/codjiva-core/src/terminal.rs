//! The shells of the terminal panel.
//!
//! A terminal is a shell that runs in a pseudo terminal: a pty on macOS and
//! Linux, ConPTY on Windows. The interface draws what the shell prints and
//! sends what the user types. [`Terminals`] holds the terminals that are
//! open, and [`Terminals::open`] starts one.
//!
//! What the shell prints reaches the interface through the function that
//! [`Terminals::open`] is given (the "sink" in this file), as
//! [`Output::Data`], and the end of the shell as [`Output::Exit`].
//!
//! Which threads there are.
//!   - Each terminal has a thread that reads what the shell prints
//!     (`read_loop`). Reading waits until there is something to read, so
//!     it cannot share a thread with another terminal.
//!   - Each terminal has a thread that waits for the shell to end
//!     (`wait_loop`).
//!   - All terminals share one thread that gives the output to the sinks
//!     (`send_loop`). It runs only while there is output to give.
//!
//! A program that prints without end. Two rules keep it from filling the
//! memory and from keeping the window busy. Both are the rules of the
//! terminal of VS Code, with its numbers.
//!   - Output is given to the sink in batches. After the first bytes of a
//!     batch were read, the thread that sends waits [`BATCH_WAIT`], and
//!     then sends everything that was read in that time as one piece.
//!   - The interface says how many bytes it has drawn ([`Terminals::ack`]).
//!     When more than [`HIGH_WATER`] bytes were read and are not drawn
//!     yet, the terminal stops reading. The program then waits, as it
//!     would on a slow terminal. Reading goes on when fewer than
//!     [`LOW_WATER`] bytes are left.

use crate::error::{AppError, Result};
use portable_pty::{
    native_pty_system, ChildKiller, CommandBuilder, MasterPty, PtySize,
};
use std::collections::{BTreeMap, HashMap};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;

/// How long the output of a terminal is gathered before it is given to the
/// interface as one piece. It is the wait of VS Code's terminal
/// (`TerminalDataBufferer`, 5 ms). A shorter wait means more messages to
/// the window for the same output. A longer wait can be seen as a delay
/// between a key and its echo.
pub const BATCH_WAIT: Duration = Duration::from_millis(5);

/// A terminal stops reading from its shell when more bytes than this were
/// read and the interface has not said yet that it drew them. It is the
/// number of VS Code's terminal (`HighWatermarkChars`). It bounds the
/// memory a terminal uses for output that waits: this number plus one read
/// of [`READ_SIZE`] bytes.
pub const HIGH_WATER: usize = 100_000;

/// A terminal that stopped reading reads again when fewer bytes than this
/// are left that the interface has not drawn. It is the number of VS
/// Code's terminal (`LowWatermarkChars`).
pub const LOW_WATER: usize = 5_000;

/// How many bytes one read from the shell asks for at most. A pty of Linux
/// gives at most 4,095 bytes in one read, so a larger number would only
/// loosen the bound [`HIGH_WATER`] gives.
const READ_SIZE: usize = 4096;

/// How long a terminal goes on reading after its shell has ended, so that
/// the last lines the shell printed are not lost. Reading ends sooner when
/// there is nothing left to read. It is the wait of VS Code's terminal
/// (`DataFlushTimeout`). A program the shell started in the background can
/// keep the pseudo terminal open, and reading would then never end by
/// itself.
const FLUSH_GRACE: Duration = Duration::from_millis(250);

/// The program a terminal runs and its arguments.
#[derive(Debug, Clone, PartialEq)]
pub struct Shell {
    pub program: String,
    pub args: Vec<String>,
}

impl Shell {
    /// The name of the program without its folder and, on Windows, without
    /// `.exe`: `zsh` for `/bin/zsh`, `pwsh` for `C:\...\pwsh.exe`. The
    /// interface shows it as the name of the terminal.
    pub fn name(&self) -> String {
        let file = self
            .program
            .rsplit(['/', '\\'])
            .next()
            .unwrap_or(&self.program);
        let lower = file.to_ascii_lowercase();
        match lower.strip_suffix(".exe") {
            Some(_) => file[..file.len() - 4].to_string(),
            None => file.to_string(),
        }
    }
}

/// What a terminal is started with.
pub struct Launch {
    pub shell: Shell,
    /// The folder the shell starts in.
    pub cwd: PathBuf,
    /// Every environment variable the shell gets (see [`terminal_env`]).
    pub env: BTreeMap<String, String>,
    /// The size of the terminal in characters.
    pub cols: u16,
    pub rows: u16,
}

/// What a terminal gives to the interface.
#[derive(Debug, Clone, PartialEq)]
pub enum Output {
    /// Bytes the shell printed, in the order it printed them. A character
    /// of several bytes can be cut between two pieces.
    Data(Vec<u8>),
    /// The shell has ended, with its exit code. The code is `None` when a
    /// signal ended the shell. Nothing follows this.
    Exit(Option<u32>),
}

/// The function a terminal gives its output to.
pub type Sink = Box<dyn Fn(Output) + Send + Sync>;

/// The terminals that are open, by their number.
pub struct Terminals {
    open: Arc<Mutex<HashMap<u32, Arc<Terminal>>>>,
    next: AtomicU32,
    outbox: Arc<Outbox>,
}

impl Default for Terminals {
    fn default() -> Self {
        Terminals {
            open: Arc::default(),
            next: AtomicU32::new(1),
            outbox: Arc::default(),
        }
    }
}

impl Drop for Terminals {
    /// Ends every shell and the thread that sends output.
    fn drop(&mut self) {
        self.close_all();
        self.outbox.queue.lock().expect("the lock is whole").closed = true;
        self.outbox.wake.notify_all();
    }
}

impl Terminals {
    /// Starts the shell of `launch` in a new pseudo terminal and answers
    /// the number of the terminal. `sink` is called with what the shell
    /// prints and, last, with the end of the shell. It is called on the
    /// thread that sends output, never on the thread of the caller.
    ///
    /// Fails when the folder to start in is not a folder, and when the
    /// pseudo terminal or the shell cannot be started.
    pub fn open(&self, launch: Launch, sink: Sink) -> Result<u32> {
        if !launch.cwd.is_dir() {
            return Err(AppError::new(
                "terminal_failed",
                format!(
                    "The folder to start the terminal in, {}, does not exist.",
                    launch.cwd.display()
                ),
            ));
        }
        let failed = |doing: &str, error: &dyn std::fmt::Display| {
            AppError::new("terminal_failed", format!("Could not {doing}."))
                .with_detail(error)
        };
        let pair = native_pty_system()
            .openpty(size_of(launch.cols, launch.rows))
            .map_err(|e| failed("open a pseudo terminal", &e))?;
        let mut command = CommandBuilder::new(&launch.shell.program);
        command.args(&launch.shell.args);
        command.env_clear();
        for (name, value) in &launch.env {
            command.env(name, value);
        }
        command.cwd(&launch.cwd);
        let child = pair.slave.spawn_command(command).map_err(|e| {
            failed(&format!("start the shell {}", launch.shell.program), &e)
        })?;
        // The shell has its own copy of this end of the pseudo terminal.
        // While the app holds one too, reading never ends on Windows.
        drop(pair.slave);
        let reader = pair
            .master
            .try_clone_reader()
            .map_err(|e| failed("read from the pseudo terminal", &e))?;
        let writer = pair
            .master
            .take_writer()
            .map_err(|e| failed("write to the pseudo terminal", &e))?;
        #[cfg(unix)]
        let wake = WakePipe::new()
            .map_err(|e| failed("open a pseudo terminal", &e))?;
        let terminal = Arc::new(Terminal {
            sink,
            #[cfg(unix)]
            fd: pair.master.as_raw_fd(),
            #[cfg(unix)]
            wake,
            killer: Mutex::new(child.clone_killer()),
            writing: Mutex::new(()),
            ends: Mutex::new(Ends {
                master: Some(pair.master),
                writer: Some(writer),
            }),
            state: Mutex::new(State::default()),
            changed: Condvar::new(),
        });
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        self.open
            .lock()
            .expect("the lock is whole")
            .insert(id, Arc::clone(&terminal));
        self.outbox.start();
        let spawned = (|| {
            let (one, outbox) =
                (Arc::clone(&terminal), Arc::clone(&self.outbox));
            std::thread::Builder::new()
                .name(format!("terminal {id} read"))
                .spawn(move || read_loop(&one, reader, &outbox))?;
            let (one, outbox) =
                (Arc::clone(&terminal), Arc::clone(&self.outbox));
            let open = Arc::clone(&self.open);
            std::thread::Builder::new()
                .name(format!("terminal {id} wait"))
                .spawn(move || wait_loop(id, &one, child, &outbox, &open))
        })();
        if let Err(error) = spawned {
            self.close(id);
            return Err(failed("start a thread for the terminal", &error));
        }
        Ok(id)
    }

    /// Gives `data` to the shell of terminal `id` as if the user had typed
    /// it. This waits while the shell does not read what it is given, so
    /// it must not be called on the thread of the interface. A terminal
    /// that has ended takes nothing, and that is not an error.
    ///
    /// Two writes to one terminal at the same time do not mix: the second
    /// waits until the first is done.
    pub fn write(&self, id: u32, data: &[u8]) -> Result<()> {
        let Some(terminal) = self.get(id) else {
            return Ok(());
        };
        let _one_at_a_time =
            terminal.writing.lock().expect("the lock is whole");
        // The writer is taken out of the terminal while it is used, so that
        // a write that waits does not keep `resize` or the end of the
        // terminal waiting for the lock.
        let Some(mut writer) = terminal.take_writer() else {
            return Ok(());
        };
        let result = writer.write_all(data).and_then(|()| writer.flush());
        terminal.give_writer(writer);
        match result {
            Ok(()) => Ok(()),
            // The shell has ended and the interface has not heard of it
            // yet.
            Err(_) if terminal.state().stopping => Ok(()),
            Err(error) => Err(AppError::io("write to the terminal", error)),
        }
    }

    /// Tells the shell of terminal `id` that the terminal now has `cols`
    /// columns and `rows` rows. A program that draws on the whole screen
    /// then draws itself again.
    pub fn resize(&self, id: u32, cols: u16, rows: u16) -> Result<()> {
        let Some(terminal) = self.get(id) else {
            return Ok(());
        };
        let ends = terminal.ends.lock().expect("the lock is whole");
        match &ends.master {
            Some(master) => master.resize(size_of(cols, rows)).map_err(|e| {
                AppError::new(
                    "terminal_failed",
                    "Could not resize the terminal.",
                )
                .with_detail(e)
            }),
            None => Ok(()),
        }
    }

    /// The interface has drawn `bytes` more bytes of the output of
    /// terminal `id`. A terminal that stopped reading because too much
    /// output was waiting reads again once fewer than [`LOW_WATER`] bytes
    /// are left.
    pub fn ack(&self, id: u32, bytes: usize) {
        let Some(terminal) = self.get(id) else {
            return;
        };
        let mut state = terminal.state();
        state.waiting = state.waiting.saturating_sub(bytes);
        if state.held && state.waiting < LOW_WATER {
            state.held = false;
            terminal.changed.notify_all();
        }
    }

    /// Ends terminal `id`. Its shell is told to end, as when the window of
    /// a terminal is closed: with the signal SIGHUP on macOS and Linux, and
    /// by ending the process on Windows. The sink is not called again for
    /// output, and is still called with the end of the shell.
    pub fn close(&self, id: u32) {
        let terminal = self.open.lock().expect("the lock is whole").remove(&id);
        if let Some(terminal) = terminal {
            terminal.end();
        }
    }

    /// Ends every terminal.
    pub fn close_all(&self) {
        let all: Vec<Arc<Terminal>> = self
            .open
            .lock()
            .expect("the lock is whole")
            .drain()
            .map(|(_, terminal)| terminal)
            .collect();
        for terminal in all {
            terminal.end();
        }
    }

    /// How many terminals are open.
    pub fn count(&self) -> usize {
        self.open.lock().expect("the lock is whole").len()
    }

    fn get(&self, id: u32) -> Option<Arc<Terminal>> {
        self.open
            .lock()
            .expect("the lock is whole")
            .get(&id)
            .cloned()
    }
}

/// One open terminal.
struct Terminal {
    sink: Sink,
    /// The file descriptor of the app's end of the pseudo terminal. It
    /// belongs to `ends.master` and is valid until that is dropped, which
    /// `read_loop` does when it ends. Only `read_loop` uses it.
    #[cfg(unix)]
    fd: Option<std::os::fd::RawFd>,
    /// `read_loop` waits for output of the shell and for a byte in this
    /// pipe at the same time, so that it can be told to stop while the
    /// shell prints nothing.
    #[cfg(unix)]
    wake: WakePipe,
    /// Ends the shell (see [`Terminals::close`]).
    killer: Mutex<Box<dyn ChildKiller + Send + Sync>>,
    /// Locked by [`Terminals::write`] for as long as it writes.
    writing: Mutex<()>,
    ends: Mutex<Ends>,
    state: Mutex<State>,
    /// Notified when `state` changed in a way a waiting thread looks for.
    changed: Condvar,
}

/// The app's end of the pseudo terminal. Both are `None` once the terminal
/// has ended. Dropping them closes the pseudo terminal, which tells the
/// programs that still run in it to end.
struct Ends {
    master: Option<Box<dyn MasterPty + Send>>,
    /// `None` also while [`Terminals::write`] uses the writer.
    writer: Option<Box<dyn Write + Send>>,
}

#[derive(Default)]
struct State {
    /// Bytes that were read and wait for the thread that sends.
    pending: Vec<u8>,
    /// True while the terminal is in the list of the thread that sends.
    queued: bool,
    /// How many bytes were read and the interface has not drawn yet (see
    /// [`Terminals::ack`]).
    waiting: usize,
    /// True while reading is stopped because `waiting` went over
    /// [`HIGH_WATER`].
    held: bool,
    /// True once `read_loop` was told to stop.
    stopping: bool,
    /// True once the user closed the terminal. Output that is read after
    /// that is not kept.
    closed: bool,
    /// True once `read_loop` has ended.
    read_done: bool,
    /// Set by `wait_loop` when the shell has ended and everything it
    /// printed is in `pending`: the exit code, when there is one. The
    /// thread that sends gives it to the sink after `pending`.
    exit: Option<Option<u32>>,
}

impl Terminal {
    fn state(&self) -> std::sync::MutexGuard<'_, State> {
        self.state.lock().expect("the lock is whole")
    }

    fn take_writer(&self) -> Option<Box<dyn Write + Send>> {
        self.ends.lock().expect("the lock is whole").writer.take()
    }

    /// Puts the writer back after a write. A terminal that ended meanwhile
    /// does not keep it.
    fn give_writer(&self, writer: Box<dyn Write + Send>) {
        if self.state().read_done {
            return;
        }
        self.ends.lock().expect("the lock is whole").writer = Some(writer);
    }

    /// Tells `read_loop` to stop.
    ///   - On macOS and Linux it is woken through the pipe. It then drops
    ///     the app's end of the pseudo terminal itself.
    ///   - On Windows, reading ends only when the pseudo terminal is
    ///     closed, so the app's end is dropped here. Closing it can wait
    ///     until the output that is left in it was read, which `read_loop`
    ///     does meanwhile.
    fn stop_reading(&self) {
        self.state().stopping = true;
        self.changed.notify_all();
        #[cfg(unix)]
        self.wake.wake();
        #[cfg(windows)]
        self.drop_ends();
    }

    fn drop_ends(&self) {
        let mut ends = self.ends.lock().expect("the lock is whole");
        ends.writer = None;
        ends.master = None;
    }

    /// Ends the terminal because the user closed it.
    fn end(&self) {
        self.state().closed = true;
        let _ = self.killer.lock().expect("the lock is whole").kill();
        self.stop_reading();
    }
}

/// The terminals that have output to give, for the thread that sends.
#[derive(Default)]
struct Outbox {
    queue: Mutex<Queue>,
    wake: Condvar,
}

#[derive(Default)]
struct Queue {
    terminals: Vec<Arc<Terminal>>,
    /// True once the thread that sends was started.
    started: bool,
    /// True once [`Terminals`] was dropped. The thread then ends.
    closed: bool,
}

impl Outbox {
    /// Starts the thread that sends, unless it runs already.
    fn start(self: &Arc<Self>) {
        let mut queue = self.queue.lock().expect("the lock is whole");
        if queue.started {
            return;
        }
        let outbox = Arc::clone(self);
        queue.started = std::thread::Builder::new()
            .name("terminal output".into())
            .spawn(move || send_loop(&outbox))
            .is_ok();
    }

    /// Puts `terminal` in the list of the thread that sends, unless it is
    /// in it. The caller holds the lock of the terminal's state.
    fn add(&self, terminal: &Arc<Terminal>, state: &mut State) {
        if state.queued {
            return;
        }
        state.queued = true;
        self.queue
            .lock()
            .expect("the lock is whole")
            .terminals
            .push(Arc::clone(terminal));
        self.wake.notify_one();
    }
}

/// Gives the output of every terminal to its sink. It sleeps until a
/// terminal has output, waits [`BATCH_WAIT`] so that more can be read, and
/// then gives each terminal's output as one piece. The end of a shell is
/// given after its last output.
fn send_loop(outbox: &Outbox) {
    loop {
        {
            let mut queue = outbox.queue.lock().expect("the lock is whole");
            while queue.terminals.is_empty() && !queue.closed {
                queue = outbox.wake.wait(queue).expect("the lock is whole");
            }
            if queue.closed {
                return;
            }
        }
        std::thread::sleep(BATCH_WAIT);
        let terminals = std::mem::take(
            &mut outbox.queue.lock().expect("the lock is whole").terminals,
        );
        for terminal in terminals {
            let (data, exit) = {
                let mut state = terminal.state();
                state.queued = false;
                (std::mem::take(&mut state.pending), state.exit.take())
            };
            if !data.is_empty() {
                (terminal.sink)(Output::Data(data));
            }
            if let Some(code) = exit {
                (terminal.sink)(Output::Exit(code));
            }
        }
    }
}

/// Reads what the shell prints until the shell has closed the pseudo
/// terminal or the terminal was told to stop, and puts it where the thread
/// that sends finds it. While too much output waits to be drawn, it does
/// not read (see [`HIGH_WATER`]).
fn read_loop(
    terminal: &Arc<Terminal>,
    mut reader: Box<dyn Read + Send>,
    outbox: &Outbox,
) {
    let mut buffer = vec![0u8; READ_SIZE];
    loop {
        {
            let mut state = terminal.state();
            while state.held && !state.stopping {
                state =
                    terminal.changed.wait(state).expect("the lock is whole");
            }
            // On macOS and Linux a terminal that was told to stop reads
            // what is left further down, without waiting. On Windows it
            // goes on reading here until the pseudo terminal is closed,
            // which ends the read: closing a pseudo terminal of Windows
            // can wait until its output was read.
            if state.stopping && cfg!(unix) {
                break;
            }
        }
        #[cfg(unix)]
        if !terminal.readable(None) {
            break;
        }
        let Some(count) = read_some(&mut reader, &mut buffer) else {
            break;
        };
        keep(terminal, outbox, &buffer[..count]);
    }
    // What the shell printed before it ended and was not read yet. A
    // terminal the user closed has no use for it.
    #[cfg(unix)]
    while !terminal.state().closed && terminal.readable(Some(Duration::ZERO)) {
        let Some(count) = read_some(&mut reader, &mut buffer) else {
            break;
        };
        keep(terminal, outbox, &buffer[..count]);
    }
    drop(reader);
    terminal.state().read_done = true;
    terminal.drop_ends();
    terminal.changed.notify_all();
}

/// One read from the shell. Answers how many bytes were read, or `None`
/// when the shell has closed the pseudo terminal or reading failed.
fn read_some(
    reader: &mut Box<dyn Read + Send>,
    buffer: &mut [u8],
) -> Option<usize> {
    loop {
        match reader.read(buffer) {
            Ok(0) => return None,
            Ok(count) => return Some(count),
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
            Err(_) => return None,
        }
    }
}

/// Adds `bytes` to the output that waits for the thread that sends, and
/// stops the reading when too much waits to be drawn.
fn keep(terminal: &Arc<Terminal>, outbox: &Outbox, bytes: &[u8]) {
    let mut state = terminal.state();
    if state.closed {
        return;
    }
    state.pending.extend_from_slice(bytes);
    state.waiting += bytes.len();
    if state.waiting > HIGH_WATER {
        state.held = true;
    }
    outbox.add(terminal, &mut state);
}

/// Waits for the shell to end, lets `read_loop` read what the shell
/// printed last, and then has the end of the shell given to the sink.
fn wait_loop(
    id: u32,
    terminal: &Arc<Terminal>,
    mut child: Box<dyn portable_pty::Child + Send + Sync>,
    outbox: &Outbox,
    open: &Mutex<HashMap<u32, Arc<Terminal>>>,
) {
    let code = child.wait().ok().and_then(|status| {
        if status.signal().is_some() {
            None
        } else {
            Some(status.exit_code())
        }
    });
    // `read_loop` ends by itself when no program holds the pseudo terminal
    // any more. After FLUSH_GRACE it is told to stop.
    {
        let state = terminal.state();
        let _ = terminal
            .changed
            .wait_timeout_while(state, FLUSH_GRACE, |state| !state.read_done)
            .expect("the lock is whole");
    }
    terminal.stop_reading();
    {
        let mut state = terminal.state();
        while !state.read_done {
            state = terminal.changed.wait(state).expect("the lock is whole");
        }
        state.exit = Some(code);
        outbox.add(terminal, &mut state);
    }
    open.lock().expect("the lock is whole").remove(&id);
}

fn size_of(cols: u16, rows: u16) -> PtySize {
    PtySize {
        rows: rows.max(1),
        cols: cols.max(1),
        pixel_width: 0,
        pixel_height: 0,
    }
}

/// A pipe whose only use is to wake `read_loop` while it waits for output
/// of the shell.
#[cfg(unix)]
struct WakePipe {
    read: std::os::fd::OwnedFd,
    write: std::os::fd::OwnedFd,
}

#[cfg(unix)]
impl WakePipe {
    fn new() -> std::io::Result<WakePipe> {
        use std::os::fd::{FromRawFd, OwnedFd};
        let mut fds = [0 as libc::c_int; 2];
        // SAFETY: `fds` has room for the two descriptors `pipe` writes.
        if unsafe { libc::pipe(fds.as_mut_ptr()) } != 0 {
            return Err(std::io::Error::last_os_error());
        }
        // SAFETY: `pipe` succeeded, so both descriptors are open and
        // nothing else owns them.
        let (read, write) = unsafe {
            (OwnedFd::from_raw_fd(fds[0]), OwnedFd::from_raw_fd(fds[1]))
        };
        for fd in [&read, &write] {
            use std::os::fd::AsRawFd;
            // A program the shell starts must not get these descriptors.
            // SAFETY: the descriptor is open.
            unsafe {
                libc::fcntl(fd.as_raw_fd(), libc::F_SETFD, libc::FD_CLOEXEC)
            };
        }
        Ok(WakePipe { read, write })
    }

    fn wake(&self) {
        use std::os::fd::AsRawFd;
        let byte = [1u8];
        // SAFETY: the descriptor is open and `byte` is one byte long.
        unsafe { libc::write(self.write.as_raw_fd(), byte.as_ptr().cast(), 1) };
    }
}

#[cfg(unix)]
impl Terminal {
    /// Waits until the shell has printed something, or until the terminal
    /// was told to stop.
    ///   - With `limit` set, it waits at most that long.
    ///   - Answers true when there is output to read, or when the shell
    ///     has closed the pseudo terminal, which the next read reports.
    ///   - Answers false when the terminal was told to stop and `limit` is
    ///     `None`, and when the time is over.
    fn readable(&self, limit: Option<Duration>) -> bool {
        use std::os::fd::AsRawFd;
        let Some(fd) = self.fd else {
            return true;
        };
        let mut fds = [
            libc::pollfd {
                fd,
                events: libc::POLLIN,
                revents: 0,
            },
            libc::pollfd {
                fd: self.wake.read.as_raw_fd(),
                events: libc::POLLIN,
                revents: 0,
            },
        ];
        // A wait with a limit is the look for output that is left after
        // the terminal was told to stop, so the pipe is not looked at.
        let count = if limit.is_some() { 1 } else { 2 };
        let wait = limit.map_or(-1, |limit| limit.as_millis() as libc::c_int);
        loop {
            // SAFETY: `fds` holds `count` entries, and both descriptors
            // are open: the first until `read_loop`, the only caller,
            // drops the app's end of the pseudo terminal, the second as
            // long as this terminal lives.
            let ready = unsafe { libc::poll(fds.as_mut_ptr(), count, wait) };
            if ready < 0 {
                let error = std::io::Error::last_os_error();
                if error.kind() == std::io::ErrorKind::Interrupted {
                    continue;
                }
                return false;
            }
            if ready == 0 {
                return false;
            }
            if count == 2 && fds[1].revents != 0 {
                return false;
            }
            return fds[0].revents != 0;
        }
    }
}

/// The shell a terminal runs when the user has chosen none, with its
/// arguments. `vars` are the environment variables the shell will get.
/// The rules are those of VS Code's terminal.
///
/// On macOS and Linux:
///   - the program named by the variable `SHELL`;
///   - without that variable, the shell of the user in the password
///     database;
///   - without that entry, `sh`.
///
/// `/bin/false`, which some systems give as the shell of a user, is
/// replaced by `/bin/bash`. On macOS, `bash`, `zsh` and `fish` are started
/// as a login shell (`-l`), as the Terminal app starts them, so they read
/// the files that set up the user's PATH.
#[cfg(unix)]
pub fn default_shell(vars: &BTreeMap<String, String>) -> Shell {
    let program =
        unix_shell(vars.get("SHELL").map(String::as_str), passwd_shell);
    let args = login_args(std::env::consts::OS, &program);
    Shell { program, args }
}

/// On Windows: PowerShell 7 or newer (`pwsh.exe`) when it is installed,
/// and otherwise the Windows PowerShell that is part of Windows. Neither
/// gets arguments.
///
/// `pwsh.exe` is looked for in `PowerShell\<version>` under the folder of
/// installed programs, where the newest version wins, and then in the
/// folders of PATH, which is where the Microsoft Store and other
/// installers put it.
#[cfg(windows)]
pub fn default_shell(vars: &BTreeMap<String, String>) -> Shell {
    let var = |name: &str| {
        vars.iter()
            .find(|(key, _)| key.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.clone())
    };
    let installed = var("ProgramFiles").and_then(|folder| {
        let folder = Path::new(&folder).join("PowerShell");
        let versions: Vec<String> = std::fs::read_dir(&folder)
            .ok()?
            .flatten()
            .filter(|entry| entry.path().join("pwsh.exe").is_file())
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .collect();
        newest_version(&versions)
            .map(|version| folder.join(version).join("pwsh.exe"))
    });
    let on_path = || {
        std::env::split_paths(&var("PATH")?)
            .map(|folder| folder.join("pwsh.exe"))
            .find(|file| file.is_file())
    };
    let program = installed.or_else(on_path).unwrap_or_else(|| {
        Path::new(&var("windir").unwrap_or_else(|| r"C:\Windows".into()))
            .join(r"System32\WindowsPowerShell\v1.0\powershell.exe")
    });
    Shell {
        program: program.to_string_lossy().into_owned(),
        args: Vec::new(),
    }
}

/// The shell of macOS and Linux, from the value of the variable `SHELL`
/// and, when that is missing or empty, from `passwd`, which looks the user
/// up in the password database.
#[cfg_attr(not(unix), allow(dead_code))]
fn unix_shell(
    shell_var: Option<&str>,
    passwd: impl FnOnce() -> Option<String>,
) -> String {
    let shell = shell_var
        .filter(|shell| !shell.is_empty())
        .map(str::to_string)
        .or_else(passwd)
        .unwrap_or_else(|| "sh".to_string());
    if shell == "/bin/false" {
        "/bin/bash".to_string()
    } else {
        shell
    }
}

/// The arguments the shell `program` is started with on the operating
/// system `os` (`macos`, `linux`, ...).
#[cfg_attr(not(unix), allow(dead_code))]
fn login_args(os: &str, program: &str) -> Vec<String> {
    let name = program.rsplit('/').next().unwrap_or(program);
    if os == "macos" && matches!(name, "bash" | "zsh" | "fish") {
        vec!["-l".to_string()]
    } else {
        Vec::new()
    }
}

/// The newest of the folder names `versions`, which are version numbers
/// such as `7` or `7.4`. A name that has a part that is not a number, such
/// as `7-preview`, is left out.
#[cfg_attr(not(windows), allow(dead_code))]
fn newest_version(versions: &[String]) -> Option<&String> {
    versions
        .iter()
        .filter_map(|name| {
            let parts: Option<Vec<u32>> =
                name.split('.').map(|part| part.parse().ok()).collect();
            Some((parts?, name))
        })
        .max_by(|a, b| a.0.cmp(&b.0))
        .map(|(_, name)| name)
}

/// The shell of the user in the password database of the system.
#[cfg(unix)]
fn passwd_shell() -> Option<String> {
    let mut entry: libc::passwd = unsafe { std::mem::zeroed() };
    let mut text = vec![0 as libc::c_char; 16 * 1024];
    let mut found: *mut libc::passwd = std::ptr::null_mut();
    // SAFETY: `entry` and `text` live until the end of this function, and
    // `text` is as long as the length that is passed.
    let failed = unsafe {
        libc::getpwuid_r(
            libc::getuid(),
            &mut entry,
            text.as_mut_ptr(),
            text.len(),
            &mut found,
        )
    };
    if failed != 0 || found.is_null() || entry.pw_shell.is_null() {
        return None;
    }
    // SAFETY: `pw_shell` points at text in `text` that ends with a zero
    // byte.
    let shell = unsafe { std::ffi::CStr::from_ptr(entry.pw_shell) }
        .to_string_lossy()
        .into_owned();
    (!shell.is_empty()).then_some(shell)
}

/// The environment variables a terminal's shell gets: those of `base`,
/// which is the environment of the user's login shell (see `env.rs`), with
/// the ones a terminal sets. They are the ones VS Code's terminal sets.
///   - `TERM` is `xterm-256color` on macOS and Linux, so that programs use
///     colours and the control codes the interface understands. Windows
///     has no such variable.
///   - `COLORTERM` is `truecolor`: the terminal draws 24-bit colours.
///   - `TERM_PROGRAM` and `TERM_PROGRAM_VERSION` name the app.
///   - `LANG` is set to `en_US.UTF-8` when it is missing or names an
///     encoding other than UTF-8, because the interface reads the output
///     as UTF-8.
///   - `PWD` is the folder the shell starts in, on macOS and Linux.
pub fn terminal_env(
    base: &BTreeMap<String, String>,
    cwd: &Path,
    version: &str,
) -> BTreeMap<String, String> {
    let mut vars = base.clone();
    if cfg!(unix) {
        vars.insert("TERM".into(), "xterm-256color".into());
        vars.insert("PWD".into(), cwd.to_string_lossy().into_owned());
    }
    vars.insert("COLORTERM".into(), "truecolor".into());
    vars.insert("TERM_PROGRAM".into(), crate::names::APP_NAME.to_lowercase());
    vars.insert("TERM_PROGRAM_VERSION".into(), version.into());
    if !is_utf8_lang(vars.get("LANG").map(String::as_str)) {
        vars.insert("LANG".into(), "en_US.UTF-8".into());
    }
    vars
}

/// True when the value of `LANG` names UTF-8 or one of the EUC encodings,
/// which VS Code's terminal also leaves alone.
fn is_utf8_lang(lang: Option<&str>) -> bool {
    lang.is_some_and(|lang| {
        lang.ends_with(".UTF-8")
            || lang.ends_with(".utf8")
            || lang.contains(".euc")
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_shell_is_the_variable_then_the_password_database_then_sh() {
        let none = || None;
        assert_eq!(unix_shell(Some("/bin/zsh"), none), "/bin/zsh");
        assert_eq!(
            unix_shell(None, || Some("/usr/bin/fish".into())),
            "/usr/bin/fish"
        );
        assert_eq!(
            unix_shell(Some(""), || Some("/bin/dash".into())),
            "/bin/dash"
        );
        assert_eq!(unix_shell(None, none), "sh");
        assert_eq!(unix_shell(Some("/bin/false"), none), "/bin/bash");
    }

    #[test]
    fn macos_starts_a_login_shell_and_linux_does_not() {
        assert_eq!(login_args("macos", "/bin/zsh"), ["-l"]);
        assert_eq!(login_args("macos", "/opt/homebrew/bin/fish"), ["-l"]);
        assert!(login_args("macos", "/usr/local/bin/nu").is_empty());
        assert!(login_args("linux", "/bin/bash").is_empty());
    }

    #[test]
    fn the_newest_powershell_folder_is_a_plain_version_number() {
        let names: Vec<String> = ["6", "7", "7-preview", "10", "x"]
            .map(String::from)
            .to_vec();
        assert_eq!(newest_version(&names), Some(&"10".to_string()));
        assert_eq!(newest_version(&[]), None);
    }

    #[test]
    fn the_name_of_a_shell_has_no_folder_and_no_exe() {
        let shell = |program: &str| Shell {
            program: program.into(),
            args: vec![],
        };
        assert_eq!(shell("/bin/zsh").name(), "zsh");
        assert_eq!(
            shell(r"C:\Program Files\PowerShell\7\pwsh.exe").name(),
            "pwsh"
        );
        assert_eq!(shell("sh").name(), "sh");
    }

    #[test]
    fn lang_is_set_only_when_it_is_missing_or_not_utf8() {
        let env = |lang: Option<&str>| {
            let base: BTreeMap<String, String> = lang
                .map(|lang| ("LANG".to_string(), lang.to_string()))
                .into_iter()
                .collect();
            terminal_env(&base, Path::new("/tmp"), "1.0.0")["LANG"].clone()
        };
        assert_eq!(env(None), "en_US.UTF-8");
        assert_eq!(env(Some("C")), "en_US.UTF-8");
        assert_eq!(env(Some("de_DE.UTF-8")), "de_DE.UTF-8");
        assert_eq!(env(Some("ja_JP.eucJP")), "ja_JP.eucJP");
    }

    #[test]
    fn a_terminal_names_itself_in_the_environment() {
        let vars = terminal_env(&BTreeMap::new(), Path::new("/work"), "5.0.0");
        assert_eq!(vars["COLORTERM"], "truecolor");
        assert_eq!(vars["TERM_PROGRAM_VERSION"], "5.0.0");
        if cfg!(unix) {
            assert_eq!(vars["TERM"], "xterm-256color");
            assert_eq!(vars["PWD"], "/work");
        }
    }
}
