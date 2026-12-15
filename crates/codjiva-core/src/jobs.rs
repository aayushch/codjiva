//! Jobs: one run of an agent that produces a new version of an artifact.
//!
//! There are four kinds of job:
//!
//!   - `Visualise`: makes a still visual of one file.
//!   - `Animate`: makes a film of one file and its companions.
//!   - `Compose`: joins existing artifacts into one pipeline, as a visual or a
//!     film.
//!   - `Feedback`: changes an existing version according to what the user said
//!     about it.
//!
//! A job goes through these steps:
//!
//!   - prepare: choose the artifact and version, write the prompt files. A
//!     feedback job also copies the files of the version it changes into the
//!     new version folder.
//!   - agent: the agent reads the code and writes sources; its progress is
//!     streamed.
//!   - guard: report the files outside the version folder that changed while
//!     the agent ran, and fail the job if one of them belongs to a saved
//!     version.
//!   - build: join the sources with the runtime into one page.
//!   - validate: run the page's self-test in a real web engine.
//!   - fix: if a check failed, send the exact report back to the agent and
//!     repeat from guard.
//!   - commit: write the manifest and make the version current.
//!
//! The job reports everything it does as [`JobEvent`]s. It never shows a result
//! that was not built and checked.
//!
//! A job can be about a part of one file instead of the whole file. The
//! request then holds that part as a [`Scope`], and the artifact the job
//! makes is the one of that scope (see `artifacts::artifact_id_of`).
//!
//! A job can be started from a discussion (see [`threads`]). Where the agent
//! can continue a conversation, the job continues the discussion's, so the
//! agent knows what was said. Otherwise the job's prompt holds the text of
//! the discussion.
//!
//! [`rebuild`] is not a job. It builds an existing version again with the
//! runtime of this app, without an agent.
//!
//! Any number of jobs may run at the same time, with one exception. Two jobs
//! never make a version of the same artifact at the same time. The second one
//! is refused with the error `artifact_busy`. See [`Claim`].
//!
//! A source file may change while a job runs, for example because the user
//! edits it. The job is not failed for that. The version it makes records the
//! file as it was before the change, so the artifact is shown as stale.

use crate::agents::{AgentEvent, Backend, Turn};
use crate::artifacts::{
    self, AgentRecord, ArtifactKind, Companion, Manifest, ValidationRecord,
};
use crate::compose::{self, ArtifactPorts, Join, Part};
use crate::error::{AppError, Result};
use crate::guard::{self, Violation};
use crate::prompts::{self, Guide, Values, PROMPT_VERSION};
use crate::scope::{self, Scope};
use crate::settings::{Effort, EffortSetting};
use crate::workspace::Workspace;
use crate::{companions, reference, store, threads, util};
use async_trait::async_trait;
use codjiva_build::{Diagnostic, Severity, Sources};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio_util::sync::CancellationToken;

/// How often the agent's progress file is read while a turn runs.
const PROGRESS_POLL: Duration = Duration::from_millis(400);

/// The most issues that are written into a fix prompt. A result with more
/// problems than this is fixed in several rounds.
const REPORT_LIMIT: usize = 40;

/// How many fix rounds of one job are not counted towards the limit in
/// `JobContext::max_fix_iterations`. See [`only_build_or_exception_errors`]
/// for which rounds these are.
const UNCOUNTED_ROUNDS: u32 = 1;

#[derive(
    Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize,
)]
#[serde(rename_all = "lowercase")]
pub enum JobKind {
    #[default]
    Visualise,
    Animate,
    Compose,
    /// Makes a step-through of one file.
    Stepthrough,
    /// Makes one of the four views. `JobRequest::view` names it.
    View,
    Feedback,
}

/// The thinking effort a job of `kind` asks its agent for, given what Settings
/// says. `None` means nothing is asked for and the agent uses its own default.
pub fn effort_for(setting: EffortSetting, kind: JobKind) -> Option<Effort> {
    match setting {
        EffortSetting::Auto => Some(
            if matches!(
                kind,
                JobKind::Animate
                    | JobKind::Compose
                    | JobKind::Stepthrough
                    | JobKind::View
            ) {
                Effort::Medium
            } else {
                Effort::Low
            },
        ),
        EffortSetting::Agent => None,
        EffortSetting::Low => Some(Effort::Low),
        EffortSetting::Medium => Some(Effort::Medium),
        EffortSetting::High => Some(Effort::High),
    }
}

/// What the user said about a version, and what they were looking at when they
/// said it.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Feedback {
    /// The user's words.
    pub text: String,
    /// Where a film was stopped, in real seconds from its start.
    pub time: Option<f64>,
    /// The title of the chapter on screen.
    pub chapter: Option<String>,
    /// The id of the scene on screen, and the same moment as that scene's
    /// animation time.
    pub scene: Option<String>,
    pub scene_time: Option<f64>,
    /// The element the user pointed at, as the runtime described it: its
    /// selector, text and box.
    pub point_at: Option<Value>,
    /// The part that was selected in a visual.
    pub selected: Option<String>,
    /// A picture of what the user saw, as a path relative to the workspace.
    pub screenshot: Option<String>,
}

/// What the interface asks for when the user starts a job.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JobRequest {
    pub kind: JobKind,
    /// The file the artifact explains, relative to the workspace. A feedback
    /// job leaves it empty, because the version it changes already records its
    /// subject.
    #[serde(default)]
    pub subject: Vec<String>,
    /// Other files the agent should read.
    #[serde(default)]
    pub companions: Vec<String>,
    /// What the user wants this result to show, in their own words. May be
    /// empty.
    #[serde(default)]
    pub instructions: String,
    /// For a film: how long it should be, in real seconds.
    #[serde(default)]
    pub length_seconds: Option<u32>,
    /// For a film: an outline the user has approved or edited, which the agent
    /// must follow.
    #[serde(default)]
    pub outline: Option<Value>,
    /// For a feedback job: the artifact and the version to change.
    #[serde(default)]
    pub artifact_id: Option<String>,
    #[serde(default)]
    pub base_version: Option<u32>,
    #[serde(default)]
    pub feedback: Option<Feedback>,
    /// For a compose job: the ids of the artifacts to join, in flow order, the
    /// joins the user confirmed, and whether the pipeline is a film. Without
    /// `film` it is a still visual.
    #[serde(default)]
    pub parts: Vec<String>,
    #[serde(default)]
    pub joins: Vec<Join>,
    #[serde(default)]
    pub film: bool,
    /// For a view job: the name of the view to make: `schema`, `lanes`,
    /// `structure` or `map`.
    #[serde(default)]
    pub view: Option<String>,
    /// The part of the subject file the artifact is about. `None` for an
    /// artifact of the whole file. A feedback job leaves it empty, because
    /// the version it changes records its scope.
    #[serde(default)]
    pub scope: Option<Scope>,
    /// The id of the discussion the job was started from, if any.
    #[serde(default)]
    pub thread: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum LogLevel {
    Info,
    Tool,
    Warn,
    Error,
}

/// Everything a job tells the interface, in order.
#[derive(Debug, Clone, Serialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum JobEvent {
    /// The job has an artifact and a version, and an agent is about to start.
    Started {
        job_id: String,
        artifact_id: String,
        version: u32,
        agent: String,
    },
    /// The job entered a phase: reading, analysing, outline, drawing, chapter,
    /// annotating, revising, building, validating, fixing. `detail` is a note
    /// from the agent, if it wrote one. While a film's chapters are written,
    /// `chapter` and `of` say which one is in work.
    Phase {
        phase: String,
        detail: Option<String>,
        chapter: Option<u32>,
        of: Option<u32>,
    },
    /// The agent wrote the outline of a film: its chapters, each with a title
    /// and a summary.
    Outline {
        outline: Value,
    },
    /// One line for the job log.
    Log {
        level: LogLevel,
        text: String,
    },
    /// The result of the write guard after an agent turn: every file outside
    /// the job's version folder that has changed since the job began. A
    /// changed file of a saved version fails the job. A changed file of the
    /// workspace's source code does not, because the user may have edited it.
    Guard {
        violations: Vec<Violation>,
    },
    /// The report of one build and self-test. `iteration` is 0 for the first, 1
    /// after one fix.
    Validation {
        report: Value,
        iteration: u32,
    },
    /// What the job has cost so far, where the agent reports it.
    Usage {
        cost_usd: Option<f64>,
        input_tokens: u64,
        output_tokens: u64,
    },
    /// The job finished and the version is saved. `passed` is false when checks
    /// still fail after the allowed fix rounds; the version is kept and shown
    /// with its issues.
    Result {
        artifact_id: String,
        version: u32,
        passed: bool,
        errors: u32,
        warnings: u32,
    },
    Failed {
        code: String,
        message: String,
    },
    Cancelled,
}

/// Runs the self-test of a built version in a real web engine. The desktop app
/// implements this with a hidden frame in its window; tests implement it with a
/// fixed answer.
#[async_trait]
pub trait Validator: Send + Sync {
    async fn validate(&self, artifact_id: &str, version: u32) -> Result<Value>;
}

/// The artifacts that a job is making a version of right now, each as the
/// absolute path of the artifact's folder.
static IN_WORK: Mutex<BTreeSet<PathBuf>> = Mutex::new(BTreeSet::new());

/// One entry of [`IN_WORK`]. A job holds it from before it chooses its version
/// number until it ends. Dropping it removes the entry.
///
/// A version's number is one more than the highest version folder that exists.
/// Two jobs for the same artifact that started together would both get the
/// same number and write into the same folder, so the second job is refused.
///
/// A question in a discussion holds one too, for the artifact the question
/// is about and for the file of its thread (see `threads::ask`). A question
/// and a job would continue the same agent conversation at the same time.
pub(crate) struct Claim(PathBuf);

impl Claim {
    /// Adds the artifact's folder to [`IN_WORK`]. Returns `None` when it is
    /// already there, because another job is making a version of the same
    /// artifact.
    pub(crate) fn take(artifact_dir: PathBuf) -> Option<Claim> {
        let added = IN_WORK
            .lock()
            .expect("the lock on the artifacts in work is not poisoned")
            .insert(artifact_dir.clone());
        // The `Claim` is built only when the folder was added. Building one
        // for a folder that another job holds would remove that job's entry
        // when the value is dropped.
        added.then(|| Claim(artifact_dir))
    }
}

impl Drop for Claim {
    fn drop(&mut self) {
        IN_WORK
            .lock()
            .expect("the lock on the artifacts in work is not poisoned")
            .remove(&self.0);
    }
}

/// What a job needs besides the request.
pub struct JobContext {
    pub workspace: Arc<Workspace>,
    pub backend: Arc<dyn Backend>,
    pub validator: Arc<dyn Validator>,
    pub cancel: CancellationToken,
    pub emit: Arc<dyn Fn(JobEvent) + Send + Sync>,
    /// The model to ask the agent for, or `None` for the agent's own default.
    pub model: Option<String>,
    /// How much effort the model should spend on thinking, or `None` to leave
    /// it to the agent.
    pub effort: Option<Effort>,
    pub max_budget_usd: Option<f64>,
    /// How many times a failed check is sent back to the agent. One more round
    /// is made when a report has only build problems or exceptions (see
    /// [`only_build_or_exception_errors`]).
    pub max_fix_iterations: u32,
    /// True when the agent may load the user's own setup for it, such as
    /// CLAUDE.md files, skills, plugins and hooks. See
    /// `Turn::customizations`.
    pub agent_customizations: bool,
}

/// A job id that is unique within this run of the app and sorts by start time.
pub fn new_job_id() -> String {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let millis = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    format!("j{millis}-{}", COUNTER.fetch_add(1, Ordering::SeqCst))
}

/// The paths of one job. Folders are absolute; the `rel_` forms are relative to
/// the workspace root, with `/` separators, which is how prompts name them.
struct JobPaths {
    job_dir: PathBuf,
    version_dir: PathBuf,
    rel_job_dir: String,
    rel_version_dir: String,
}

fn rel(ws: &Workspace, path: &Path) -> String {
    ws.relative(path)
        .unwrap_or_else(|| path.to_string_lossy().into_owned())
}

fn io(doing: &'static str) -> impl Fn(std::io::Error) -> AppError {
    move |e| AppError::io(doing, e)
}

/// Collects every `"ref": "path:line"` value in the analysis, however deeply
/// nested.
fn collect_refs(value: &Value, out: &mut Vec<String>) {
    match value {
        Value::Object(map) => {
            for (key, inner) in map {
                match (key.as_str(), inner) {
                    ("ref", Value::String(text)) => out.push(text.clone()),
                    _ => collect_refs(inner, out),
                }
            }
        }
        Value::Array(items) => {
            items.iter().for_each(|item| collect_refs(item, out))
        }
        _ => {}
    }
}

/// Splits `path:line` or `path:start-end` into the path and the last line it
/// names.
fn parse_ref(reference: &str) -> Option<(&str, u64)> {
    let (path, lines) = reference.rsplit_once(':')?;
    let last = lines.rsplit('-').next()?.parse().ok()?;
    Some((path, last))
}

/// Checks the agent's analysis: it must exist and match its schema, and every
/// code reference in it should point at a real line. A missing or malformed
/// analysis is an error, because every claim an artifact makes has to be
/// traceable. A reference to a line that does not exist is a warning.
fn check_model(
    ws: &Workspace,
    version_dir: &Path,
) -> (Option<Value>, Vec<Diagnostic>) {
    let Ok(text) = std::fs::read_to_string(version_dir.join("model.json"))
    else {
        let missing = Diagnostic {
            check: "missing-file".into(),
            severity: Severity::Error,
            file: "model.json".into(),
            line: None,
            message: "model.json is missing; write the analysis before drawing"
                .into(),
        };
        return (None, vec![missing]);
    };
    let (model, mut found) = codjiva_build::check_json(
        "model.json",
        &text,
        codjiva_build::runtime::MODEL_SCHEMA,
    );
    if let Some(model) = &model {
        let mut refs = Vec::new();
        collect_refs(model, &mut refs);
        let mut line_counts: BTreeMap<String, Option<u64>> = BTreeMap::new();
        for reference in refs {
            let Some((path, line)) = parse_ref(&reference) else {
                continue;
            };
            let lines =
                *line_counts.entry(path.to_string()).or_insert_with(|| {
                    ws.file_info(path).ok().and_then(|info| info.lines)
                });
            let problem = match lines {
                None => Some(format!(
                    "the reference \"{reference}\" names a file that does not \
                     exist in the workspace"
                )),
                Some(count) if line == 0 || line > count => Some(format!(
                    "the reference \"{reference}\" names line {line}, but the \
                     file has {count} lines"
                )),
                Some(_) => None,
            };
            if let Some(message) = problem {
                found.push(Diagnostic {
                    check: "refs".into(),
                    severity: Severity::Warning,
                    file: "model.json".into(),
                    line: None,
                    message,
                });
            }
        }
    }
    (model, found)
}

/// Collects the code references of every `rationale` object in a visual or a
/// film, however deeply nested. A rationale holds them as
/// `"refs": [{ "path": ..., "line": ... }]`.
fn collect_rationale_refs(value: &Value, out: &mut Vec<(String, u64)>) {
    match value {
        Value::Object(map) => {
            for (key, inner) in map {
                if key == "rationale" {
                    for reference in
                        inner["refs"].as_array().into_iter().flatten()
                    {
                        if let (Some(path), Some(line)) = (
                            reference["path"].as_str(),
                            reference["line"].as_u64(),
                        ) {
                            out.push((path.to_string(), line));
                        }
                    }
                } else {
                    collect_rationale_refs(inner, out);
                }
            }
        }
        Value::Array(items) => items
            .iter()
            .for_each(|item| collect_rationale_refs(item, out)),
        _ => {}
    }
}

/// Checks the rationales of a visual or a film. A rationale says why the code
/// does something, and it is only worth showing if the reader can go to the
/// code that gives the reason. So a reference of a rationale that names a
/// file or a line that does not exist is an error, which is sent back to the
/// agent to correct.
///
/// The file that is read is `src/film.json` for a film and `src/visual.json`
/// otherwise. A file that is missing or is not JSON is reported by the build
/// and gives no problems here.
fn check_rationales(
    ws: &Workspace,
    version_dir: &Path,
    film: bool,
) -> Vec<Diagnostic> {
    let file = if film { "film.json" } else { "visual.json" };
    check_rationales_in(ws, version_dir, file)
}

/// The check of [`check_rationales`], for the definition file with the given
/// name in the version's `src` folder. A view keeps its definition in
/// `view.json`.
fn check_rationales_in(
    ws: &Workspace,
    version_dir: &Path,
    file: &str,
) -> Vec<Diagnostic> {
    let Some(definition) =
        std::fs::read_to_string(version_dir.join("src").join(file))
            .ok()
            .and_then(|text| serde_json::from_str::<Value>(&text).ok())
    else {
        return Vec::new();
    };
    let mut refs = Vec::new();
    collect_rationale_refs(&definition, &mut refs);
    let mut line_counts: BTreeMap<String, Option<u64>> = BTreeMap::new();
    let mut found = Vec::new();
    for (path, line) in refs {
        let lines = *line_counts.entry(path.clone()).or_insert_with(|| {
            ws.file_info(&path).ok().and_then(|info| info.lines)
        });
        let problem = match lines {
            None => Some(format!(
                "a rationale refers to {path}, which is not a file of the                  workspace"
            )),
            Some(count) if line == 0 || line > count => Some(format!(
                "a rationale refers to {path}:{line}, but the file has                  {count} lines"
            )),
            Some(_) => None,
        };
        if let Some(message) = problem {
            found.push(Diagnostic {
                check: "rationale-refs".into(),
                severity: Severity::Error,
                file: file.into(),
                line: None,
                message: format!(
                    "{message}. Point the rationale at the line that gives                      the reason, or remove the rationale."
                ),
            });
        }
    }
    found
}

/// The nature a thing must have for it to be drawn as a packet of the given
/// form. `None` for the crate, which is the default form and needs no entry
/// in the analysis, and for a name that is not a form.
///
/// This is the table of the core guide, section 4, read from form to nature.
fn nature_for_form(form: &str) -> Option<&'static str> {
    match form {
        "record" => Some("record"),
        "value" => Some("value"),
        "key" => Some("reference"),
        "element" => Some("element"),
        "chunk" => Some("data"),
        "logic" => Some("logic"),
        _ => None,
    }
}

/// Checks that the legend of a visual or a film agrees with the analysis.
///
/// A legend row may name the form its packets are drawn in. The form is not a
/// matter of taste: it follows from what the thing is, which the agent
/// records with a line reference in `model.json`, in the list `things`. So a
/// row that names a form other than the crate is an error unless `things`
/// holds a thing of the nature that the form stands for.
///
/// The file that is read is `src/film.json` for a film and `src/visual.json`
/// otherwise. A file that is missing or is not JSON is reported by the build
/// and gives no problems here.
fn check_legend_forms(
    model: Option<&Value>,
    version_dir: &Path,
    film: bool,
) -> Vec<Diagnostic> {
    let file = if film { "film.json" } else { "visual.json" };
    let Some(definition) =
        std::fs::read_to_string(version_dir.join("src").join(file))
            .ok()
            .and_then(|text| serde_json::from_str::<Value>(&text).ok())
    else {
        return Vec::new();
    };
    let natures: Vec<&str> = model
        .and_then(|model| model["things"].as_array())
        .into_iter()
        .flatten()
        .filter_map(|thing| thing["nature"].as_str())
        .collect();
    let mut found = Vec::new();
    for (i, row) in definition["legend"]
        .as_array()
        .into_iter()
        .flatten()
        .enumerate()
    {
        let Some(form) = row["form"].as_str() else {
            continue;
        };
        let Some(nature) = nature_for_form(form) else {
            continue;
        };
        if natures.contains(&nature) {
            continue;
        }
        found.push(Diagnostic {
            check: "legend-forms".into(),
            severity: Severity::Error,
            file: file.into(),
            line: None,
            message: format!(
                "legend row {i} draws packets in the form \"{form}\", which \
                 is for a thing of the nature \"{nature}\", but model.json \
                 lists no such thing under \"things\". Add the thing there \
                 with its nature and a line reference, or draw it in the form \
                 that its nature gives (core guide, section 4)."
            ),
        });
    }
    found
}

/// Says what is wrong with a reference to `line` of the workspace file
/// `path`, or `None` when that line exists. `line_counts` keeps the number of
/// lines of every file that was looked at, so that a file is read once.
fn bad_line(
    ws: &Workspace,
    line_counts: &mut BTreeMap<String, Option<u64>>,
    path: &str,
    line: u64,
) -> Option<String> {
    let lines = *line_counts
        .entry(path.to_string())
        .or_insert_with(|| ws.file_info(path).ok().and_then(|info| info.lines));
    match lines {
        None => Some(format!("{path}, which is not a file of the workspace")),
        Some(count) if line == 0 || line > count => {
            Some(format!("{path}:{line}, but the file has {count} lines"))
        }
        Some(_) => None,
    }
}

/// Checks the edge cases of the nodes of a visual or a step-through.
///
/// An edge case says that the code does something a reader would not expect.
/// That is a strong claim, and it is only worth showing if the reader can go
/// to the line that makes it so. So a reference of an edge case that names a
/// file or a line that does not exist is an error, which is sent back to the
/// agent to correct.
///
/// Edge cases are held by nodes as
/// `"edgeCases": [{ "text": ..., "refs": [{ "path": ..., "line": ... }] }]`.
/// A film has no nodes, so nothing is checked for one. A `visual.json` that
/// is missing or is not JSON is reported by the build and gives no problems
/// here.
fn check_edge_cases(
    ws: &Workspace,
    version_dir: &Path,
    film: bool,
) -> Vec<Diagnostic> {
    if film {
        return Vec::new();
    }
    check_edge_cases_in(ws, version_dir, "visual.json")
}

