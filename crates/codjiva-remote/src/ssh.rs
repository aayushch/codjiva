//! Starting `ssh`, and getting the Codjiva program running on the remote
//! machine.
//!
//! The `ssh` program of the user's computer is used, so everything the user
//! has set up for it applies: the ssh config, keys, agents, jump hosts and
//! known hosts.
//!
//! Everything is done in one ssh session, because each session can ask the
//! user for a password. The session runs [`SCRIPT`] on the remote machine.
//! The two sides talk in lines until the Codjiva program has started.
//!
//!   1. The script says which system and processor the machine has.
//!   2. The app says the name of the file the Codjiva program has for them.
//!   3. The script says whether that file is there. If it is not, the app
//!      sends its size and its bytes, and the script saves it. The file is
//!      sent packed when the machine has the program `gzip`.
//!   4. The script starts the program, which says that it is ready. From then
//!      on the session carries frames (see `frame`).

use std::collections::BTreeSet;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::{Arc, Mutex};

/// The script that is run on the remote machine. The user's login shell there
/// gets it between single quotes, and that shell can be `fish` or `csh`. So
/// the script has no single quote and no backslash.
///
/// The Codjiva program is kept in the folder `.codjiva-helper` of the user's
/// home folder. When programs cannot be started from there or nothing can be
/// written there, `/var/tmp` is used.
///
/// `RUN` is replaced by the name of the folder in which the program puts its
/// socket. The script gets it from the app and not from the machine, because
/// the app connects to the same program again after the connection broke.
const SCRIPT: &str = r##"umask 077
echo
echo codjiva-machine $(uname -s) $(uname -m)
read -r name || exit 1
d=
for b in "$HOME/.codjiva-helper" "/var/tmp/codjiva-helper-$(id -u)"; do
mkdir -p "$b/bin" 2>/dev/null || continue
[ -O "$b" ] || continue
echo "#!/bin/sh" 2>/dev/null >"$b/try" || continue
chmod 700 "$b/try"
if "$b/try" 2>/dev/null; then d=$b; fi
rm -f "$b/try"
[ -n "$d" ] && break
done
if [ -z "$d" ]; then echo codjiva-no-folder; exit 1; fi
h=$d/bin/$name
if [ -x "$h" ]; then echo codjiva-have; else
if command -v gzip >/dev/null 2>&1; then unpack="gzip -dc"; else unpack=cat; fi
echo codjiva-need $unpack
read -r size || exit 1
head -c "$size" | $unpack >"$h.$$" && [ -s "$h.$$" ] && chmod 700 "$h.$$" && mv -f "$h.$$" "$h" || { rm -f "$h.$$"; echo codjiva-not-saved; exit 1; }
fi
exec "$h" attach "$d/run/RUN"
"##;

/// The line with which the Codjiva program says that it is ready (see
/// `start.rs` of `codjiva-helper`).
pub const READY: &str = "codjiva-helper ready";

/// How many bytes of the errors of `ssh` are kept.
const ERRORS_KEPT: usize = 8 * 1024;

/// How deep the files of the ssh config may include each other. `ssh` has the
/// same limit.
const INCLUDE_DEPTH: usize = 16;

/// The systems and processors the Codjiva program is built for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Target {
    LinuxX86,
    LinuxArm,
    MacX86,
    MacArm,
}

impl Target {
    /// The target of a machine whose `uname -s` is `system` and whose
    /// `uname -m` is `processor`.
    pub fn of(system: &str, processor: &str) -> Option<Target> {
        match (system, processor) {
            ("Linux", "x86_64" | "amd64") => Some(Target::LinuxX86),
            ("Linux", "aarch64" | "arm64") => Some(Target::LinuxArm),
            ("Darwin", "x86_64") => Some(Target::MacX86),
            ("Darwin", "arm64") => Some(Target::MacArm),
            _ => None,
        }
    }

    /// The name of the target in the names of files.
    pub fn name(self) -> &'static str {
        match self {
            Target::LinuxX86 => "linux-x86_64",
            Target::LinuxArm => "linux-aarch64",
            Target::MacX86 => "macos-x86_64",
            Target::MacArm => "macos-aarch64",
        }
    }
}

/// The builds of the Codjiva program that can be sent to a remote machine.
pub trait Helpers: Send + Sync + 'static {
    /// The name of the file for `target`. Two different builds have different
    /// names. It has only letters, digits, `-`, `_` and `.`.
    fn name(&self, target: Target) -> Result<String, String>;
    /// The content of the file for `target`. It can be downloaded first.
    fn bytes(&self, target: Target) -> Result<Vec<u8>, String>;
}

/// How `ssh` asks the user for a password: it starts `program` with the
/// question as the argument and reads the answer from its output.
#[derive(Debug, Clone)]
pub struct Askpass {
    pub program: PathBuf,
    /// Variables the program needs in its environment.
    pub env: Vec<(String, String)>,
}

