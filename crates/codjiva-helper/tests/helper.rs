//! Runs the real program as `ssh` runs it, and cuts its connection by killing
//! the process that `ssh` would run.

#![cfg(unix)]

use codjiva_remote::connection::{Broken, Connection, Handler};
use codjiva_remote::message::{
    Call, Greeting, Part, Told, EVENTS, FIRST_CALL, MISSED, URGENT_EVENTS,
};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

const LONG: Duration = Duration::from_secs(30);

#[derive(Default)]
struct Heard {
    greetings: Vec<Greeting>,
    parts: HashMap<u64, Vec<Part>>,
    told: Vec<Told>,
    broken: usize,
}

#[derive(Default)]
struct Ear {
    heard: Mutex<Heard>,
    more: Condvar,
}

impl Ear {
    fn hear(&self, change: impl FnOnce(&mut Heard)) {
        change(&mut self.heard.lock().unwrap());
        self.more.notify_all();
    }

    /// Waits until `find` finds something in what was heard.
    fn wait<T>(
        &self,
        what: &str,
        mut find: impl FnMut(&mut Heard) -> Option<T>,
    ) -> T {
        let began = Instant::now();
        let mut heard = self.heard.lock().unwrap();
        loop {
            if let Some(found) = find(&mut heard) {
                return found;
            }
            assert!(began.elapsed() < LONG, "waited too long for {what}");
            heard = self
                .more
                .wait_timeout(heard, Duration::from_millis(200))
                .unwrap()
                .0;
        }
    }
}

struct EarOf(Arc<Ear>);

impl Handler for EarOf {
    fn on_message(&self, stream: u64, message: Vec<u8>) {
        self.0.hear(|heard| {
            if stream == EVENTS || stream == URGENT_EVENTS {
                heard.told.push(serde_json::from_slice(&message).unwrap());
            } else {
                let part = Part::decode(message).unwrap();
                heard.parts.entry(stream).or_default().push(part);
            }
        });
    }
    fn on_open(&self, hello: Vec<u8>) {
        let greeting = serde_json::from_slice(&hello).unwrap();
        self.0.hear(|heard| heard.greetings.push(greeting));
    }
    fn on_broken(&self, why: Broken) {
        assert!(matches!(why, Broken::Lost(_)), "{why:?}");
        self.0.hear(|heard| heard.broken += 1);
    }
}

/// The side of the app.
struct App {
    /// The folder of the program. It is removed at the end of the test.
    folder: tempfile::TempDir,
    connection: Arc<Connection>,
    ear: Arc<Ear>,
    attached: Child,
    next: u64,
}

fn start(folder: &Path, connection: &Arc<Connection>) -> Child {
    let mut child = Command::new(env!("CARGO_BIN_EXE_codjiva-helper"))
        .arg("attach")
        .arg(folder.join("run"))
        // The home folder of these tests has no agents of the user in it.
        .env("HOME", folder)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut out = BufReader::new(child.stdout.take().unwrap());
    let mut line = String::new();
    while line.trim_end() != "codjiva-helper ready" {
        line.clear();
        assert_ne!(out.read_line(&mut line).unwrap(), 0, "it did not start");
    }
    connection.attach(out, child.stdin.take().unwrap(), b"{}".to_vec());
    child
}

impl App {
    fn new() -> App {
        let folder = tempfile::tempdir().unwrap();
        let ear = Arc::new(Ear::default());
        let connection = Connection::new(Arc::new(EarOf(Arc::clone(&ear))));
        let attached = start(folder.path(), &connection);
        let mut app = App {
            folder,
            connection,
            ear,
            attached,
            next: FIRST_CALL,
        };
        // A program that a failed test leaves behind ends soon.
        app.keep(60);
        app
    }

    fn keep(&mut self, seconds: u64) {
        let settings = codjiva_core::settings::Settings::default();
        let args = json!({ "settings": settings, "keepSeconds": seconds });
        self.ask("helper_settings", args);
    }

    fn call(&mut self, command: &str, args: Value) -> u64 {
        let stream = self.next;
        self.next += 1;
        let call = Call {
            window: "main".into(),
            command: command.into(),
            args,
        };
        let message = serde_json::to_vec(&call).unwrap();
        self.connection.send_urgent(stream, message);
        stream
    }

    fn answer(&self, stream: u64) -> Result<Value, Value> {
        self.ear.wait("an answer", |heard| {
            heard
                .parts
                .get(&stream)?
                .iter()
                .find_map(|part| match part {
                    Part::Answer(json) => {
                        Some(Ok(serde_json::from_slice(json).unwrap()))
                    }
                    Part::Failed(json) => {
                        Some(Err(serde_json::from_slice(json).unwrap()))
                    }
                    _ => None,
                })
        })
    }

