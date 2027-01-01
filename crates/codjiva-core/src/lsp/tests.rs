//! Tests of `Lsp` against a language server that runs inside the test.
//!
//! The server is a thread that reads the messages `Lsp` sends through one
//! pipe and writes its own through another. Each test gives it a function
//! that says what it does with a message.

use super::client::read_message;
use super::*;
use std::io::{BufReader, Write};
use std::sync::mpsc;

/// What the server of a test writes its messages with.
type Send = Box<dyn Fn(Value) + std::marker::Send>;

/// What one test has: the `Lsp`, the reports it made, and every message
/// the server got.
struct Bench {
    lsp: Lsp,
    reports: mpsc::Receiver<Report>,
    got: mpsc::Receiver<Value>,
    /// The folder of the workspace. It is removed when the test ends.
    _folder: tempfile::TempDir,
}

/// The answer to the first request, with what the server says it can do.
fn greeting(extra: Value) -> Value {
    let mut can = json!({
        "textDocumentSync": 2,
        "hoverProvider": true,
        "completionProvider": { "triggerCharacters": ["."] },
        "definitionProvider": true,
        "referencesProvider": true,
    });
    if let (Some(can), Some(extra)) = (can.as_object_mut(), extra.as_object()) {
        can.extend(extra.clone());
    }
    json!({ "capabilities": can })
}

/// Starts a server inside the test and an `Lsp` that is connected to it
/// as the server for Go. See `bench_for`.
fn bench(
    can: Value,
    behave: impl Fn(&Value, &Send) + std::marker::Send + 'static,
) -> Bench {
    bench_for(Family::Go, can, behave)
}

/// Starts a server inside the test and an `Lsp` that is connected to it
/// as the server for `family`. The server has the name `tsc` for
/// TypeScript and JavaScript, and the name `gopls` for every other family.
///
/// `can` is added to what the server says it can do. `behave` is called
/// for every message after the first request, with the message and a
/// function that writes a message back.
fn bench_for(
    family: Family,
    can: Value,
    behave: impl Fn(&Value, &Send) + std::marker::Send + 'static,
) -> Bench {
    let folder = tempfile::tempdir().unwrap();
    let (to_server_read, to_server_write) = std::io::pipe().unwrap();
    let (from_server_read, from_server_write) = std::io::pipe().unwrap();
    let (got_sender, got) = mpsc::channel::<Value>();
    std::thread::spawn(move || {
        let writer = Mutex::new(from_server_write);
        let send: Send = Box::new(move |message: Value| {
            let body = serde_json::to_vec(&message).unwrap();
            let mut writer = writer.lock().unwrap();
            let _ = write!(writer, "Content-Length: {}\r\n\r\n", body.len());
            let _ = writer.write_all(&body);
            let _ = writer.flush();
        });
        let mut reader = BufReader::new(to_server_read);
        while let Ok(message) = read_message(&mut reader) {
            let Some(message) = message else { continue };
            // The test is told of the message before the server acts on
            // it, so a server that waits in `behave` has been seen.
            let seen = got_sender.send(message.clone()).is_ok();
            if message["method"] == "initialize" {
                send(json!({
                    "jsonrpc": "2.0",
                    "id": message["id"],
                    "result": greeting(can.clone()),
                }));
            } else {
                behave(&message, &send);
            }
            if message["method"] == "exit" || !seen {
                break;
            }
        }
    });
    let (report_sender, reports) = mpsc::channel::<Report>();
    let lsp = Lsp::new(
        folder.path(),
        Box::new(move |report| {
            let _ = report_sender.send(report);
        }),
    );
    let name = match family {
        Family::Script => "tsc",
        _ => "gopls",
    };
    lsp.connect_for_test(
        Found {
            family,
            name,
            program: PathBuf::from(name),
            args: Vec::new(),
            version: Some("test".to_string()),
        },
        Box::new(from_server_read),
        Box::new(to_server_write),
    );
    Bench {
        lsp,
        reports,
        got,
        _folder: folder,
    }
}

impl Bench {
    /// The next message the server got with the method `method`. The
    /// messages before it are dropped.
    fn got(&self, method: &str) -> Value {
        loop {
            let message = self
                .got
                .recv_timeout(Duration::from_secs(5))
                .unwrap_or_else(|_| panic!("the server got no {method}"));
            if message["method"] == method {
                return message;
            }
        }
    }

