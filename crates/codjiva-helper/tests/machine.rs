//! The side of the app (`codjiva_remote::machine`) and the real program
//! together. In place of `ssh` there is a script that runs the command on
//! this machine, with a home folder of its own.

#![cfg(unix)]

use codjiva_remote::machine::{Machine, Owner, Status};
use codjiva_remote::message::{Part, Told};
use codjiva_remote::ssh::{Askpass, Failure, Helpers, Target};
use serde_json::{json, Value};
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

const LONG: Duration = Duration::from_secs(30);

/// Does what `ssh` does: runs the last argument with a shell. It prints a
/// greeting first, as the login script of a user can.
///   - With a file `deny` beside it, the user is not accepted, unless the
///     program for passwords answers `sesame`.
///   - With a file `gone` beside it, the machine cannot be reached.
const SSH: &str = r#"#!/bin/sh
here=$(dirname "$0")
echo "Welcome to the build server!"
[ -e "$here/gone" ] && { echo "ssh: connect: No route to host" >&2; exit 255; }
if [ -e "$here/deny" ]; then
  word=
  [ -n "$SSH_ASKPASS" ] && word=$("$SSH_ASKPASS" "Password:")
  [ "$word" = sesame ] || { echo "ada@build: Permission denied" >&2; exit 255; }
fi
for last; do :; done
HOME="$here/home" exec sh -c "$last"
"#;

#[derive(Default)]
struct Seen {
    statuses: Mutex<Vec<Status>>,
    told: Mutex<Vec<Told>>,
    changed: Condvar,
}

impl Owner for Seen {
    fn status(&self, _machine: &str, status: &Status) {
        self.statuses.lock().unwrap().push(status.clone());
        self.changed.notify_all();
    }
    fn told(&self, _machine: &str, told: Told) {
        self.told.lock().unwrap().push(told);
    }
}

/// Gives the program that was built for these tests, and counts how often its
/// content was asked for.
#[derive(Default)]
struct Built {
    sent: AtomicUsize,
}

/// The program that is sent. The test over the real `ssh` names another one.
fn program() -> String {
    std::env::var("CODJIVA_TEST_HELPER")
        .unwrap_or(env!("CARGO_BIN_EXE_codjiva-helper").into())
}

impl Helpers for Built {
    fn name(&self, _target: Target) -> Result<String, String> {
        Ok(format!("helper-test-{}", std::process::id()))
    }
    fn bytes(&self, _target: Target) -> Result<Vec<u8>, String> {
        self.sent.fetch_add(1, Ordering::SeqCst);
        std::fs::read(program()).map_err(|error| error.to_string())
    }
}

struct Stage {
    folder: tempfile::TempDir,
    machine: Arc<Machine>,
    seen: Arc<Seen>,
    built: Arc<Built>,
}

fn executable(path: &Path, text: &str) {
    std::fs::write(path, text).unwrap();
    let mode = std::fs::Permissions::from_mode(0o755);
    std::fs::set_permissions(path, mode).unwrap();
}

impl Stage {
    fn new() -> Stage {
        // The path of a socket must be short, and the folder for temporary
        // files of macOS is long.
        let folder = tempfile::Builder::new()
            .prefix("cj")
            .tempdir_in("/tmp")
            .unwrap();
        std::fs::create_dir_all(folder.path().join("home/shop/src")).unwrap();
        std::fs::write(folder.path().join("home/shop/a.txt"), "a\n").unwrap();
        executable(&folder.path().join("ssh"), SSH);
        let seen = Arc::new(Seen::default());
        let built = Arc::new(Built::default());
        let machine = Machine::new(
            "build".into(),
            folder.path().join("ssh"),
            "r1".into(),
            Arc::clone(&built) as Arc<dyn Helpers>,
            Arc::clone(&seen) as Arc<dyn Owner>,
        );
        Stage {
            folder,
            machine,
            seen,
            built,
        }
    }

    fn path(&self, name: &str) -> PathBuf {
        self.folder.path().join(name)
    }

    fn call(&self, command: &str, args: Value) -> Answer {
        let answer = Answer::default();
        let into = answer.clone();
        let sink = Box::new(move |part| into.put(part));
        self.machine.call("main", command, args, false, sink);
        answer
    }

    fn open(&self) {
        let path = self.path("home/shop");
        self.call("workspace_open", json!({ "path": path }))
            .get()
            .unwrap();
    }