/// The check of [`check_edge_cases`], for the definition file with the given
/// name in the version's `src` folder. A view keeps its nodes in `view.json`.
fn check_edge_cases_in(
    ws: &Workspace,
    version_dir: &Path,
    file: &str,
) -> Vec<Diagnostic> {
    let Some(visual) =
        std::fs::read_to_string(version_dir.join("src").join(file))
            .ok()
            .and_then(|text| serde_json::from_str::<Value>(&text).ok())
    else {
        return Vec::new();
    };
    let mut line_counts = BTreeMap::new();
    let mut found = Vec::new();
    for node in visual["nodes"].as_array().into_iter().flatten() {
        let id = node["id"].as_str().unwrap_or("?");
        for case in node["edgeCases"].as_array().into_iter().flatten() {
            for reference in case["refs"].as_array().into_iter().flatten() {
                let (Some(path), Some(line)) =
                    (reference["path"].as_str(), reference["line"].as_u64())
                else {
                    continue;
                };
                if let Some(problem) =
                    bad_line(ws, &mut line_counts, path, line)
                {
                    found.push(Diagnostic {
                        check: "edge-case-refs".into(),
                        severity: Severity::Error,
                        file: file.into(),
                        line: None,
                        message: format!(
                            "an edge case of the node \"{id}\" refers to \
                             {problem}. Point it at the line that makes the \
                             code behave this way, or remove the edge case."
                        ),
                    });
                }
            }
        }
    }
    found
}