    fn ask(&mut self, command: &str, args: Value) -> Value {
        let stream = self.call(command, args);
        self.answer(stream)
            .unwrap_or_else(|error| panic!("{command} failed: {error}"))
    }

    /// Everything the terminal opened by the call `stream` has printed.
    fn printed(heard: &Heard, stream: u64) -> String {
        let mut all = Vec::new();
        for part in heard.parts.get(&stream).into_iter().flatten() {
            if let Part::Bytes(bytes) = part {
                all.extend_from_slice(bytes);
            }
        }
        String::from_utf8_lossy(&all).into_owned()
    }

    /// Cuts the connection without a word, and waits until this side has
    /// noticed.
    fn cut(&mut self) {
        let before = self.ear.heard.lock().unwrap().broken;
        self.attached.kill().unwrap();
        self.attached.wait().unwrap();
        self.ear.wait("the end of the connection", |heard| {
            (heard.broken > before).then_some(())
        });
    }

    fn reconnect(&mut self) {
        let before = self.ear.heard.lock().unwrap().greetings.len();
        self.attached = start(self.folder.path(), &self.connection);
        self.ear.wait("a greeting", |heard| {
            (heard.greetings.len() > before).then_some(())
        });
    }

    fn runs(&self) -> Vec<String> {
        let heard = self.ear.heard.lock().unwrap();
        heard.greetings.iter().map(|one| one.run.clone()).collect()
    }

    fn socket(&self) -> PathBuf {
        self.folder.path().join("run/s")
    }

    /// Waits until the program that stays has ended.
    fn has_ended(&self) {
        let began = Instant::now();
        while self.socket().exists() {
            assert!(began.elapsed() < LONG, "the program did not end");
            std::thread::sleep(Duration::from_millis(20));
        }
    }
}

impl Drop for App {
    fn drop(&mut self) {
        if self.socket().exists() && !std::thread::panicking() {
            self.call("helper_window_closed", json!({}));
            std::thread::sleep(Duration::from_millis(100));
        }
        let _ = self.attached.kill();
        let _ = self.attached.wait();
    }
}

fn project() -> tempfile::TempDir {
    let folder = tempfile::tempdir().unwrap();
    std::fs::create_dir(folder.path().join("src")).unwrap();
    std::fs::write(folder.path().join("a.txt"), "one\ntwo\n").unwrap();
    folder
}

fn open(app: &mut App, project: &Path) {
    app.ask("workspace_open", json!({ "path": project }));
}

#[test]
fn a_folder_is_read_and_written_as_a_local_one() {
    let project = project();
    let mut app = App::new();
    let none = app.call("file_read", json!({ "relPath": "a.txt" }));
    assert_eq!(app.answer(none).unwrap_err()["code"], "no_workspace");
    open(&mut app, project.path());

    let rows = app.ask(
        "tree_children",
        json!({ "relPath": "", "showIgnored": false }),
    );
    let names: Vec<&str> = rows
        .as_array()
        .unwrap()
        .iter()
        .map(|row| row["name"].as_str().unwrap())
        .collect();
    assert_eq!(names, ["src", "a.txt"]);

    let read = app.ask("file_read", json!({ "relPath": "a.txt" }));
    let stamp = read["stamp"].clone();
    let change =
        |text: &str| json!({ "relPath": "a.txt", "text": text, "base": stamp });
    app.ask("file_save", change("three\n"));
    let on_disk = std::fs::read_to_string(project.path().join("a.txt"));
    assert_eq!(on_disk.unwrap(), "three\n");
    // The stamp is that of the text before, so this save is refused.
    let again = app.call("file_save", change("four\n"));
    assert_eq!(app.answer(again).unwrap_err()["code"], "changed_on_disk");

    let unknown = app.call("no_such_command", json!({}));
    assert_eq!(app.answer(unknown).unwrap_err()["code"], "unknown_command");
    let outside = app.call("file_read", json!({ "relPath": "../x" }));
    app.answer(outside).unwrap_err();
}

