//! The files the app writes for the log view, in the folder
//! `.codjiva/logs` of the workspace. The log view shows such a file like
//! any other log. There are three kinds.
//!   - [`unpack`] writes the content of a gzip file, so that a
//!     compressed log can be read.
//!   - [`Commands::start`] runs a command of the user and writes what the
//!     command prints, so that its output can be followed.
//!   - [`merge`] writes the entries of several logs in the order of
//!     their times.
//!
//! The app never deletes these files. The user deletes them.

use std::collections::{BTreeMap, HashMap};
use std::fs::{self, File};
use std::io::{self, BufRead, BufReader, BufWriter, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};

use serde::Serialize;
use sha2::{Digest, Sha256};

use crate::error::{AppError, Result};
use crate::records::{parse_time, FieldType, Records};
use crate::syntax::Syntax;
use crate::workspace::Workspace;

/// The folder the files are written in.
pub fn spool_dir(ws: &Workspace) -> PathBuf {
    ws.dot_dir().join("logs")
}

/// Makes the folder of the files when it is not there, and answers it.
fn ready_dir(ws: &Workspace) -> Result<PathBuf> {
    crate::store::ensure(ws)?;
    let dir = spool_dir(ws);
    fs::create_dir_all(&dir)
        .map_err(|e| AppError::io("make the folder for log files", e))?;
    Ok(dir)
}

/// The path of the file `name` of the folder as the interface names it:
/// inside the workspace, with forward slashes.
fn rel_of(ws: &Workspace, name: &str) -> String {
    let dir = ws.relative(&spool_dir(ws)).unwrap_or_default();
    format!("{}/{name}", dir.replace('\\', "/"))
}

/// The first eight characters of the SHA-256 hash of `text`, in
/// hexadecimal. It keeps the files of two sources with the same name
/// apart.
fn tag_of(text: &str) -> String {
    let hash = Sha256::digest(text.as_bytes());
    hash.iter()
        .take(4)
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

/// `text` with every character that is not a letter, a digit, a dot or a
/// hyphen replaced by a hyphen, and at most 40 characters of it.
fn name_part(text: &str) -> String {
    text.chars()
        .take(40)
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '.' || c == '-' {
                c
            } else {
                '-'
            }
        })
        .collect()
}

/// Writes the content of the gzip file at `rel` into a file of the
/// folder, and answers the path of that file inside the workspace.
///
/// The file is named after the gzip file without its `.gz`, so that
/// `app.log.gz` is shown with the syntax of `*.log` files. When the file
/// is there already and is not older than the gzip file, nothing is
/// written and its path is answered at once.
pub fn unpack(ws: &Workspace, rel: &str) -> Result<String> {
    let source = ws.resolve(rel)?;
    let file_name = source
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default();
    let Some(stem) = file_name.strip_suffix(".gz") else {
        return Err(AppError::new(
            "not_gzip",
            "Only a file whose name ends with .gz can be unpacked.",
        ));
    };
    let name = format!("{}-{}", tag_of(rel), name_part(stem));
    let target = ready_dir(ws)?.join(&name);
    let changed =
        |path: &Path| fs::metadata(path).and_then(|one| one.modified());
    let failed = |e: io::Error| AppError::io("unpack the file", e);
    let source_changed = changed(&source).map_err(failed)?;
    if changed(&target).is_ok_and(|made| made >= source_changed) {
        return Ok(rel_of(ws, &name));
    }
    // The content is written under another name first, so that a file
    // with the final name is always whole.
    let part = target.with_file_name(format!("{name}.part"));
    let written = (|| {
        let packed = BufReader::new(File::open(&source)?);
        // A gzip file can be several gzip files one after the other, as
        // a log that was compressed in pieces is. All of them are read.
        let mut unpacked = flate2::bufread::MultiGzDecoder::new(packed);
        let mut out = BufWriter::new(File::create(&part)?);
        io::copy(&mut unpacked, &mut out)?;
        out.flush()?;
        fs::rename(&part, &target)
    })();
    if let Err(error) = written {
        let _ = fs::remove_file(&part);
        return Err(failed(error));
    }
    Ok(rel_of(ws, &name))
}

/// What is known about a command whose output is written to a file.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CommandStatus {
    /// The command as the user typed it.
    pub command: String,
    pub running: bool,
    /// The exit code of a command that ended. `None` while it runs, and
    /// for a command that was ended by a signal.
    pub code: Option<i32>,
}