/// Why there is no connection.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Failure {
    /// The machine did not accept the user, or asked for something and nobody
    /// could answer. Trying again without the user does not help.
    NeedsUser(String),
    /// The machine cannot be reached now. Trying again later can help.
    Unreachable(String),
    /// The machine was reached, and the Codjiva program cannot run there.
    /// Trying again does not help.
    Unusable(String),
}

impl Failure {
    pub fn text(&self) -> &str {
        match self {
            Failure::NeedsUser(text)
            | Failure::Unreachable(text)
            | Failure::Unusable(text) => text,
        }
    }
}

/// A session in which the Codjiva program has started.
pub struct Ready {
    pub child: Child,
    pub reader: BufReader<ChildStdout>,
    pub writer: ChildStdin,
}

/// Where the process of a session is kept while the session is being started,
/// so that the user can stop it.
pub type Starting = Arc<Mutex<Option<u32>>>;

/// Whether `machine` can be given to `ssh`. A text that starts with `-` would
/// be read as an option of `ssh`.
pub fn is_machine(machine: &str) -> bool {
    let odd = |c: char| c.is_whitespace() || c.is_control();
    !machine.is_empty() && !machine.starts_with('-') && !machine.contains(odd)
}

/// The command that starts a session. Without `askpass`, `ssh` asks nothing
/// and fails where it would have to ask.
fn command(
    program: &Path,
    machine: &str,
    run: &str,
    askpass: Option<&Askpass>,
) -> Command {
    let script = SCRIPT.replace("RUN", run);
    let mut command = Command::new(program);
    command
        .arg("-T")
        // A machine that is gone without a word is noticed after 45 seconds.
        .args(["-o", "ServerAliveInterval=15"])
        .args(["-o", "ServerAliveCountMax=3"])
        .args(["-o", "ConnectTimeout=15"])
        // The session must not end up in a connection that is shared with a
        // terminal of the user and that ends with that terminal.
        .args(["-o", "ControlMaster=no"])
        .args(["-o", "ControlPath=none"]);
    match askpass {
        Some(askpass) => {
            command
                .env("SSH_ASKPASS", &askpass.program)
                .env("SSH_ASKPASS_REQUIRE", "force")
                .envs(askpass.env.iter().cloned());
        }
        None => {
            command.args(["-o", "BatchMode=yes"]);
        }
    }
    command
        .arg("--")
        .arg(machine)
        .arg(format!("exec sh -c '{script}'"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    // Keeps a console window from flashing up on Windows.
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000);
    }
    command
}

/// Reads the errors of `ssh` on a thread of its own and keeps the last ones.
/// They are read until the session ends, because `ssh` would stand still if
/// nobody read them.
fn keep_errors(mut errors: impl Read + Send + 'static) -> Arc<Mutex<Vec<u8>>> {
    let kept = Arc::new(Mutex::new(Vec::new()));
    let into = Arc::clone(&kept);
    std::thread::spawn(move || {
        let mut buffer = [0; 1024];
        while let Ok(count) = errors.read(&mut buffer) {
            if count == 0 {
                return;
            }
            let mut kept = into.lock().expect("the lock is not poisoned");
            kept.extend_from_slice(&buffer[..count]);
            let too_many = kept.len().saturating_sub(ERRORS_KEPT);
            kept.drain(..too_many);
        }
    });
    kept
}

/// What went wrong in a session that ended before the program was ready.
/// `errors` is what `ssh` and the remote machine wrote to the error output.
fn failure_of(errors: &str) -> Failure {
    let errors = errors.trim();
    let text = if errors.is_empty() {
        "The connection was closed before Codjiva could start.".to_string()
    } else {
        errors.to_string()
    };
    let needs_user = [
        "Permission denied",
        "Host key verification failed",
        "Too many authentication failures",
        "passphrase",
    ];
    if needs_user.iter().any(|words| errors.contains(words)) {
        return Failure::NeedsUser(text);
    }
    let cannot_run = ["Exec format error", "cannot execute", "codjiva-helper:"];
    if cannot_run.iter().any(|words| errors.contains(words)) {
        return Failure::Unusable(text);
    }
    Failure::Unreachable(text)
}

/// The next line that is for the app. A login script of the user can print
/// texts of its own, and those are skipped. Returns `None` when the session
/// has ended.
fn next_line(reader: &mut impl BufRead) -> Option<String> {
    let mut bytes = Vec::new();
    loop {
        bytes.clear();
        if reader.read_until(b'\n', &mut bytes).ok()? == 0 {
            return None;
        }
        let line = String::from_utf8_lossy(&bytes).trim().to_string();
        if line.starts_with("codjiva-") {
            return Some(line);
        }
    }
}