    /// The next report that has diagnostics.
    fn diagnostics(&self) -> Vec<FileDiagnostics> {
        loop {
            let report = self
                .reports
                .recv_timeout(Duration::from_secs(5))
                .expect("a report with diagnostics");
            if !report.diagnostics.is_empty() {
                return report.diagnostics;
            }
        }
    }

    /// The phase of the server for Go.
    fn phase(&self) -> &'static str {
        self.lsp
            .status()
            .into_iter()
            .find(|one| one.family == Family::Go)
            .unwrap()
            .phase
    }

    /// Waits until the server for Go has the phase `phase`.
    fn until_phase(&self, phase: &str) {
        let began = Instant::now();
        while self.phase() != phase {
            assert!(
                began.elapsed() < Duration::from_secs(5),
                "the phase stays {}",
                self.phase()
            );
            std::thread::sleep(Duration::from_millis(5));
        }
    }
}

/// One diagnostic as a server writes it.
fn problem(line: u32, severity: u32, message: &str) -> Value {
    json!({
        "range": {
            "start": { "line": line, "character": 2 },
            "end": { "line": line, "character": 7 },
        },
        "severity": severity,
        "message": message,
        "source": "compiler",
    })
}

#[test]
fn a_file_is_opened_and_changed_at_the_server() {
    let bench = bench(json!({}), |_, _| {});
    let opened = bench.lsp.open("main.go", "package main\n");
    assert!(opened.attached && opened.incremental);
    assert!(opened.hover && opened.completion);
    assert_eq!(opened.triggers, vec!["."]);
    let open = bench.got("textDocument/didOpen");
    let doc = &open["params"]["textDocument"];
    assert_eq!(doc["languageId"], "go");
    assert_eq!(doc["version"], 1);
    assert_eq!(doc["text"], "package main\n");
    assert!(doc["uri"].as_str().unwrap().ends_with("/main.go"));

    // A change names its lines from 1, and the server gets them from 0.
    bench.lsp.change(
        "main.go",
        2,
        vec![
            Change {
                line: Some(3),
                column: 4,
                end_line: 3,
                end_column: 9,
                text: "x".to_string(),
            },
            Change {
                line: None,
                column: 0,
                end_line: 0,
                end_column: 0,
                text: "whole".to_string(),
            },
        ],
    );
    let change = bench.got("textDocument/didChange");
    assert_eq!(change["params"]["textDocument"]["version"], 2);
    let changes = &change["params"]["contentChanges"];
    assert_eq!(
        changes[0]["range"]["start"],
        json!({ "line": 2, "character": 4 })
    );
    assert_eq!(
        changes[0]["range"]["end"],
        json!({ "line": 2, "character": 9 })
    );
    assert_eq!(changes[1], json!({ "text": "whole" }));

    bench.lsp.save("main.go");
    bench.got("textDocument/didSave");
    bench.lsp.close("main.go");
    bench.got("textDocument/didClose");
    // A file that is not open is not changed at the server.
    bench.lsp.change("main.go", 3, Vec::new());
    bench.lsp.open("notes.md", "text");
    bench.lsp.open("other.go", "package other\n");
    assert_eq!(
        bench.got("textDocument/didOpen")["params"]["textDocument"]["text"],
        "package other\n"
    );
}

#[test]
fn diagnostics_a_server_sends_are_reported_for_open_files_only() {
    let bench = bench(json!({}), |message, send| {
        if message["method"] != "textDocument/didOpen" {
            return;
        }
        let uri = message["params"]["textDocument"]["uri"].as_str().unwrap();
        // A file that is not open, then the open file.
        send(json!({
            "method": "textDocument/publishDiagnostics",
            "params": {
                "uri": uri.replace("main.go", "elsewhere.go"),
                "diagnostics": [problem(1, 1, "not for an open file")],
            },
        }));
        send(json!({
            "method": "textDocument/publishDiagnostics",
            "params": {
                "uri": uri,
                "version": 1,
                "diagnostics": [
                    problem(9, 2, "a warning"),
                    problem(4, 1, "an error"),
                    { "range": problem(2, 1, "")["range"], "message": "no severity" },
                ],
            },
        }));
    });
    assert_eq!(bench.phase(), "loading");
    bench.lsp.open("main.go", "package main\n");
    let reported = bench.diagnostics();
    assert_eq!(reported.len(), 1);
    assert_eq!(reported[0].path, "main.go");
    assert!(reported[0].asked.is_none());
    let list = reported[0].sent.as_ref().unwrap();
    assert_eq!(list.version, Some(1));
    assert_eq!(list.more, 0);
    // The errors are first. A diagnostic without a severity is an error.
    let shown: Vec<(u32, &str, &str)> = list
        .items
        .iter()
        .map(|one| (one.line, one.severity, one.message.as_str()))
        .collect();
    assert_eq!(
        shown,
        vec![
            (3, "error", "no severity"),
            (5, "error", "an error"),
            (10, "warning", "a warning"),
        ]
    );
    assert_eq!((list.items[1].column, list.items[1].end_column), (2, 7));
    assert_eq!(list.items[1].source.as_deref(), Some("compiler"));
    // A server that has given diagnostics and has no work is ready.
    bench.until_phase("ready");
}

