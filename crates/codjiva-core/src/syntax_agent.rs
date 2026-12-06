//! Lets an agent write a syntax for a log (see `syntax.rs` for what a
//! syntax is).
//!
//! The agent is not given the file, which can be gigabytes long. It is
//! given a sample ([`sample`]): the first and the last lines, some lines
//! from between them, and the shapes that the lines of the file have. The
//! interface shows the user how large the sample is before it is sent.
//!
//! The file the agent writes is tried on lines of the log ([`check`]).
//! When something does not fit, the agent is told what, once, and writes
//! the file again. The second file is given to the user as it is, with
//! what still does not fit, and the user decides whether to keep it.
//!
//! An agent can also change a syntax that exists ([`refine`]). It is then
//! given the text of that syntax and what the user wants changed, with
//! the sample of a log when the caller names one.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tokio_util::sync::CancellationToken;

use crate::agents::{AgentEvent, Backend, Turn};
use crate::error::{AppError, Result};
use crate::records::Records;
use crate::syntax::{Paint, Syntax};
use crate::threads::{AskEvent, AskOptions};
use crate::workspace::Workspace;
use crate::{jobs, prompts, util};

/// How many lines of the start and of the end of the file the sample has.
const HEAD_LINES: u64 = 40;
const TAIL_LINES: u64 = 20;
/// The lines from between the start and the end: this many groups of
/// lines that follow each other, spread evenly over the file.
const MIDDLE_GROUPS: u64 = 8;
const GROUP_LINES: u64 = 5;
/// How many lines, spread evenly over the file, the shapes are counted
/// from and the file of the agent is tried on.
const TRIED_LINES: u64 = 2000;
/// How many of the most frequent shapes the sample lists.
const SHAPES: usize = 12;
/// A file whose `record` part divides a smaller share of the entries
/// than this into fields is sent back to the agent.
const DIVIDED_SHARE: f64 = 0.9;
/// The agent is stopped when it has not answered after this long.
const TIME_LIMIT: Duration = Duration::from_secs(300);

/// What of a log file is sent to the agent.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Sample {
    /// How many lines of the file are in `text`, and how many bytes
    /// `text` has.
    pub lines: u64,
    pub bytes: u64,
    /// The text the agent is given.
    pub text: String,
}

/// The syntax an agent wrote.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Draft {
    /// The text of the syntax file.
    pub text: String,
    /// The name the file gives itself, and its rules that can be used.
    pub name: String,
    pub paints: Vec<Paint>,
    /// One sentence for each thing that does not fit the log.
    pub problems: Vec<String>,
    /// How many lines of the log the file was tried on, and how many of
    /// them a rule colours.
    pub tried: u64,
    pub coloured: u64,
    /// How many of those lines start an entry, and how many of these the
    /// `record` part divides into fields.
    pub entries: u64,
    pub divided: u64,
    /// True when the agent was told what did not fit and wrote the file a
    /// second time.
    pub corrected: bool,
}

/// What an agent is asked to change in a syntax that exists.
#[derive(Debug, Clone, Deserialize)]
pub struct Change {
    /// The text of the syntax file as it is now.
    pub text: String,
    /// What the user wants changed, in the words of the user.
    pub request: String,
}

/// The shape of a line, which lines of the same kind share whatever
/// their numbers and words are.
///   - A run of letters and digits becomes `0` when it has a digit, such
///     as `2026`, `7ms` or the id `c123b161`, and `a` when it has none.
///   - A run of spaces becomes one space.
///   - Any other character stays as it is.
///
/// At most the first 60 characters of the shape are kept.
fn shape_of(line: &str) -> String {
    let mut shape = String::new();
    let mut chars = line.chars().peekable();
    while let Some(c) = chars.next() {
        if c.is_alphanumeric() {
            let mut digit = c.is_ascii_digit();
            while let Some(next) = chars.next_if(|next| next.is_alphanumeric())
            {
                digit |= next.is_ascii_digit();
            }
            shape.push(if digit { '0' } else { 'a' });
        } else if c.is_whitespace() {
            while chars.next_if(|next| next.is_whitespace()).is_some() {}
            shape.push(' ');
        } else {
            shape.push(c);
        }
        if shape.len() >= 60 {
            break;
        }
    }
    shape
}