#[test]
fn a_terminal_and_a_save_go_on_when_the_connection_is_cut() {
    let project = project();
    let mut app = App::new();
    open(&mut app, project.path());
    let terminal = app.call("terminal_open", json!({ "cols": 80, "rows": 24 }));
    let id = app.answer(terminal).unwrap()["id"].clone();
    // Much more than a terminal prints before it waits for the interface,
    // which confirms nothing in this test.
    let line = "i=0; while [ $i -lt 60000 ]; do echo row-$i; i=$((i+1)); \
                done; echo all-$((40+2)) > done.txt; echo end-$((40+2))\n";
    app.ask(
        "terminal_write",
        json!({ "id": id, "data": line, "binary": false }),
    );
    app.ear.wait("the first rows", |heard| {
        App::printed(heard, terminal)
            .contains("row-9")
            .then_some(())
    });
    app.cut();
    let done = project.path().join("done.txt");
    let began = Instant::now();
    while !done.exists() {
        assert!(began.elapsed() < LONG, "the command stood still");
        std::thread::sleep(Duration::from_millis(20));
    }
    // A call that is made while there is no connection is not lost.
    let save = app.call(
        "file_save",
        json!({ "relPath": "b.txt", "text": "late\n", "base": null }),
    );
    app.reconnect();
    app.answer(save).unwrap();
    let saved = std::fs::read_to_string(project.path().join("b.txt"));
    assert_eq!(saved.unwrap(), "late\n");
    app.ear.wait("the end of the command", |heard| {
        App::printed(heard, terminal)
            .contains("end-42")
            .then_some(())
    });
    let runs = app.runs();
    assert_eq!(runs.len(), 2);
    assert_eq!(runs[0], runs[1], "the program was started again");
}

#[test]
fn a_large_log_arrives_complete_and_is_followed() {
    let project = project();
    let log = project.path().join("big.log");
    let text: String = (0..200_000)
        .map(|n| format!("2026-12-28 10:00:00 INFO request {n} done\n"))
        .collect();
    std::fs::write(&log, &text).unwrap();
    let mut app = App::new();
    open(&mut app, project.path());
    let info = app.ask("file_open", json!({ "relPath": "big.log" }));
    let stamp = info["stamp"].clone();
    let count = info["chunks"].as_array().unwrap().len() as u64;
    assert!(count > 3);
    let calls: Vec<u64> = (0..count)
        .map(|chunk| {
            let args = json!({
                "relPath": "big.log", "chunk": chunk, "stamp": stamp,
            });
            app.call("file_chunk", args)
        })
        .collect();
    // The connection is cut while the chunks are on their way.
    app.cut();
    app.reconnect();
    let joined: String = calls
        .into_iter()
        .map(|call| {
            let chunk = app.answer(call).unwrap();
            chunk["text"].as_str().unwrap().to_string()
        })
        .collect();
    assert!(joined == text, "the chunks are not the text of the file");

    app.ask("log_files_set", json!({ "relPaths": ["big.log"] }));
    app.ask("file_watch", json!({ "relPath": "big.log", "on": true }));
    std::thread::sleep(Duration::from_millis(400));
    use std::io::Write;
    let mut file = std::fs::OpenOptions::new().append(true).open(&log).unwrap();
    writeln!(file, "2026-12-28 10:00:01 ERROR late").unwrap();
    app.ear.wait("the news that the log has grown", |heard| {
        let news = heard.told.iter().find(|told| told.event == "file-changed");
        news.map(|told| assert_eq!(told.payload["relPath"], "big.log"))
    });
    let grown = app.ask(
        "file_follow",
        json!({ "relPath": "big.log", "stamp": stamp }),
    );
    assert_eq!(grown["state"], "grew");
}

#[test]
fn the_app_learns_that_events_were_left_out() {
    let project = project();
    let mut app = App::new();
    open(&mut app, project.path());
    app.ask("watch_dirs", json!({ "dirs": ["", "src"] }));
    app.cut();
    for number in 0..200 {
        let file = project.path().join(format!("src/new-{number}.txt"));
        std::fs::write(file, "x").unwrap();
    }
    std::thread::sleep(Duration::from_millis(1200));
    app.reconnect();
    app.ear.wait("the event that says so", |heard| {
        let told = heard.told.iter().find(|told| told.event == MISSED);
        told.map(|told| assert_eq!(told.window, "main"))
    });
}

#[test]
fn the_program_ends_when_the_user_stays_away() {
    let project = project();
    let mut app = App::new();
    open(&mut app, project.path());
    app.keep(1);
    app.cut();
    app.has_ended();
}

#[test]
fn the_program_ends_at_once_when_no_window_needs_it() {
    let project = project();
    let mut app = App::new();
    open(&mut app, project.path());
    app.ask("helper_window_closed", json!({}));
    app.cut();
    let began = Instant::now();
    app.has_ended();
    assert!(began.elapsed() < Duration::from_secs(5));
}