#[test]
fn a_server_that_gives_diagnostics_when_asked_is_asked_once_at_a_time() {
    let (release, held) = mpsc::channel::<()>();
    let held = Mutex::new(held);
    let bench =
        bench(json!({ "diagnosticProvider": {} }), move |message, send| {
            if message["method"] != "textDocument/diagnostic" {
                return;
            }
            // The answer waits until the test lets it go.
            held.lock().unwrap().recv().unwrap();
            send(json!({
                "id": message["id"],
                "result": { "kind": "full", "items": [problem(0, 1, "asked")] },
            }));
        });
    bench.lsp.open("main.go", "package main\n");
    bench.got("textDocument/diagnostic");
    // Two changes while the first request is under way.
    bench.lsp.change("main.go", 2, Vec::new());
    bench.lsp.change("main.go", 3, Vec::new());
    release.send(()).unwrap();
    let first = bench.diagnostics();
    let list = first[0].asked.as_ref().unwrap();
    assert!(first[0].sent.is_none());
    // The answer is for the text the server was asked about.
    assert_eq!(list.version, Some(1));
    assert_eq!(list.items[0].message, "asked");
    // The server is asked once more, for the newest text, and not twice.
    bench.got("textDocument/diagnostic");
    release.send(()).unwrap();
    let second = bench.diagnostics();
    assert_eq!(second[0].asked.as_ref().unwrap().version, Some(3));
    assert!(bench
        .got
        .recv_timeout(Duration::from_millis(200))
        .map_or(true, |message| message["method"]
            != "textDocument/diagnostic"));
}

#[test]
fn a_definition_is_taken_only_from_a_server_that_is_ready() {
    let bench = bench(json!({}), |message, send| {
        let method = message["method"].as_str().unwrap_or("");
        let uri = message["params"]["textDocument"]["uri"]
            .as_str()
            .unwrap_or("");
        match method {
            "textDocument/didOpen" => send(json!({
                "method": "textDocument/publishDiagnostics",
                "params": { "uri": uri, "diagnostics": [] },
            })),
            "textDocument/definition" => send(json!({
                "id": message["id"],
                "result": [
                    {
                        "uri": uri.replace("main.go", "pkg/store.go"),
                        "range": {
                            "start": { "line": 30, "character": 1 },
                            "end": { "line": 30, "character": 11 },
                        },
                    },
                    {
                        "targetUri": "file:///usr/include/stdio.h",
                        "targetSelectionRange": {
                            "start": { "line": 5, "character": 0 },
                            "end": { "line": 5, "character": 4 },
                        },
                    },
                ],
            })),
            "textDocument/references" => send(json!({
                "id": message["id"],
                "result": [{
                    "uri": uri,
                    "range": {
                        "start": { "line": 2, "character": 3 },
                        "end": { "line": 4, "character": 0 },
                    },
                }],
            })),
            _ => {}
        }
    });
    // A file that is not open has no answer.
    assert!(bench.lsp.definition("main.go", 3, 4, false).is_none());
    bench.lsp.open("main.go", "package main\n");
    bench.until_phase("ready");

    let located = bench.lsp.definition("main.go", 3, 4, false).unwrap();
    assert_eq!(
        located.places,
        vec![Place {
            path: "pkg/store.go".to_string(),
            line: 31,
            column: 1,
            end_column: 11,
        }]
    );
    assert_eq!(located.outside, 1);
    let asked = bench.got("textDocument/definition");
    assert_eq!(
        asked["params"]["position"],
        json!({ "line": 2, "character": 4 })
    );

    // A range that ends on another line has no end on the first line.
    let uses = bench.lsp.references("main.go", 3, 4).unwrap();
    assert_eq!(
        (uses[0].line, uses[0].column, uses[0].end_column),
        (3, 3, 3)
    );

    // While the server says it is working, its answers are not taken.
    // The test sends the message of the server itself through `Link`.
    let link = Link {
        shared: Arc::downgrade(&bench.lsp.shared),
        family: Family::Go,
        generation: 1,
    };
    link.notification(
        "$/progress",
        json!({ "token": "load", "value": { "kind": "begin" } }),
    );
    assert_eq!(bench.phase(), "loading");
    assert!(bench.lsp.definition("main.go", 3, 4, false).is_none());
    link.notification(
        "$/progress",
        json!({ "token": "load", "value": { "kind": "end" } }),
    );
    assert_eq!(bench.phase(), "ready");
    assert!(bench.lsp.definition("main.go", 3, 4, false).is_some());
}