/// The numbers of up to `TRIED_LINES` lines of a file of `lines` lines,
/// spread evenly, counted from 0 and in rising order.
fn spread(lines: u64) -> Vec<u64> {
    let count = lines.min(TRIED_LINES);
    (0..count).map(|at| at * lines / count.max(1)).collect()
}

/// The lines of the file at `rel` that the file of an agent is tried on.
fn tried_lines(ws: &Workspace, rel: &str) -> Result<Vec<String>> {
    let lines = ws.log_overview(rel)?.lines;
    let mut texts = Vec::new();
    for line in spread(lines) {
        texts.extend(
            ws.log_lines(rel, line + 1, 1)?.into_iter().map(|one| one.1),
        );
    }
    Ok(texts)
}

/// What of the file at `rel` is sent to an agent that writes a syntax
/// for it. A file of at most 120 lines is sent whole.
pub fn sample(ws: &Workspace, rel: &str) -> Result<Sample> {
    let lines = ws.log_overview(rel)?.lines;
    // The groups of lines that are sent: the number of the first line of
    // each, counted from 1, and how many lines it has.
    let mut groups: Vec<(u64, u64)> = Vec::new();
    if lines <= HEAD_LINES + MIDDLE_GROUPS * GROUP_LINES + TAIL_LINES {
        groups.push((1, lines));
    } else {
        groups.push((1, HEAD_LINES));
        let between = lines - HEAD_LINES - TAIL_LINES;
        for group in 0..MIDDLE_GROUPS {
            let first =
                HEAD_LINES + (group + 1) * between / (MIDDLE_GROUPS + 1);
            groups.push((first + 1, GROUP_LINES));
        }
        groups.push((lines - TAIL_LINES + 1, TAIL_LINES));
    }
    let mut text = format!("The file has {lines} lines.\n");
    let mut sent = 0;
    for (first, count) in groups {
        let part = ws.log_lines(rel, first, count)?;
        let Some(last) = part.last().map(|one| one.0) else {
            continue;
        };
        sent += part.len() as u64;
        text.push_str(&format!("\nLines {first} to {last}:\n````\n"));
        for (_, line) in part {
            text.push_str(&line);
            text.push('\n');
        }
        text.push_str("````\n");
    }
    let tried = tried_lines(ws, rel)?;
    let mut shapes: HashMap<String, (u64, &str)> = HashMap::new();
    for line in &tried {
        let entry = shapes.entry(shape_of(line)).or_insert((0, line));
        entry.0 += 1;
    }
    let mut shapes: Vec<(u64, &str)> = shapes.into_values().collect();
    shapes.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(b.1)));
    text.push_str(&format!(
        "\nThe shapes of {} lines that are spread evenly over the file, \
         the most frequent first. Each is given as the number of lines \
         with that shape and one of those lines:\n",
        tried.len()
    ));
    for (count, example) in shapes.iter().take(SHAPES) {
        text.push_str(&format!("{count}\t{example}\n"));
    }
    if shapes.len() > SHAPES {
        text.push_str(&format!(
            "and {} more shapes with fewer lines each\n",
            shapes.len() - SHAPES
        ));
    }
    Ok(Sample {
        lines: sent,
        bytes: text.len() as u64,
        text,
    })
}

/// The syntax file in the reply of an agent: what is between the last
/// line that starts with three backticks and the one before it, or the
/// whole reply when it has no such lines.
fn file_in(reply: &str) -> String {
    let fences: Vec<usize> = reply
        .lines()
        .enumerate()
        .filter(|(_, line)| line.trim_start().starts_with("```"))
        .map(|(at, _)| at)
        .collect();
    let lines: Vec<&str> = reply.lines().collect();
    match fences.as_slice() {
        [.., open, close] => lines[open + 1..*close].join("\n") + "\n",
        _ => reply.trim().to_string() + "\n",
    }
}