    /// Waits until the status fits `wanted`.
    fn wait_for(&self, what: &str, wanted: impl Fn(&Status) -> bool) {
        let began = Instant::now();
        while !wanted(&self.machine.status()) {
            let now = self.machine.status();
            assert!(began.elapsed() < LONG, "never {what}, but {now:?}");
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    /// Kills the processes whose command line has `words` and the folder of
    /// this stage.
    fn kill(&self, words: &str) {
        let pattern = format!("{}.*{words}", self.folder.path().display());
        let status = Command::new("pkill")
            .args(["-9", "-f", &pattern])
            .status()
            .unwrap();
        assert!(status.success(), "no process has {pattern}");
    }
}

impl Drop for Stage {
    fn drop(&mut self) {
        self.machine.close();
        let pattern = format!("{}.*serve", self.folder.path().display());
        let _ = Command::new("pkill").args(["-9", "-f", &pattern]).status();
    }
}

/// What a call answered, or `None` while it has not.
type Answered = Mutex<Option<Result<Value, Value>>>;

#[derive(Clone, Default)]
struct Answer(Arc<(Answered, Condvar)>);

impl Answer {
    fn put(&self, part: Part) {
        let read = |json: Vec<u8>| serde_json::from_slice(&json).unwrap();
        *self.0 .0.lock().unwrap() = Some(match part {
            Part::Answer(json) => Ok(read(json)),
            Part::Failed(json) => Err(read(json)),
            other => panic!("{other:?}"),
        });
        self.0 .1.notify_all();
    }

    fn get(&self) -> Result<Value, Value> {
        let answer = self.0 .0.lock().unwrap();
        let (answer, waited) = self
            .0
             .1
            .wait_timeout_while(answer, LONG, |answer| answer.is_none())
            .unwrap();
        assert!(!waited.timed_out(), "there was no answer");
        answer.clone().unwrap()
    }
}

fn is_connected(status: &Status) -> bool {
    matches!(status, Status::Connected { survives: true })
}

#[test]
fn the_program_is_copied_once_and_answers() {
    let stage = Stage::new();
    stage.machine.connect(None).unwrap();
    assert!(is_connected(&stage.machine.status()));
    stage.open();
    let read = stage.call("file_read", json!({ "relPath": "a.txt" }));
    assert_eq!(read.get().unwrap()["text"], "a\n");
    assert_eq!(stage.built.sent.load(Ordering::SeqCst), 1);

    let other = Machine::new(
        "build".into(),
        stage.path("ssh"),
        "r2".into(),
        Arc::clone(&stage.built) as Arc<dyn Helpers>,
        Arc::clone(&stage.seen) as Arc<dyn Owner>,
    );
    other.connect(None).unwrap();
    assert_eq!(stage.built.sent.load(Ordering::SeqCst), 1);
    other.close();
}

#[test]
fn nothing_but_the_program_itself_is_left_on_the_machine() {
    let stage = Stage::new();
    let bin = stage.path("home/.codjiva-helper/bin");
    std::fs::create_dir_all(&bin).unwrap();
    std::fs::write(bin.join("0.1.0-linux-x86_64"), "old").unwrap();
    stage.machine.connect(None).unwrap();
    stage.open();
    let run = stage.path("home/.codjiva-helper/run/r1");
    assert!(run.exists());
    stage
        .call("helper_window_closed", Value::Null)
        .get()
        .unwrap();
    stage.machine.close();
    let began = Instant::now();
    while run.exists() {
        assert!(began.elapsed() < LONG, "the folder is still there");
        std::thread::sleep(Duration::from_millis(20));
    }
    assert_eq!(std::fs::read_dir(&bin).unwrap().count(), 1);
}

#[test]
fn a_broken_connection_is_made_again_and_no_call_is_lost() {
    let stage = Stage::new();
    stage.machine.connect(None).unwrap();
    stage.open();
    std::fs::write(stage.path("gone"), "").unwrap();
    stage.kill("attach");
    stage.wait_for("reconnecting", |s| *s == Status::Reconnecting);
    let save = stage.call(
        "file_save",
        json!({ "relPath": "b.txt", "text": "b\n", "base": null }),
    );
    std::thread::sleep(Duration::from_millis(1500));
    assert!(!stage.path("home/shop/b.txt").exists());
    std::fs::remove_file(stage.path("gone")).unwrap();
    save.get().unwrap();
    assert!(is_connected(&stage.machine.status()));
    let saved = std::fs::read_to_string(stage.path("home/shop/b.txt"));
    assert_eq!(saved.unwrap(), "b\n");
    // The folder is still open, so the program is the same one.
    let read = stage.call("file_read", json!({ "relPath": "a.txt" }));
    read.get().unwrap();
}

#[test]
fn a_program_that_was_killed_is_noticed_and_can_be_started_again() {
    let stage = Stage::new();
    stage.machine.connect(None).unwrap();
    stage.open();
    std::fs::write(stage.path("gone"), "").unwrap();
    stage.kill("serve");
    stage.wait_for("reconnecting", |s| *s == Status::Reconnecting);
    let read = stage.call("file_read", json!({ "relPath": "a.txt" }));
    std::fs::remove_file(stage.path("gone")).unwrap();
    assert_eq!(read.get().unwrap_err()["code"], "connection_lost");
    stage.wait_for("ended", |s| matches!(s, Status::Ended { .. }));
    let late = stage.call("file_read", json!({ "relPath": "a.txt" }));
    assert_eq!(late.get().unwrap_err()["code"], "connection_lost");

    stage.machine.connect(None).unwrap();
    stage.open();
    let read = stage.call("file_read", json!({ "relPath": "a.txt" }));
    read.get().unwrap();
}

#[test]
fn the_user_is_asked_only_when_nothing_else_helps() {
    let stage = Stage::new();
    stage.machine.connect(None).unwrap();
    stage.open();
    std::fs::write(stage.path("deny"), "").unwrap();
    stage.kill("attach");
    stage.wait_for(
        "in need of the user",
        |s| matches!(s, Status::NeedsUser { why } if why.contains("denied")),
    );
    let askpass = |answer: &str| {
        let program = stage.path("askpass");
        executable(&program, &format!("#!/bin/sh\necho {answer}\n"));
        Askpass {
            program,
            env: Vec::new(),
        }
    };
    let wrong = stage.machine.connect(Some(&askpass("wrong")));
    assert!(matches!(wrong, Err(Failure::NeedsUser(_))), "{wrong:?}");
    stage.machine.connect(Some(&askpass("sesame"))).unwrap();
    let read = stage.call("file_read", json!({ "relPath": "a.txt" }));
    read.get().unwrap();
}

#[test]
fn a_machine_that_cannot_be_reached_says_why() {
    let stage = Stage::new();
    std::fs::write(stage.path("gone"), "").unwrap();
    let failure = stage.machine.connect(None).unwrap_err();
    assert!(matches!(&failure, Failure::Unreachable(_)), "{failure:?}");
    assert!(failure.text().contains("No route to host"));
}

/// Opens a folder over the real `ssh`, on the machine that the variable
/// `CODJIVA_TEST_MACHINE` names. That machine must be this computer, because
/// the test writes the files of the folder itself, and `ssh` must reach it
/// without asking for anything. CI runs this test on Linux.
#[test]
#[ignore = "needs an ssh server on this computer"]
fn a_folder_is_opened_over_the_real_ssh() {
    let name = std::env::var("CODJIVA_TEST_MACHINE").unwrap();
    let mut stage = Stage::new();
    let run = format!("t{}", std::process::id());
    stage.machine = Machine::new(
        name.clone(),
        "ssh".into(),
        run.clone(),
        Arc::clone(&stage.built) as Arc<dyn Helpers>,
        Arc::clone(&stage.seen) as Arc<dyn Owner>,
    );
    stage.machine.connect(None).unwrap();
    stage.open();
    let text = "a line of a log\n".repeat(400_000);
    std::fs::write(stage.path("home/shop/big.log"), &text).unwrap();
    let read = || {
        let args = json!({ "relPath": "big.log" });
        let info = stage.call("file_open", args).get().unwrap();
        let chunks = info["chunks"].as_array().unwrap().len();
        let parts: Vec<Answer> = (0..chunks)
            .map(|chunk| {
                let args = json!({
                    "relPath": "big.log", "chunk": chunk,
                    "stamp": info["stamp"],
                });
                stage.call("file_chunk", args)
            })
            .collect();
        move || -> String {
            let text = |part: &Answer| {
                part.get().unwrap()["text"].as_str().unwrap().to_string()
            };
            parts.iter().map(text).collect()
        }
    };
    assert!(read()() == text);
    for _ in 0..3 {
        let rest = read();
        let cut = Command::new("pkill")
            .args(["-9", "-f", &format!("ssh .*{run}")])
            .status()
            .unwrap();
        assert!(cut.success(), "there was no connection to cut");
        assert!(rest() == text, "the text is not complete after a cut");
        assert!(is_connected(&stage.machine.status()));
    }
    let done = stage.call("helper_window_closed", Value::Null);
    done.get().unwrap();
}