#[test]
fn a_server_that_does_not_answer_in_time_gives_no_definition() {
    let bench = bench(json!({}), |message, send| {
        if message["method"] == "textDocument/didOpen" {
            send(json!({
                "method": "textDocument/publishDiagnostics",
                "params": {
                    "uri": message["params"]["textDocument"]["uri"],
                    "diagnostics": [],
                },
            }));
        }
    });
    bench.lsp.open("main.go", "package main\n");
    bench.until_phase("ready");
    let began = Instant::now();
    assert!(bench.lsp.definition("main.go", 1, 0, false).is_none());
    let waited = began.elapsed();
    assert!(waited >= NAV_WAIT && waited < NAV_WAIT * 4, "{waited:?}");
    // The server is told that the answer is no longer wanted.
    bench.got("$/cancelRequest");
}

#[test]
fn a_server_that_ends_by_itself_is_reported_and_its_files_are_dropped() {
    let Bench {
        lsp,
        got,
        reports: _reports,
        _folder,
    } = bench(json!({}), |_, _| {});
    lsp.open("main.go", "package main\n");
    got.recv_timeout(Duration::from_secs(5)).unwrap();
    // The thread of the server ends when it cannot pass a message on to
    // the test, and that closes its pipes.
    drop(got);
    lsp.save("main.go");
    let go = || {
        lsp.status()
            .into_iter()
            .find(|one| one.family == Family::Go)
            .unwrap()
    };
    let began = Instant::now();
    while go().phase != "found" {
        assert!(began.elapsed() < Duration::from_secs(5));
        std::thread::sleep(Duration::from_millis(5));
    }
    assert!(go().detail.unwrap().contains("ended by itself"));
    // The file is no longer open, so nothing is asked about it.
    assert!(lsp.hover("main.go", 1, 0).is_none());
}

#[test]
fn a_server_that_cannot_be_started_fails_and_is_not_tried_again() {
    let folder = tempfile::tempdir().unwrap();
    let lsp = Lsp::new(folder.path(), Box::new(|_| {}));
    // Before the installed servers are known, no file is attached.
    assert!(!lsp.open("main.go", "package main\n").attached);
    assert_eq!(lsp.status()[2].phase, "detecting");
    lsp.set_servers(
        vec![Found {
            family: Family::Go,
            name: "gopls",
            program: folder.path().join("no-such-program"),
            args: Vec::new(),
            version: None,
        }],
        BTreeMap::new(),
    );
    assert_eq!(lsp.status()[2].phase, "found");
    assert_eq!(lsp.status()[1].phase, "missing");
    assert!(!lsp.open("main.go", "package main\n").attached);
    let status = lsp.status();
    assert_eq!(status[2].phase, "failed");
    assert!(status[2]
        .detail
        .as_ref()
        .unwrap()
        .contains("could not be started"));
    assert!(!lsp.open("main.go", "package main\n").attached);
}