/// One command that was started, by the path of its file.
struct Started {
    command: String,
    /// The id of the process of the shell that runs the command.
    pid: u32,
    /// Set when the command ended: its exit code, when it has one.
    ended: Option<Option<i32>>,
}

/// The commands that were started for the open workspace and what
/// became of them. A command that still runs keeps running until
/// [`Commands::stop`] or [`Commands::stop_all`] is called.
#[derive(Default)]
pub struct Commands {
    started: Mutex<HashMap<String, Started>>,
}

impl Commands {
    /// Runs `command` with the shell, in the folder `dir_rel` of the
    /// workspace, and writes what it prints to a new file of the folder
    /// of log files. Answers the path of that file inside the workspace.
    ///   - Both what the command prints as output and what it prints as
    ///     errors go to the file, in the order in which they are printed.
    ///   - `vars` are the environment variables the command gets.
    ///   - `ended` is called once, when the command has ended, with the
    ///     path of the file and the exit code.
    pub fn start(
        self: &Arc<Self>,
        ws: &Workspace,
        vars: &BTreeMap<String, String>,
        command: &str,
        dir_rel: &str,
        ended: impl FnOnce(String, Option<i32>) + Send + 'static,
    ) -> Result<String> {
        let command = command.trim();
        if command.is_empty() {
            return Err(AppError::new("bad_request", "Type a command first."));
        }
        let failed = |e: io::Error| AppError::io("start the command", e);
        let dir = ws.resolve(dir_rel.trim_end_matches('/'))?;
        let seconds = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |since| since.as_secs());
        let first_word = command.split_whitespace().next().unwrap_or("");
        let program = first_word.rsplit(['/', '\\']).next().unwrap_or("");
        let mut name = format!("cmd-{seconds}-{}.log", name_part(program));
        let folder = ready_dir(ws)?;
        // Two commands that are started in the same second get different
        // files.
        for number in 2.. {
            if !folder.join(&name).exists() {
                break;
            }
            name = format!("cmd-{seconds}-{}-{number}.log", name_part(program));
        }
        let file = File::create(folder.join(&name)).map_err(failed)?;
        let mut shell = shell_for(command);
        shell
            .current_dir(dir)
            .env_clear()
            .envs(vars)
            .stdin(Stdio::null())
            .stdout(file.try_clone().map_err(failed)?)
            .stderr(file);
        let mut child = shell.spawn().map_err(failed)?;
        let rel = rel_of(ws, &name);
        self.started.lock().expect("the lock is whole").insert(
            rel.clone(),
            Started {
                command: command.to_string(),
                pid: child.id(),
                ended: None,
            },
        );
        let commands = Arc::clone(self);
        let path = rel.clone();
        std::thread::spawn(move || {
            let code = child.wait().ok().and_then(|status| status.code());
            if let Some(started) = commands
                .started
                .lock()
                .expect("the lock is whole")
                .get_mut(&path)
            {
                started.ended = Some(code);
            }
            ended(path, code);
        });
        Ok(rel)
    }

    /// What is known about the command whose output is the file at
    /// `rel`, or `None` for a file that is not the output of a command
    /// that was started since the workspace was opened.
    pub fn status(&self, rel: &str) -> Option<CommandStatus> {
        let started = self.started.lock().expect("the lock is whole");
        started.get(rel).map(|one| CommandStatus {
            command: one.command.clone(),
            running: one.ended.is_none(),
            code: one.ended.flatten(),
        })
    }

    /// Stops the command whose output is the file at `rel`, and every
    /// program it started. Does nothing for a command that has ended.
    pub fn stop(&self, rel: &str) {
        let started = self.started.lock().expect("the lock is whole");
        if let Some(one) = started.get(rel).filter(|one| one.ended.is_none()) {
            stop_group(one.pid);
        }
    }

    /// Stops every command that still runs.
    pub fn stop_all(&self) {
        let started = self.started.lock().expect("the lock is whole");
        for one in started.values().filter(|one| one.ended.is_none()) {
            stop_group(one.pid);
        }
    }
}

/// The shell that runs `command`. On macOS and Linux the shell leads a
/// process group of its own, so that the programs it starts can be
/// stopped together with it.
#[cfg(unix)]
fn shell_for(command: &str) -> Command {
    use std::os::unix::process::CommandExt;
    let mut shell = Command::new("sh");
    shell.arg("-c").arg(command).process_group(0);
    shell
}