/// The agent loop runs in the program, and this test is the model. The model
/// first asks for a file and then answers with what is in it.
#[test]
fn an_agent_reaches_its_model_through_the_app() {
    let project = project();
    let mut app = App::new();
    open(&mut app, project.path());
    let mut settings = json!(codjiva_core::settings::Settings::default());
    // Only this agent is asked, also when the machine of the test has others.
    settings["agent"] = json!("openai");
    app.ask(
        "helper_settings",
        json!({
            "settings": settings,
            "keepSeconds": 60,
            "providers": [{
                "info": {
                    "id": "openai", "name": "OpenAI", "kind": "api",
                    "path": null, "version": "a-model", "ok": true,
                    "note": "", "supportsResume": true, "verified": true,
                },
                "price": null,
            }],
        }),
    );
    let question = app.call(
        "thread_ask",
        json!({
            "askId": "q",
            "request": {
                "path": "a.txt", "file": true, "text": "What is in it?",
                "about": {},
            },
        }),
    );
    let asked = |app: &App, number: usize| -> Value {
        app.ear.wait("a request to the model", |heard| {
            let failed = heard.parts.get(&question).into_iter().flatten();
            for part in failed {
                if let Part::Failed(json) = part {
                    panic!("{}", String::from_utf8_lossy(json));
                }
            }
            let is_request = |told: &&Told| told.event == "helper-model";
            let mut requests = heard.told.iter().filter(is_request);
            Some(requests.nth(number)?.payload.clone())
        })
    };
    let reply = |text: &str, calls: Value, stop: &str| {
        json!({ "Ok": {
            "text": text, "tool_calls": calls, "stop": stop, "model": null,
            "usage": {
                "input_tokens": 1, "output_tokens": 1,
                "cache_read_tokens": 0, "cache_write_tokens": 0,
            },
        }})
    };
    let first = asked(&app, 0);
    assert_eq!(first["request"]["provider"], "openai");
    assert!(first["request"]["start"]["system"].is_string());
    let read = json!([{
        "id": "1", "name": "read_file", "input": { "Ok": { "path": "a.txt" } },
    }]);
    // The connection is cut while the model works.
    app.cut();
    app.reconnect();
    app.ask(
        "helper_model_answer",
        json!({ "token": first["token"], "reply": reply("", read, "ToolUse") }),
    );
    let second = asked(&app, 1);
    assert!(second["request"]["start"].is_null());
    let result = second["request"]["input"].to_string();
    assert!(result.contains("two"), "{result}");
    app.ask(
        "helper_model_answer",
        json!({
            "token": second["token"],
            "reply": reply("One and two.", json!([]), "EndTurn"),
        }),
    );
    let thread = app.answer(question).unwrap().to_string();
    assert!(thread.contains("One and two."), "{thread}");
}

/// The words between quotes in `text` that start directly after `before`.
fn quoted_after(text: &str, before: &str) -> Vec<String> {
    text.split(before)
        .skip(1)
        .filter_map(|rest| {
            let rest = rest.trim_start().strip_prefix('\'')?;
            Some(rest.split('\'').next()?.to_string())
        })
        .collect()
}

/// Every command of the interface either is one the app answers itself, or is
/// one this program knows. A new command is easily forgotten here, because a
/// folder on the user's own disk works without it.
#[test]
fn every_command_of_the_interface_is_known() {
    let crates = Path::new(env!("CARGO_MANIFEST_DIR"));
    let read = |name: &str| std::fs::read_to_string(crates.join(name)).unwrap();
    let interface = read("../../ui/src/lib/ipc/tauri.ts");
    let here = interface
        .split("const HERE = new Set([")
        .nth(1)
        .and_then(|rest| rest.split("]);").next())
        .unwrap();
    let mut called = quoted_after(&interface, "invoke(");
    called.extend(
        interface
            .split("invoke<")
            .skip(1)
            .filter_map(|rest| rest.split_once(">("))
            .flat_map(|(_, rest)| {
                quoted_after(&format!("({rest}"), "(").into_iter().take(1)
            }),
    );
    assert!(called.len() > 120, "only {} commands found", called.len());
    let known = read("src/commands.rs") + &read("src/server.rs");
    let forgotten: Vec<&String> = called
        .iter()
        .filter(|name| !here.contains(&format!("'{name}'")))
        .filter(|name| !known.contains(&format!("\"{name}\"")))
        .collect();
    assert!(forgotten.is_empty(), "not known: {forgotten:?}");
}