#[test]
fn a_c_file_without_compile_commands_is_not_given_to_clangd() {
    let folder = tempfile::tempdir().unwrap();
    let lsp = Lsp::new(folder.path(), Box::new(|_| {}));
    lsp.set_servers(
        vec![Found {
            family: Family::Cpp,
            name: "clangd",
            program: folder.path().join("no-such-program"),
            args: Vec::new(),
            version: None,
        }],
        BTreeMap::new(),
    );
    assert!(!lsp.open("src/a.cpp", "int a;\n").attached);
    let status = lsp.status();
    // The server was not started, so it has not failed.
    assert_eq!(status[0].phase, "found");
    assert!(status[0]
        .detail
        .as_ref()
        .unwrap()
        .contains("compile_commands.json"));
}

#[test]
fn a_list_of_diagnostics_keeps_the_errors_when_it_is_too_long() {
    let mut items: Vec<Value> = (0..DIAGNOSTICS_KEPT as u32 + 5)
        .map(|line| problem(line, 2, "warning"))
        .collect();
    items.push(problem(7, 1, "the error"));
    let list = list_of(&Value::Array(items), Some(4));
    assert_eq!(list.items.len(), DIAGNOSTICS_KEPT);
    assert_eq!(list.more, 6);
    assert_eq!(list.items[0].message, "the error");
    assert_eq!(list.version, Some(4));
    // A long message is cut.
    let long = problem(0, 1, &"m".repeat(MESSAGE_CHARS + 50));
    let list = list_of(&json!([long]), None);
    assert_eq!(list.items[0].message.chars().count(), MESSAGE_CHARS);
}

#[test]
fn a_hover_is_read_in_each_form_a_server_gives_it() {
    let plain = hover_of(&json!({
        "contents": { "kind": "plaintext", "value": "int count" },
    }))
    .unwrap();
    assert_eq!(plain.text, "int count");
    assert!(!plain.markdown);
    let marked = hover_of(&json!({
        "contents": { "kind": "markdown", "value": "**count**" },
    }))
    .unwrap();
    assert!(marked.markdown);
    let parts = hover_of(&json!({
        "contents": [{ "language": "go", "value": "func F()" }, "Does F."],
    }))
    .unwrap();
    assert_eq!(parts.text, "```go\nfunc F()\n```\n\nDoes F.");
    assert!(parts.markdown);
    assert!(hover_of(&Value::Null).is_none());
    assert!(hover_of(&json!({ "contents": "" })).is_none());
}

#[test]
fn completions_are_those_that_start_with_the_typed_letters() {
    let answer = json!({
        "isIncomplete": false,
        "items": [
            { "label": "println", "kind": 3, "sortText": "b", "detail": " fn " },
            { "label": "Print", "kind": 3, "sortText": "a" },
            { "label": "prefix", "kind": 6, "sortText": "c", "insertText": "prefix_" },
            { "label": "other", "sortText": "0" },
            {
                "label": "•pragma",
                "filterText": "pragma",
                "sortText": "d",
                "textEdit": {
                    "range": {
                        "start": { "line": 4, "character": 1 },
                        "end": { "line": 4, "character": 6 },
                    },
                    "newText": "pragma once",
                },
                "additionalTextEdits": [{
                    "range": {
                        "start": { "line": 0, "character": 0 },
                        "end": { "line": 0, "character": 0 },
                    },
                    "newText": "import x\n",
                }],
            },
        ],
    });
    let found = completions_of(&answer, 5, 6, "pr");
    let labels: Vec<&str> =
        found.items.iter().map(|one| one.label.as_str()).collect();
    // The ones with the letters in the typed case are first, each group
    // in the order the server gave with `sortText`.
    assert_eq!(labels, vec!["println", "prefix", "•pragma", "Print"]);
    assert!(!found.more);
    let println = &found.items[0];
    assert_eq!(println.kind, Some("function"));
    assert_eq!(println.detail.as_deref(), Some("fn"));
    // Without a range, the typed letters are replaced.
    assert_eq!((println.column, println.end_column), (4, 6));
    assert_eq!(found.items[1].insert, "prefix_");
    let pragma = &found.items[2];
    assert_eq!(pragma.insert, "pragma once");
    assert_eq!((pragma.column, pragma.end_column), (1, 6));
    assert_eq!(
        pragma.extra,
        vec![ExtraEdit {
            line: 1,
            column: 0,
            end_line: 1,
            end_column: 0,
            text: "import x\n".to_string(),
        }]
    );

    // A list as the whole answer, and more than are kept.
    let many: Vec<Value> = (0..COMPLETIONS_KEPT + 10)
        .map(|at| json!({ "label": format!("name{at:04}") }))
        .collect();
    let found = completions_of(&Value::Array(many), 1, 0, "");
    assert_eq!(found.items.len(), COMPLETIONS_KEPT);
    assert!(found.more);
    assert_eq!(found.items[0].label, "name0000");
    assert!(completions_of(&Value::Null, 1, 0, "").items.is_empty());
}