#[cfg(windows)]
fn shell_for(command: &str) -> Command {
    use std::os::windows::process::CommandExt;
    let mut shell = Command::new("cmd");
    // The flag keeps a console window from opening.
    shell.arg("/C").arg(command).creation_flags(0x0800_0000);
    shell
}

/// Asks the process group that the process `pid` leads to end.
#[cfg(unix)]
fn stop_group(pid: u32) {
    unsafe { libc::killpg(pid as libc::pid_t, libc::SIGTERM) };
}

/// Ends the process `pid` and every process it started.
#[cfg(windows)]
fn stop_group(pid: u32) {
    use std::os::windows::process::CommandExt;
    let _ = Command::new("taskkill")
        .args(["/PID", &pid.to_string(), "/T", "/F"])
        .creation_flags(0x0800_0000)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

/// One log that is merged with others: how its entries are read.
struct Source {
    /// What is written in front of every line of this log.
    label: String,
    reader: BufReader<File>,
    syntax: Arc<Syntax>,
    records: Records,
    /// Which column of `records` holds the time of an entry.
    time_column: usize,
    /// The first line of the entry after the one that was read last. It
    /// was read from the file already, to see where that entry ended.
    next_line: Option<Vec<u8>>,
    /// The time the entries are ordered by, of the entry read last. An
    /// entry whose own time cannot be read, or is earlier than this,
    /// gets this time, so that the entries of one log keep their order.
    time: i64,
}

impl Source {
    /// The next line of the file without its line feed, or `None` at the
    /// end of the file.
    fn line(&mut self) -> io::Result<Option<Vec<u8>>> {
        let mut line = Vec::new();
        if self.reader.read_until(b'\n', &mut line)? == 0 {
            return Ok(None);
        }
        if line.last() == Some(&b'\n') {
            line.pop();
        }
        if line.last() == Some(&b'\r') {
            line.pop();
        }
        Ok(Some(line))
    }

    /// The next entry of the log: its lines, and the time it is ordered
    /// by. `None` at the end of the file.
    fn entry(&mut self) -> io::Result<Option<(i64, Vec<Vec<u8>>)>> {
        let first = match self.next_line.take() {
            Some(line) => line,
            None => match self.line()? {
                Some(line) => line,
                None => return Ok(None),
            },
        };
        let own = self
            .records
            .cell(&first, self.time_column)
            .and_then(|value| parse_time(&value));
        self.time = own.map_or(self.time, |own| own.max(self.time));
        let mut lines = vec![first];
        while let Some(line) = self.line()? {
            if self.syntax.starts(&line) {
                self.next_line = Some(line);
                break;
            }
            lines.push(line);
        }
        Ok(Some((self.time, lines)))
    }
}

/// Writes the entries of several logs into one new file of the folder
/// of log files, in the order of their times, and answers the path of
/// that file inside the workspace.
///
/// `sources` are the logs: the path of each inside the workspace, and
/// the syntax that says what an entry is and which field holds its time
/// (a field of the type `time` in the `record` part).
///   - Every line is written with the name of its log and ` | ` in front
///     of it, and the names are filled up with spaces to the same width.
///   - Entries with the same time are written in the order of
///     `sources`.
///   - An entry whose time cannot be read, or is earlier than the time
///     of the entry before it in its log, is written directly after
///     that entry.
///
/// The file holds the logs as they are when this is called. It does not
/// change when they grow.
pub fn merge(
    ws: &Workspace,
    sources: &[(String, Arc<Syntax>)],
) -> Result<String> {
    if sources.len() < 2 {
        return Err(AppError::new("bad_request", "Choose at least two logs."));
    }
    let failed = |e: io::Error| AppError::io("merge the logs", e);
    let names: Vec<String> = sources
        .iter()
        .map(|(rel, _)| rel.rsplit('/').next().unwrap_or(rel).to_string())
        .collect();
    let width = names.iter().map(|name| name.chars().count()).max();
    let width = width.unwrap_or(0);
    let mut logs = Vec::new();
    for ((rel, syntax), name) in sources.iter().zip(&names) {
        let no_time = || {
            AppError::new(
                "no_time_field",
                format!(
                    "{rel} cannot be merged: its syntax \"{}\" names no \
                     field of the type time in its record part.",
                    syntax.name
                ),
            )
        };
        let records = syntax.record.as_ref().ok_or_else(no_time)?;
        let records = Records::parse(records)?;
        let time_column = records
            .columns
            .iter()
            .position(|column| column.kind == FieldType::Time)
            .ok_or_else(no_time)?;
        let file = File::open(ws.resolve(rel)?).map_err(failed)?;
        logs.push(Source {
            label: format!("{name:<width$} | "),
            reader: BufReader::new(file),
            syntax: Arc::clone(syntax),
            records,
            time_column,
            next_line: None,
            time: i64::MIN,
        });
    }
    let joined: Vec<&str> = sources.iter().map(|one| one.0.as_str()).collect();
    let seconds = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |since| since.as_secs());
    let name = format!("merged-{seconds}-{}.log", tag_of(&joined.join("\n")));
    let target = ready_dir(ws)?.join(&name);
    let mut out = BufWriter::new(File::create(&target).map_err(failed)?);
    // The entry of each log that is written next, when the log has one.
    let mut waiting = Vec::new();
    for log in &mut logs {
        waiting.push(log.entry().map_err(failed)?);
    }
    loop {
        // The log whose waiting entry has the earliest time. Of two with
        // the same time, the one that comes first in `sources`.
        let earliest = waiting
            .iter()
            .enumerate()
            .filter_map(|(at, entry)| entry.as_ref().map(|one| (one.0, at)))
            .min();
        let Some((_, at)) = earliest else {
            break;
        };
        let (_, lines) = waiting[at].take().expect("the entry is there");
        for line in lines {
            out.write_all(logs[at].label.as_bytes()).map_err(failed)?;
            out.write_all(&line).map_err(failed)?;
            out.write_all(b"\n").map_err(failed)?;
        }
        waiting[at] = logs[at].entry().map_err(failed)?;
    }
    out.flush().map_err(failed)?;
    Ok(rel_of(ws, &name))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    fn workspace() -> (tempfile::TempDir, Workspace) {
        let dir = tempfile::tempdir().unwrap();
        let ws = Workspace::open(dir.path()).unwrap();
        (dir, ws)
    }

    fn gzip(text: &str) -> Vec<u8> {
        let mut packer = flate2::write::GzEncoder::new(
            Vec::new(),
            flate2::Compression::default(),
        );
        packer.write_all(text.as_bytes()).unwrap();
        packer.finish().unwrap()
    }

    #[test]
    fn a_gzip_file_is_unpacked_once_and_again_when_it_changed() {
        let (_dir, ws) = workspace();
        fs::create_dir_all(ws.root().join("logs")).unwrap();
        // Two gzip files one after the other are one log.
        let mut packed = gzip("one\ntwo\n");
        packed.extend(gzip("three\n"));
        fs::write(ws.root().join("logs/app.log.gz"), packed).unwrap();
        let rel = unpack(&ws, "logs/app.log.gz").unwrap();
        assert!(rel.starts_with(".codjiva/logs/"));
        assert!(rel.ends_with("-app.log"));
        let made = ws.resolve(&rel).unwrap();
        assert_eq!(fs::read_to_string(&made).unwrap(), "one\ntwo\nthree\n");

        // The file is not written again while the gzip file is the same.
        fs::write(&made, "kept").unwrap();
        assert_eq!(unpack(&ws, "logs/app.log.gz").unwrap(), rel);
        assert_eq!(fs::read_to_string(&made).unwrap(), "kept");

        // A gzip file that is newer than the file is unpacked again.
        let later = std::time::SystemTime::now() + Duration::from_secs(5);
        fs::write(ws.root().join("logs/app.log.gz"), gzip("new\n")).unwrap();
        File::options()
            .write(true)
            .open(ws.root().join("logs/app.log.gz"))
            .unwrap()
            .set_modified(later)
            .unwrap();
        assert_eq!(unpack(&ws, "logs/app.log.gz").unwrap(), rel);
        assert_eq!(fs::read_to_string(&made).unwrap(), "new\n");

        fs::write(ws.root().join("plain.log"), "text").unwrap();
        assert_eq!(unpack(&ws, "plain.log").unwrap_err().code, "not_gzip");
        fs::write(ws.root().join("broken.gz"), "not gzip").unwrap();
        assert!(unpack(&ws, "broken.gz").is_err());
        assert_eq!(fs::read_dir(spool_dir(&ws)).unwrap().count(), 1);
    }

    #[cfg(unix)]
    #[test]
    fn the_output_of_a_command_is_written_to_a_file_until_it_ends() {
        let (_dir, ws) = workspace();
        fs::create_dir_all(ws.root().join("sub")).unwrap();
        let vars: BTreeMap<String, String> = std::env::vars().collect();
        let commands = Arc::new(Commands::default());
        let (tell, told) = std::sync::mpsc::channel();
        let rel = commands
            .start(
                &ws,
                &vars,
                "echo out; echo err >&2; basename \"$PWD\"; exit 3",
                "sub/",
                move |rel, code| tell.send((rel, code)).unwrap(),
            )
            .unwrap();
        assert!(rel.starts_with(".codjiva/logs/cmd-"));
        assert!(rel.ends_with("-echo.log"));
        let ended = told.recv_timeout(Duration::from_secs(10)).unwrap();
        assert_eq!(ended, (rel.clone(), Some(3)));
        assert_eq!(
            fs::read_to_string(ws.resolve(&rel).unwrap()).unwrap(),
            "out\nerr\nsub\n"
        );
        assert_eq!(
            commands.status(&rel),
            Some(CommandStatus {
                command: "echo out; echo err >&2; basename \"$PWD\"; exit 3"
                    .into(),
                running: false,
                code: Some(3),
            })
        );
        assert_eq!(commands.status("other.log"), None);
        assert!(commands.start(&ws, &vars, " ", "", |_, _| {}).is_err());

        // A command that runs is stopped, with the program it started.
        let (tell, told) = std::sync::mpsc::channel();
        let rel = commands
            .start(&ws, &vars, "echo up; sleep 60", "", move |_, code| {
                tell.send(code).unwrap()
            })
            .unwrap();
        assert!(commands.status(&rel).unwrap().running);
        commands.stop(&rel);
        assert_eq!(told.recv_timeout(Duration::from_secs(10)).unwrap(), None);
        assert!(!commands.status(&rel).unwrap().running);
    }

    #[test]
    fn logs_are_merged_in_the_order_of_their_times() {
        let (_dir, ws) = workspace();
        let syntax = Arc::new(
            Syntax::parse(
                r#"name = "Plain"
start = '^\d{4}-'

[record]
pattern = '^(?P<time>\S+ \S+) (?P<message>.*)$'

[[record.field]]
name = "time"
type = "time"
"#,
            )
            .unwrap(),
        );
        fs::write(
            ws.root().join("api.log"),
            "2026-12-05 10:00:01 a1\n2026-12-05 10:00:04 a2\n\tat a2\n\
             2026-12-05 10:00:02 a3 is out of order\n2026-12-05 10:00:09 a4",
        )
        .unwrap();
        fs::write(
            ws.root().join("db.log"),
            "2026-12-05 10:00:01 d1\r\n2026-12-05 10:00:03 d2\r\n\
             2026-12-05 10:00:05 d3\r\n",
        )
        .unwrap();
        let sources = vec![
            ("api.log".to_string(), Arc::clone(&syntax)),
            ("db.log".to_string(), Arc::clone(&syntax)),
        ];
        let rel = merge(&ws, &sources).unwrap();
        assert!(rel.starts_with(".codjiva/logs/merged-"));
        assert_eq!(
            fs::read_to_string(ws.resolve(&rel).unwrap()).unwrap(),
            "api.log | 2026-12-05 10:00:01 a1\n\
             db.log  | 2026-12-05 10:00:01 d1\n\
             db.log  | 2026-12-05 10:00:03 d2\n\
             api.log | 2026-12-05 10:00:04 a2\n\
             api.log | \tat a2\n\
             api.log | 2026-12-05 10:00:02 a3 is out of order\n\
             db.log  | 2026-12-05 10:00:05 d3\n\
             api.log | 2026-12-05 10:00:09 a4\n"
        );

        let levels = Arc::new(
            Syntax::parse("name = \"No time\"\n[record]\nkind = \"logfmt\"\n")
                .unwrap(),
        );
        let without = vec![sources[0].clone(), ("db.log".to_string(), levels)];
        let error = merge(&ws, &without).unwrap_err();
        assert_eq!(error.code, "no_time_field");
        assert!(error.message.starts_with("db.log cannot be merged"));
        assert_eq!(merge(&ws, &sources[..1]).unwrap_err().code, "bad_request");
    }
}