/// Checks the code references that the steps of a step-through gave.
///
/// The self-test of a step-through runs every example and lists the
/// references of the steps under `stats.simRefs`, each as `path:line`. A
/// reference that names a file or a line that does not exist is a warning:
/// the step still shows what the code does, but the viewer cannot follow it
/// to the code.
fn check_sim_refs(ws: &Workspace, selftest: &Value) -> Vec<Diagnostic> {
    let mut line_counts = BTreeMap::new();
    let mut found = Vec::new();
    for reference in selftest["stats"]["simRefs"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
    {
        let problem = match parse_ref(reference) {
            Some((path, line)) => bad_line(ws, &mut line_counts, path, line),
            None => Some(format!("\"{reference}\", which is not a path:line")),
        };
        if let Some(problem) = problem {
            found.push(Diagnostic {
                check: "refs".into(),
                severity: Severity::Warning,
                file: "sim.js".into(),
                line: None,
                message: format!("a step refers to {problem}"),
            });
        }
    }
    found
}

/// Checks a film's outline. A missing or malformed outline is a warning, not an
/// error: the user is shown the outline while the film is made, but the film
/// itself does not depend on it.
fn check_outline(version_dir: &Path) -> Vec<Diagnostic> {
    let warning = |message: String| Diagnostic {
        check: "outline".into(),
        severity: Severity::Warning,
        file: "outline.json".into(),
        line: None,
        message,
    };
    let Ok(text) = std::fs::read_to_string(version_dir.join("outline.json"))
    else {
        return vec![warning("outline.json is missing".into())];
    };
    let (_, found) = codjiva_build::check_json(
        "outline.json",
        &text,
        codjiva_build::runtime::OUTLINE_SCHEMA,
    );
    found
        .into_iter()
        .map(|problem| warning(problem.message))
        .collect()
}

/// The outcome of building and checking a version once.
struct CheckOutcome {
    /// The combined report: build problems, analysis problems and the
    /// self-test's issues.
    report: Value,
    errors: u32,
    warnings: u32,
    /// True when a page was built, so there is something to show even if checks
    /// failed.
    built: bool,
    title: Option<String>,
    model: Option<Value>,
}

fn count(diagnostics: &[Diagnostic], severity: Severity) -> u32 {
    diagnostics
        .iter()
        .filter(|d| d.severity == severity)
        .count() as u32
}

/// Joins the sources into one page and saves it as the version's `index.html`.
/// Returns false, with the reasons added to `problems`, when the sources cannot
/// be built.
fn build_page(
    sources: &Sources,
    version_dir: &Path,
    problems: &mut Vec<Diagnostic>,
    title: &mut Option<String>,
) -> Result<bool> {
    match codjiva_build::build(sources) {
        Ok(built) => {
            problems.extend(built.warnings);
            *title = Some(built.title);
            std::fs::write(version_dir.join("index.html"), built.html)
                .map_err(io("save the built artifact"))?;
            Ok(true)
        }
        Err(failure) => {
            problems.extend(failure.diagnostics);
            Ok(false)
        }
    }
}

/// Builds the version's page from the agent's sources, checks the analysis,
/// and, when a page was built, runs its self-test.
async fn build_and_check(
    ws: &Workspace,
    validator: &dyn Validator,
    emit: &(dyn Fn(JobEvent) + Send + Sync),
    plan: &Plan,
    version: u32,
    version_dir: &Path,
) -> Result<CheckOutcome> {
    let artifact_id = plan.artifact_id.as_str();
    emit(JobEvent::Phase {
        phase: "building".into(),
        detail: None,
        chapter: None,
        of: None,
    });
    let mut sources =
        Sources::read_dir(&version_dir.join("src")).unwrap_or_default();
    let (model, mut problems) = check_model(ws, version_dir);
    problems.extend(check_rationales(ws, version_dir, plan.film));
    problems.extend(check_legend_forms(model.as_ref(), version_dir, plan.film));
    problems.extend(check_edge_cases(ws, version_dir, plan.film));
    // A step-through is a visual with a `stepper`. Without one the page would
    // be built as a plain visual, which is not what the job was asked for.
    if plan.kind == ArtifactKind::Stepthrough
        && sources.visual_json.as_deref().is_some_and(|text| {
            serde_json::from_str::<Value>(text)
                .is_ok_and(|visual| !visual["stepper"].is_object())
        })
    {
        problems.push(Diagnostic {
            check: "stepper".into(),
            severity: Severity::Error,
            file: "visual.json".into(),
            line: None,
            message: "visual.json has no \"stepper\". A step-through needs \
                      it: the input, the examples, the transitions, the \
                      variables and the outputs"
                .into(),
        });
    }
    // A view is declared by its view.json, which must be of the view the job
    // was asked for. Its nodes carry rationales and edge cases like those of
    // a visual, so their references are checked in the same way.
    let view = plan.kind.view_name();
    if let Some(name) = view {
        problems.extend(check_rationales_in(ws, version_dir, "view.json"));
        problems.extend(check_edge_cases_in(ws, version_dir, "view.json"));
        let written = sources
            .view_json
            .as_deref()
            .and_then(|text| serde_json::from_str::<Value>(text).ok())
            .and_then(|data| data["view"].as_str().map(str::to_string));
        if let Some(written) = written.filter(|written| written != name) {
            problems.push(Diagnostic {
                check: "view".into(),
                severity: Severity::Error,
                file: "view.json".into(),
                line: None,
                message: format!(
                    "view.json has \"view\": \"{written}\", but this job \
                     makes the \"{name}\" view. Write the {name} view"
                ),
            });
        }
    } else {
        sources.view_json = None;
    }
    // The job decides what is built. A film job that produced only a still
    // visual has not produced its film, and the other way round.
    let declared = if view.is_some() {
        sources.film_json = None;
        sources.visual_json = None;
        sources.scenes.clear();
        sources.view_json.is_some()
    } else if plan.film {
        problems.extend(check_outline(version_dir));
        sources.visual_json = None;
        sources.film_json.is_some()
    } else {
        sources.film_json = None;
        sources.scenes.clear();
        sources.visual_json.is_some()
    };
    if plan.kind == ArtifactKind::Pipeline && sources.pipeline_json.is_none() {
        problems.push(Diagnostic {
            check: "missing-file".into(),
            severity: Severity::Error,
            file: "pipeline.json".into(),
            line: None,
            message: "pipeline.json is missing from the sources folder; the \
                      app wrote it, so do not delete it"
                .into(),
        });
    }
    if plan.kind != ArtifactKind::Pipeline {
        // Only a pipeline has parts. Anything of the kind in another artifact
        // is not built.
        sources.pipeline_json = None;
        sources.parts.clear();
    }
    let mut title = None;
    let built = if !declared
        || problems
            .iter()
            .any(|p| p.check == "missing-file" && p.file == "pipeline.json")
    {
        let file = if view.is_some() {
            "view.json"
        } else if plan.film {
            "film.json"
        } else {
            "visual.json"
        };
        if !declared {
            problems.push(Diagnostic {
                check: "missing-file".into(),
                severity: Severity::Error,
                file: file.into(),
                line: None,
                message: format!("{file} is missing from the sources folder"),
            });
        }
        false
    } else {
        build_page(&sources, version_dir, &mut problems, &mut title)?
    };

    let mut selftest = json!({ "issues": [], "stats": {} });
    if built {
        emit(JobEvent::Phase {
            phase: "validating".into(),
            detail: None,
            chapter: None,
            of: None,
        });
        selftest = validator.validate(artifact_id, version).await?;
        problems.extend(check_sim_refs(ws, &selftest));
        // The self-test of a film reports where the runtime put the film's
        // bubbles. The page is built once more with those positions in it,
        // so that every viewer shows the bubbles where they were checked.
        // The sources are the same as in the first build, so this build
        // reports nothing new.
        if let Some(placements) =
            selftest.get("placements").filter(|found| found.is_object())
        {
            sources.placements = Some(placements.clone());
            build_page(&sources, version_dir, &mut Vec::new(), &mut title)?;
        }
    }
    let issues = selftest
        .get("issues")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let with = |severity: &str| {
        issues
            .iter()
            .filter(|i| {
                i.get("severity").and_then(Value::as_str) == Some(severity)
            })
            .count() as u32
    };
    let errors = count(&problems, Severity::Error) + with("error");
    let warnings = count(&problems, Severity::Warning) + with("warning");
    let report = json!({
        "ok": errors == 0,
        "built": built,
        "build": problems,
        "issues": issues,
        "stats": selftest.get("stats").cloned().unwrap_or(Value::Null),
        "duration": selftest.get("duration").cloned().unwrap_or(Value::Null),
        "chapters": selftest.get("chapters").cloned().unwrap_or(Value::Null),
        "placements": selftest.get("placements").cloned().unwrap_or(Value::Null),
    });
    Ok(CheckOutcome {
        report,
        errors,
        warnings,
        built,
        title,
        model,
    })
}

/// True when `report` has at least one error and every error is either a build
/// problem or an `exception` issue of the self-test.
///
/// The fix round that follows such a report is not counted towards the limit
/// of fix rounds, up to [`UNCOUNTED_ROUNDS`] times per job. The reason is what
/// such a report leaves out. A page that could not be built has no self-test.
/// A page that threw an exception while it was drawn was not measured, so the
/// report does not list its overlapping labels. Those layout problems only
/// appear in the next report, and the agent needs the full number of rounds to
/// fix them.
fn only_build_or_exception_errors(report: &Value) -> bool {
    let errors = |list: &Value| -> Vec<Value> {
        list.as_array()
            .into_iter()
            .flatten()
            .filter(|entry| entry["severity"] == "error")
            .cloned()
            .collect()
    };
    let build = errors(&report["build"]);
    let issues = errors(&report["issues"]);
    !(build.is_empty() && issues.is_empty())
        && issues.iter().all(|issue| issue["check"] == "exception")
}

/// Writes the errors of a report as the text a fix prompt carries: one line per
/// problem, with the file and line for build problems and the elements and hint
/// for self-test issues.
fn report_for_agent(report: &Value) -> String {
    let mut lines: Vec<String> = Vec::new();
    for problem in report["build"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|p| p["severity"] == "error")
    {
        let place = match problem["line"].as_u64() {
            Some(line) => {
                format!("{}:{line}", problem["file"].as_str().unwrap_or(""))
            }
            None => problem["file"].as_str().unwrap_or("").to_string(),
        };
        lines.push(format!(
            "- [build · {}] {place}: {}",
            problem["check"].as_str().unwrap_or(""),
            problem["message"].as_str().unwrap_or("")
        ));
    }
    for issue in report["issues"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|i| i["severity"] == "error")
    {
        // The fields an agent needs to find and fix the elements, without the
        // counters.
        let mut slim = serde_json::Map::new();
        for key in [
            "check", "scene", "t", "message", "a", "b", "overlap", "hint",
        ] {
            if let Some(value) = issue.get(key).filter(|v| !v.is_null()) {
                slim.insert(key.to_string(), value.clone());
            }
        }
        lines.push(format!("- [self-test] {}", Value::Object(slim)));
    }
    let total = lines.len();
    lines.truncate(REPORT_LIMIT);
    if total > REPORT_LIMIT {
        lines.push(format!(
            "({} more errors are not listed. Fix these first; the next report \
             will list the rest.)",
            total - REPORT_LIMIT
        ));
    }
    lines.join("\n")
}

/// Watches the version folder while an agent works, until `stop` is triggered.
/// It reports each change of phase in the agent's `progress.json`, and each new
/// content of `outline.json`.
async fn watch_progress(
    version_dir: PathBuf,
    emit: Arc<dyn Fn(JobEvent) + Send + Sync>,
    stop: CancellationToken,
) {
    let mut last_phase: Option<(String, Option<u32>)> = None;
    let mut last_outline: Option<String> = None;
    // After `stop`, the files are read one last time, so what the agent wrote
    // just before its turn ended is still reported.
    let mut stopped = false;
    loop {
        if let Ok(text) =
            tokio::fs::read_to_string(version_dir.join("progress.json")).await
        {
            if let Ok(progress) = serde_json::from_str::<Value>(&text) {
                let phase = progress
                    .get("phase")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let detail = progress
                    .get("note")
                    .and_then(Value::as_str)
                    .filter(|n| !n.is_empty())
                    .map(str::to_string);
                let number = |key: &str| {
                    progress.get(key).and_then(Value::as_u64).map(|n| n as u32)
                };
                let (chapter, of) = (number("chapter"), number("of"));
                let now = (phase.clone(), chapter);
                // "done" is the agent's own view. The job decides when it is
                // done, after its checks.
                if !phase.is_empty()
                    && phase != "done"
                    && last_phase.as_ref() != Some(&now)
                {
                    emit(JobEvent::Phase {
                        phase,
                        detail,
                        chapter,
                        of,
                    });
                    last_phase = Some(now);
                }
            }
        }
        if let Ok(text) =
            tokio::fs::read_to_string(version_dir.join("outline.json")).await
        {
            // The file is read while the agent may still be writing it, so only
            // a complete outline with at least one chapter is reported.
            if last_outline.as_deref() != Some(text.as_str()) {
                if let Ok(outline) = serde_json::from_str::<Value>(&text) {
                    if outline["chapters"]
                        .as_array()
                        .is_some_and(|chapters| !chapters.is_empty())
                    {
                        emit(JobEvent::Outline { outline });
                        last_outline = Some(text);
                    }
                }
            }
        }
        if stopped {
            return;
        }
        tokio::select! {
            _ = stop.cancelled() => stopped = true,
            _ = tokio::time::sleep(PROGRESS_POLL) => {}
        }
    }
}

/// Turns what an agent does into lines of the job log and running totals of its
/// cost.
struct AgentReporter {
    emit: Arc<dyn Fn(JobEvent) + Send + Sync>,
    /// Cost and tokens of the turns that have finished, to which the running
    /// turn's are added.
    totals: Mutex<(Option<f64>, u64, u64)>,
}

impl AgentReporter {
    fn handle(&self, event: AgentEvent) {
        let log = |level: LogLevel, text: String| {
            (self.emit)(JobEvent::Log { level, text })
        };
        match event {
            AgentEvent::SessionStarted { model, .. } => log(
                LogLevel::Info,
                match model {
                    Some(model) => format!("The agent started ({model})."),
                    None => "The agent started.".to_string(),
                },
            ),
            AgentEvent::Text(text) => {
                let short: String = text.chars().take(600).collect();
                log(LogLevel::Info, short);
            }
            AgentEvent::ToolUse { name, summary } => log(
                LogLevel::Tool,
                format!("{name} {summary}").trim().to_string(),
            ),
            AgentEvent::FileWritten(_) => {}
            AgentEvent::PermissionDenied { tool } => log(
                LogLevel::Warn,
                format!(
                    "The agent's use of {tool} was refused by its permission \
                     rules."
                ),
            ),
            AgentEvent::Notice(text) => log(LogLevel::Info, text),
            AgentEvent::Usage {
                cost_usd,
                input_tokens,
                output_tokens,
            } => {
                let mut totals =
                    self.totals.lock().expect("the usage lock is not poisoned");
                if let Some(cost) = cost_usd {
                    totals.0 = Some(totals.0.unwrap_or(0.0) + cost);
                }
                totals.1 += input_tokens.unwrap_or(0);
                totals.2 += output_tokens.unwrap_or(0);
                (self.emit)(JobEvent::Usage {
                    cost_usd: totals.0,
                    input_tokens: totals.1,
                    output_tokens: totals.2,
                });
            }
            AgentEvent::Finished { .. } => {}
        }
    }
}

/// Writes the files every turn of a job reads: the schemas, the runtime API
/// reference and the worked example.
fn write_job_support(job_dir: &Path) -> Result<()> {
    let doing = "prepare the job folder";
    std::fs::create_dir_all(job_dir.join("schemas")).map_err(io(doing))?;
    for (name, schema) in [
        ("model.schema.json", codjiva_build::runtime::MODEL_SCHEMA),
        ("visual.schema.json", codjiva_build::runtime::VISUAL_SCHEMA),
        ("film.schema.json", codjiva_build::runtime::FILM_SCHEMA),
        (
            "outline.schema.json",
            codjiva_build::runtime::OUTLINE_SCHEMA,
        ),
    ] {
        std::fs::write(job_dir.join("schemas").join(name), schema)
            .map_err(io(doing))?;
    }
    for (view, schema) in codjiva_build::runtime::VIEW_SCHEMAS {
        std::fs::write(
            job_dir
                .join("schemas")
                .join(format!("view-{view}.schema.json")),
            schema,
        )
        .map_err(io(doing))?;
    }
    std::fs::write(
        job_dir.join("runtime-api.md"),
        codjiva_build::runtime::runtime_api_doc(),
    )
    .map_err(io(doing))?;
    reference::write_sources(&job_dir.join("reference")).map_err(io(doing))
}

/// The source files a version was made from: the subject, the companions the
/// user chose, the companions the agent recorded, and every file its analysis
/// refers to. Each is recorded with its current content hash; files that do not
/// exist are left out.
fn source_hashes(
    ws: &Workspace,
    subject: &[String],
    companions: &[String],
    model: Option<&Value>,
) -> BTreeMap<String, String> {
    let mut paths: BTreeSet<String> =
        subject.iter().chain(companions).cloned().collect();
    if let Some(model) = model {
        for companion in model["companions"].as_array().into_iter().flatten() {
            if let Some(path) = companion["path"].as_str() {
                paths.insert(path.to_string());
            }
        }
        let mut refs = Vec::new();
        collect_refs(model, &mut refs);
        paths.extend(
            refs.iter()
                .filter_map(|r| parse_ref(r))
                .map(|(path, _)| path.to_string()),
        );
    }
    paths
        .into_iter()
        .filter_map(|path| ws.hash_file(&path).map(|hash| (path, hash)))
        .collect()
}

/// The source files that a job's request names, before the agent has named any
/// more.
fn named_sources(ws: &Workspace, plan: &Plan) -> Result<Vec<String>> {
    // A pipeline is made from everything its parts were made from.
    if !plan.parts.is_empty() {
        let mut files = Vec::new();
        for (part, _) in &plan.parts {
            files.extend(
                artifacts::read_manifest(ws, &part.artifact, part.version)?
                    .sources
                    .into_keys(),
            );
        }
        return Ok(files);
    }
    // For a folder, every code file in it is a source, so a change to any of
    // them makes the visual stale.
    let subject = if plan.folder_files.is_empty() {
        &plan.subject
    } else {
        &plan.folder_files
    };
    Ok(subject.iter().chain(&plan.companions).cloned().collect())
}

/// The source hashes that a new version records, so that the version is stale
/// if any of its source files changed while the job ran.
///
/// `at_end` holds the hash of every source file when the job finished.
/// `at_start` holds the hashes taken before the agent ran, of the files the
/// request named. `changed` holds the files that changed while the job ran.
///
///   - A file in `at_start` is recorded with its hash from `at_start`. A file
///     that was deleted while the job ran is only in `at_start`, and is
///     recorded too.
///   - A file that is only in `at_end` is one the agent named. If it is in
///     `changed`, it is recorded with [`artifacts::CHANGED_DURING_JOB`],
///     because its content from before the change is not known.
///   - Every other file is recorded with its hash from `at_end`.
fn sources_as_read(
    at_end: BTreeMap<String, String>,
    at_start: BTreeMap<String, String>,
    changed: &BTreeMap<String, guard::Change>,
) -> BTreeMap<String, String> {
    let mut sources = at_end;
    for (path, hash) in sources.iter_mut() {
        if changed.contains_key(path) {
            *hash = artifacts::CHANGED_DURING_JOB.to_string();
        }
    }
    sources.extend(at_start);
    sources
}

/// Runs a job to its end and reports the end as an event: `Result`, `Failed` or
/// `Cancelled`.
pub async fn run(ctx: JobContext, request: JobRequest, job_id: String) {
    let emit = Arc::clone(&ctx.emit);
    match run_inner(&ctx, &request, &job_id).await {
        Ok(Some(event)) => emit(event),
        Ok(None) => emit(JobEvent::Cancelled),
        Err(error) => emit(JobEvent::Failed {
            code: error.code,
            message: error.message,
        }),
    }
}

/// Builds the version `version` of an artifact again with the runtime of this
/// app, as a new version, and returns the number of that new version.
///
/// A version keeps the page that was built for it, and with it the runtime
/// of the app that built it. What a newer runtime can do, such as drawing
/// notes on a visual, is missing from that page. This builds a new page from
/// the same sources. No agent runs, so it costs nothing and takes as long as
/// the self-test.
///
/// The new version is a copy of the old one in everything an agent wrote. It
/// records the same agent, conversation, sources and scope, so it is stale
/// exactly when the old one is, and feedback about it continues the same
/// conversation.
///
/// The new version is kept only when the page could be built and its checks
/// find no more errors than the old version has. Otherwise nothing is kept
/// and the error `rebuild_failed` says why. The error `artifact_busy` is
/// returned while a job is making a version of the same artifact.
pub async fn rebuild(
    ws: &Workspace,
    validator: &dyn Validator,
    artifact_id: &str,
    version: u32,
) -> Result<u32> {
    let base = artifacts::read_manifest(ws, artifact_id, version)?;
    let _claim = Claim::take(artifacts::artifact_dir(ws, artifact_id)?)
        .ok_or_else(|| {
            AppError::new(
                "artifact_busy",
                "A new version of this is already being made. Wait for that \
                 job to finish, or cancel it.",
            )
        })?;
    let plan = plan_from(base.clone(), version);
    let new_version = artifacts::next_version(ws, artifact_id)?;
    let from = artifacts::version_dir(ws, artifact_id, version)?;
    let to = artifacts::version_dir(ws, artifact_id, new_version)?;
    let discard = || {
        let _ = std::fs::remove_dir_all(&to);
    };
    if let Err(error) = copy_version(&from, &to) {
        discard();
        return Err(AppError::io("copy the version to build again", error));
    }
    let check =
        match build_and_check(ws, validator, &|_| {}, &plan, new_version, &to)
            .await
        {
            Ok(check) => check,
            Err(error) => {
                discard();
                return Err(error);
            }
        };
    if !check.built || check.errors > base.validation.errors {
        discard();
        return Err(AppError::new(
            "rebuild_failed",
            if check.built {
                "The page that the current runtime builds from this version \
                 does not pass the checks, so the version was left as it is. \
                 Regenerate it to get one that does."
            } else {
                "This version could not be built with the current runtime, \
                 so it was left as it is. Regenerate it to get one that can."
            },
        ));
    }
    util::write_json(&to.join("validation.json"), &check.report)?;
    let manifest = Manifest {
        version: new_version,
        title: check.title.unwrap_or(base.title),
        runtime_version: codjiva_build::RUNTIME_VERSION.to_string(),
        duration_sec: check.report["duration"].as_f64().or(base.duration_sec),
        chapters: check.report["chapters"]
            .as_array()
            .cloned()
            .unwrap_or(base.chapters),
        validation: ValidationRecord {
            passed: check.errors == 0,
            iterations: 0,
            errors: check.errors,
            warnings: check.warnings,
        },
        created_at: util::now_rfc3339(),
        parent: Some(version),
        feedback: None,
        cost_usd: None,
        ..base
    };
    artifacts::commit_version(ws, &manifest)?;
    Ok(new_version)
}

/// What a job is going to make, worked out from the request before anything is
/// written.
struct Plan {
    kind: ArtifactKind,
    guide: Guide,
    artifact_id: String,
    subject: Vec<String>,
    /// The companions the user chose.
    companions: Vec<String>,
    /// For a visual of a whole folder: the code files in it. Empty for a single
    /// file.
    folder_files: Vec<String>,
    /// True when the job makes a film: an Animate job, or a pipeline in film
    /// form.
    film: bool,
    /// For a pipeline: its parts with their ports, in flow order, and the joins
    /// between them.
    parts: Vec<(Part, ArtifactPorts)>,
    joins: Vec<Join>,
    instructions: String,
    /// The version the new one is derived from: the version on screen for a
    /// feedback job, the current version for a regeneration, and `None` for a
    /// first version.
    parent: Option<u32>,
    /// For a feedback job: the manifest of the version being changed.
    base: Option<Manifest>,
    /// The part of the subject file the artifact is about, with its lines
    /// and their hash as the file is when the job starts. For a feedback
    /// job it is the scope the changed version recorded.
    scope: Option<Scope>,
}

/// What a job that changes or rebuilds the version `base` makes: an artifact
/// of the same kind, subject and scope, with `version` as its parent.
fn plan_from(base: Manifest, version: u32) -> Plan {
    Plan {
        film: base.kind == ArtifactKind::Film
            || base.form.as_deref() == Some("film"),
        parts: Vec::new(),
        joins: base.joins.clone(),
        kind: base.kind,
        guide: Guide::Fix,
        artifact_id: base.artifact_id.clone(),
        subject: base.subject.clone(),
        companions: base.companions.iter().map(|c| c.path.clone()).collect(),
        instructions: base.instructions.clone(),
        folder_files: Vec::new(),
        parent: Some(version),
        scope: base.scope.clone(),
        base: Some(base),
    }
}

/// Checks the request and decides what the job makes.
fn plan(ws: &Workspace, request: &JobRequest) -> Result<Plan> {
    if request.kind == JobKind::Feedback {
        let (Some(id), Some(version)) =
            (request.artifact_id.as_deref(), request.base_version)
        else {
            return Err(AppError::new(
                "bad_request",
                "The feedback does not say which version it is about.",
            ));
        };
        if request
            .feedback
            .as_ref()
            .is_none_or(|f| f.text.trim().is_empty())
        {
            return Err(AppError::new(
                "bad_request",
                "Write what should change first.",
            ));
        }
        let base = artifacts::read_manifest(ws, id, version)?;
        return Ok(plan_from(base, version));
    }

    if request.kind == JobKind::Compose {
        return plan_pipeline(ws, request);
    }

    // A view job names its view. A map shows a folder, and every other view
    // one file.
    let view = if request.kind == JobKind::View {
        let name = request.view.as_deref().unwrap_or("");
        let Some(kind) = ArtifactKind::view_named(name) else {
            return Err(AppError::new(
                "bad_request",
                format!("There is no view called \"{name}\"."),
            ));
        };
        Some(kind)
    } else {
        None
    };
    let folder = request.subject.first().is_some_and(|s| s.ends_with('/'));
    if view == Some(ArtifactKind::Map) && !folder {
        return Err(AppError::new(
            "bad_request",
            "A map shows a folder. Choose a folder.",
        ));
    }
    if view.is_some_and(|kind| kind != ArtifactKind::Map) && folder {
        return Err(AppError::new(
            "bad_request",
            "This view shows one file. Choose a file.",
        ));
    }
    let (kind, guide, verb) = match request.kind {
        JobKind::View => {
            let kind = view.expect("a view job has a view");
            (kind, Guide::View(kind.as_str()), "make a view of")
        }
        JobKind::Animate => (ArtifactKind::Film, Guide::Animate, "animate"),
        JobKind::Stepthrough => (
            ArtifactKind::Stepthrough,
            Guide::Stepthrough,
            "step through",
        ),
        _ => (ArtifactKind::Visual, Guide::Visualise, "visualise"),
    };
    if request.subject.len() != 1 {
        return Err(AppError::new(
            "bad_request",
            format!("Choose exactly one file to {verb}."),
        ));
    }
    // A subject that ends with a slash is a folder. Only a still visual can be
    // made of one.
    if let Some(dir) = request.subject[0].strip_suffix('/') {
        if request.kind != JobKind::Visualise && request.kind != JobKind::View {
            return Err(AppError::new(
                "bad_request",
                if request.kind == JobKind::Stepthrough {
                    "A step-through runs the code of one file. Choose a file."
                } else {
                    "A film follows one file. Choose a file to animate."
                },
            ));
        }
        if !ws.resolve(dir)?.is_dir() {
            return Err(AppError::new(
                "not_found",
                format!("The folder {dir} does not exist."),
            ));
        }
        let info = companions::folder_info(ws, dir, &list_files(ws));
        if info.files.is_empty() {
            return Err(AppError::new(
                "empty_folder",
                format!("The folder {dir} holds no code files."),
            ));
        }
        if request.scope.is_some() {
            return Err(AppError::new(
                "bad_request",
                "A selection of code belongs to one file. Choose a file.",
            ));
        }
        if info.too_large {
            return Err(AppError::new(
                "folder_too_large",
                format!(
                    "The folder {dir} holds {} code files, about {} thousand \
                     tokens. That is more than an agent can read at once. \
                     Choose a smaller folder.",
                    info.files.len(),
                    info.estimated_tokens / 1000
                ),
            ));
        }
        let subject = vec![format!("{}/", info.rel_path)];
        let artifact_id = artifacts::artifact_id(kind, &subject);
        let parent = artifacts::read_meta(ws, &artifact_id)
            .ok()
            .map(|meta| meta.current_version);
        return Ok(Plan {
            kind,
            guide,
            artifact_id,
            subject,
            companions: Vec::new(),
            folder_files: info.files,
            film: false,
            parts: Vec::new(),
            joins: Vec::new(),
            instructions: request.instructions.trim().to_string(),
            parent,
            base: None,
            scope: None,
        });
    }
    for path in request.subject.iter().chain(&request.companions) {
        let info = ws.file_info(path)?;
        if info.binary {
            return Err(AppError::new(
                "binary_file",
                format!(
                    "{path} is not a text file, so there is no code to read."
                ),
            ));
        }
    }
    // The scope is found in the file as it is now. Its lines and their hash
    // are what the version records, so the version is stale as soon as that
    // code changes again.
    let scope = match &request.scope {
        Some(scope) => {
            if scope.path != request.subject[0] {
                return Err(AppError::new(
                    "bad_request",
                    "The selection is not in the file the job is about.",
                ));
            }
            let text = ws.read_text(&scope.path)?.text;
            Some(scope::refreshed(scope, &text).ok_or_else(|| {
                AppError::new(
                    "scope_lost",
                    "The selected code is no longer in the file. Select it \
                     again.",
                )
            })?)
        }
        None => None,
    };
    let artifact_id =
        artifacts::artifact_id_of(kind, &request.subject, scope.as_ref());
    let parent = artifacts::read_meta(ws, &artifact_id)
        .ok()
        .map(|meta| meta.current_version);
    Ok(Plan {
        kind,
        guide,
        artifact_id,
        subject: request.subject.clone(),
        companions: request.companions.clone(),
        folder_files: Vec::new(),
        film: kind == ArtifactKind::Film,
        parts: Vec::new(),
        joins: Vec::new(),
        instructions: request.instructions.trim().to_string(),
        parent,
        base: None,
        scope,
    })
}

/// Checks a compose request and decides what the pipeline is made of.
///
/// A pipeline needs at least two parts, each a visual or a film, each of a
/// different file, and at least one join between them. The pipeline's subject
/// is the files of its parts, so the same set of files always gives the same
/// pipeline, and composing them again adds a version.
fn plan_pipeline(ws: &Workspace, request: &JobRequest) -> Result<Plan> {
    if request.parts.len() < 2 {
        return Err(AppError::new(
            "bad_request",
            "Choose at least two artifacts to compose.",
        ));
    }
    if request.parts.len() > 6 {
        return Err(AppError::new(
            "bad_request",
            "A pipeline can join at most six artifacts.",
        ));
    }
    let ports = compose::artifact_ports(ws, &request.parts)?;
    let mut subjects: BTreeSet<&str> = BTreeSet::new();
    for part in &ports {
        let kind = artifacts::read_meta(ws, &part.artifact_id)?.kind;
        if kind == ArtifactKind::Pipeline {
            return Err(AppError::new(
                "bad_request",
                "A pipeline cannot be a part of another pipeline. Choose \
                 visuals and films.",
            ));
        }
        if !subjects
            .insert(part.subject.first().map(String::as_str).unwrap_or(""))
        {
            return Err(AppError::new(
                "bad_request",
                "Two of the chosen artifacts explain the same file. Choose \
                 one of them.",
            ));
        }
    }
    if request.joins.is_empty() {
        return Err(AppError::new(
            "bad_request",
            "Choose at least one join between the artifacts.",
        ));
    }
    for join in &request.joins {
        if !request.parts.contains(&join.from_artifact)
            || !request.parts.contains(&join.to_artifact)
        {
            return Err(AppError::new(
                "bad_request",
                "A join names an artifact that is not one of the parts.",
            ));
        }
    }
    let keys = compose::part_keys(&ports);
    let parts: Vec<(Part, ArtifactPorts)> = ports
        .into_iter()
        .zip(keys)
        .map(|(port, key)| {
            (
                Part {
                    key,
                    artifact: port.artifact_id.clone(),
                    version: port.version,
                },
                port,
            )
        })
        .collect();
    let subject: Vec<String> = parts
        .iter()
        .filter_map(|(_, ports)| ports.subject.first().cloned())
        .collect();
    let artifact_id = artifacts::artifact_id(ArtifactKind::Pipeline, &subject);
    let parent = artifacts::read_meta(ws, &artifact_id)
        .ok()
        .map(|meta| meta.current_version);
    Ok(Plan {
        kind: ArtifactKind::Pipeline,
        guide: Guide::Compose,
        artifact_id,
        subject,
        companions: Vec::new(),
        folder_files: Vec::new(),
        film: request.film,
        parts,
        joins: request.joins.clone(),
        instructions: request.instructions.trim().to_string(),
        parent,
        base: None,
        scope: None,
    })
}

/// Copies each part's plant into the new version's `parts/<key>/` folder. The
/// pipeline keeps its own copies, so a later change to a part does not change a
/// pipeline that was already made.
fn copy_parts(ws: &Workspace, plan: &Plan, version_dir: &Path) -> Result<()> {
    for (part, _) in &plan.parts {
        let from = artifacts::version_dir(ws, &part.artifact, part.version)?
            .join("src/plant.js");
        let to = version_dir.join("src/parts").join(&part.key);
        std::fs::create_dir_all(&to)
            .and_then(|()| {
                std::fs::copy(&from, to.join("plant.js")).map(|_| ())
            })
            .map_err(io("copy a part into the pipeline"))?;
    }
    Ok(())
}

/// Puts the parts' plants back as they were copied, and returns the keys of the
/// parts whose copy the agent had changed. A part is shown in a pipeline
/// exactly as it was made.
fn restore_parts(
    ws: &Workspace,
    plan: &Plan,
    version_dir: &Path,
) -> Vec<String> {
    let mut changed = Vec::new();
    for (part, _) in &plan.parts {
        let Ok(source) =
            artifacts::version_dir(ws, &part.artifact, part.version)
        else {
            continue;
        };
        let original =
            std::fs::read(source.join("src/plant.js")).unwrap_or_default();
        let copy = version_dir
            .join("src/parts")
            .join(&part.key)
            .join("plant.js");
        if std::fs::read(&copy).unwrap_or_default() != original {
            let _ = std::fs::create_dir_all(
                copy.parent().expect("the copy has a parent folder"),
            );
            let _ = std::fs::write(&copy, &original);
            changed.push(part.key.clone());
        }
    }
    changed
}

/// Describes the parts and the joins of a pipeline for the agent's prompt.
fn pipeline_values(
    ws: &Workspace,
    plan: &Plan,
    values: &mut Values,
) -> Result<()> {
    let mut parts = Vec::new();
    for (part, ports) in &plan.parts {
        let dir = rel(
            ws,
            &artifacts::version_dir(ws, &part.artifact, part.version)?,
        );
        let mut lines = vec![
            format!(
                "- `{}`: {} ({})",
                part.key,
                ports.title,
                ports.subject.join(", ")
            ),
            format!(
                "  Its analysis: {dir}/model.json. Its sources: {dir}/src/. \
                 Its plant, copied for you: {}/parts/{}/plant.js.",
                values["srcDir"], part.key
            ),
        ];
        for port in &ports.ports {
            let anchor = port
                .anchor
                .map(|a| format!(", anchor [{}, {}]", a[0], a[1]))
                .unwrap_or_default();
            lines.push(format!(
                "  Port `{}`: `{}` at {}{anchor}. Carries: {}.",
                port.id,
                port.symbol,
                port.reference,
                if port.carries.is_empty() {
                    "not said"
                } else {
                    &port.carries
                }
            ));
        }
        parts.push(lines.join("\n"));
    }
    values.insert("parts", parts.join("\n"));
    let key_of = |artifact: &str| {
        plan.parts
            .iter()
            .find(|(part, _)| part.artifact == artifact)
            .map(|(part, _)| part.key.as_str())
            .unwrap_or("?")
    };
    let joins: Vec<String> = plan
        .joins
        .iter()
        .map(|join| {
            format!(
                "- `{}#{}` → `{}#{}`{}",
                key_of(&join.from_artifact),
                join.from_port,
                key_of(&join.to_artifact),
                join.to_port,
                if join.reason.is_empty() {
                    String::new()
                } else {
                    format!(" ({})", join.reason)
                }
            )
        })
        .collect();
    values.insert("joins", joins.join("\n"));
    values.insert(
        "form",
        if plan.film { "film" } else { "visual" }.to_string(),
    );
    Ok(())
}

/// Every file of the workspace, relative to its root, found by walking it now
/// with the same ignore rules as the file tree. The paths are sorted, because
/// the order in which a folder's entries are read differs between operating
/// systems, and the prompt for a whole folder lists its files in this order.
fn list_files(ws: &Workspace) -> Vec<String> {
    let mut files: Vec<String> = crate::workspace::walker(ws.root())
        .build()
        .flatten()
        .filter(|item| item.file_type().is_some_and(|t| t.is_file()))
        .filter_map(|item| {
            item.path()
                .strip_prefix(ws.root())
                .ok()
                .map(crate::workspace::to_rel_string)
        })
        .collect();
    files.sort_unstable();
    files
}

/// Copies every file under `from` to the same relative path under `to`.
fn copy_tree(from: &Path, to: &Path) -> std::io::Result<()> {
    if !from.is_dir() {
        return Ok(());
    }
    std::fs::create_dir_all(to)?;
    for entry in std::fs::read_dir(from)? {
        let entry = entry?;
        let target = to.join(entry.file_name());
        if entry.file_type()?.is_dir() {
            copy_tree(&entry.path(), &target)?;
        } else {
            std::fs::copy(entry.path(), target)?;
        }
    }
    Ok(())
}

/// Copies what an agent wrote for the version in the folder `from` into the
/// folder `to` of a new version: the sources, the analysis and the outline
/// of a film. The built page and the reports are not copied, because the new
/// version gets its own.
fn copy_version(from: &Path, to: &Path) -> std::io::Result<()> {
    copy_tree(&from.join("src"), &to.join("src"))?;
    for name in ["model.json", "outline.json"] {
        if from.join(name).is_file() {
            std::fs::copy(from.join(name), to.join(name))?;
        }
    }
    Ok(())
}

/// Fills in the prompt values that describe what the user said about a version.
fn feedback_values(values: &mut Values, feedback: &Feedback) {
    let seconds = |x: f64| format!("{}", (x * 10.0).round() / 10.0);
    values.insert("feedback", feedback.text.trim().to_string());
    if let Some(time) = feedback.time {
        values.insert("time", seconds(time));
    }
    if let Some(chapter) = &feedback.chapter {
        values.insert("chapter", chapter.clone());
    }
    if let (Some(scene), Some(scene_time)) =
        (&feedback.scene, feedback.scene_time)
    {
        values.insert("scene", scene.clone());
        values.insert("sceneTime", seconds(scene_time));
    }
    if let Some(point_at) = feedback.point_at.as_ref().filter(|p| p.is_object())
    {
        values.insert("pointAt", point_at.to_string());
    }
    if let Some(selected) = &feedback.selected {
        values.insert("selected", selected.clone());
    }
    if let Some(screenshot) = &feedback.screenshot {
        values.insert("screenshot", screenshot.clone());
    }
}

/// The body of [`run`]. Returns the final `Result` event, or `None` when the
/// job was cancelled.
async fn run_inner(
    ctx: &JobContext,
    request: &JobRequest,
    job_id: &str,
) -> Result<Option<JobEvent>> {
    let ws = &ctx.workspace;
    let plan = plan(ws, request)?;
    let (kind, artifact_id) = (plan.kind, plan.artifact_id.clone());
    let _claim = Claim::take(artifacts::artifact_dir(ws, &artifact_id)?)
        .ok_or_else(|| {
            AppError::new(
                "artifact_busy",
                format!(
                    "A new version of this {} is already being made. Wait for \
                     that job to finish, or cancel it.",
                    kind.as_str()
                ),
            )
        })?;

    // ---- prepare
    store::ensure(ws)?;
    let version = artifacts::next_version(ws, &artifact_id)?;
    let version_dir = artifacts::version_dir(ws, &artifact_id, version)?;
    let job_dir = ws.dot_dir().join("jobs").join(job_id);
    std::fs::create_dir_all(version_dir.join("src"))
        .map_err(io("create the version folder"))?;
    write_job_support(&job_dir)?;
    let paths = JobPaths {
        rel_job_dir: rel(ws, &job_dir),
        rel_version_dir: rel(ws, &version_dir),
        job_dir,
        version_dir,
    };

    // A failed or cancelled job leaves no half-made version behind.
    let discard = || {
        let _ = std::fs::remove_dir_all(&paths.version_dir);
    };

    let mut values: Values = BTreeMap::new();
    values.insert("artifactDir", paths.rel_version_dir.clone());
    values.insert("srcDir", format!("{}/src", paths.rel_version_dir));
    values.insert("schemasDir", format!("{}/schemas", paths.rel_job_dir));
    values.insert("referenceDir", format!("{}/reference", paths.rel_job_dir));
    values.insert("subject", plan.subject.join(", "));
    if !plan.folder_files.is_empty() {
        values.insert("folderFiles", plan.folder_files.join("\n"));
    }
    values.insert("companions", plan.companions.join(", "));
    values.insert("instructions", plan.instructions.clone());
    if let Some(scope) = &plan.scope {
        values.insert(
            "scopeLines",
            format!("{}–{}", scope.start_line, scope.end_line),
        );
        values.insert("scopeName", scope.symbol.clone().unwrap_or_default());
    }

    let mut user_prompt = match request.kind {
        JobKind::Compose => {
            values.insert(
                "length",
                request.length_seconds.unwrap_or(180).to_string(),
            );
            if let Some(parent) = plan.parent {
                values.insert(
                    "previous",
                    rel(ws, &artifacts::version_dir(ws, &artifact_id, parent)?),
                );
            }
            let parts: Vec<Part> =
                plan.parts.iter().map(|(part, _)| part.clone()).collect();
            let prepared = copy_parts(ws, &plan, &paths.version_dir)
                .and_then(|()| {
                    compose::pipeline_json("Pipeline", &parts, &plan.joins)
                })
                .and_then(|pipeline| {
                    util::write_atomic(
                        &paths.version_dir.join("src/pipeline.json"),
                        &serde_json::to_string_pretty(&pipeline)
                            .unwrap_or_default(),
                    )
                })
                .and_then(|()| pipeline_values(ws, &plan, &mut values));
            if let Err(error) = prepared {
                discard();
                return Err(error);
            }
            prompts::user_compose(&values)
        }
        JobKind::Visualise => {
            if let Some(parent) = plan.parent {
                values.insert(
                    "previous",
                    rel(ws, &artifacts::version_dir(ws, &artifact_id, parent)?),
                );
            }
            prompts::user_visualise(&values)
        }
        JobKind::Stepthrough => {
            if let Some(parent) = plan.parent {
                values.insert(
                    "previous",
                    rel(ws, &artifacts::version_dir(ws, &artifact_id, parent)?),
                );
            }
            // A still visual of the same file has the analysis the
            // step-through can start from.
            let visual_id = artifacts::artifact_id_of(
                ArtifactKind::Visual,
                &plan.subject,
                plan.scope.as_ref(),
            );
            if let Ok(meta) = artifacts::read_meta(ws, &visual_id) {
                values.insert(
                    "visual",
                    rel(
                        ws,
                        &artifacts::version_dir(
                            ws,
                            &visual_id,
                            meta.current_version,
                        )?,
                    ),
                );
            }
            prompts::user_stepthrough(&values)
        }
        JobKind::View => {
            if let Some(parent) = plan.parent {
                values.insert(
                    "previous",
                    rel(ws, &artifacts::version_dir(ws, &artifact_id, parent)?),
                );
            }
            values.insert(
                "view",
                plan.kind.view_name().unwrap_or_default().to_string(),
            );
            prompts::user_view(&values)
        }
        JobKind::Animate => {
            values.insert(
                "length",
                request.length_seconds.unwrap_or(180).to_string(),
            );
            if let Some(parent) = plan.parent {
                values.insert(
                    "previous",
                    rel(ws, &artifacts::version_dir(ws, &artifact_id, parent)?),
                );
            }
            // A still visual of the same file gives the film its plant to start
            // from.
            let visual_id = artifacts::artifact_id_of(
                ArtifactKind::Visual,
                &plan.subject,
                plan.scope.as_ref(),
            );
            if let Ok(meta) = artifacts::read_meta(ws, &visual_id) {
                values.insert(
                    "visual",
                    rel(
                        ws,
                        &artifacts::version_dir(
                            ws,
                            &visual_id,
                            meta.current_version,
                        )?,
                    ),
                );
            }
            if let Some(outline) =
                request.outline.as_ref().filter(|o| o.is_object())
            {
                let text =
                    serde_json::to_string_pretty(outline).unwrap_or_default();
                if let Err(error) = util::write_atomic(
                    &paths.version_dir.join("outline.json"),
                    &text,
                ) {
                    discard();
                    return Err(error);
                }
                values.insert("outline", text);
            }
            prompts::user_animate(&values)
        }
        JobKind::Feedback => {
            // The new version starts as a copy of the one the user looked at.
            let from = artifacts::version_dir(
                ws,
                &artifact_id,
                plan.parent.unwrap_or(1),
            )?;
            if let Err(error) = copy_version(&from, &paths.version_dir) {
                discard();
                return Err(AppError::io("copy the version to change", error));
            }
            feedback_values(
                &mut values,
                request
                    .feedback
                    .as_ref()
                    .expect("plan() checked that the feedback is present"),
            );
            // A model reached through an API has only the tools the app gives
            // it, and none of them can show it a picture. It is told the moment
            // and the element in words.
            if ctx.backend.info().kind == "api" {
                values.remove("screenshot");
            }
            prompts::user_fix_feedback(&values)
        }
    };
    let system_prompt_path = paths.job_dir.join("system.md");
    util::write_atomic(
        &system_prompt_path,
        &prompts::system_prompt(plan.guide, &values),
    )?;

    let agent = ctx.backend.info();
    (ctx.emit)(JobEvent::Started {
        job_id: job_id.to_string(),
        artifact_id: artifact_id.clone(),
        version,
        agent: agent.name.clone(),
    });

    let reporter = Arc::new(AgentReporter {
        emit: Arc::clone(&ctx.emit),
        totals: Mutex::new((None, 0, 0)),
    });
    // A feedback job continues the conversation that made the version, when the
    // same agent made it and can continue a conversation. The agent then still
    // knows why it drew things as it did.
    let of_base: Option<String> = plan
        .base
        .as_ref()
        .filter(|base| base.agent.kind == agent.id && agent.supports_resume)
        .and_then(|base| base.agent.session_id.clone());
    // A job that was started from a discussion continues the discussion's
    // conversation where it can, so the agent knows what was said. Its
    // prompt then only refers to that conversation. Where it cannot, the
    // prompt holds the text of the discussion.
    let thread = request
        .thread
        .as_deref()
        .and_then(|id| threads::read(ws, id).ok());
    let of_thread = thread
        .as_ref()
        .and_then(|thread| threads::session_for(thread, &agent));
    let discussion = |with_text: bool| {
        let mut values: Values = BTreeMap::new();
        if let Some(thread) = thread.as_ref().filter(|_| with_text) {
            values.insert("discussion", threads::transcript(thread));
        }
        prompts::user_discussion(&values)
    };
    let prompt_without_discussion = user_prompt.clone();
    if thread.is_some() {
        user_prompt.push_str(&discussion(of_thread.is_none()));
    }
    let mut session: Option<String> = of_thread.clone().or(of_base);
    let mut continues_earlier_session = session.is_some();
    let mut model_used: Option<String> = None;
    // `iteration` is the number of fix rounds made so far. `uncounted` is how
    // many of them are not counted towards `ctx.max_fix_iterations`.
    let mut iteration = 0u32;
    let mut uncounted = 0u32;
    let before = guard::snapshot(ws);
    let store_before = guard::snapshot_store(ws);
    // A feedback job does not read the code again, so its version keeps the
    // source hashes of the version it changed. Every other job hashes the
    // files its request names now, before the agent reads them.
    let named = match &plan.base {
        Some(_) => Vec::new(),
        None => named_sources(ws, &plan)?,
    };
    let hashes_at_start = source_hashes(ws, &named, &[], None);

    let outcome = loop {
        // ---- agent
        let user_prompt_path =
            paths.job_dir.join(format!("user-{}.md", iteration + 1));
        util::write_atomic(&user_prompt_path, &user_prompt)?;
        let turn = Turn {
            workspace_root: ws.root().to_path_buf(),
            dot_dir: ws.dot_dir(),
            artifact_dir: paths.version_dir.clone(),
            job_dir: paths.job_dir.clone(),
            system_prompt_path: system_prompt_path.clone(),
            user_prompt_path,
            user_prompt: user_prompt.clone(),
            resume_session: if agent.supports_resume {
                session.clone()
            } else {
                None
            },
            model: ctx.model.clone(),
            effort: ctx.effort.map(|e| e.as_str().to_string()),
            max_budget_usd: ctx.max_budget_usd,
            customizations: ctx.agent_customizations,
            log_tools: false,
            log_path: paths.version_dir.join("agent.log.jsonl"),
        };
        let phase = match (iteration, request.kind) {
            (0, JobKind::Feedback) => "revising",
            (0, _) => "reading",
            _ => "fixing",
        };
        (ctx.emit)(JobEvent::Phase {
            phase: phase.into(),
            detail: None,
            chapter: None,
            of: None,
        });
        // The progress file still holds the previous turn's last phase,
        // which must not be reported again as if it were new.
        let _ = std::fs::remove_file(paths.version_dir.join("progress.json"));
        let stop_watching = CancellationToken::new();
        let watcher = tokio::spawn(watch_progress(
            paths.version_dir.clone(),
            Arc::clone(&ctx.emit),
            stop_watching.clone(),
        ));
        let on_event = {
            let reporter = Arc::clone(&reporter);
            move |event: AgentEvent| reporter.handle(event)
        };
        let turn_result = ctx.backend.run(&turn, &ctx.cancel, &on_event).await;
        stop_watching.cancel();
        let _ = watcher.await;

        if ctx.cancel.is_cancelled()
            || turn_result.as_ref().is_ok_and(|outcome| outcome.cancelled)
        {
            discard();
            return Ok(None);
        }
        // The conversation that made the earlier version may no longer
        // exist, for example after the agent cleared its history. The turn
        // is then run once more as a new conversation.
        let failed = turn_result
            .as_ref()
            .map_or(true, |outcome| outcome.error.is_some());
        if failed && continues_earlier_session {
            continues_earlier_session = false;
            session = None;
            if of_thread.is_some() {
                user_prompt =
                    prompt_without_discussion.clone() + &discussion(true);
            }
            (ctx.emit)(JobEvent::Log {
                level: LogLevel::Warn,
                text: "The earlier conversation could not be continued, \
                           so the agent starts a new one."
                    .into(),
            });
            continue;
        }
        continues_earlier_session = false;
        let turn_outcome = match turn_result {
            Ok(outcome) => outcome,
            Err(error) => {
                discard();
                return Err(error);
            }
        };
        session = turn_outcome.session_id.or(session);
        model_used = turn_outcome.model.or(model_used);
        if let Some(message) = turn_outcome.error {
            discard();
            return Err(AppError::new("agent_failed", message));
        }

        // ---- guard
        let in_saved_versions = guard::store_violations(ws, &store_before);
        let mut touched = guard::violations(ws, &before);
        touched.extend(in_saved_versions.iter().cloned());
        (ctx.emit)(JobEvent::Guard {
            violations: touched,
        });
        if !in_saved_versions.is_empty() {
            discard();
            let names: Vec<&str> =
                in_saved_versions.iter().map(|v| v.path.as_str()).collect();
            return Err(AppError::new(
                "write_guard",
                format!(
                    "The agent changed files it must not touch: {}. The \
                         result was discarded.",
                    names.join(", ")
                ),
            ));
        }

        // ---- build and validate
        let touched_parts = restore_parts(ws, &plan, &paths.version_dir);
        if !touched_parts.is_empty() {
            (ctx.emit)(JobEvent::Log {
                level: LogLevel::Warn,
                text: format!(
                    "The agent changed the copy of {}. A part is shown as \
                         it was made, so the copy was put back.",
                    touched_parts.join(", ")
                ),
            });
        }
        let check = match build_and_check(
            ws,
            ctx.validator.as_ref(),
            ctx.emit.as_ref(),
            &plan,
            version,
            &paths.version_dir,
        )
        .await
        {
            Ok(check) => check,
            Err(error) => {
                discard();
                return Err(error);
            }
        };
        if ctx.cancel.is_cancelled() {
            discard();
            return Ok(None);
        }
        (ctx.emit)(JobEvent::Validation {
            report: check.report.clone(),
            iteration,
        });
        if check.errors == 0 {
            break check;
        }
        // With a limit of 0 the user asked for no fix rounds at all, so
        // no round is added then.
        let is_uncounted = ctx.max_fix_iterations > 0
            && uncounted < UNCOUNTED_ROUNDS
            && only_build_or_exception_errors(&check.report);
        if !is_uncounted && iteration - uncounted >= ctx.max_fix_iterations {
            break check;
        }
        if is_uncounted {
            uncounted += 1;
        }

        // ---- fix
        iteration += 1;
        util::write_json(
            &paths.job_dir.join(format!("report-{iteration}.json")),
            &check.report,
        )?;
        let mut fix_values = values.clone();
        fix_values.insert("round", iteration.to_string());
        fix_values.insert(
            "maxRounds",
            (ctx.max_fix_iterations + uncounted).to_string(),
        );
        fix_values.insert("report", report_for_agent(&check.report));
        user_prompt = prompts::user_fix_report(&fix_values);
    };

    // ---- commit
    if !outcome.built {
        discard();
        let first = outcome.report["build"]
            .as_array()
            .and_then(|list| list.iter().find(|p| p["severity"] == "error"))
            .and_then(|p| p["message"].as_str())
            .unwrap_or("the sources could not be built")
            .to_string();
        return Err(AppError::new(
            "build_failed",
            format!(
                "The agent's result could not be built after {iteration} fix \
                 round(s): {first}."
            ),
        ));
    }
    util::write_json(
        &paths.version_dir.join("validation.json"),
        &outcome.report,
    )?;
    let companions = outcome
        .model
        .as_ref()
        .and_then(|m| {
            serde_json::from_value::<Vec<Companion>>(m["companions"].clone())
                .ok()
        })
        .unwrap_or_else(|| {
            plan.companions
                .iter()
                .map(|path| Companion {
                    path: path.clone(),
                    why: String::new(),
                })
                .collect()
        });
    // Whether a feedback job's version is stale is judged against the code
    // the agent actually read, which is the code of the version it changed.
    let sources = match &plan.base {
        Some(base) => base.sources.clone(),
        None => {
            let sources = sources_as_read(
                source_hashes(ws, &named, &[], outcome.model.as_ref()),
                hashes_at_start,
                &guard::changes(ws, &before),
            );
            let stale: Vec<&str> = sources
                .iter()
                .filter(|(path, hash)| {
                    ws.hash_file(path).as_ref() != Some(hash)
                })
                .map(|(path, _)| path.as_str())
                .collect();
            if !stale.is_empty() {
                (ctx.emit)(JobEvent::Log {
                    level: LogLevel::Warn,
                    text: format!(
                        "{} changed while this version was being made, so \
                         the version is shown as stale.",
                        stale.join(", ")
                    ),
                });
            }
            sources
        }
    };
    let totals = *reporter
        .totals
        .lock()
        .expect("the usage lock is not poisoned");
    let manifest = Manifest {
        schema_version: artifacts::SCHEMA_VERSION,
        artifact_id: artifact_id.clone(),
        version,
        kind,
        title: outcome.title.clone().unwrap_or_else(|| {
            plan.subject.first().cloned().unwrap_or_default()
        }),
        subject: plan.subject.clone(),
        companions,
        source_sizes: match &plan.base {
            Some(base) => base.source_sizes.clone(),
            None => artifacts::sizes_of(ws, &sources),
        },
        sources,
        instructions: plan.instructions.clone(),
        agent: AgentRecord {
            kind: agent.id.clone(),
            version: agent.version.clone(),
            model: model_used.or_else(|| ctx.model.clone()),
            session_id: session,
        },
        prompt_version: PROMPT_VERSION.to_string(),
        runtime_version: codjiva_build::RUNTIME_VERSION.to_string(),
        duration_sec: outcome.report["duration"].as_f64(),
        chapters: outcome.report["chapters"]
            .as_array()
            .cloned()
            .unwrap_or_default(),
        ports: outcome
            .model
            .as_ref()
            .and_then(|m| m["ports"].as_array().cloned())
            .unwrap_or_default(),
        validation: ValidationRecord {
            passed: outcome.errors == 0,
            iterations: iteration,
            errors: outcome.errors,
            warnings: outcome.warnings,
        },
        created_at: util::now_rfc3339(),
        parent: plan.parent,
        feedback: request
            .feedback
            .as_ref()
            .filter(|_| request.kind == JobKind::Feedback)
            .map(|f| f.text.trim().to_string()),
        cost_usd: totals.0,
        form: (kind == ArtifactKind::Pipeline)
            .then(|| if plan.film { "film" } else { "visual" }.to_string()),
        parts: match &plan.base {
            Some(base) => base.parts.clone(),
            None => plan.parts.iter().map(|(part, _)| part.clone()).collect(),
        },
        joins: plan.joins.clone(),
        scope: plan.scope.clone(),
    };
    artifacts::commit_version(ws, &manifest)?;
    // The discussion goes on from the conversation that made this version.
    // A failure to record that only costs the next question its memory of
    // the job, so it does not fail the job.
    if let (Some(thread), Some(session)) = (&thread, &manifest.agent.session_id)
    {
        let _ = threads::set_session(ws, &thread.id, &agent.id, session);
    }
    Ok(Some(JobEvent::Result {
        artifact_id,
        version,
        passed: outcome.errors == 0,
        errors: outcome.errors,
        warnings: outcome.warnings,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agents::replay::ReplayBackend;

    /// A validator that answers from a list, one report per call, repeating the
    /// last.
    struct ScriptedValidator {
        reports: Mutex<Vec<Value>>,
    }

    #[async_trait]
    impl Validator for ScriptedValidator {
        async fn validate(
            &self,
            _artifact_id: &str,
            _version: u32,
        ) -> Result<Value> {
            let mut reports = self.reports.lock().unwrap();
            Ok(if reports.len() > 1 {
                reports.remove(0)
            } else {
                reports[0].clone()
            })
        }
    }

    #[test]
    fn a_rationale_must_point_at_a_real_line_of_the_workspace() {
        let dir = tempfile::tempdir().unwrap();
        let write = |rel: &str, text: &str| {
            let path = dir.path().join(rel);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, text).unwrap();
        };
        write(
            "src/handler.go",
            "package a\n// kept for the retry\nvar x = 1\n",
        );
        let ws = Workspace::open(dir.path()).unwrap();
        let version = dir.path().join("version");
        let rationale = |path: &str, line: u32| {
            json!({
                "text": "The batch is kept so that the next flush retries it.",
                "basis": "stated",
                "refs": [{ "path": path, "line": line }],
            })
        };

        // A node of a visual whose rationale names a real line passes. One
        // that names a line after the end of the file, and one that names a
        // file that does not exist, are errors.
        let visual = json!({ "nodes": [
            { "id": "a", "rationale": rationale("src/handler.go", 2) },
            { "id": "b", "rationale": rationale("src/handler.go", 9) },
            { "id": "c", "rationale": rationale("src/gone.go", 1) },
            { "id": "d" },
        ]});
        write("version/src/visual.json", &visual.to_string());
        let found = check_rationales(&ws, &version, false);
        assert_eq!(found.len(), 2, "{found:?}");
        assert!(found.iter().all(|d| {
            d.check == "rationale-refs"
                && d.severity == Severity::Error
                && d.file == "visual.json"
        }));
        assert!(found[0].message.contains("src/handler.go:9"));
        assert!(found[0].message.contains("3 lines"));
        assert!(found[1].message.contains("src/gone.go"));

        // In a film, a rationale belongs to a bubble of a scene.
        let film = json!({ "scenes": [{ "id": "one", "bubbles": [
            { "kicker": "A", "rationale": rationale("src/handler.go", 0) },
            { "kicker": "B", "rationale": rationale("src/handler.go", 3) },
        ]}]});
        write("version/src/film.json", &film.to_string());
        let found = check_rationales(&ws, &version, true);
        assert_eq!(found.len(), 1, "{found:?}");
        assert_eq!(found[0].file, "film.json");

        // A version without the file has nothing to check.
        let empty = dir.path().join("empty");
        assert!(check_rationales(&ws, &empty, true).is_empty());
    }

    #[test]
    fn a_legend_form_needs_a_thing_of_its_nature_in_the_analysis() {
        let dir = tempfile::tempdir().unwrap();
        let version = dir.path().join("version");
        std::fs::create_dir_all(version.join("src")).unwrap();
        let legend = json!({ "legend": [
            { "kind": "primary", "html": "a request" },
            { "kind": "primary", "form": "crate", "html": "a job" },
            { "kind": "primary", "form": "element", "html": "a button" },
            { "kind": "secondary", "form": "key", "html": "an id" },
            { "kind": "secondary", "form": "value", "html": "a count" },
            { "kind": "batch", "html": "a batch" },
        ]});
        std::fs::write(version.join("src/visual.json"), legend.to_string())
            .unwrap();

        // The analysis lists a button and an id. The form "key" stands for the
        // nature "reference". Nothing in the analysis is a value, so only the
        // row of the form "value" is an error. Rows without a form, and rows
        // of the form "crate", need no entry.
        let model = json!({ "things": [
            { "what": "a button", "nature": "element", "ref": "a.ts:1" },
            { "what": "an id", "nature": "reference", "ref": "a.ts:2" },
        ]});
        let found = check_legend_forms(Some(&model), &version, false);
        assert_eq!(found.len(), 1, "{found:?}");
        assert_eq!(found[0].check, "legend-forms");
        assert_eq!(found[0].severity, Severity::Error);
        assert_eq!(found[0].file, "visual.json");
        assert!(found[0].message.contains("legend row 4"));
        assert!(found[0].message.contains("nature \"value\""));

        // An analysis without the list, or no analysis at all, has no thing
        // of any nature, so every row that names such a form is an error.
        let found = check_legend_forms(Some(&json!({})), &version, false);
        assert_eq!(found.len(), 3, "{found:?}");
        assert_eq!(check_legend_forms(None, &version, false).len(), 3);

        // A film keeps its legend in film.json. A version without the file
        // has nothing to check.
        assert!(check_legend_forms(Some(&model), &version, true).is_empty());
        std::fs::write(version.join("src/film.json"), legend.to_string())
            .unwrap();
        let found = check_legend_forms(Some(&model), &version, true);
        assert_eq!(found.len(), 1, "{found:?}");
        assert_eq!(found[0].file, "film.json");
    }

    const PLANT: &str = "CJ.definePlant({ draw({ c, extraSvg, extraHtml }) { \
                         return '<svg class=\"art\" viewBox=\"0 0 1920 \
                         1080\">' + CJ.grid(c('grid')) + CJ.machine(c('h'), \
                         300, 400, 300, 200) + extraSvg + '</svg>' + \
                         CJ.plate('Submit()', 300, 358) + extraHtml; }, \
                         nodes: [], ports: [] });";
    const VISUAL: &str = r#"{"schemaVersion":1,"title":"Handler · queueing an order","camera":{"cx":960,"cy":560,"z":1},"nodes":[{"id":"h","label":"Submit()","role":"Queues an order","refs":[{"path":"src/handler.go","line":3}],"select":["h"]}]}"#;
    const MODEL: &str = r#"{"schemaVersion":1,"subject":["src/handler.go"],"companions":[{"path":"src/store.go","why":"receives the batch"}],"unit":{"primary":"order"},"entryPoints":[{"symbol":"Submit","ref":"src/handler.go:3"}],"steps":[{"name":"queue","ref":"src/handler.go:4"},{"name":"beyond","ref":"src/handler.go:99"}]}"#;

    struct Setup {
        _dir: tempfile::TempDir,
        ws: Arc<Workspace>,
        recording: PathBuf,
    }

    /// A workspace with two source files, and a recording whose first turn
    /// writes `turn1` and whose second turn writes `turn2`, both as `(path,
    /// content)` relative to the version folder.
    fn setup(turn1: &[(&str, &str)], turn2: &[(&str, &str)]) -> Setup {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("ws");
        std::fs::create_dir_all(root.join("src")).unwrap();
        std::fs::write(
            root.join("src/handler.go"),
            "package orders\n\nfunc Submit() {\n\tqueue()\n}\n",
        )
        .unwrap();
        std::fs::write(root.join("src/store.go"), "package orders\n").unwrap();
        let recording = dir.path().join("recording");
        for (n, files) in [(1, turn1), (2, turn2)] {
            if files.is_empty() {
                continue;
            }
            let turn = recording.join(format!("turn-{n}"));
            std::fs::create_dir_all(turn.join("files")).unwrap();
            let lines = [
                r#"{"type":"system","subtype":"init","session_id":"sess-1","model":"test-model"}"#.to_string(),
                r#"{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Read","input":{"file_path":"src/handler.go"}}]}}"#.to_string(),
                format!(r#"{{"type":"result","subtype":"success","is_error":false,"total_cost_usd":0.1{n},"usage":{{"input_tokens":100,"output_tokens":50}}}}"#),
            ];
            std::fs::write(turn.join("stdout.jsonl"), lines.join("\n"))
                .unwrap();
            for (path, content) in files {
                let file = turn.join("files").join(path);
                std::fs::create_dir_all(file.parent().unwrap()).unwrap();
                std::fs::write(file, content).unwrap();
            }
        }
        let ws = Arc::new(Workspace::open(&root).unwrap());
        Setup {
            _dir: dir,
            ws,
            recording,
        }
    }

    async fn run_job(
        setup: &Setup,
        reports: Vec<Value>,
        max_fix: u32,
    ) -> Vec<JobEvent> {
        let request = JobRequest {
            kind: JobKind::Visualise,
            subject: vec!["src/handler.go".into()],
            instructions: "Show the queue".into(),
            ..JobRequest::default()
        };
        run_request(setup, request, reports, max_fix).await
    }

    /// Runs the job `request` with the recorded session of `setup`, and
    /// returns everything the job reported.
    async fn run_request(
        setup: &Setup,
        request: JobRequest,
        reports: Vec<Value>,
        max_fix: u32,
    ) -> Vec<JobEvent> {
        let events = Arc::new(Mutex::new(Vec::new()));
        let sink = Arc::clone(&events);
        let ctx = JobContext {
            workspace: Arc::clone(&setup.ws),
            backend: Arc::new(ReplayBackend::new(
                &setup.recording,
                Duration::ZERO,
            )),
            validator: Arc::new(ScriptedValidator {
                reports: Mutex::new(reports),
            }),
            cancel: CancellationToken::new(),
            emit: Arc::new(move |e| sink.lock().unwrap().push(e)),
            model: None,
            effort: None,
            max_budget_usd: None,
            max_fix_iterations: max_fix,
            agent_customizations: false,
        };
        run(ctx, request, new_job_id()).await;
        let out = events.lock().unwrap().clone();
        out
    }

    /// The text of the first user prompt of the only job of the workspace.
    fn first_prompt(setup: &Setup) -> String {
        let job = std::fs::read_dir(setup.ws.dot_dir().join("jobs"))
            .unwrap()
            .next()
            .unwrap()
            .unwrap()
            .path();
        std::fs::read_to_string(job.join("user-1.md")).unwrap()
    }

    fn ok_report() -> Value {
        json!({
            "ok": true,
            "issues": [{ "check": "packet-size", "severity": "warning" }],
            "stats": { "samples": 3 }
        })
    }

    fn failing_report() -> Value {
        json!({
            "ok": false,
            "issues": [{
                "check": "text-overlap",
                "severity": "error",
                "scene": "v",
                "a": { "selector": ".v-x", "text": "one", "box": [1, 2, 3, 4] },
                "b": { "selector": ".v-y", "text": "two", "box": [2, 2, 3, 4] },
                "hint": "Move one label.",
                "count": 7
            }]
        })
    }

    const GOOD: &[(&str, &str)] = &[
        ("src/plant.js", PLANT),
        ("src/visual.json", VISUAL),
        ("model.json", MODEL),
        ("progress.json", r#"{"phase":"done"}"#),
    ];

    #[tokio::test]
    async fn a_good_first_turn_is_built_checked_and_committed() {
        let s = setup(GOOD, &[]);
        let events = run_job(&s, vec![ok_report()], 3).await;
        let Some(JobEvent::Result {
            artifact_id,
            version,
            passed,
            errors,
            warnings,
        }) = events.last().cloned()
        else {
            panic!("{events:?}")
        };
        // One warning from the self-test and one from the reference to a line
        // that does not exist.
        assert_eq!((version, passed, errors, warnings), (1, true, 0, 2));
        assert!(matches!(
            events.first(),
            Some(JobEvent::Started { version: 1, .. })
        ));
        assert!(events.iter().any(|e| matches!(
            e,
            JobEvent::Guard { violations } if violations.is_empty()
        )));
        assert!(events.iter().any(|e| matches!(
            e,
            JobEvent::Log { level: LogLevel::Tool, text }
                if text == "Read src/handler.go"
        )));

        let listed = artifacts::list_checked(&s.ws);
        assert_eq!(listed.len(), 1);
        assert_eq!(
            (listed[0].title.as_str(), listed[0].stale),
            ("Handler · queueing an order", false)
        );
        // The agent's recorded companion is a source too, so changing it makes
        // the visual stale.
        assert_eq!(listed[0].sources, vec!["src/handler.go", "src/store.go"]);
        let detail = artifacts::detail(&s.ws, &artifact_id, None).unwrap();
        assert_eq!(detail.manifest.instructions, "Show the queue");
        assert_eq!(detail.manifest.agent.session_id.as_deref(), Some("sess-1"));
        assert_eq!(detail.manifest.cost_usd, Some(0.11));
        assert!(artifacts::read_page(&s.ws, &artifact_id, 1)
            .unwrap()
            .contains("CJ.boot({\"visual\":"));
        assert!(detail.validation.unwrap()["build"]
            .as_array()
            .unwrap()
            .iter()
            .any(|p| p["check"] == "refs"));

        // The prompt the agent got names its folders and carries the user's
        // instructions.
        let jobs = std::fs::read_dir(s.ws.dot_dir().join("jobs"))
            .unwrap()
            .next()
            .unwrap()
            .unwrap()
            .path();
        let user = std::fs::read_to_string(jobs.join("user-1.md")).unwrap();
        assert!(
            user.contains("Show the queue")
                && user.contains(".codjiva/artifacts/")
        );
        assert!(
            jobs.join("reference/film/plant.js").exists()
                && jobs.join("schemas/visual.schema.json").exists()
        );
    }

    #[tokio::test]
    async fn a_job_for_a_part_of_a_file_makes_an_artifact_of_that_part() {
        let s = setup(GOOD, &[]);
        let picked =
            scope::for_selection(&s.ws, "src/handler.go", 3, 5, &[]).unwrap();
        assert!(picked.exact);
        let request = JobRequest {
            kind: JobKind::Visualise,
            subject: vec!["src/handler.go".into()],
            scope: picked.symbol,
            ..JobRequest::default()
        };
        let events =
            run_request(&s, request.clone(), vec![ok_report()], 3).await;
        let Some(JobEvent::Result { artifact_id, .. }) = events.last().cloned()
        else {
            panic!("{events:?}")
        };
        assert_ne!(
            artifact_id,
            artifacts::artifact_id(ArtifactKind::Visual, &request.subject)
        );
        assert!(artifact_id.contains("-submit-"), "{artifact_id}");
        let manifest =
            artifacts::read_manifest(&s.ws, &artifact_id, 1).unwrap();
        let recorded = manifest.scope.unwrap();
        assert_eq!(recorded.symbol.as_deref(), Some("Submit"));
        assert_eq!((recorded.start_line, recorded.end_line), (3, 5));
        let prompt = first_prompt(&s);
        assert!(
            prompt.contains(
                "Draw only a part of that file: lines 3–5, the definition \
                 `Submit`."
            ),
            "{prompt}"
        );
        assert!(!prompt.contains("{{"));

        // A line outside the part changes: the version is not stale. Then
        // the part changes: it is.
        let file = s.ws.root().join("src/handler.go");
        let code = std::fs::read_to_string(&file).unwrap();
        std::fs::write(&file, format!("// orders\n{code}")).unwrap();
        assert!(!artifacts::list_checked(&s.ws)[0].stale);
        std::fs::write(&file, code.replace("queue()", "queue(1)")).unwrap();
        assert!(artifacts::list_checked(&s.ws)[0].stale);

        // A second job for the same part adds a version to the same
        // artifact, and records the part as it is now.
        let events =
            run_request(&s, request.clone(), vec![ok_report()], 3).await;
        assert!(matches!(
            events.last(),
            Some(JobEvent::Result { artifact_id: again, version: 2, .. })
                if *again == artifact_id
        ));
        assert!(!artifacts::list_checked(&s.ws)[0].stale);

        // A selection that is no longer in the file is refused.
        let mut gone = request;
        gone.scope.as_mut().unwrap().symbol = Some("Removed".into());
        let events = run_request(&s, gone, vec![ok_report()], 3).await;
        assert!(matches!(
            events.last(),
            Some(JobEvent::Failed { code, .. }) if code == "scope_lost"
        ));
    }

    /// Saves a discussion with one question and one answer about the file
    /// `src/handler.go`. `session` is the conversation the discussion would
    /// continue with the agent `replay`. Returns the discussion's id.
    fn saved_thread(setup: &Setup, session: Option<&str>) -> String {
        let message = |role, text: &str| threads::Message {
            role,
            text: text.into(),
            created_at: "2026-11-26T10:00:00Z".into(),
            author: String::new(),
            model: None,
            about: None,
            refs: Vec::new(),
            notes: Vec::new(),
        };
        let thread = threads::Thread {
            change: None,
            excerpt: None,
            schema_version: threads::SCHEMA_VERSION,
            id: "t1-0".into(),
            title: "Why is the order queued?".into(),
            path: "src/handler.go".into(),
            scope: None,
            artifact_id: Some("visual-x".into()),
            created_at: "2026-11-26T10:00:00Z".into(),
            updated_at: "2026-11-26T10:00:00Z".into(),
            session: session.map(|id| threads::Session {
                agent: "replay".into(),
                session_id: id.into(),
            }),
            messages: vec![
                message(threads::Role::User, "Why is the order queued?"),
                message(threads::Role::Agent, "So that Submit returns fast."),
            ],
        };
        util::write_json(
            &threads::threads_dir(&setup.ws).join("t1-0.json"),
            &thread,
        )
        .unwrap();
        thread.id
    }

    #[tokio::test]
    async fn a_job_from_a_discussion_gets_its_text_or_continues_its_conversation(
    ) {
        // The discussion has no conversation to continue, so the prompt
        // holds its text.
        let s = setup(GOOD, &[]);
        let thread = saved_thread(&s, None);
        let request = JobRequest {
            kind: JobKind::Visualise,
            subject: vec!["src/handler.go".into()],
            thread: Some(thread.clone()),
            ..JobRequest::default()
        };
        let events =
            run_request(&s, request.clone(), vec![ok_report()], 3).await;
        assert!(matches!(events.last(), Some(JobEvent::Result { .. })));
        let prompt = first_prompt(&s);
        assert!(prompt.contains("This job follows a discussion between"));
        assert!(prompt.contains(
            "User: Why is the order queued?\n\nAgent: So that Submit returns \
             fast."
        ));
        // The next question of the discussion continues the conversation
        // that made the version.
        let after = threads::read(&s.ws, &thread).unwrap();
        assert_eq!(after.session.unwrap().session_id, "sess-1");

        // The discussion has a conversation, so the prompt only refers to
        // it.
        let s = setup(GOOD, &[]);
        saved_thread(&s, Some("earlier"));
        let events = run_request(&s, request, vec![ok_report()], 3).await;
        assert!(matches!(events.last(), Some(JobEvent::Result { .. })));
        let prompt = first_prompt(&s);
        assert!(prompt.contains("This job follows our discussion above."));
        assert!(!prompt.contains("Why is the order queued?"));
    }

    #[tokio::test]
    async fn a_version_is_built_again_without_an_agent() {
        let s = setup(GOOD, &[]);
        let events = run_job(&s, vec![ok_report()], 3).await;
        let Some(JobEvent::Result { artifact_id, .. }) = events.last().cloned()
        else {
            panic!("{events:?}")
        };
        let passing = ScriptedValidator {
            reports: Mutex::new(vec![ok_report()]),
        };
        let made = rebuild(&s.ws, &passing, &artifact_id, 1).await.unwrap();
        assert_eq!(made, 2);
        let old = artifacts::read_manifest(&s.ws, &artifact_id, 1).unwrap();
        let new = artifacts::read_manifest(&s.ws, &artifact_id, 2).unwrap();
        assert_eq!(new.parent, Some(1));
        assert_eq!(new.runtime_version, codjiva_build::RUNTIME_VERSION);
        assert_eq!(new.agent, old.agent);
        assert_eq!(new.sources, old.sources);
        assert_eq!(new.instructions, old.instructions);
        assert_eq!((new.cost_usd, new.feedback.as_deref()), (None, None));
        assert_eq!(artifacts::list_checked(&s.ws)[0].current_version, 2);
        let dir = artifacts::version_dir(&s.ws, &artifact_id, 2).unwrap();
        assert!(dir.join("index.html").is_file());
        assert!(dir.join("src/plant.js").is_file());
        assert!(dir.join("model.json").is_file());
        assert!(dir.join("validation.json").is_file());

        // A page that no longer passes its checks is not kept.
        let failing = ScriptedValidator {
            reports: Mutex::new(vec![failing_report()]),
        };
        let error =
            rebuild(&s.ws, &failing, &artifact_id, 2).await.unwrap_err();
        assert_eq!(error.code, "rebuild_failed");
        assert!(!artifacts::version_dir(&s.ws, &artifact_id, 3)
            .unwrap()
            .exists());
        assert_eq!(artifacts::list_checked(&s.ws)[0].current_version, 2);
        assert_eq!(
            rebuild(&s.ws, &passing, &artifact_id, 9)
                .await
                .unwrap_err()
                .code,
            "not_found"
        );
    }

    /// One streamed reply in the Chat Completions format that makes the given
    /// tool calls.
    fn tool_calls_reply(
        calls: &[(&str, Value)],
    ) -> crate::agents::api::testing::Canned {
        let fragments: Vec<Value> = calls
            .iter()
            .enumerate()
            .map(|(index, (name, input))| {
                json!({
                    "index": index,
                    "id": format!("call_{index}"),
                    "type": "function",
                    "function": {
                        "name": name,
                        "arguments": input.to_string()
                    }
                })
            })
            .collect();
        crate::agents::api::testing::Canned::sse_with_done(&[
            json!({
                "model": "served-model",
                "choices": [{
                    "index": 0,
                    "delta": { "tool_calls": fragments },
                    "finish_reason": "tool_calls"
                }]
            }),
            json!({
                "choices": [],
                "usage": { "prompt_tokens": 1000, "completion_tokens": 200 }
            }),
        ])
    }

    /// A whole job in API-key mode against a local stand-in for the provider:
    /// the model reads the file, writes the artifact through tool calls and
    /// finishes; the self-test fails once; the fix turn continues the same
    /// conversation.
    #[tokio::test]
    async fn an_api_provider_runs_a_job_and_its_fix_turn_in_one_conversation() {
        use crate::agents::api::backend::ApiBackend;
        use crate::agents::api::openai::OpenAi;
        use crate::agents::api::testing::MockServer;
        use crate::agents::AgentInfo;

        let s = setup(&[], &[]);
        let id = artifacts::artifact_id(
            ArtifactKind::Visual,
            &["src/handler.go".to_string()],
        );
        let v1 = format!(".codjiva/artifacts/{id}/v1");
        let write = |file: &str, content: &str| {
            (
                "write_file",
                json!({ "path": format!("{v1}/{file}"), "content": content }),
            )
        };
        let server = MockServer::start(vec![
            tool_calls_reply(&[
                ("read_file", json!({ "path": "src/handler.go" })),
                (
                    "write_file",
                    json!({ "path": "src/handler.go", "content": "hijacked" }),
                ),
            ]),
            tool_calls_reply(&[
                write("model.json", MODEL),
                write("src/plant.js", PLANT),
                write("src/visual.json", VISUAL),
            ]),
            tool_calls_reply(&[(
                "finish",
                json!({ "summary": "Drew the handler." }),
            )]),
            tool_calls_reply(&[
                write("src/visual.json", VISUAL),
                ("finish", json!({ "summary": "Moved the label." })),
            ]),
        ])
        .await;
        let info = AgentInfo {
            id: "api-compatible".into(),
            name: "Test endpoint".into(),
            kind: "api".into(),
            path: None,
            version: Some("asked-model".into()),
            ok: true,
            note: String::new(),
            supports_resume: true,
            reads_git: false,
            verified: true,
            default_model: None,
            quick_model: None,
            limits: String::new(),
            plain_args: Vec::new(),
            plain_note: String::new(),
        };
        let provider = Arc::new(
            OpenAi::new(
                "the endpoint",
                "sk-secret-value-123".into(),
                "asked-model".into(),
                Some(server.url.clone()),
            )
            .unwrap(),
        );

        let events = Arc::new(Mutex::new(Vec::new()));
        let sink = Arc::clone(&events);
        let ctx = JobContext {
            workspace: Arc::clone(&s.ws),
            backend: Arc::new(ApiBackend::new(info, provider)),
            validator: Arc::new(ScriptedValidator {
                reports: Mutex::new(vec![failing_report(), ok_report()]),
            }),
            cancel: CancellationToken::new(),
            emit: Arc::new(move |e| sink.lock().unwrap().push(e)),
            model: None,
            effort: None,
            max_budget_usd: None,
            max_fix_iterations: 3,
            agent_customizations: false,
        };
        let request = JobRequest {
            kind: JobKind::Visualise,
            subject: vec!["src/handler.go".into()],
            ..JobRequest::default()
        };
        run(ctx, request, new_job_id()).await;
        let events = events.lock().unwrap().clone();

        assert!(
            matches!(
                events.last(),
                Some(JobEvent::Result {
                    passed: true,
                    version: 1,
                    ..
                })
            ),
            "{:?}",
            events.last()
        );
        assert!(
            events.iter().any(|e| matches!(
                e,
                JobEvent::Guard { violations } if violations.is_empty()
            )),
            "the refused write left the source alone"
        );
        assert_eq!(
            std::fs::read_to_string(s.ws.root().join("src/handler.go"))
                .unwrap(),
            "package orders\n\nfunc Submit() {\n\tqueue()\n}\n"
        );
        assert!(events.iter().any(|e| matches!(
            e,
            JobEvent::Log { level: LogLevel::Tool, text }
                if text == "Read src/handler.go"
        )));
        let manifest = artifacts::detail(&s.ws, &id, None).unwrap().manifest;
        assert_eq!(
            (
                manifest.agent.kind.as_str(),
                manifest.agent.model.as_deref(),
                manifest.validation.iterations
            ),
            ("api-compatible", Some("served-model"), 1)
        );

        let requests = server.recorded();
        assert_eq!(requests.len(), 4);
        // The model was told that its write outside the artifact folder was
        // refused.
        let refused = requests[1].body["messages"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|m| m["role"] == "tool")
            .nth(1)
            .unwrap()["content"]
            .as_str()
            .unwrap()
            .to_string();
        assert!(
            refused.starts_with("ERROR: ")
                && refused.contains("You may only write inside"),
            "{refused}"
        );
        // The fix turn is the same conversation: the first turn's messages, the
        // result owed for the earlier `finish` call, and then the report.
        let fix = requests[3].body["messages"].as_array().unwrap();
        assert_eq!(fix[0]["role"], "system");
        assert!(fix[1]["content"]
            .as_str()
            .unwrap()
            .contains("src/handler.go"));
        let last = fix.last().unwrap();
        assert!(
            last["role"] == "user"
                && last["content"]
                    .as_str()
                    .unwrap()
                    .contains("Move one label."),
            "{last}"
        );
        assert_eq!(fix[fix.len() - 2]["role"], "tool");

        // The key went to the provider and nowhere else: not into any file of
        // the workspace and not into anything the job reported.
        assert_eq!(
            requests[0].header("authorization"),
            Some("Bearer sk-secret-value-123")
        );
        for entry in ignore::WalkBuilder::new(s.ws.root())
            .hidden(false)
            .git_ignore(false)
            .build()
            .flatten()
        {
            if entry.file_type().is_some_and(|t| t.is_file()) {
                let bytes = std::fs::read(entry.path()).unwrap();
                assert!(
                    !String::from_utf8_lossy(&bytes)
                        .contains("sk-secret-value-123"),
                    "{} holds the key",
                    entry.path().display()
                );
            }
        }
        assert!(!format!("{events:?}").contains("sk-secret-value-123"));
    }

    #[tokio::test]
    async fn a_failed_self_test_is_sent_back_with_its_report_and_the_fix_is_accepted(
    ) {
        let s = setup(GOOD, GOOD);
        let events = run_job(&s, vec![failing_report(), ok_report()], 3).await;
        assert!(
            matches!(
                events.last(),
                Some(JobEvent::Result {
                    passed: true,
                    version: 1,
                    ..
                })
            ),
            "{:?}",
            events.last()
        );
        let iterations: Vec<u32> = events
            .iter()
            .filter_map(|e| {
                if let JobEvent::Validation { iteration, .. } = e {
                    Some(*iteration)
                } else {
                    None
                }
            })
            .collect();
        assert_eq!(iterations, vec![0, 1]);
        assert!(events.iter().any(
            |e| matches!(e, JobEvent::Phase { phase, .. } if phase == "fixing")
        ));
        let jobs = std::fs::read_dir(s.ws.dot_dir().join("jobs"))
            .unwrap()
            .next()
            .unwrap()
            .unwrap()
            .path();
        let fix = std::fs::read_to_string(jobs.join("user-2.md")).unwrap();
        assert!(
            fix.contains("round 1 of 3")
                && fix.contains("\"selector\":\".v-x\"")
                && fix.contains("Move one label."),
            "{fix}"
        );
        assert!(
            !fix.contains("\"count\""),
            "counters are not part of what the agent needs"
        );
        let manifest = artifacts::detail(
            &s.ws,
            &artifacts::list_checked(&s.ws)[0].id,
            None,
        )
        .unwrap()
        .manifest;
        assert_eq!(manifest.validation.iterations, 1);
        // Both turns' costs are added up.
        assert_eq!(manifest.cost_usd, Some(0.11 + 0.12));
    }

    #[tokio::test]
    async fn a_version_that_still_fails_after_the_last_round_is_kept_with_its_issues(
    ) {
        let s = setup(GOOD, GOOD);
        let events = run_job(&s, vec![failing_report()], 1).await;
        assert!(
            matches!(
                events.last(),
                Some(JobEvent::Result {
                    passed: false,
                    errors: 1,
                    ..
                })
            ),
            "{:?}",
            events.last()
        );
        let listed = artifacts::list_checked(&s.ws);
        assert_eq!(
            (listed[0].versions[0].passed, listed[0].versions[0].errors),
            (false, 1)
        );
    }

    /// The report of a page that threw while it was drawn. The self-test could
    /// not measure the page, so the report has no layout issue.
    fn exception_report() -> Value {
        json!({
            "ok": false,
            "issues": [{
                "check": "exception",
                "severity": "error",
                "message": "q is not a function",
                "hint": "Fix the error so the artifact can be drawn."
            }]
        })
    }

    /// The `iteration` of every `Validation` event, in order.
    fn validated_rounds(events: &[JobEvent]) -> Vec<u32> {
        events
            .iter()
            .filter_map(|e| match e {
                JobEvent::Validation { iteration, .. } => Some(*iteration),
                _ => None,
            })
            .collect()
    }

    #[tokio::test]
    async fn a_round_that_only_repairs_an_exception_is_not_counted_towards_the_limit(
    ) {
        // The limit is one round. The first report has only an exception, so
        // the round after it is not counted, and the layout error of the second
        // report still gets its one round.
        let s = setup(GOOD, GOOD);
        let events = run_job(
            &s,
            vec![exception_report(), failing_report(), ok_report()],
            1,
        )
        .await;
        assert!(
            matches!(
                events.last(),
                Some(JobEvent::Result { passed: true, .. })
            ),
            "{:?}",
            events.last()
        );
        assert_eq!(validated_rounds(&events), vec![0, 1, 2]);
        let jobs = std::fs::read_dir(s.ws.dot_dir().join("jobs"))
            .unwrap()
            .next()
            .unwrap()
            .unwrap()
            .path();
        let first = std::fs::read_to_string(jobs.join("user-2.md")).unwrap();
        let second = std::fs::read_to_string(jobs.join("user-3.md")).unwrap();
        assert!(first.contains("round 1 of 2"), "{first}");
        assert!(second.contains("round 2 of 2"), "{second}");
        let manifest = artifacts::detail(
            &s.ws,
            &artifacts::list_checked(&s.ws)[0].id,
            None,
        )
        .unwrap()
        .manifest;
        assert_eq!(manifest.validation.iterations, 2);
    }

    #[tokio::test]
    async fn only_one_round_of_a_job_is_not_counted_and_none_when_the_limit_is_zero(
    ) {
        // Every report has only an exception. With a limit of one round the
        // job makes the round that is not counted and the one counted round.
        let s = setup(GOOD, GOOD);
        let events = run_job(&s, vec![exception_report()], 1).await;
        assert_eq!(validated_rounds(&events), vec![0, 1, 2]);
        assert!(
            matches!(
                events.last(),
                Some(JobEvent::Result { passed: false, .. })
            ),
            "{:?}",
            events.last()
        );

        // A limit of zero means no fix round at all.
        let s = setup(GOOD, GOOD);
        let events = run_job(&s, vec![exception_report()], 0).await;
        assert_eq!(validated_rounds(&events), vec![0]);
    }

    #[test]
    fn a_report_counts_as_build_or_exception_only_when_it_has_no_other_error() {
        let build_error = json!({
            "check": "schema", "severity": "error", "file": "model.json",
            "line": null, "message": "bad id"
        });
        let exception = exception_report()["issues"][0].clone();
        let overlap = failing_report()["issues"][0].clone();
        let warning = json!({ "check": "packet-size", "severity": "warning" });

        assert!(only_build_or_exception_errors(
            &json!({ "build": [build_error], "issues": [] })
        ));
        assert!(only_build_or_exception_errors(
            &json!({ "build": [build_error], "issues": [exception, warning] })
        ));
        assert!(!only_build_or_exception_errors(
            &json!({ "build": [build_error], "issues": [exception, overlap] })
        ));
        assert!(!only_build_or_exception_errors(
            &json!({ "build": [], "issues": [overlap] })
        ));
        assert!(
            !only_build_or_exception_errors(
                &json!({ "build": [], "issues": [warning] })
            ),
            "a report without errors needs no fix round"
        );
    }

    #[test]
    fn the_fix_prompt_carries_the_world_boxes_the_overlap_and_the_source() {
        let report = json!({
            "build": [],
            "issues": [{
                "check": "text-overlap",
                "severity": "error",
                "scene": "v",
                "t": 0,
                "a": {
                    "selector": ".v-gauge-l0",
                    "text": "maxBatch 64",
                    "box": [1250.2, 720.1, 100.9, 17.6],
                    "world": [1301, 706, 118.8, 20.7],
                    "drawnBy": "CJ.gaugeBar(c('gauge'), ...)",
                    "move": "Change `ticks[0].dx`."
                },
                "b": {
                    "selector": "div.pl:nth-child(9)",
                    "text": "len(batch)",
                    "box": [1164, 724.4, 91.8, 17.6],
                    "world": [1200, 711, 108, 20.7]
                },
                "overlap": [7, 16],
                "hint": "These two labels overlap.",
                "count": 3
            }]
        });
        let text = report_for_agent(&report);
        for part in [
            "\"world\":[1301,706,118.8,20.7]",
            "\"world\":[1200,711,108,20.7]",
            "\"overlap\":[7,16]",
            "\"drawnBy\":\"CJ.gaugeBar(c('gauge'), ...)\"",
            "\"move\":\"Change `ticks[0].dx`.\"",
        ] {
            assert!(text.contains(part), "{part} is missing from: {text}");
        }
        assert!(!text.contains("\"count\""), "{text}");
    }

    #[tokio::test]
    async fn a_build_error_goes_to_a_fix_round_and_an_unbuildable_result_fails_cleanly(
    ) {
        let bad_plant: &[(&str, &str)] = &[
            ("src/plant.js", "CJ.definePlant({});\nfetch('/x');"),
            ("src/visual.json", VISUAL),
            ("model.json", MODEL),
        ];
        let s = setup(bad_plant, GOOD);
        let events = run_job(&s, vec![ok_report()], 3).await;
        assert!(
            matches!(
                events.last(),
                Some(JobEvent::Result { passed: true, .. })
            ),
            "{:?}",
            events.last()
        );
        let jobs = std::fs::read_dir(s.ws.dot_dir().join("jobs"))
            .unwrap()
            .next()
            .unwrap()
            .unwrap()
            .path();
        let fix = std::fs::read_to_string(jobs.join("user-2.md")).unwrap();
        assert!(
            fix.contains("[build · forbidden-token] plant.js:2"),
            "{fix}"
        );

        let s = setup(bad_plant, &[]);
        let events = run_job(&s, vec![ok_report()], 1).await;
        let Some(JobEvent::Failed { code, message }) = events.last() else {
            panic!("{events:?}")
        };
        assert_eq!(code, "build_failed");
        assert!(message.contains("fetch"), "{message}");
        assert!(artifacts::list_checked(&s.ws).is_empty());
        assert_eq!(
            artifacts::next_version(
                &s.ws,
                &artifacts::artifact_id(
                    ArtifactKind::Visual,
                    &["src/handler.go".into()]
                )
            )
            .unwrap(),
            1,
            "the failed version folder was removed"
        );
    }

    #[tokio::test]
    async fn a_missing_analysis_is_an_error_the_agent_must_fix() {
        let without_model: &[(&str, &str)] =
            &[("src/plant.js", PLANT), ("src/visual.json", VISUAL)];
        let s = setup(without_model, GOOD);
        let events = run_job(&s, vec![ok_report()], 3).await;
        assert!(matches!(
            events.last(),
            Some(JobEvent::Result { passed: true, .. })
        ));
        let first = events
            .iter()
            .find_map(|e| {
                if let JobEvent::Validation {
                    report,
                    iteration: 0,
                } = e
                {
                    Some(report.clone())
                } else {
                    None
                }
            })
            .unwrap();
        assert_eq!(first["ok"], false);
        assert!(
            first["build"]
                .as_array()
                .unwrap()
                .iter()
                .any(|p| p["file"] == "model.json"
                    && p["check"] == "missing-file")
        );
    }

    /// A recording of one turn that writes the given files, and nothing else.
    fn recording(dir: &Path, name: &str, files: &[(&str, &str)]) -> PathBuf {
        let turn = dir.join(name).join("turn-1");
        std::fs::create_dir_all(turn.join("files")).unwrap();
        std::fs::write(turn.join("stdout.jsonl"), r#"{"type":"system","subtype":"init","session_id":"sess-9","model":"test-model"}"#).unwrap();
        for (path, content) in files {
            let file = turn.join("files").join(path);
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(file, content).unwrap();
        }
        dir.join(name)
    }

    async fn run_with(
        ws: &Arc<Workspace>,
        backend: Arc<dyn Backend>,
        reports: Vec<Value>,
        request: JobRequest,
    ) -> Vec<JobEvent> {
        let events = Arc::new(Mutex::new(Vec::new()));
        let sink = Arc::clone(&events);
        let ctx = JobContext {
            workspace: Arc::clone(ws),
            backend,
            validator: Arc::new(ScriptedValidator {
                reports: Mutex::new(reports),
            }),
            cancel: CancellationToken::new(),
            emit: Arc::new(move |e| sink.lock().unwrap().push(e)),
            model: None,
            effort: None,
            max_budget_usd: None,
            max_fix_iterations: 3,
            agent_customizations: false,
        };
        run(ctx, request, new_job_id()).await;
        let out = events.lock().unwrap().clone();
        out
    }

    /// The sources of a small step-through of `src/handler.go`: one state,
    /// one transition from that state to itself, and a step function that
    /// takes it once for every character of the input.
    const STEP_PLANT: &str = "CJ.definePlant({ draw({ c, extraSvg, \
                              extraHtml }) { const s = CJ.state(c('h'), 300, \
                              400, 220, 70, 'Queueing'); const e = \
                              CJ.edge(c('again'), 'M350 400 V360 H470 V400', \
                              { label: 'an order' }); return '<svg \
                              class=\"art\" viewBox=\"0 0 1920 1080\">' + \
                              CJ.grid(c('grid')) + e.svg + s.svg + extraSvg \
                              + '</svg>' + e.html + s.html + extraHtml; }, \
                              nodes: [], ports: [] });";
    const STEP_SIM: &str = "CJ.defineSim({ init() { return { p: 0 }; }, \
                            step(m, input) { if (m.p >= input.length) return \
                            null; m.p++; return { state: 'h', edge: 'again', \
                            at: m.p - 1, does: ['queue()'], note: 'One order \
                            is queued.', ref: 'src/handler.go:4' }; }, \
                            vars(m) { return { p: m.p }; }, outputs(m) { \
                            return { queued: m.p }; } });";
    const STEP_VISUAL: &str = r#"{"schemaVersion":1,"title":"Submit · one order at a time","camera":{"cx":960,"cy":560,"z":1},
        "nodes":[{"id":"h","label":"Queueing","role":"Queues every order","refs":[{"path":"src/handler.go","line":3,"end":5}],"select":["h"],
          "inputs":["o: the order"],"outputs":["queue()"],"transitions":[{"when":"an order","to":"h"}],
          "edgeCases":[{"text":"An order is queued without being checked.","example":"oo","refs":[{"path":"src/handler.go","line":4}]}]}],
        "stepper":{"input":{"label":"Orders"},"presets":[{"label":"Two orders","input":"oo","expect":{"queued":2}}],
          "edges":[{"id":"again","from":"h","to":"h","when":"an order","select":["again"],"ref":"src/handler.go:4"}],
          "variables":[{"name":"p"}],"outputs":[{"name":"queued"}]}}"#;

    fn stepthrough(subject: &str) -> JobRequest {
        JobRequest {
            kind: JobKind::Stepthrough,
            subject: vec![subject.into()],
            ..JobRequest::default()
        }
    }

    #[tokio::test]
    async fn a_step_through_job_builds_a_visual_that_carries_its_step_function()
    {
        let s = setup(GOOD, &[]);
        let dir = s._dir.path();
        let recorded = recording(
            dir,
            "steps",
            &[
                ("src/plant.js", STEP_PLANT),
                ("src/visual.json", STEP_VISUAL),
                ("src/sim.js", STEP_SIM),
                ("model.json", MODEL),
            ],
        );
        // The self-test of a step-through lists the code references of its
        // steps. One of these names a line the file does not have.
        let report = json!({
            "ok": true,
            "issues": [],
            "stats": { "simRefs": ["src/handler.go:4", "src/handler.go:40"] }
        });
        let events = run_with(
            &s.ws,
            Arc::new(ReplayBackend::new(&recorded, Duration::ZERO)),
            vec![report],
            stepthrough("src/handler.go"),
        )
        .await;
        let Some(JobEvent::Result {
            artifact_id,
            passed,
            errors,
            ..
        }) = events.last().cloned()
        else {
            panic!("{events:?}")
        };
        assert!(passed && errors == 0, "{events:?}");
        assert!(artifact_id.starts_with("stepthrough-src_handler_go-"));

        let detail = artifacts::detail(&s.ws, &artifact_id, None).unwrap();
        assert_eq!(detail.manifest.kind, ArtifactKind::Stepthrough);
        // The definition the interface reads is the visual.json, with the
        // detail of its node and its stepper.
        let definition = detail.definition.unwrap();
        assert_eq!(definition["stepper"]["presets"][0]["input"], "oo");
        assert_eq!(definition["nodes"][0]["edgeCases"][0]["example"], "oo");
        let page = artifacts::read_page(&s.ws, &artifact_id, 1).unwrap();
        assert!(page.contains("CJ.__file(\"sim.js\""));
        assert!(page.contains("\"stepper\":{"));
        // The reference to line 40 is a warning on sim.js.
        let build = detail.validation.unwrap()["build"].clone();
        assert!(
            build.as_array().unwrap().iter().any(|p| {
                p["check"] == "refs"
                    && p["file"] == "sim.js"
                    && p["message"]
                        .as_str()
                        .unwrap()
                        .contains("src/handler.go:40")
            }),
            "{build}"
        );

        // The agent was given the guide for a step-through, and the worked
        // example to read.
        let job = std::fs::read_dir(s.ws.dot_dir().join("jobs"))
            .unwrap()
            .next()
            .unwrap()
            .unwrap()
            .path();
        let system = std::fs::read_to_string(job.join("system.md")).unwrap();
        assert!(system.contains("# Job: Step through"));
        assert!(system.contains("CJ.defineSim"));
        let user = std::fs::read_to_string(job.join("user-1.md")).unwrap();
        assert!(user.contains("reference/stepthrough/"), "{user}");
        assert!(job.join("reference/stepthrough/sim.js").exists());

        // The visual and the step-through of one file are two artifacts.
        assert_ne!(
            artifact_id,
            artifacts::artifact_id(
                ArtifactKind::Visual,
                &["src/handler.go".into()]
            )
        );
    }

    #[tokio::test]
    async fn a_step_through_without_a_stepper_is_sent_back_to_the_agent() {
        let s = setup(GOOD, &[]);
        let dir = s._dir.path();
        // The first turn writes a plain visual. The second adds the stepper
        // and the step function.
        let recorded = recording(dir, "nostepper", GOOD);
        let second = recorded.join("turn-2");
        std::fs::create_dir_all(second.join("files/src")).unwrap();
        std::fs::write(
            second.join("stdout.jsonl"),
            r#"{"type":"system","subtype":"init","session_id":"sess-9","model":"test-model"}"#,
        )
        .unwrap();
        for (path, content) in [
            ("src/plant.js", STEP_PLANT),
            ("src/visual.json", STEP_VISUAL),
            ("src/sim.js", STEP_SIM),
        ] {
            std::fs::write(second.join("files").join(path), content).unwrap();
        }
        let events = run_with(
            &s.ws,
            Arc::new(ReplayBackend::new(&recorded, Duration::ZERO)),
            vec![ok_report()],
            stepthrough("src/handler.go"),
        )
        .await;
        assert!(
            matches!(
                events.last(),
                Some(JobEvent::Result { passed: true, .. })
            ),
            "{events:?}"
        );
        let job = std::fs::read_dir(s.ws.dot_dir().join("jobs"))
            .unwrap()
            .next()
            .unwrap()
            .unwrap()
            .path();
        let fix = std::fs::read_to_string(job.join("user-2.md")).unwrap();
        assert!(fix.contains("visual.json has no \"stepper\""), "{fix}");

        // A step-through runs the code of one file, so a folder is refused.
        let refused = run_with(
            &s.ws,
            Arc::new(ReplayBackend::new(&recorded, Duration::ZERO)),
            vec![ok_report()],
            stepthrough("src/"),
        )
        .await;
        assert!(
            matches!(
                refused.last(),
                Some(JobEvent::Failed { message, .. })
                    if message.contains("one file")
            ),
            "{refused:?}"
        );
    }

    #[test]
    fn an_edge_case_must_point_at_a_real_line_of_the_workspace() {
        let dir = tempfile::tempdir().unwrap();
        let write = |rel: &str, text: &str| {
            let path = dir.path().join(rel);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, text).unwrap();
        };
        write("src/handler.go", "package a\nvar x = 1\nvar y = 2\n");
        let ws = Workspace::open(dir.path()).unwrap();
        let version = dir.path().join("version");
        let case = |path: &str, line: u32| {
            let refs = json!([{ "path": path, "line": line }]);
            json!({ "text": "x is never reset.", "refs": refs })
        };
        let visual = json!({ "nodes": [
            { "id": "a", "edgeCases": [case("src/handler.go", 2)] },
            { "id": "b", "edgeCases": [
                case("src/handler.go", 9),
                case("src/gone.go", 1),
            ]},
            { "id": "c" },
        ]});
        write("version/src/visual.json", &visual.to_string());
        let found = check_edge_cases(&ws, &version, false);
        assert_eq!(found.len(), 2, "{found:?}");
        assert!(found.iter().all(|d| {
            d.check == "edge-case-refs"
                && d.severity == Severity::Error
                && d.file == "visual.json"
                && d.message.contains("node \"b\"")
        }));
        assert!(found[0].message.contains("src/handler.go:9"));
        assert!(found[1].message.contains("src/gone.go"));
        // A film has no nodes, so nothing is checked for one.
        assert!(check_edge_cases(&ws, &version, true).is_empty());

        // The references of a step-through's steps are warnings.
        let report = json!({ "stats": { "simRefs": [
            "src/handler.go:3", "src/handler.go:4", "nonsense",
        ]}});
        let found = check_sim_refs(&ws, &report);
        assert_eq!(found.len(), 2, "{found:?}");
        assert!(found.iter().all(|d| d.check == "refs"
            && d.severity == Severity::Warning
            && d.file == "sim.js"));
        assert!(check_sim_refs(&ws, &json!({})).is_empty());
    }

    /// A small schema view of `src/handler.go`: one type with one field,
    /// which a function writes.
    const SCHEMA_VIEW: &str = r#"{"schemaVersion":1,"view":"schema","title":"Handler · its data",
        "nodes":[{"id":"Order","label":"Order","kind":"struct","role":"One order","refs":[{"path":"src/handler.go","line":3,"end":5}],
          "fields":[{"name":"ID","type":"string","key":true}],
          "edgeCases":[{"text":"The ID is never checked.","refs":[{"path":"src/handler.go","line":4}]}]}],
        "relations":[],
        "uses":[{"node":"Order","field":"ID","by":"Submit","how":"writes","ref":"src/handler.go:4"}]}"#;
    const LANES_VIEW: &str = r#"{"schemaVersion":1,"view":"lanes","title":"Handler · who calls whom",
        "nodes":[{"id":"a","label":"client","kind":"client","role":"Submits"},{"id":"b","label":"Handler","kind":"service","role":"Queues"}],
        "scenarios":[{"id":"usual","label":"The usual run","steps":[{"from":"a","to":"b","label":"Submit()","kind":"call"}]}]}"#;

    fn view_request(view: &str, subject: &str) -> JobRequest {
        JobRequest {
            kind: JobKind::View,
            view: Some(view.into()),
            subject: vec![subject.into()],
            ..JobRequest::default()
        }
    }

    #[tokio::test]
    async fn a_view_job_builds_a_page_from_data_without_a_plant() {
        let s = setup(GOOD, &[]);
        let recorded = recording(
            s._dir.path(),
            "schema",
            &[("src/view.json", SCHEMA_VIEW), ("model.json", MODEL)],
        );
        let events = run_with(
            &s.ws,
            Arc::new(ReplayBackend::new(&recorded, Duration::ZERO)),
            vec![ok_report()],
            view_request("schema", "src/handler.go"),
        )
        .await;
        let Some(JobEvent::Result {
            artifact_id,
            passed: true,
            ..
        }) = events.last().cloned()
        else {
            panic!("{events:?}")
        };
        assert!(
            artifact_id.starts_with("schema-src_handler_go-"),
            "{artifact_id}"
        );
        let detail = artifacts::detail(&s.ws, &artifact_id, None).unwrap();
        assert_eq!(detail.manifest.kind, ArtifactKind::Schema);
        // What the interface reads as the definition is the view.json.
        let definition = detail.definition.unwrap();
        assert_eq!(definition["view"], "schema");
        assert_eq!(definition["nodes"][0]["fields"][0]["name"], "ID");
        let page = artifacts::read_page(&s.ws, &artifact_id, 1).unwrap();
        assert!(page.contains("CJ.boot({\"view\":"));
        assert!(!page.contains("CJ.__file(\"plant.js\""));

        // The agent got the guide all views share, the guide of this view,
        // its schema and its worked example.
        let job = std::fs::read_dir(s.ws.dot_dir().join("jobs"))
            .unwrap()
            .next()
            .unwrap()
            .unwrap()
            .path();
        let system = std::fs::read_to_string(job.join("system.md")).unwrap();
        assert!(system.contains("# Job: a view"));
        assert!(system.contains("## The schema view"));
        assert!(!system.contains("## The lanes view"));
        let user = std::fs::read_to_string(job.join("user-1.md")).unwrap();
        assert!(user.contains("Make the schema view"), "{user}");
        assert!(user.contains("reference/views/schema/"), "{user}");
        assert!(job.join("schemas/view-schema.schema.json").exists());
        assert!(job.join("reference/views/structure/sim.js").exists());
    }

    #[tokio::test]
    async fn a_view_of_the_wrong_kind_is_sent_back_and_its_edge_cases_are_checked(
    ) {
        let s = setup(GOOD, &[]);
        // The first turn writes a lanes view where a schema view was asked
        // for. The second writes the schema view, with an edge case that
        // names a line the file does not have. The third corrects the line.
        let recorded = recording(
            s._dir.path(),
            "wrong",
            &[("src/view.json", LANES_VIEW), ("model.json", MODEL)],
        );
        let bad_line =
            SCHEMA_VIEW.replace(r#""line":4}]}]}],"#, r#""line":40}]}]}],"#);
        assert_ne!(bad_line, SCHEMA_VIEW);
        for (turn, view) in [(2, bad_line.as_str()), (3, SCHEMA_VIEW)] {
            let dir = recorded.join(format!("turn-{turn}"));
            std::fs::create_dir_all(dir.join("files/src")).unwrap();
            std::fs::write(
                dir.join("stdout.jsonl"),
                r#"{"type":"system","subtype":"init","session_id":"sess-9","model":"test-model"}"#,
            )
            .unwrap();
            std::fs::write(dir.join("files/src/view.json"), view).unwrap();
        }
        let events = run_with(
            &s.ws,
            Arc::new(ReplayBackend::new(&recorded, Duration::ZERO)),
            vec![ok_report()],
            view_request("schema", "src/handler.go"),
        )
        .await;
        assert!(
            matches!(
                events.last(),
                Some(JobEvent::Result { passed: true, .. })
            ),
            "{events:?}"
        );
        let job = std::fs::read_dir(s.ws.dot_dir().join("jobs"))
            .unwrap()
            .next()
            .unwrap()
            .unwrap()
            .path();
        let second = std::fs::read_to_string(job.join("user-2.md")).unwrap();
        assert!(
            second.contains("this job makes the \"schema\" view"),
            "{second}"
        );
        let third = std::fs::read_to_string(job.join("user-3.md")).unwrap();
        assert!(third.contains("src/handler.go:40"), "{third}");
    }

    #[tokio::test]
    async fn a_map_needs_a_folder_and_the_other_views_a_file() {
        let s = setup(GOOD, &[]);
        let recorded = recording(
            s._dir.path(),
            "none",
            &[("src/view.json", SCHEMA_VIEW), ("model.json", MODEL)],
        );
        let refusal = |request: JobRequest| {
            let ws = Arc::clone(&s.ws);
            let recorded = recorded.clone();
            async move {
                let events = run_with(
                    &ws,
                    Arc::new(ReplayBackend::new(&recorded, Duration::ZERO)),
                    vec![ok_report()],
                    request,
                )
                .await;
                match events.last() {
                    Some(JobEvent::Failed { message, .. }) => message.clone(),
                    other => panic!("{other:?}"),
                }
            }
        };
        assert!(refusal(view_request("map", "src/handler.go"))
            .await
            .contains("A map shows a folder"));
        assert!(refusal(view_request("schema", "src/"))
            .await
            .contains("shows one file"));
        assert!(refusal(view_request("graph", "src/handler.go"))
            .await
            .contains("no view called \"graph\""));
    }

    const OUTLINE: &str = r#"{"schemaVersion":1,"title":"How an event moves","chapters":[{"id":"overview","title":"The assembly line","summary":"One event runs the main path.","beats":[{"what":"an event enters"}]},{"id":"flush","title":"7 · Flush","summary":"The batch is written.","beats":[{"what":"the crate leaves"}]}]}"#;

    #[tokio::test]
    async fn an_animate_job_makes_a_film_with_its_outline_and_chapters() {
        let s = setup(GOOD, &[]);
        // The film this job receives is the reference film, whose rationales
        // name lines of the file it was made from. That file is put where
        // they name it, so that the check of those lines passes.
        let fixture = s._dir.path().join("ws/internal/orders");
        std::fs::create_dir_all(&fixture).unwrap();
        std::fs::write(
            fixture.join("handler.go"),
            include_str!(
                "../../../fixtures/go-orders/internal/orders/handler.go"
            ),
        )
        .unwrap();
        // A visual of the same file exists first, so the film job is told to
        // start from it.
        let events = run_job(&s, vec![ok_report()], 3).await;
        assert!(matches!(
            events.last(),
            Some(JobEvent::Result { passed: true, .. })
        ));

        let film = reference::film_sources();
        let mut files: Vec<(String, String)> = vec![
            ("model.json".into(), MODEL.into()),
            ("outline.json".into(), OUTLINE.into()),
            (
                "progress.json".into(),
                r#"{"phase":"chapter","chapter":2,"of":7}"#.into(),
            ),
            ("src/plant.js".into(), film.plant_js.clone().unwrap()),
            ("src/film.json".into(), film.film_json.clone().unwrap()),
        ];
        files.extend(
            film.scenes.iter().map(|(id, code)| {
                (format!("src/scenes/{id}.js"), code.clone())
            }),
        );
        let borrowed: Vec<(&str, &str)> = files
            .iter()
            .map(|(a, b)| (a.as_str(), b.as_str()))
            .collect();
        let recorded = recording(s._dir.path(), "film", &borrowed);
        let report = json!({
            "ok": true,
            "issues": [],
            "stats": {},
            "duration": 270.0,
            "chapters": [{
                "id": "overview",
                "title": "The assembly line",
                "start": 0,
                "dur": 20.5
            }],
            "placements": {
                "routing": [{ "x": 381, "y": 747, "w": 536, "h": 143 }]
            }
        });
        let request = JobRequest {
            kind: JobKind::Animate,
            subject: vec!["src/handler.go".into()],
            companions: vec!["src/store.go".into()],
            instructions: "Follow one order".into(),
            length_seconds: Some(60),
            ..JobRequest::default()
        };
        let events = run_with(
            &s.ws,
            Arc::new(ReplayBackend::new(&recorded, Duration::from_millis(250))),
            vec![report],
            request,
        )
        .await;

        let Some(JobEvent::Result {
            artifact_id,
            version: 1,
            passed: true,
            ..
        }) = events.last().cloned()
        else {
            panic!("{:?}", events.last())
        };
        assert!(
            artifact_id.starts_with("film-src_handler_go-"),
            "{artifact_id}"
        );
        let outline = events
            .iter()
            .find_map(|e| {
                if let JobEvent::Outline { outline } = e {
                    Some(outline.clone())
                } else {
                    None
                }
            })
            .expect("the outline was reported while the agent worked");
        assert_eq!(outline["chapters"][1]["title"], "7 · Flush");
        assert!(events.iter().any(|e| matches!(
            e,
            JobEvent::Phase { phase, chapter: Some(2), of: Some(7), .. }
                if phase == "chapter"
        )));

        let detail = artifacts::detail(&s.ws, &artifact_id, None).unwrap();
        assert_eq!(
            (
                detail.manifest.kind,
                detail.manifest.duration_sec,
                detail.manifest.chapters.len()
            ),
            (ArtifactKind::Film, Some(270.0), 1)
        );
        let page = artifacts::read_page(&s.ws, &artifact_id, 1).unwrap();
        assert!(page.contains("CJ.boot({\"film\":"));
        // The self-test reported where the runtime put the bubbles, and the
        // page was built again with those positions in it.
        assert!(page.contains(
            "\"placements\":{\"routing\":[{\"h\":143,\"w\":536,\"x\":381,\"y\":747}]}"
        ));
        // The file now has two artifacts: the visual and the film.
        assert_eq!(artifacts::list_checked(&s.ws).len(), 2);

        let jobs_dir = s.ws.dot_dir().join("jobs");
        let prompt = std::fs::read_dir(&jobs_dir)
            .unwrap()
            .flatten()
            .map(|e| {
                std::fs::read_to_string(e.path().join("user-1.md")).unwrap()
            })
            .find(|text| text.starts_with("Animate"))
            .unwrap();
        assert!(
            prompt.contains("about 60 seconds")
                && prompt.contains("Companions (read these too): src/store.go")
                && prompt.contains("Follow one order"),
            "{prompt}"
        );
        assert!(
            prompt.contains(
                "A still visual of this subject exists at \
                 .codjiva/artifacts/visual-src_handler_go-"
            ),
            "{prompt}"
        );
    }

    #[tokio::test]
    async fn an_approved_outline_is_saved_first_and_given_to_the_agent() {
        let s = setup(GOOD, &[]);
        let outline: Value = serde_json::from_str(OUTLINE).unwrap();
        // The recorded turn writes a visual, not a film, so the build fails.
        // This test is only about what the job prepared before the agent
        // started.
        let request = JobRequest {
            kind: JobKind::Animate,
            subject: vec!["src/handler.go".into()],
            outline: Some(outline),
            ..JobRequest::default()
        };
        let events = run_with(
            &s.ws,
            Arc::new(ReplayBackend::new(&s.recording, Duration::ZERO)),
            vec![],
            request,
        )
        .await;
        assert!(matches!(
            events.iter().find(|e| matches!(e, JobEvent::Outline { .. })),
            Some(JobEvent::Outline { outline })
                if outline["title"] == "How an event moves"
        ));
        let job = std::fs::read_dir(s.ws.dot_dir().join("jobs"))
            .unwrap()
            .next()
            .unwrap()
            .unwrap()
            .path();
        let prompt = std::fs::read_to_string(job.join("user-1.md")).unwrap();
        assert!(
            prompt.contains("The user has approved this outline")
                && prompt.contains("\"title\": \"7 · Flush\""),
            "{prompt}"
        );
        assert!(std::fs::read_to_string(job.join("system.md"))
            .unwrap()
            .contains("# Job: Animate"));
    }

    #[tokio::test]
    async fn a_feedback_job_changes_a_copy_and_keeps_the_version_it_started_from(
    ) {
        let s = setup(GOOD, &[]);
        let events = run_job(&s, vec![ok_report()], 3).await;
        let Some(JobEvent::Result { artifact_id, .. }) = events.last().cloned()
        else {
            panic!("{events:?}")
        };
        let v1_sources = artifacts::read_manifest(&s.ws, &artifact_id, 1)
            .unwrap()
            .sources;
        // The code changes after the first version, so that version is now
        // stale.
        std::fs::write(
            s.ws.root().join("src/handler.go"),
            "package orders\n\nfunc Submit() {\n\tqueue()\n\tlog()\n}\n",
        )
        .unwrap();

        // The feedback turn rewrites only visual.json. plant.js and model.json
        // come from the copy.
        let changed = VISUAL.replace("Queues an order", "Queues one order");
        let recorded = recording(
            s._dir.path(),
            "feedback",
            &[("src/visual.json", &changed)],
        );
        let feedback = Feedback {
            text: " The role should say one order ".into(),
            selected: Some("h".into()),
            point_at: Some(json!({
                "selector": ".v-h",
                "text": "Submit()",
                "box": [300, 400, 300, 200]
            })),
            ..Feedback::default()
        };
        let request = JobRequest {
            kind: JobKind::Feedback,
            artifact_id: Some(artifact_id.clone()),
            base_version: Some(1),
            feedback: Some(feedback),
            ..JobRequest::default()
        };
        let events = run_with(
            &s.ws,
            Arc::new(ReplayBackend::new(&recorded, Duration::ZERO)),
            vec![ok_report()],
            request,
        )
        .await;

        assert!(
            matches!(
                events.last(),
                Some(JobEvent::Result {
                    version: 2,
                    passed: true,
                    ..
                })
            ),
            "{:?}",
            events.last()
        );
        assert!(events.iter().any(|e| matches!(
            e,
            JobEvent::Phase { phase, .. } if phase == "revising"
        )));
        let v2 = artifacts::detail(&s.ws, &artifact_id, None).unwrap();
        assert_eq!(
            (
                v2.manifest.version,
                v2.manifest.parent,
                v2.manifest.feedback.as_deref()
            ),
            (2, Some(1), Some("The role should say one order"))
        );
        assert_eq!(
            v2.manifest.instructions, "Show the queue",
            "the instructions of the first version are kept"
        );
        assert_eq!(
            v2.definition.unwrap()["nodes"][0]["role"],
            "Queues one order"
        );
        assert!(artifacts::version_dir(&s.ws, &artifact_id, 2)
            .unwrap()
            .join("src/plant.js")
            .is_file());
        // The first version is untouched, and the new one is as stale as the
        // one it came from.
        assert_eq!(
            artifacts::detail(&s.ws, &artifact_id, Some(1))
                .unwrap()
                .definition
                .unwrap()["nodes"][0]["role"],
            "Queues an order"
        );
        assert_eq!(v2.manifest.sources, v1_sources);
        assert!(artifacts::list_checked(&s.ws)[0].stale);

        let jobs_dir = s.ws.dot_dir().join("jobs");
        let job = std::fs::read_dir(&jobs_dir)
            .unwrap()
            .flatten()
            .map(|e| e.path())
            .find(|p| {
                std::fs::read_to_string(p.join("system.md"))
                    .unwrap()
                    .contains("# Job: Fix")
            })
            .unwrap();
        let prompt = std::fs::read_to_string(job.join("user-1.md")).unwrap();
        assert!(
            prompt.contains("The role should say one order")
                && prompt.contains("\"selector\":\".v-h\"")
                && prompt.contains("selected in the visual was: h"),
            "{prompt}"
        );

        let empty = JobRequest {
            kind: JobKind::Feedback,
            artifact_id: Some(artifact_id),
            base_version: Some(1),
            feedback: Some(Feedback::default()),
            ..JobRequest::default()
        };
        let events = run_with(
            &s.ws,
            Arc::new(ReplayBackend::new(&recorded, Duration::ZERO)),
            vec![],
            empty,
        )
        .await;
        assert!(matches!(
            events.last(),
            Some(JobEvent::Failed { code, .. }) if code == "bad_request"
        ));
    }

    #[tokio::test]
    async fn a_folder_can_be_visualised_as_a_whole_and_any_of_its_files_makes_it_stale(
    ) {
        let s = setup(GOOD, &[]);
        let request = JobRequest {
            kind: JobKind::Visualise,
            subject: vec!["src/".into()],
            ..JobRequest::default()
        };
        let events = run_with(
            &s.ws,
            Arc::new(ReplayBackend::new(&s.recording, Duration::ZERO)),
            vec![ok_report()],
            request,
        )
        .await;
        let Some(JobEvent::Result {
            artifact_id,
            passed: true,
            ..
        }) = events.last().cloned()
        else {
            panic!("{:?}", events.last())
        };
        assert!(artifact_id.starts_with("visual-src-"), "{artifact_id}");
        let manifest =
            artifacts::read_manifest(&s.ws, &artifact_id, 1).unwrap();
        assert_eq!(manifest.subject, vec!["src/"]);
        assert_eq!(
            manifest.sources.keys().collect::<Vec<_>>(),
            vec!["src/handler.go", "src/store.go"]
        );
        let job = std::fs::read_dir(s.ws.dot_dir().join("jobs"))
            .unwrap()
            .next()
            .unwrap()
            .unwrap()
            .path();
        let prompt = std::fs::read_to_string(job.join("user-1.md")).unwrap();
        assert!(
            prompt.contains(
                "The subject is a whole folder. Its code files \
                 are:\nsrc/handler.go\nsrc/store.go"
            ),
            "{prompt}"
        );
        std::fs::write(
            s.ws.root().join("src/store.go"),
            "package orders\n// changed\n",
        )
        .unwrap();
        assert_eq!(
            artifacts::list_checked(&s.ws)[0].stale_sources,
            vec!["src/store.go"]
        );

        // A film of a folder, a folder that does not exist and a folder without
        // code are refused.
        for (request, code) in [
            (
                JobRequest {
                    kind: JobKind::Animate,
                    subject: vec!["src/".into()],
                    ..JobRequest::default()
                },
                "bad_request",
            ),
            (
                JobRequest {
                    kind: JobKind::Visualise,
                    subject: vec!["nowhere/".into()],
                    ..JobRequest::default()
                },
                "not_found",
            ),
            (
                JobRequest {
                    kind: JobKind::Visualise,
                    subject: vec![".codjiva/jobs/".into()],
                    ..JobRequest::default()
                },
                "empty_folder",
            ),
        ] {
            let events = run_with(
                &s.ws,
                Arc::new(ReplayBackend::new(&s.recording, Duration::ZERO)),
                vec![],
                request,
            )
            .await;
            assert!(
                matches!(
                    events.last(),
                    Some(JobEvent::Failed { code: found, .. }) if found == code
                ),
                "{code}: {:?}",
                events.last()
            );
        }
    }

    /// Plays back the two sessions recorded from a real agent on the Go fixture
    /// workspace, a visual and a film, and checks that what the agent wrote
    /// still builds. This catches a change to the builder or the schemas that
    /// would reject artifacts users already have.
    #[tokio::test]
    async fn sessions_recorded_from_a_real_agent_still_build() {
        let repo = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("go-orders");
        copy_tree(&repo.join("fixtures/go-orders"), &root).unwrap();
        let ws = Arc::new(Workspace::open(&root).unwrap());
        let subject = vec!["internal/orders/handler.go".to_string()];
        for (kind, recording, opening) in [
            (
                JobKind::Visualise,
                "go-orders-visual",
                "CJ.boot({\"visual\":",
            ),
            (JobKind::Animate, "go-orders-film", "CJ.boot({\"film\":"),
        ] {
            let backend = Arc::new(ReplayBackend::new(
                &repo.join("fixtures/replay").join(recording),
                Duration::ZERO,
            ));
            let request = JobRequest {
                kind,
                subject: subject.clone(),
                ..JobRequest::default()
            };
            let events =
                run_with(&ws, backend, vec![ok_report()], request).await;
            let Some(JobEvent::Result {
                artifact_id,
                passed: true,
                errors: 0,
                ..
            }) = events.last().cloned()
            else {
                panic!("{recording}: {:?}", events.last())
            };
            let first = events
                .iter()
                .find_map(|e| {
                    if let JobEvent::Validation {
                        report,
                        iteration: 0,
                    } = e
                    {
                        Some(report.clone())
                    } else {
                        None
                    }
                })
                .unwrap();
            assert_eq!(
                first["build"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .filter(|p| p["severity"] == "error")
                    .count(),
                0,
                "{recording}: {}",
                first["build"]
            );
            assert!(artifacts::read_page(&ws, &artifact_id, 1)
                .unwrap()
                .contains(opening));
            assert!(
                events.iter().any(|e| matches!(
                    e,
                    JobEvent::Log { level: LogLevel::Tool, text }
                        if text == "Read internal/orders/handler.go"
                )),
                "{recording}"
            );
        }
    }

    /// The sources a compose turn writes for a pipeline of the two parts
    /// `handler` and `store`: a yard that draws both bays and one join pipe,
    /// and a visual with a node for each.
    const YARD: &str = "CJ.definePlant({ draw({ c, extraSvg, extraHtml }) { \
                        const a = CJ.bay('handler'), b = CJ.bay('store'); \
                        const f = a.point([1800, 500]), t = b.point([60, \
                        500]); return '<svg class=\"art\" viewBox=\"0 0 1920 \
                        1080\">' + CJ.grid(c('grid')) + CJ.pipe(c('join1'), \
                        'M' + f[0] + ' ' + f[1] + ' H' + t[0], 'hot') + \
                        extraSvg + '</svg>' + a.draw(c) + b.draw(c) + \
                        CJ.plate('write · Store.WriteBatch()', 800, 300) + \
                        extraHtml; }, nodes: [], ports: [] });";
    const YARD_VISUAL: &str = r#"{"schemaVersion":1,"title":"Order to disk","camera":{"cx":960,"cy":560,"z":1},"nodes":[{"id":"handler","label":"Handler","role":"Queues orders","select":["bay-handler"]},{"id":"store","label":"Store","role":"Writes batches","select":["bay-store"]},{"id":"join","label":"Store.WriteBatch","role":"Where a batch leaves the handler","refs":[{"path":"src/handler.go","line":4}],"select":["join1"]}]}"#;

    /// Makes a visual of `file` with the given ports, by playing back a turn
    /// that writes it.
    async fn visual_with_ports(
        s: &Setup,
        file: &str,
        name: &str,
        ports: &str,
    ) -> String {
        let model = MODEL.replace(
            r#""subject":["src/handler.go"]"#,
            &format!(r#""subject":["{file}"],"ports":{ports}"#),
        );
        let recorded = recording(
            s._dir.path(),
            name,
            &[
                ("src/plant.js", PLANT),
                ("src/visual.json", VISUAL),
                ("model.json", &model),
            ],
        );
        let request = JobRequest {
            kind: JobKind::Visualise,
            subject: vec![file.into()],
            ..JobRequest::default()
        };
        let events = run_with(
            &s.ws,
            Arc::new(ReplayBackend::new(&recorded, Duration::ZERO)),
            vec![ok_report()],
            request,
        )
        .await;
        let Some(JobEvent::Result {
            artifact_id,
            passed: true,
            ..
        }) = events.last().cloned()
        else {
            panic!("{:?}", events.last())
        };
        artifact_id
    }

    #[tokio::test]
    async fn a_compose_job_joins_two_artifacts_into_a_pipeline() {
        let s = setup(&[], &[]);
        let handler = visual_with_ports(
            &s,
            "src/handler.go",
            "handler",
            r#"[{"id":"out:Store.WriteBatch","dir":"out","symbol":"Store.WriteBatch","ref":"src/handler.go:4","kind":"write","carries":"a batch","anchor":[1800,500]}]"#,
        )
        .await;
        let store = visual_with_ports(
            &s,
            "src/store.go",
            "store",
            r#"[{"id":"in:Store.WriteBatch","dir":"in","symbol":"WriteBatch(orders []Order)","ref":"src/store.go:1","anchor":[60,500]}]"#,
        )
        .await;

        let ports =
            compose::artifact_ports(&s.ws, &[handler.clone(), store.clone()])
                .unwrap();
        let joins = compose::propose_joins(&s.ws, &ports);
        assert_eq!(joins.len(), 1, "{joins:?}");
        assert_eq!(
            (
                joins[0].from_artifact.as_str(),
                joins[0].to_port.as_str(),
                joins[0].strength
            ),
            (
                handler.as_str(),
                "in:Store.WriteBatch",
                Some(compose::Strength::Name)
            )
        );

        // The turn writes the yard and its visual. It also edits one part's
        // copy, which is put back.
        let recorded = recording(
            s._dir.path(),
            "yard",
            &[
                ("src/plant.js", YARD),
                ("src/visual.json", YARD_VISUAL),
                ("model.json", MODEL),
                ("src/parts/store/plant.js", "CJ.definePlant({});"),
            ],
        );
        let request = JobRequest {
            kind: JobKind::Compose,
            parts: vec![handler.clone(), store.clone()],
            joins: joins.clone(),
            instructions: "Follow one batch".into(),
            ..JobRequest::default()
        };
        let events = run_with(
            &s.ws,
            Arc::new(ReplayBackend::new(&recorded, Duration::ZERO)),
            vec![ok_report()],
            request,
        )
        .await;
        let Some(JobEvent::Result {
            artifact_id,
            version: 1,
            passed: true,
            ..
        }) = events.last().cloned()
        else {
            panic!("{:?}", events)
        };
        assert!(
            artifact_id.starts_with("pipeline-src_handler_go-"),
            "{artifact_id}"
        );
        assert!(events.iter().any(|e| matches!(
            e,
            JobEvent::Log { level: LogLevel::Warn, text }
                if text.contains("copy of store")
        )));

        let detail = artifacts::detail(&s.ws, &artifact_id, None).unwrap();
        let m = &detail.manifest;
        assert_eq!(
            (m.kind, m.form.as_deref(), m.subject.clone()),
            (
                ArtifactKind::Pipeline,
                Some("visual"),
                vec!["src/handler.go".to_string(), "src/store.go".to_string()]
            )
        );
        assert_eq!(
            m.parts
                .iter()
                .map(|p| (p.key.as_str(), p.artifact.as_str()))
                .collect::<Vec<_>>(),
            vec![("handler", handler.as_str()), ("store", store.as_str())]
        );
        assert_eq!(m.joins, joins);
        let page = artifacts::read_page(&s.ws, &artifact_id, 1).unwrap();
        assert!(
            page.contains("CJ.__part(\"handler\"")
                && page.contains("CJ.__part(\"store\"")
                && page.contains("\"pipeline\":{")
        );
        // The part's copy is the part's own plant again, not what the agent
        // wrote over it.
        assert!(
            page.contains("CJ.plate('Submit()', 300, 358)")
                && !page.contains("CJ.definePlant({});")
        );

        let job = std::fs::read_dir(s.ws.dot_dir().join("jobs"))
            .unwrap()
            .flatten()
            .map(|e| e.path())
            .find(|p| {
                std::fs::read_to_string(p.join("system.md"))
                    .unwrap()
                    .contains("# Job: Compose")
            })
            .unwrap();
        let prompt = std::fs::read_to_string(job.join("user-1.md")).unwrap();
        assert!(
            prompt.contains("one pipeline visual")
                && prompt.contains(
                    "- `handler`: Handler · queueing an order (src/handler.go)"
                ),
            "{prompt}"
        );
        assert!(
            prompt.contains(
                "Port `out:Store.WriteBatch`: `Store.WriteBatch` at \
                 src/handler.go:4, anchor [1800, 500]. Carries: a batch."
            ),
            "{prompt}"
        );
        assert!(
            prompt.contains(
                "- `handler#out:Store.WriteBatch` → \
                 `store#in:Store.WriteBatch`"
            ) && prompt.contains("Follow one batch"),
            "{prompt}"
        );

        // A change to a file of either part makes the pipeline stale.
        std::fs::write(
            s.ws.root().join("src/store.go"),
            "package orders\n// changed\n",
        )
        .unwrap();
        let pipeline = artifacts::list_checked(&s.ws)
            .into_iter()
            .find(|a| a.id == artifact_id)
            .unwrap();
        assert!(
            pipeline.stale
                && pipeline.stale_sources == vec!["src/store.go"]
                && pipeline.parts.len() == 2
        );

        // Requests that cannot make a pipeline are refused before anything is
        // written.
        let refused = |request: JobRequest| {
            let ws = Arc::clone(&s.ws);
            let recorded = recorded.clone();
            async move {
                run_with(
                    &ws,
                    Arc::new(ReplayBackend::new(&recorded, Duration::ZERO)),
                    vec![],
                    request,
                )
                .await
                .last()
                .cloned()
            }
        };
        for request in [
            JobRequest {
                kind: JobKind::Compose,
                parts: vec![handler.clone()],
                joins: joins.clone(),
                ..JobRequest::default()
            },
            JobRequest {
                kind: JobKind::Compose,
                parts: vec![handler.clone(), store.clone()],
                ..JobRequest::default()
            },
            JobRequest {
                kind: JobKind::Compose,
                parts: vec![handler.clone(), artifact_id.clone()],
                joins: joins.clone(),
                ..JobRequest::default()
            },
        ] {
            assert!(matches!(
                refused(request).await,
                Some(JobEvent::Failed { code, .. }) if code == "bad_request"
            ));
        }
    }

    /// An agent that fails whenever it is asked to continue an earlier
    /// conversation, and that changes a file of an older version when `vandal`
    /// is set.
    struct ForgetfulBackend {
        vandal: bool,
        resumed: Mutex<Vec<Option<String>>>,
    }

    #[async_trait]
    impl Backend for ForgetfulBackend {
        fn info(&self) -> crate::agents::AgentInfo {
            crate::agents::AgentInfo {
                id: "replay".into(),
                name: "Forgetful".into(),
                kind: "replay".into(),
                path: None,
                version: None,
                ok: true,
                note: String::new(),
                supports_resume: true,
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
            _on_event: &(dyn Fn(AgentEvent) + Send + Sync),
        ) -> Result<crate::agents::TurnOutcome> {
            self.resumed
                .lock()
                .unwrap()
                .push(turn.resume_session.clone());
            if turn.resume_session.is_some() {
                return Ok(crate::agents::TurnOutcome {
                    error: Some("No conversation found with that id.".into()),
                    ..Default::default()
                });
            }
            if self.vandal {
                let older = turn
                    .artifact_dir
                    .parent()
                    .unwrap()
                    .join("v1/src/visual.json");
                std::fs::write(older, "{}").unwrap();
            }
            Ok(crate::agents::TurnOutcome {
                session_id: Some("fresh".into()),
                ..Default::default()
            })
        }
    }

    #[tokio::test]
    async fn feedback_continues_the_earlier_conversation_and_starts_a_new_one_when_that_fails(
    ) {
        let s = setup(GOOD, &[]);
        let events = run_job(&s, vec![ok_report()], 3).await;
        let Some(JobEvent::Result { artifact_id, .. }) = events.last().cloned()
        else {
            panic!("{events:?}")
        };
        let request = || JobRequest {
            kind: JobKind::Feedback,
            artifact_id: Some(artifact_id.clone()),
            base_version: Some(1),
            feedback: Some(Feedback {
                text: "Shorter labels".into(),
                ..Feedback::default()
            }),
            ..JobRequest::default()
        };

        let backend = Arc::new(ForgetfulBackend {
            vandal: false,
            resumed: Mutex::new(Vec::new()),
        });
        let events =
            run_with(&s.ws, backend.clone(), vec![ok_report()], request())
                .await;
        assert!(
            matches!(
                events.last(),
                Some(JobEvent::Result {
                    version: 2,
                    passed: true,
                    ..
                })
            ),
            "{:?}",
            events.last()
        );
        // The first try names the session recorded in version 1; the second is
        // a new conversation.
        assert_eq!(
            *backend.resumed.lock().unwrap(),
            vec![Some("sess-1".to_string()), None]
        );
        assert!(events.iter().any(|e| matches!(
            e,
            JobEvent::Log { level: LogLevel::Warn, text }
                if text.contains("could not be continued")
        )));
        assert_eq!(
            artifacts::read_manifest(&s.ws, &artifact_id, 2)
                .unwrap()
                .agent
                .session_id
                .as_deref(),
            Some("fresh")
        );

        // An agent that changes an older version fails the job, and no version
        // is added.
        let vandal = Arc::new(ForgetfulBackend {
            vandal: true,
            resumed: Mutex::new(Vec::new()),
        });
        let events =
            run_with(&s.ws, vandal, vec![ok_report()], request()).await;
        let Some(JobEvent::Failed { code, message }) = events.last() else {
            panic!("{events:?}")
        };
        assert_eq!(code, "write_guard");
        assert!(message.contains("/v1/src/visual.json"), "{message}");
        assert_eq!(artifacts::next_version(&s.ws, &artifact_id).unwrap(), 3);
    }

    /// An agent that produces a valid result while files of the workspace
    /// change: the file the job is about, a file that only the agent's analysis
    /// names, and a new file.
    struct ChangingBackend;

    #[async_trait]
    impl Backend for ChangingBackend {
        fn info(&self) -> crate::agents::AgentInfo {
            crate::agents::AgentInfo {
                id: "changing".into(),
                name: "Changing Agent".into(),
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
            _on_event: &(dyn Fn(AgentEvent) + Send + Sync),
        ) -> Result<crate::agents::TurnOutcome> {
            for (path, content) in GOOD {
                let file = turn.artifact_dir.join(path);
                std::fs::create_dir_all(file.parent().unwrap()).unwrap();
                std::fs::write(file, content).unwrap();
            }
            std::fs::write(
                turn.workspace_root.join("src/handler.go"),
                "package orders\n\nfunc Submit() {\n\tqueue()\n}\n// new\n",
            )
            .unwrap();
            std::fs::write(
                turn.workspace_root.join("src/store.go"),
                "package orders\n// new\n",
            )
            .unwrap();
            std::fs::write(
                turn.workspace_root.join("notes.txt"),
                "left behind",
            )
            .unwrap();
            Ok(crate::agents::TurnOutcome::default())
        }
    }

    fn visualise(subject: &str) -> JobRequest {
        JobRequest {
            kind: JobKind::Visualise,
            subject: vec![subject.into()],
            ..JobRequest::default()
        }
    }

    #[tokio::test]
    async fn a_source_file_that_changes_while_a_job_runs_makes_the_version_stale(
    ) {
        let s = setup(GOOD, &[]);
        let events = run_with(
            &s.ws,
            Arc::new(ChangingBackend),
            vec![ok_report()],
            visualise("src/handler.go"),
        )
        .await;

        // The job reports every file that changed and is not failed for them.
        let touched: Vec<String> = events
            .iter()
            .find_map(|e| {
                if let JobEvent::Guard { violations } = e {
                    Some(violations.iter().map(|v| v.path.clone()).collect())
                } else {
                    None
                }
            })
            .unwrap();
        assert_eq!(
            touched,
            vec!["notes.txt", "src/handler.go", "src/store.go"]
        );
        assert!(
            matches!(
                events.last(),
                Some(JobEvent::Result {
                    version: 1,
                    passed: true,
                    ..
                })
            ),
            "{:?}",
            events.last()
        );
        assert!(events.iter().any(|e| matches!(
            e,
            JobEvent::Log { level: LogLevel::Warn, text }
                if text.contains("src/handler.go, src/store.go changed while")
        )));

        // The version is stale for the file the request named and for the
        // file only the agent named. A file the version was not made from
        // does not count.
        let listed = artifacts::list_checked(&s.ws);
        assert!(listed[0].stale);
        assert_eq!(
            listed[0].stale_sources,
            vec!["src/handler.go", "src/store.go"]
        );
        // Putting the requested file back as it was makes that file current
        // again, because its hash from before the change was recorded.
        std::fs::write(
            s.ws.root().join("src/handler.go"),
            "package orders\n\nfunc Submit() {\n\tqueue()\n}\n",
        )
        .unwrap();
        assert_eq!(
            artifacts::list_checked(&s.ws)[0].stale_sources,
            vec!["src/store.go"]
        );
    }

    #[tokio::test]
    async fn a_second_job_for_the_same_artifact_is_refused_while_the_first_runs(
    ) {
        let s = setup(GOOD, &[]);
        // A pause between recorded lines keeps the first job running while
        // the second one is started.
        let slow = Arc::new(ReplayBackend::new(
            &s.recording,
            Duration::from_millis(200),
        ));
        let ws = Arc::clone(&s.ws);
        let first = tokio::spawn(async move {
            run_with(&ws, slow, vec![ok_report()], visualise("src/handler.go"))
                .await
        });
        tokio::time::sleep(Duration::from_millis(100)).await;
        let fast: Arc<dyn Backend> =
            Arc::new(ReplayBackend::new(&s.recording, Duration::ZERO));
        let second = run_with(
            &s.ws,
            Arc::clone(&fast),
            vec![ok_report()],
            visualise("src/handler.go"),
        )
        .await;
        let Some(JobEvent::Failed { code, message }) = second.last() else {
            panic!("{second:?}")
        };
        assert_eq!(code, "artifact_busy");
        assert!(message.contains("this visual"), "{message}");

        // The first job is not disturbed, and a job that starts after it has
        // ended makes the next version.
        assert!(matches!(
            first.await.unwrap().last(),
            Some(JobEvent::Result { version: 1, .. })
        ));
        let third = run_with(
            &s.ws,
            fast,
            vec![ok_report()],
            visualise("src/handler.go"),
        )
        .await;
        assert!(matches!(
            third.last(),
            Some(JobEvent::Result { version: 2, .. })
        ));
    }

    #[tokio::test]
    async fn jobs_for_different_artifacts_run_at_the_same_time() {
        let s = setup(GOOD, &[]);
        // A pause between recorded lines makes the two jobs overlap.
        let job = |subject: &'static str| {
            run_with(
                &s.ws,
                Arc::new(ReplayBackend::new(
                    &s.recording,
                    Duration::from_millis(50),
                )),
                vec![ok_report()],
                visualise(subject),
            )
        };
        let (one, two) =
            tokio::join!(job("src/handler.go"), job("src/store.go"));
        for events in [one, two] {
            assert!(
                matches!(
                    events.last(),
                    Some(JobEvent::Result {
                        version: 1,
                        passed: true,
                        ..
                    })
                ),
                "{:?}",
                events.last()
            );
        }
        assert_eq!(artifacts::list_checked(&s.ws).len(), 2);
    }

    #[tokio::test]
    async fn cancelling_a_job_ends_it_without_a_version() {
        let s = setup(GOOD, &[]);
        let events = Arc::new(Mutex::new(Vec::new()));
        let sink = Arc::clone(&events);
        let cancel = CancellationToken::new();
        let ctx = JobContext {
            workspace: Arc::clone(&s.ws),
            // A pause between recorded lines gives the cancel time to arrive
            // mid-turn.
            backend: Arc::new(ReplayBackend::new(
                &s.recording,
                Duration::from_millis(300),
            )),
            validator: Arc::new(ScriptedValidator {
                reports: Mutex::new(vec![ok_report()]),
            }),
            cancel: cancel.clone(),
            emit: Arc::new(move |e| sink.lock().unwrap().push(e)),
            model: None,
            effort: None,
            max_budget_usd: None,
            max_fix_iterations: 3,
            agent_customizations: false,
        };
        let request = JobRequest {
            kind: JobKind::Visualise,
            subject: vec!["src/handler.go".into()],
            ..JobRequest::default()
        };
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(100)).await;
            cancel.cancel();
        });
        run(ctx, request, new_job_id()).await;
        assert!(matches!(
            events.lock().unwrap().last(),
            Some(JobEvent::Cancelled)
        ));
        assert!(artifacts::list_checked(&s.ws).is_empty());
    }

    #[tokio::test]
    async fn the_second_job_for_the_same_file_adds_a_version_and_points_at_the_first(
    ) {
        let s = setup(GOOD, &[]);
        run_job(&s, vec![ok_report()], 3).await;
        let events = run_job(&s, vec![ok_report()], 3).await;
        assert!(matches!(
            events.last(),
            Some(JobEvent::Result { version: 2, .. })
        ));
        let listed = artifacts::list_checked(&s.ws);
        assert_eq!(
            (
                listed[0].current_version,
                listed[0].versions.len(),
                listed[0].versions[1].parent
            ),
            (2, 2, Some(1))
        );
        let mut jobs: Vec<PathBuf> =
            std::fs::read_dir(s.ws.dot_dir().join("jobs"))
                .unwrap()
                .flatten()
                .map(|e| e.path())
                .collect();
        jobs.sort();
        let second =
            std::fs::read_to_string(jobs[1].join("user-1.md")).unwrap();
        assert!(
            second.contains(
                "An earlier version of this visual is at .codjiva/artifacts/"
            ) && second.contains("/v1"),
            "{second}"
        );
    }
}