fn gzipped(bytes: &[u8]) -> Result<Vec<u8>, String> {
    let mut packer = flate2::write::GzEncoder::new(
        Vec::new(),
        flate2::Compression::default(),
    );
    packer
        .write_all(bytes)
        .and_then(|()| packer.finish())
        .map_err(|error| error.to_string())
}

/// Talks to the script until the Codjiva program is ready.
fn talk(
    reader: &mut impl BufRead,
    writer: &mut impl Write,
    helpers: &dyn Helpers,
) -> Result<(), Option<Failure>> {
    let unusable = |text: String| Some(Failure::Unusable(text));
    let mut target = None;
    loop {
        let line = next_line(reader).ok_or(None)?;
        let words: Vec<&str> = line.split_whitespace().collect();
        match words.as_slice() {
            ["codjiva-machine", system, processor] => {
                let known = Target::of(system, processor).ok_or_else(|| {
                    unusable(format!(
                        "Codjiva cannot run on this machine. It has the \
                         system {system} on the processor {processor}. \
                         Codjiva runs on Linux and macOS, on x86-64 and ARM."
                    ))
                })?;
                target = Some(known);
                let name = helpers.name(known).map_err(unusable)?;
                writeln!(writer, "{name}").map_err(|_| None)?;
            }
            ["codjiva-need", unpack, ..] => {
                let target = target.ok_or(None)?;
                let mut bytes = helpers.bytes(target).map_err(unusable)?;
                if *unpack == "gzip" {
                    bytes = gzipped(&bytes).map_err(unusable)?;
                }
                writeln!(writer, "{}", bytes.len())
                    .and_then(|()| writer.write_all(&bytes))
                    .map_err(|_| None)?;
            }
            ["codjiva-no-folder"] => {
                return Err(unusable(
                    "Codjiva found no folder on this machine that it can \
                     write to and start a program from. It tried \
                     ~/.codjiva-helper and /var/tmp."
                        .to_string(),
                ))
            }
            ["codjiva-not-saved"] => {
                return Err(unusable(
                    "Codjiva could not save its program on this machine. The \
                     disk may be full."
                        .to_string(),
                ))
            }
            _ if line == READY => return Ok(()),
            _ => {}
        }
        writer.flush().map_err(|_| None)?;
    }
}

/// Starts a session with `machine` and gets the Codjiva program running
/// there. It returns when the program is ready, which can take as long as the
/// user needs to type a password. `starting` holds the process meanwhile.
pub fn start(
    program: &Path,
    machine: &str,
    run: &str,
    askpass: Option<&Askpass>,
    helpers: &dyn Helpers,
    starting: &Starting,
) -> Result<Ready, Failure> {
    if !is_machine(machine) {
        let text = format!("\"{machine}\" is not the name of a machine.");
        return Err(Failure::Unusable(text));
    }
    let mut child =
        command(program, machine, run, askpass)
            .spawn()
            .map_err(|error| {
                Failure::Unusable(format!(
                    "The program ssh could not be started: {error}"
                ))
            })?;
    let set = |pid| {
        *starting.lock().expect("the lock is not poisoned") = pid;
    };
    set(Some(child.id()));
    let errors = child.stderr.take().map(keep_errors);
    let reader = child.stdout.take().expect("the output is piped");
    let mut reader = BufReader::with_capacity(64 * 1024, reader);
    let mut writer = child.stdin.take().expect("the input is piped");
    let talked = talk(&mut reader, &mut writer, helpers);
    set(None);
    let Err(failure) = talked else {
        return Ok(Ready {
            child,
            reader,
            writer,
        });
    };
    let _ = child.kill();
    let _ = child.wait();
    if let Some(failure) = failure {
        return Err(failure);
    }
    // The last errors can arrive a moment after the end of the output.
    std::thread::sleep(std::time::Duration::from_millis(100));
    let kept = errors.map(|errors| {
        let errors = errors.lock().expect("the lock is not poisoned");
        String::from_utf8_lossy(&errors).into_owned()
    });
    Err(failure_of(&kept.unwrap_or_default()))
}

/// The keyword and the values of a line of the ssh config. `Host a "b c"` and
/// `Host=a` are both allowed.
fn config_line(line: &str) -> Option<(String, Vec<String>)> {
    let line = line.trim();
    if line.starts_with('#') {
        return None;
    }
    let end = line.find(|c: char| c.is_whitespace() || c == '=')?;
    let rest = line[end..].trim_start();
    let rest = rest.strip_prefix('=').unwrap_or(rest);
    let mut values = Vec::new();
    let mut value = String::new();
    let mut quoted = false;
    for c in rest.chars() {
        if c == '"' {
            quoted = !quoted;
        } else if c.is_whitespace() && !quoted {
            values.push(std::mem::take(&mut value));
        } else {
            value.push(c);
        }
    }
    values.push(value);
    values.retain(|value| !value.is_empty());
    Some((line[..end].to_ascii_lowercase(), values))
}

