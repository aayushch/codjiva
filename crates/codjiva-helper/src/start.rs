//! Starting the process that stays, and reaching it.
//!
//! The process has to go on when the connection is lost. On most machines a
//! process with a session of its own does. A Linux machine can be set up to
//! end every process of a user who has logged out (`KillUserProcesses` of
//! systemd). There the process is started as a service of the user, and the
//! user is made to "linger", which keeps the services of a user running
//! without a login. That can need an administrator. When it is refused, the
//! process is started anyway, and the app tells the user that what runs there
//! ends with the connection.
//!
//! A service is not used on the other machines. There it would be ended about
//! ten seconds after the logout, and a process with a session of its own is
//! not.

use crate::server::Server;
use std::error::Error;
use std::fs;
use std::io::{Read, Write};
use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
use std::os::unix::net::{UnixListener, UnixStream};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

type Done = Result<(), Box<dyn Error>>;

/// What `attach` writes before anything else. A login script of the user can
/// print a text of its own first, and the app skips everything up to this
/// line.
const READY: &[u8] = b"\ncodjiva-helper ready\n";

/// How long `attach` waits until the process it started listens.
const START_WAIT: Duration = Duration::from_secs(15);

fn socket_in(folder: &Path) -> PathBuf {
    folder.join("s")
}

/// Runs a program of the system and returns what it prints, or `None` when it
/// is not there or fails.
fn output_of(program: &str, arguments: &[&str]) -> Option<String> {
    let output = Command::new(program)
        .args(arguments)
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    let text = String::from_utf8(output.stdout).ok()?;
    output.status.success().then(|| text.trim().to_string())
}

/// True when this machine ends every process of a user at logout.
fn ends_programs_at_logout() -> bool {
    let answer = output_of(
        "busctl",
        &[
            "get-property",
            "org.freedesktop.login1",
            "/org/freedesktop/login1",
            "org.freedesktop.login1.Manager",
            "KillUserProcesses",
        ],
    );
    answer.as_deref() == Some("b true")
}

/// Makes the services of the user go on without a login. Returns whether they
/// do now.
fn linger() -> bool {
    let _ = output_of("loginctl", &["enable-linger"]);
    let uid = unsafe { libc::getuid() }.to_string();
    let arguments = ["show-user", &uid, "--property=Linger", "--value"];
    output_of("loginctl", &arguments).as_deref() == Some("yes")
}

/// Starts the process that stays.
fn start(folder: &Path) -> Done {
    let program = std::env::current_exe()?;
    let ends_at_logout = ends_programs_at_logout();
    let as_service = ends_at_logout && linger();
    if as_service {
        let started = Command::new("systemd-run")
            .args(["--user", "--collect", "--quiet", "--"])
            .arg(&program)
            .arg("serve")
            .arg(folder)
            .arg("survives")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .status();
        if started.is_ok_and(|status| status.success()) {
            return Ok(());
        }
    }
    let survives = if ends_at_logout { "ends" } else { "survives" };
    let mut command = Command::new(program);
    command
        .arg("serve")
        .arg(folder)
        .arg(survives)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(fs::File::create(folder.join("log"))?);
    // A session of its own, so that the end of the ssh session does not reach
    // the process as a hang-up.
    unsafe {
        command.pre_exec(|| {
            if libc::setsid() == -1 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
    command.spawn()?;
    Ok(())
}

/// Connects to the process that stays, and starts it when it does not run.
fn reach(folder: &Path) -> Result<UnixStream, Box<dyn Error>> {
    let socket = socket_in(folder);
    if let Ok(stream) = UnixStream::connect(&socket) {
        return Ok(stream);
    }
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(folder)?;
    // The folder can be there already, with other permissions.
    fs::set_permissions(folder, fs::Permissions::from_mode(0o700))?;
    // A process that was killed leaves its socket behind.
    let _ = fs::remove_file(&socket);
    start(folder)?;
    let began = Instant::now();
    loop {
        if let Ok(stream) = UnixStream::connect(&socket) {
            return Ok(stream);
        }
        if began.elapsed() > START_WAIT {
            let log = fs::read_to_string(folder.join("log"));
            let log = log.unwrap_or_default();
            return Err(format!("it did not start. {}", log.trim()).into());
        }
        std::thread::sleep(Duration::from_millis(20));
    }
}

/// Copies `from` to `to` until one of them ends. Every read is passed on at
/// once.
fn copy(mut from: impl Read, mut to: impl Write) {
    let mut buffer = vec![0; 64 * 1024];
    loop {
        let count = match from.read(&mut buffer) {
            Ok(0) => return,
            Ok(count) => count,
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => {
                continue
            }
            Err(_) => return,
        };
        let written = to.write_all(&buffer[..count]);
        if written.and_then(|()| to.flush()).is_err() {
            return;
        }
    }
}

/// Joins the input and output of this process to the process that stays.
pub fn attach(folder: &Path) -> Done {
    let stream = reach(folder)?;
    let mut out = std::io::stdout();
    out.write_all(READY)?;
    out.flush()?;
    let to_server = stream.try_clone()?;
    std::thread::spawn(move || {
        copy(std::io::stdin(), &to_server);
        // The app is gone. The process that stays has to learn that at once.
        let _ = to_server.shutdown(std::net::Shutdown::Both);
    });
    copy(stream, out);
    // The thread above can still wait for input that never comes.
    std::process::exit(0);
}

/// Removes the other files in the folder of this program. They are the
/// program of other versions of the app, which nobody starts any more. A
/// program that runs goes on when its file is removed. An app of another
/// version that is still used sends its file again.
fn remove_other_versions() -> Option<()> {
    let mine = std::env::current_exe().ok()?.canonicalize().ok()?;
    let folder = mine.parent()?;
    // Only the folder the app has made is cleaned up. A program that was
    // started from another folder, as in the tests, removes nothing.
    let is_ours = folder.file_name()? == "bin"
        && folder
            .parent()?
            .file_name()?
            .to_str()?
            .contains("codjiva-helper");
    if !is_ours {
        return None;
    }
    for entry in fs::read_dir(folder).ok()?.flatten() {
        if entry.path() != mine {
            let _ = fs::remove_file(entry.path());
        }
    }
    Some(())
}

/// Is the process that stays.
pub fn serve(folder: &Path, survives: bool) -> Done {
    remove_other_versions();
    let listener = UnixListener::bind(socket_in(folder))?;
    let runtime = tokio::runtime::Runtime::new()?;
    let config = folder.join("config");
    let server = Server::new(config, survives, runtime.handle().clone());
    let accepting = std::sync::Arc::clone(&server);
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            if let Ok(reader) = stream.try_clone() {
                accepting.attach(reader, stream);
            }
        }
    });
    server.wait_for_end();
    // The folder belongs to this one start of the app: the socket, the log
    // and the settings that the app has sent.
    let _ = fs::remove_dir_all(folder);
    // Threads that still read files are not waited for.
    std::process::exit(0);
}