/// Tries the syntax file `text` on `lines`, which are lines of the log,
/// and says what it is and what does not fit. Fails when `text` cannot be
/// read as a syntax at all.
///
/// With no line in `lines`, only what the file itself says is looked at:
/// a rule that matches no line and a missing `record` part are then not
/// counted as things that do not fit.
pub fn check(text: &str, lines: &[String]) -> Result<Draft> {
    let syntax = Syntax::parse(text)?;
    let mut problems = syntax.problems.clone();
    if syntax.paints.is_empty() {
        problems.push("The file has no rule that can be used.".to_string());
    }
    let bytes: Vec<u8> = lines
        .iter()
        .flat_map(|line| line.bytes().chain([b'\n']))
        .collect();
    let (by_rule, unmatched) = syntax.coverage(&bytes);
    for (paint, count) in syntax.paints.iter().zip(&by_rule) {
        if *count == 0 && !lines.is_empty() {
            problems.push(format!(
                "The rule \"{}\" matches none of {} lines of the log.",
                paint.name,
                lines.len()
            ));
        }
    }
    let starts: Vec<&String> = lines
        .iter()
        .filter(|line| syntax.starts(line.as_bytes()))
        .collect();
    if syntax.joins_lines() && starts.len() * 2 < lines.len() {
        problems.push(format!(
            "\"start\" matches only {} of {} lines of the log. It must \
             match the first line of every entry.",
            starts.len(),
            lines.len()
        ));
    }
    let mut divided = 0;
    match &syntax.record {
        None if lines.is_empty() => {}
        None => problems.push(
            "The file has no \"record\" part, so the log has no table."
                .to_string(),
        ),
        Some(record) => match Records::parse(record) {
            Err(error) => problems.push(match error.detail {
                Some(detail) => format!("{} {detail}", error.message),
                None => error.message,
            }),
            Ok(mut records) => {
                let sample: Vec<&[u8]> =
                    starts.iter().map(|line| line.as_bytes()).collect();
                records.learn_columns(&sample);
                problems.extend(records.problems.clone());
                let rows =
                    starts.get(usize::from(records.header)..).unwrap_or(&[]);
                let missed: Vec<&&String> = rows
                    .iter()
                    .filter(|line| !records.divides(line.as_bytes()))
                    .collect();
                divided = (rows.len() - missed.len()) as u64;
                let enough = rows.len() as f64 * DIVIDED_SHARE;
                if (divided as f64) < enough {
                    let shown: Vec<String> = missed
                        .iter()
                        .take(5)
                        .map(|line| format!("    {line}"))
                        .collect();
                    problems.push(format!(
                        "The \"record\" part divides only {divided} of {} \
                         entries of the log into fields. These are some \
                         it does not divide:\n{}",
                        rows.len(),
                        shown.join("\n")
                    ));
                }
            }
        },
    }
    Ok(Draft {
        text: text.to_string(),
        name: syntax.name.clone(),
        paints: syntax.paints.clone(),
        problems,
        tried: lines.len() as u64,
        coloured: lines.len() as u64 - unmatched,
        entries: starts.len() as u64,
        divided,
        corrected: false,
    })
}

/// Lets the agent `backend` write a syntax for the file at `rel`.
///
/// The agent gets the sample of the file. Its file is tried on lines of
/// the log. When it cannot be read, or something does not fit, the agent
/// is told what and writes it once more. `emit` is called with what the
/// agent does meanwhile. Nothing is saved: the answer is the file for the
/// user to look at.
pub async fn generate(
    ws: &Workspace,
    backend: &dyn Backend,
    options: &AskOptions,
    rel: &str,
    cancel: &CancellationToken,
    emit: &(dyn Fn(AskEvent) + Send + Sync),
) -> Result<Draft> {
    write(ws, backend, options, Some(rel), None, cancel, emit).await
}