#[test]
fn a_snippet_is_put_in_as_plain_text() {
    let plain = [
        ("<button>${0}</button>", "<button></button>"),
        ("if $1}\n\t$2\n{/if", "if }\n\t\n{/if"),
        ("for ${1:item} of ${2:${3:list}s}", "for item of lists"),
        ("type=\"${1|text,number|}\"", "type=\"text\""),
        (r"\$state(${1})\}", "$state()}"),
        ("a $ b {c}", "a $ b {c}"),
    ];
    for (snippet, text) in plain {
        assert_eq!(plain_of_snippet(snippet), text);
    }
    // Only an entry that says it is a snippet is read as one.
    let found = completions_of(
        &json!([
            { "label": "a", "insertText": "a$1", "insertTextFormat": 2 },
            { "label": "b", "insertText": "b$1", "insertTextFormat": 1 },
            { "label": "c", "insertText": "c$1" },
        ]),
        1,
        0,
        "",
    );
    let inserts: Vec<&str> =
        found.items.iter().map(|one| one.insert.as_str()).collect();
    assert_eq!(inserts, vec!["a", "b$1", "c$1"]);
}

#[test]
fn only_the_server_for_svelte_is_told_that_changed_files_are_reported() {
    for family in Family::ALL {
        let told = &capabilities(family)["workspace"]["didChangeWatchedFiles"];
        assert_eq!(told.is_object(), family == Family::Svelte, "{family:?}");
    }
}

#[test]
fn only_tsc_is_allowed_to_run_the_programs_a_project_names() {
    let tsc = bench_for(Family::Script, json!({}), |_, _| {});
    let options = &tsc.got("initialize")["params"]["initializationOptions"];
    assert_eq!(options, &json!({ "runExternalCode": true }));

    let gopls = bench(json!({}), |_, _| {});
    let params = &gopls.got("initialize")["params"];
    assert!(params.get("initializationOptions").is_none(), "{params}");
}

/// The changes `paths`, `added` and `removed` as the watcher reports them.
fn changes(paths: &[&str], added: &[&str], removed: &[&str]) -> Changes {
    let owned = |list: &[&str]| -> Vec<String> {
        list.iter().map(|one| one.to_string()).collect()
    };
    Changes {
        paths: owned(paths),
        added: owned(added),
        removed: owned(removed),
        ..Changes::default()
    }
}

/// The names of the files in a message about changed files, each with the
/// number of what happened to it.
fn told(message: &Value) -> Vec<(String, u64)> {
    message["params"]["changes"]
        .as_array()
        .unwrap()
        .iter()
        .map(|one| {
            let uri = one["uri"].as_str().unwrap();
            let name = uri.rsplit('/').next().unwrap().to_string();
            (name, one["type"].as_u64().unwrap())
        })
        .collect()
}