fn read_config(
    file: &Path,
    home: &Path,
    depth: usize,
    found: &mut Vec<String>,
) {
    let Ok(text) = std::fs::read_to_string(file) else {
        return;
    };
    for (keyword, values) in text.lines().filter_map(config_line) {
        if keyword == "host" {
            // A pattern such as `*.example.com` names no machine.
            let is_name = |value: &String| !value.contains(['*', '?', '!']);
            found.extend(values.into_iter().filter(is_name));
        } else if keyword == "include" && depth < INCLUDE_DEPTH {
            for value in values {
                for file in included(&value, home) {
                    read_config(&file, home, depth + 1, found);
                }
            }
        }
    }
}

/// The files an `Include` names. A path that does not start at the root is
/// read from the folder `.ssh`. The last part can have `*` and `?`.
fn included(value: &str, home: &Path) -> Vec<PathBuf> {
    let path = match value.strip_prefix("~/") {
        Some(rest) => home.join(rest),
        None => home.join(".ssh").join(value),
    };
    let name = path.file_name().map(|n| n.to_string_lossy().into_owned());
    let (Some(folder), Some(name)) = (path.parent(), name) else {
        return Vec::new();
    };
    if !name.contains(['*', '?']) {
        return vec![path];
    }
    let Ok(entries) = std::fs::read_dir(folder) else {
        return Vec::new();
    };
    let fits = |path: &PathBuf| {
        let entry = path.file_name().map(|n| n.to_string_lossy().into_owned());
        entry.is_some_and(|entry| fits_pattern(&entry, &name))
    };
    let mut files: Vec<PathBuf> =
        entries.flatten().map(|entry| entry.path()).collect();
    files.retain(fits);
    files.sort();
    files
}

/// Whether `text` fits `pattern`, in which `*` stands for any characters and
/// `?` for one.
fn fits_pattern(text: &str, pattern: &str) -> bool {
    let mut rest = pattern.chars();
    match rest.next() {
        None => text.is_empty(),
        Some('*') => {
            let ends = text.char_indices().map(|(at, _)| at);
            ends.chain([text.len()])
                .any(|at| fits_pattern(&text[at..], rest.as_str()))
        }
        Some(wanted) => {
            let mut chars = text.chars();
            let first = chars.next();
            let same = first.is_some_and(|c| wanted == '?' || c == wanted);
            same && fits_pattern(chars.as_str(), rest.as_str())
        }
    }
}

/// The machines the ssh config of the user names, in the order of the config.
pub fn machines(home: &Path) -> Vec<String> {
    let mut found = Vec::new();
    read_config(&home.join(".ssh/config"), home, 0, &mut found);
    let mut seen = BTreeSet::new();
    found.retain(|machine| is_machine(machine) && seen.insert(machine.clone()));
    found
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_script_can_be_put_between_single_quotes() {
        assert!(!SCRIPT.contains(['\'', '\\']));
    }

    #[test]
    fn options_and_empty_texts_are_not_machines() {
        for machine in ["build", "ada@10.0.0.7", "ssh://ada@build:2222"] {
            assert!(is_machine(machine), "{machine}");
        }
        for machine in ["", "-oProxyCommand=x", "a b", "a\nb"] {
            assert!(!is_machine(machine), "{machine:?}");
        }
    }

    #[test]
    fn the_machines_of_the_config_are_listed() {
        let home = tempfile::tempdir().unwrap();
        let ssh = home.path().join(".ssh");
        std::fs::create_dir_all(ssh.join("more")).unwrap();
        std::fs::write(
            ssh.join("config"),
            "# Host commented\nHost build *.example.com\n  User ada\n\
             Include more/*.conf\nhost=\"tower\" build\nMatch all\nHost !x\n",
        )
        .unwrap();
        std::fs::write(ssh.join("more/a.conf"), "Host lab\n").unwrap();
        std::fs::write(ssh.join("more/b.txt"), "Host never\n").unwrap();
        // A file that includes itself is read a limited number of times.
        std::fs::write(ssh.join("more/c.conf"), "Include more/c.conf\n")
            .unwrap();
        assert_eq!(machines(home.path()), ["build", "lab", "tower"]);
        assert!(machines(Path::new("/no/such/home")).is_empty());
    }

    #[test]
    fn a_failure_says_whether_the_user_can_help() {
        let denied = "ada@build: Permission denied (publickey).";
        assert!(matches!(failure_of(denied), Failure::NeedsUser(_)));
        let gone = "ssh: connect to host build port 22: Operation timed out";
        assert!(matches!(failure_of(gone), Failure::Unreachable(_)));
        assert!(matches!(failure_of(""), Failure::Unreachable(_)));
    }
}