/// Lets the agent `backend` change the syntax `change.text` as
/// `change.request` asks.
///
/// With `rel`, the agent also gets the sample of the file at `rel`, and
/// its file is tried on lines of that file, as in [`generate`]. Without
/// `rel`, the agent gets no part of any log, and its file is only read.
///
/// The agent is sent back once when its file cannot be read, or when
/// something does not fit that did fit in `change.text`. What already did
/// not fit in `change.text` is in the answer, and the agent is not sent
/// back for it. Nothing is saved.
pub async fn refine(
    ws: &Workspace,
    backend: &dyn Backend,
    options: &AskOptions,
    rel: Option<&str>,
    change: &Change,
    cancel: &CancellationToken,
    emit: &(dyn Fn(AskEvent) + Send + Sync),
) -> Result<Draft> {
    if change.request.trim().is_empty() {
        return Err(AppError::new(
            "syntax_failed",
            "Write what the agent should change.",
        ));
    }
    write(ws, backend, options, rel, Some(change), cancel, emit).await
}

/// Runs the agent for [`generate`] (`change` is `None`, and `rel` names
/// the file) and for [`refine`] (`change` is given).
async fn write(
    ws: &Workspace,
    backend: &dyn Backend,
    options: &AskOptions,
    rel: Option<&str>,
    change: Option<&Change>,
    cancel: &CancellationToken,
    emit: &(dyn Fn(AskEvent) + Send + Sync),
) -> Result<Draft> {
    let failed = |message: &str| AppError::new("syntax_failed", message);
    let sent = rel.map(|rel| sample(ws, rel)).transpose()?;
    let tried = match rel {
        Some(rel) => tried_lines(ws, rel)?,
        None => Vec::new(),
    };
    // What does not fit in the syntax the agent is asked to change. The
    // agent is not sent back for these.
    let before: Vec<String> = change
        .and_then(|change| check(&change.text, &tried).ok())
        .map(|draft| draft.problems)
        .unwrap_or_default();
    crate::store::ensure(ws)?;
    let job_dir = ws
        .dot_dir()
        .join("jobs")
        .join(format!("syntax-{}", jobs::new_job_id()));
    let out_dir = job_dir.join("out");
    std::fs::create_dir_all(&out_dir)
        .map_err(|e| AppError::io("prepare the question", e))?;
    let system_prompt_path = job_dir.join("system.md");
    util::write_atomic(&system_prompt_path, prompts::system_syntax())?;
    let agent = backend.info();
    emit(AskEvent::Started {
        agent: agent.name.clone(),
        continues: false,
    });

    // What did not fit in the file of the first turn, and that file.
    let mut report: Option<(String, String)> = None;
    let mut session: Option<String> = None;
    let outcome = loop {
        let mut values = prompts::Values::new();
        if let Some(rel) = rel {
            values.insert("path", rel.to_string());
        }
        if let Some(sent) = &sent {
            values.insert("sample", sent.text.clone());
        }
        if let Some(change) = change {
            values.insert("current", change.text.trim_end().to_string());
            values.insert("request", change.request.trim().to_string());
        }
        if let Some((earlier, problems)) = &report {
            values.insert("earlier", earlier.clone());
            values.insert("report", problems.clone());
        }
        let user_prompt = prompts::user_syntax(&values);
        let user_prompt_path = job_dir.join("user.md");
        util::write_atomic(&user_prompt_path, &user_prompt)?;
        let turn = Turn {
            workspace_root: ws.root().to_path_buf(),
            dot_dir: ws.dot_dir(),
            artifact_dir: out_dir.clone(),
            job_dir: job_dir.clone(),
            system_prompt_path: system_prompt_path.clone(),
            user_prompt_path,
            user_prompt,
            resume_session: session.clone().filter(|_| agent.supports_resume),
            model: options.model.clone(),
            effort: options.effort.clone(),
            max_budget_usd: None,
            customizations: options.customizations,
            log_tools: true,
            log_path: job_dir.join("agent.log.jsonl"),
        };
        let said = Mutex::new(String::new());
        let on_event = |event: AgentEvent| match event {
            AgentEvent::Text(text) => {
                let mut said = said.lock().expect("the lock is whole");
                said.push_str(&text);
                said.push('\n');
                emit(AskEvent::Text { text });
            }
            AgentEvent::ToolUse { name, summary } => {
                // What the agent wrote before it used a tool is not its
                // answer.
                said.lock().expect("the lock is whole").clear();
                emit(AskEvent::Tool { name, summary });
            }
            _ => {}
        };
        let run = backend.run(&turn, cancel, &on_event);
        let outcome = match tokio::time::timeout(TIME_LIMIT, run).await {
            Ok(outcome) => outcome?,
            Err(_) => {
                cancel.cancel();
                let _ = std::fs::remove_dir_all(&job_dir);
                return Err(failed(
                    "The agent did not answer in time. Try again.",
                ));
            }
        };
        if outcome.cancelled || cancel.is_cancelled() {
            let _ = std::fs::remove_dir_all(&job_dir);
            return Err(AppError::new(
                "cancelled",
                "Writing the syntax was cancelled.",
            ));
        }
        if let Some(error) = &outcome.error {
            let _ = std::fs::remove_dir_all(&job_dir);
            return Err(failed(error));
        }
        session = outcome.session_id.clone();
        let text = file_in(&said.into_inner().expect("the lock is whole"));
        let draft = check(&text, &tried);
        let does_not_fit = match &draft {
            Ok(draft) => Some(
                draft
                    .problems
                    .iter()
                    .filter(|one| !before.contains(one))
                    .map(|one| format!("- {one}"))
                    .collect::<Vec<_>>()
                    .join("\n"),
            )
            .filter(|new| !new.is_empty()),
            Err(error) => Some(format!(
                "- The file cannot be read. {}",
                error.detail.clone().unwrap_or_default()
            )),
        };
        match (does_not_fit, report.is_some()) {
            (Some(problems), false) => {
                let notice = match rel {
                    Some(_) => {
                        "The syntax does not fit the log yet, so the \
                         agent is asked to put it right."
                    }
                    None => {
                        "The syntax cannot be used as it is yet, so the \
                         agent is asked to put it right."
                    }
                };
                emit(AskEvent::Notice {
                    text: notice.into(),
                });
                report = Some((text, problems));
            }
            (_, corrected) => {
                break draft.map(|draft| Draft { corrected, ..draft })
            }
        }
    };
    let _ = std::fs::remove_dir_all(&job_dir);
    outcome.map_err(|error| {
        failed("The agent wrote a syntax that cannot be read. Try again.")
            .with_detail(error.detail.unwrap_or(error.message))
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agents::{AgentInfo, TurnOutcome};
    use async_trait::async_trait;
    use std::fs;

    /// An agent that gives the replies it was made with, one for each
    /// turn, and keeps the prompts it was given.
    struct Scripted {
        replies: Mutex<Vec<String>>,
        prompts: Mutex<Vec<String>>,
    }

    impl Scripted {
        fn saying(replies: &[&str]) -> Scripted {
            Scripted {
                replies: Mutex::new(
                    replies.iter().rev().map(|one| one.to_string()).collect(),
                ),
                prompts: Mutex::new(Vec::new()),
            }
        }
    }

    #[async_trait]
    impl Backend for Scripted {
        fn info(&self) -> AgentInfo {
            AgentInfo {
                id: "scripted".into(),
                name: "Scripted Agent".into(),
                kind: "replay".into(),
                path: None,
                version: None,
                ok: true,
                note: String::new(),
                supports_resume: false,
                reads_git: false,
                verified: true,
                default_model: None,
                quick_model: None,
                limits: String::new(),
                plain_args: Vec::new(),
                plain_note: String::new(),
            }
        }

        async fn run(
            &self,
            turn: &Turn,
            _cancel: &CancellationToken,
            on_event: &(dyn Fn(AgentEvent) + Send + Sync),
        ) -> Result<TurnOutcome> {
            self.prompts.lock().unwrap().push(turn.user_prompt.clone());
            assert!(turn.log_tools);
            let reply = self.replies.lock().unwrap().pop().unwrap_or_default();
            on_event(AgentEvent::Text("I will look at the sample.".into()));
            on_event(AgentEvent::ToolUse {
                name: "log_read".into(),
                summary: "shop.log".into(),
            });
            on_event(AgentEvent::Text(reply));
            Ok(TurnOutcome::default())
        }
    }

    fn workspace() -> (tempfile::TempDir, Workspace) {
        let dir = tempfile::tempdir().unwrap();
        let mut text = String::new();
        for at in 0..3000u32 {
            let level = if at % 50 == 0 { "ERROR" } else { "INFO" };
            text.push_str(&format!(
                "2026-12-05 10:{:02}:{:02} {level} request {at} took {}ms\n",
                (at / 60) % 60,
                at % 60,
                at % 97
            ));
            if at % 50 == 0 {
                text.push_str("\tat handle (gateway.go:88)\n");
            }
        }
        fs::write(dir.path().join("shop.log"), text).unwrap();
        let ws = Workspace::open(dir.path()).unwrap();
        (dir, ws)
    }

    const GOOD: &str = r#"Here is the file.

```toml
name = "Shop log"
start = '^\d{4}-'

[[rule]]
name = "error"
match = 'ERROR'
style = "error"

[record]
pattern = '^(?P<time>\S+ \S+) (?P<level>\w+) (?P<message>.*)$'
```
"#;

    #[test]
    fn the_sample_has_the_ends_of_the_file_some_of_its_middle_and_its_shapes() {
        let (_dir, ws) = workspace();
        let sample = sample(&ws, "shop.log").unwrap();
        assert_eq!(sample.lines, 40 + 8 * 5 + 20);
        assert_eq!(sample.bytes, sample.text.len() as u64);
        assert!(sample.text.starts_with("The file has 3060 lines.\n"));
        assert!(sample.text.contains("\nLines 1 to 40:\n"));
        assert!(sample.text.contains("\nLines 3041 to 3060:\n"));
        // The two shapes of the lines, with how many lines have each.
        assert!(sample.text.contains("\n40\t\tat handle (gateway.go:88)\n"));
        assert!(sample.text.contains("The shapes of 2000 lines"));

        fs::write(ws.root().join("tiny.log"), "a 1\nb 2\n").unwrap();
        let tiny = super::sample(&ws, "tiny.log").unwrap();
        assert_eq!(tiny.lines, 2);
        assert!(tiny
            .text
            .contains("\nLines 1 to 2:\n````\na 1\nb 2\n````\n"));
    }

    #[test]
    fn lines_of_one_kind_have_one_shape() {
        assert_eq!(
            shape_of("2026-12-05 10:00:01 INFO  request 12 took 7ms"),
            "0-0-0 0:0:0 a a 0 a 0"
        );
        // An id of letters and digits is one number, whatever its order.
        assert_eq!(shape_of("req=c123b161 ok"), shape_of("req=00fe7ee5 ok"));
        assert_eq!(
            shape_of("2026-12-05 10:00:01 INFO  request 12 took 7ms"),
            shape_of("2027-01-15 23:59:59 WARN request 9 lasted 1200ms")
        );
        assert_eq!(shape_of("\tat run (a.go:1)"), " a a (a.a:0)");
        assert!(shape_of(&"=".repeat(500)).len() <= 60);
    }

    #[tokio::test]
    async fn a_syntax_that_fits_is_given_as_the_agent_wrote_it() {
        let (_dir, ws) = workspace();
        let agent = Scripted::saying(&[GOOD]);
        let events = Mutex::new(Vec::new());
        let draft = generate(
            &ws,
            &agent,
            &AskOptions::default(),
            "shop.log",
            &CancellationToken::new(),
            &|event| events.lock().unwrap().push(event),
        )
        .await
        .unwrap();
        assert_eq!(draft.name, "Shop log");
        assert!(draft.text.starts_with("name = \"Shop log\"\n"));
        assert_eq!(draft.problems, Vec::<String>::new());
        assert!(!draft.corrected);
        assert_eq!(draft.tried, 2000);
        assert_eq!(draft.entries, draft.divided);
        assert!(draft.coloured > 0 && draft.coloured < draft.tried);
        let prompts = agent.prompts.lock().unwrap();
        assert_eq!(prompts.len(), 1);
        assert!(prompts[0].contains("`shop.log`"));
        assert!(prompts[0].contains("The file has 3060 lines."));
        assert!(!prompts[0].contains("Your earlier file"));
        assert!(matches!(
            events.lock().unwrap()[0],
            AskEvent::Started { .. }
        ));
        // The folder of the job is gone.
        let jobs = ws.dot_dir().join("jobs");
        assert!(
            fs::read_dir(jobs).map_or(true, |mut left| left.next().is_none())
        );
    }

    #[tokio::test]
    async fn a_syntax_that_does_not_fit_is_sent_back_once() {
        let (_dir, ws) = workspace();
        let poor =
            "```toml\nname = \"Shop log\"\n\n[[rule]]\nname = \"panic\"\n\
                    match = 'PANIC'\nstyle = \"error\"\n\n[record]\n\
                    pattern = '^(?P<level>[A-Z]+) (?P<message>.*)$'\n```";
        let agent = Scripted::saying(&[poor, GOOD]);
        let draft = generate(
            &ws,
            &agent,
            &AskOptions::default(),
            "shop.log",
            &CancellationToken::new(),
            &|_| {},
        )
        .await
        .unwrap();
        assert!(draft.corrected);
        assert!(draft.problems.is_empty());
        let second = agent.prompts.lock().unwrap()[1].clone();
        assert_eq!(agent.prompts.lock().unwrap().len(), 2);
        assert!(second.contains("Your earlier file"));
        assert!(second.contains("match = 'PANIC'"));
        assert!(
            second.contains("The rule \"panic\" matches none of 2000 lines")
        );
        assert!(second.contains("divides only 0 of 2000 entries"));

        // A second file that still does not fit is given with what does
        // not fit, and one that cannot be read is an error.
        let agent = Scripted::saying(&[poor, poor]);
        let draft = generate(
            &ws,
            &agent,
            &AskOptions::default(),
            "shop.log",
            &CancellationToken::new(),
            &|_| {},
        )
        .await
        .unwrap();
        assert!(draft.corrected && draft.problems.len() == 2);
        let agent = Scripted::saying(&["no file here", "still = = none"]);
        let error = generate(
            &ws,
            &agent,
            &AskOptions::default(),
            "shop.log",
            &CancellationToken::new(),
            &|_| {},
        )
        .await
        .unwrap_err();
        assert_eq!(error.code, "syntax_failed");
        assert_eq!(agent.prompts.lock().unwrap().len(), 2);
    }

    /// A syntax with a rule for lines the log of `workspace` does not
    /// have, as a user can write one for lines that are rare.
    const WITH_RARE: &str = r#"name = "Shop log"
start = '^\d{4}-'

[[rule]]
name = "error"
match = 'ERROR'
style = "error"

# Seen once a month.
[[rule]]
name = "panic"
match = 'PANIC'
style = "error"

[record]
pattern = '^(?P<time>\S+ \S+) (?P<level>\w+) (?P<message>.*)$'
"#;

    fn asking(request: &str) -> Change {
        Change {
            text: WITH_RARE.to_string(),
            request: request.to_string(),
        }
    }

    #[tokio::test]
    async fn a_change_is_asked_for_with_the_syntax_and_the_sample() {
        let (_dir, ws) = workspace();
        let changed = WITH_RARE.replace("[record]", "[[rule]]\nname = \"took\"\nmatch = 'took (?P<ms>\\d+)ms'\npaint = \"ms\"\nstyle = \"cyan\"\n\n[record]");
        let reply = format!("```toml\n{changed}```");
        let agent = Scripted::saying(&[&reply]);
        let draft = refine(
            &ws,
            &agent,
            &AskOptions::default(),
            Some("shop.log"),
            &asking("  Colour how long a request took.\n"),
            &CancellationToken::new(),
            &|_| {},
        )
        .await
        .unwrap();
        assert_eq!(draft.text, changed);
        assert_eq!(draft.paints.len(), 3);
        assert_eq!(draft.tried, 2000);
        // The rule that already matched no line is in the answer, and the
        // agent was not sent back for it.
        assert_eq!(draft.problems.len(), 1);
        assert!(draft.problems[0].contains("The rule \"panic\" matches none"));
        assert!(!draft.corrected);
        let prompts = agent.prompts.lock().unwrap();
        assert_eq!(prompts.len(), 1);
        assert!(prompts[0].starts_with(
            "Change this syntax file, which is for the log file `shop.log`:\n"
        ));
        assert!(prompts[0].contains("# Seen once a month.\n"));
        assert!(prompts[0].contains(
            "\n````\n\nWhat the user asks for:\n\nColour how long a request took.\n\nWrite the whole file again"
        ));
        assert!(prompts[0].contains("The file has 3060 lines."));
        assert!(!prompts[0].contains("Write a syntax for the log file"));
        assert!(!prompts[0].contains("You get no sample"));
    }

    #[tokio::test]
    async fn a_change_that_breaks_something_is_sent_back_once() {
        let (_dir, ws) = workspace();
        let broken = WITH_RARE.replace("'ERROR'", "'FAILURE'");
        let agent = Scripted::saying(&[
            &format!("```toml\n{broken}```"),
            &format!("```toml\n{WITH_RARE}```"),
        ]);
        let events = Mutex::new(Vec::new());
        let draft = refine(
            &ws,
            &agent,
            &AskOptions::default(),
            Some("shop.log"),
            &asking("Name failures."),
            &CancellationToken::new(),
            &|event| events.lock().unwrap().push(event),
        )
        .await
        .unwrap();
        assert!(draft.corrected);
        assert_eq!(draft.text, WITH_RARE);
        let prompts = agent.prompts.lock().unwrap();
        assert_eq!(prompts.len(), 2);
        // The agent is told what its change broke, and not what did not
        // fit before.
        assert!(prompts[1].contains("The rule \"error\" matches none"));
        assert!(!prompts[1].contains("The rule \"panic\" matches none"));
        assert!(
            prompts[1].contains("What the user asks for:\n\nName failures.")
        );
        assert!(prompts[1]
            .contains("The app read it and tried it on the log, and this"));
        assert!(events.lock().unwrap().iter().any(|event| matches!(
            event,
            AskEvent::Notice { text } if text.contains("does not fit the log")
        )));
    }

    #[tokio::test]
    async fn a_change_without_a_log_is_only_read() {
        let (_dir, ws) = workspace();
        let no_record = WITH_RARE.split("[record]").next().unwrap();
        let agent = Scripted::saying(&[&format!("```toml\n{no_record}```")]);
        let draft = refine(
            &ws,
            &agent,
            &AskOptions::default(),
            None,
            &asking("Remove the table."),
            &CancellationToken::new(),
            &|_| {},
        )
        .await
        .unwrap();
        // No line was tried, so no rule is said to match none, and the
        // missing `record` part is not counted.
        assert_eq!(draft.problems, Vec::<String>::new());
        assert_eq!((draft.tried, draft.coloured, draft.entries), (0, 0, 0));
        assert!(!draft.corrected);
        let first = agent.prompts.lock().unwrap().join("\n----\n");
        assert!(!first.contains("\n----\n"));
        assert!(first.starts_with("Change this syntax file:\n"));
        assert!(first.contains("You get no sample of a log this time."));
        assert!(!first.contains("The file has"));

        // A file that cannot be read is sent back, and the agent is told
        // that the app read it.
        let agent = Scripted::saying(&[
            "name = = 1",
            &format!("```toml\n{WITH_RARE}```"),
        ]);
        let draft = refine(
            &ws,
            &agent,
            &AskOptions::default(),
            None,
            &asking("Remove the table."),
            &CancellationToken::new(),
            &|_| {},
        )
        .await
        .unwrap();
        assert!(draft.corrected);
        let second = agent.prompts.lock().unwrap()[1].clone();
        assert!(second.contains("The app read it, and this does not fit:"));
        assert!(second.contains("- The file cannot be read."));

        // Nothing is sent when the user asks for nothing.
        let agent = Scripted::saying(&[]);
        let error = refine(
            &ws,
            &agent,
            &AskOptions::default(),
            None,
            &asking("  \n"),
            &CancellationToken::new(),
            &|_| {},
        )
        .await
        .unwrap_err();
        assert_eq!(error.code, "syntax_failed");
        assert!(agent.prompts.lock().unwrap().is_empty());
    }
}