#[test]
fn changed_files_are_told_in_one_message_and_the_next_waits_for_the_server() {
    // The server of the test does not say by itself that it is done.
    let bench = bench_for(Family::Svelte, json!({}), |_, _| {});
    let root = bench.lsp.shared.root.clone();
    for name in ["a.ts", "b.svelte", "new.ts", "notes.md"] {
        std::fs::write(root.join(name), "").unwrap();
    }
    bench.lsp.files_changed(&changes(
        &[
            "a.ts", "b.svelte", "gone.ts", "new.ts", "notes.md", "short.ts",
        ],
        &["new.ts"],
        &["gone.ts"],
    ));
    let message = bench.got("workspace/didChangeWatchedFiles");
    // `notes.md` is no file the server reads. `short.ts` was there for a
    // moment only, so it is neither in the folder nor was it removed.
    let expected =
        [("a.ts", 2), ("b.svelte", 2), ("gone.ts", 3), ("new.ts", 1)];
    assert_eq!(
        told(&message),
        expected.map(|(name, what)| (name.to_string(), what))
    );
    let asked = bench.got("$/codjiva/done");

    // The server is busy. A thousand more reports are kept as one set.
    for _ in 0..1000 {
        bench.lsp.files_changed(&changes(&["a.ts"], &[], &[]));
        bench.lsp.file_written("b.svelte");
        bench.lsp.files_changed(&changes(&["c.ts"], &["c.ts"], &[]));
        bench.lsp.files_changed(&changes(&["c.ts"], &[], &["c.ts"]));
    }
    bench
        .lsp
        .files_changed(&changes(&["new.ts"], &[], &["new.ts"]));
    bench
        .lsp
        .files_changed(&changes(&["new.ts"], &["new.ts"], &[]));
    assert!(bench.got.recv_timeout(Duration::from_millis(50)).is_err());

    // The server answers, and gets the set. `c.ts` came and went, so it
    // is not told of it.
    let link = {
        let state = bench.lsp.lock();
        state.servers[&Family::Svelte].client.clone().unwrap()
    };
    link.answer_for_test(asked["id"].as_i64().unwrap());
    let message = bench.got("workspace/didChangeWatchedFiles");
    let expected = [("a.ts", 2), ("b.svelte", 2), ("new.ts", 2)];
    assert_eq!(
        told(&message),
        expected.map(|(name, what)| (name.to_string(), what))
    );

    // Nothing is left after that answer, and a later change is told.
    let asked = bench.got("$/codjiva/done");
    link.answer_for_test(asked["id"].as_i64().unwrap());
    assert!(bench.got.recv_timeout(Duration::from_millis(50)).is_err());
    bench.lsp.file_written("a.ts");
    let message = bench.got("workspace/didChangeWatchedFiles");
    assert_eq!(told(&message), vec![("a.ts".to_string(), 2)]);
}

#[test]
fn the_server_for_go_is_not_told_of_changed_files() {
    let bench = bench(json!({}), |_, _| {});
    std::fs::write(bench.lsp.shared.root.join("a.go"), "").unwrap();
    bench.lsp.files_changed(&changes(&["a.go"], &[], &[]));
    bench.lsp.file_written("a.go");
    while let Ok(message) = bench.got.recv_timeout(Duration::from_millis(50)) {
        assert_ne!(message["method"], "workspace/didChangeWatchedFiles");
    }
}

#[test]
fn what_a_server_can_do_is_read_from_its_greeting() {
    let can = abilities_of(&greeting(json!({
        "textDocumentSync": { "openClose": true, "change": 1 },
        "declarationProvider": { "x": 1 },
        "hoverProvider": false,
    })));
    assert!(!can.incremental && !can.hover && !can.asked);
    assert!(can.declaration && can.definition && can.completion);
    assert_eq!(can.triggers, vec!["."]);
}

#[test]
fn the_address_of_a_file_is_written_and_read_back() {
    // A full path names a drive on Windows, and starts with a slash on
    // the other systems.
    #[cfg(windows)]
    let (path, address) = (
        r"C:\work\my project\naïve#1.go",
        "file:///C:/work/my%20project/na%C3%AFve%231.go",
    );
    #[cfg(not(windows))]
    let (path, address) = (
        "/work/my project/naïve#1.go",
        "file:///work/my%20project/na%C3%AFve%231.go",
    );
    let path = Path::new(path);
    let uri = uri_of(path);
    assert_eq!(uri, address);
    assert_eq!(path_of(&uri).unwrap(), path);
    assert!(path_of("untitled:Untitled-1").is_none());
    assert!(path_of("file:///a%zz").is_none());
}

#[test]
fn the_address_of_a_file_has_no_long_path_prefix() {
    assert_eq!(without_long_prefix(r"\\?\C:\work\a.go"), r"C:\work\a.go");
    assert_eq!(without_long_prefix(r"C:\work\a.go"), r"C:\work\a.go");
    assert_eq!(without_long_prefix("/work/a.go"), "/work/a.go");
    // A path on a network share keeps its prefix.
    let shared = r"\\?\UNC\server\share\a.go";
    assert_eq!(without_long_prefix(shared), shared);
    // The address of a path with the prefix is the address of the same
    // path without it.
    assert_eq!(
        uri_of(Path::new(r"\\?\C:\work\a.go")),
        uri_of(Path::new(r"C:\work\a.go")),
    );
}
