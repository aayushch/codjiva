//! The commands of the log view: the syntaxes that colour the lines of a
//! log, which file gets which syntax, the filter that shows only the
//! lines that match a pattern, the marks beside the scroll bar, and the
//! table that shows the entries of a log as rows.

use std::sync::Arc;

use codjiva_core::error::{AppError, Result};
use codjiva_core::jobs::{self, JobKind};
use codjiva_core::log_info::{LogFields, LogSpan};
use codjiva_core::log_watch::{FileWatches, WatchSpec};
use codjiva_core::logs::{FilterRow, FilterSpec, FilterSummary, LogMarks};
use codjiva_core::spool::{self, CommandStatus};
use codjiva_core::syntax::{Association, Paint, Syntax, SyntaxInfo};
use codjiva_core::syntax_agent::{self, Change, Draft, Sample};
use codjiva_core::table::{
    ColumnStats, TableInfo, TablePage, TableRecord, TableView,
};
use codjiva_core::threads::{AskEvent, AskOptions};
use codjiva_core::watch::DirWatcher;
use codjiva_core::workspace::PaintedChunk;
use serde::Serialize;
use tauri::ipc::Channel;
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};

use crate::jobs::agent_for_next_job;
use crate::windows::{self, WindowState};
use crate::AppState;

/// The name of the event the interface gets when a syntax file or the
/// list of associations changed. The interface then reads both again.
const SYNTAX_CHANGED: &str = "syntax-changed";

/// Watches the folder of the syntax files, so that a file the user saves
/// in an editor of their own colours the open log at once. The folder is
/// made when it is not there, because a folder that is not there cannot be
/// watched. Without a watcher the app still works: the interface reads the
/// syntaxes again whenever it shows a log.
pub fn watch_syntaxes(app: &AppHandle) {
    let state = app.state::<AppState>();
    let dir = state.syntaxes.dir().to_path_buf();
    if std::fs::create_dir_all(&dir).is_err() {
        return;
    }
    let emitter = app.clone();
    let Ok(mut watcher) = DirWatcher::new(&dir, move |_| {
        let _ = emitter.emit(SYNTAX_CHANGED, ());
    }) else {
        return;
    };
    watcher.set(&[String::new()]);
    *state
        .syntax_watcher
        .lock()
        .expect("the syntax watcher lock is not poisoned") = Some(watcher);
}

/// Every syntax: the ones that ship with the app and the files of the
/// user.
#[tauri::command]
pub async fn syntax_list(window: WebviewWindow) -> Result<Vec<SyntaxInfo>> {
    off_thread(window, |state, _| Ok(state.syntaxes.list())).await
}

/// The text of a syntax file, for the editor in Settings.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyntaxText {
    text: String,
    /// True when the text is the one that ships with the app, and the user
    /// has no file of their own for this syntax.
    builtin: bool,
}

#[tauri::command]
pub async fn syntax_text(
    id: String,
    window: WebviewWindow,
) -> Result<SyntaxText> {
    off_thread(window, move |state, _| {
        let (text, builtin) = state.syntaxes.text_of(&id)?;
        Ok(SyntaxText { text, builtin })
    })
    .await
}

/// What the editor in Settings shows of a text before it is saved.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyntaxCheck {
    /// The name the text gives the syntax, or an empty text.
    name: String,
    /// The rules that can be used.
    paints: Vec<Paint>,
    /// One sentence for each thing in the text that cannot be used.
    problems: Vec<String>,
}

/// Reads `text` as a syntax without saving it. Fails when the text is not
/// a syntax at all.
#[tauri::command]
pub fn syntax_check(text: String) -> Result<SyntaxCheck> {
    let syntax = Syntax::parse(&text)?;
    Ok(SyntaxCheck {
        name: syntax.name.clone(),
        paints: syntax.paints.clone(),
        problems: syntax.problems.clone(),
    })
}

/// Saves `text` as the file of the user for a syntax, and answers the id
/// of that syntax. With `id`, the file of that syntax is written. Without
/// it, a new syntax is made, and its id is made from the name the text
/// gives itself.
#[tauri::command]
pub async fn syntax_save(
    id: Option<String>,
    text: String,
    window: WebviewWindow,
) -> Result<String> {
    let emitter = window.app_handle().clone();
    off_thread(window, move |state, _| {
        let id = match id {
            Some(id) => id,
            None => state.syntaxes.free_id(&Syntax::parse(&text)?.name),
        };
        state.syntaxes.save(&id, &text)?;
        let _ = emitter.emit(SYNTAX_CHANGED, ());
        Ok(id)
    })
    .await
}

/// Removes the file of the user for the syntax `id` (see
/// `SyntaxStore::delete`).
#[tauri::command]
pub async fn syntax_delete(id: String, window: WebviewWindow) -> Result<()> {
    let emitter = window.app_handle().clone();
    off_thread(window, move |state, _| {
        state.syntaxes.delete(&id)?;
        let _ = emitter.emit(SYNTAX_CHANGED, ());
        Ok(())
    })
    .await
}

/// The list that says which file gets which syntax.
#[tauri::command]
pub async fn syntax_associations(
    window: WebviewWindow,
) -> Result<Vec<Association>> {
    off_thread(window, |state, _| Ok(state.syntaxes.associations())).await
}

#[tauri::command]
pub async fn syntax_associations_set(
    list: Vec<Association>,
    window: WebviewWindow,
) -> Result<()> {
    let emitter = window.app_handle().clone();
    off_thread(window, move |state, _| {
        state.syntaxes.set_associations(&list)?;
        let _ = emitter.emit(SYNTAX_CHANGED, ());
        Ok(())
    })
    .await
}

/// What the log view needs to know about the syntax of one file.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyntaxOf {
    /// The full path of the file. A line of the list of associations with
    /// this pattern is for this file alone.
    path: String,
    /// The line of the list of associations that applies to the file, or
    /// null when none does (see `SyntaxStore::association_of`).
    association: Option<Association>,
}

/// Says which syntax the file at `rel_path` gets. `coloured` is true when
/// the app colours the language of the file by itself.
#[tauri::command]
pub async fn syntax_of(
    rel_path: String,
    coloured: bool,
    window: WebviewWindow,
) -> Result<SyntaxOf> {
    off_thread(window, move |state, win| {
        let path = win.workspace()?.resolve(&rel_path)?;
        Ok(SyntaxOf {
            association: state
                .syntaxes
                .association_of(&path, &rel_path, coloured),
            path: path.to_string_lossy().into_owned(),
        })
    })
    .await
}

/// What of the file at `rel_path` would be sent to an agent that writes
/// a syntax for it (see `syntax_agent::sample`). The interface shows the
/// user how large it is before anything is sent.
#[tauri::command]
pub async fn syntax_sample(
    rel_path: String,
    window: WebviewWindow,
) -> Result<Sample> {
    off_thread(window, move |_, win| {
        syntax_agent::sample(&*win.workspace()?, &rel_path)
    })
    .await
}

/// Lets the agent that is chosen in Settings write a syntax for the file
/// at `rel_path` (see `syntax_agent::generate`). Nothing is saved: the
/// answer is the text of the syntax file, for the user to look at.
///
/// What the agent does meanwhile arrives on `on_event`. `ask_id` is a name
/// the interface chose for this request. Passing it to `job_cancel` stops
/// the agent, and the command then fails with the error `cancelled`.
#[tauri::command]
pub async fn syntax_generate(
    rel_path: String,
    ask_id: String,
    on_event: Channel<AskEvent>,
    window: WebviewWindow,
) -> Result<Draft> {
    syntax_from_agent(Some(rel_path), None, ask_id, on_event, window).await
}

/// Lets the agent that is chosen in Settings change the syntax
/// `change.text` as `change.request` asks (see `syntax_agent::refine`).
/// With `rel_path`, the agent also gets a part of that file, and its
/// answer is tried on lines of it. Nothing is saved.
///
/// `ask_id` and `on_event` are as for `syntax_generate`.
#[tauri::command]
pub async fn syntax_refine(
    rel_path: Option<String>,
    change: Change,
    ask_id: String,
    on_event: Channel<AskEvent>,
    window: WebviewWindow,
) -> Result<Draft> {
    syntax_from_agent(rel_path, Some(change), ask_id, on_event, window).await
}

/// Runs the agent for `syntax_generate` (`change` is `None`) and for
/// `syntax_refine` (`change` is given).
async fn syntax_from_agent(
    rel_path: Option<String>,
    change: Option<Change>,
    ask_id: String,
    on_event: Channel<AskEvent>,
    window: WebviewWindow,
) -> Result<Draft> {
    let app = window.app_handle();
    let state = app.state::<AppState>();
    let workspace = windows::of(&window)?.workspace()?;
    let settings = state.settings();
    let (backend, model) = agent_for_next_job(app, &settings).await?;
    let options = AskOptions {
        model,
        effort: jobs::effort_for(settings.effort, JobKind::Visualise)
            .map(|effort| effort.as_str().to_string()),
        customizations: settings.agent_customizations,
    };
    let cancel = state.jobs.track(&ask_id, window.label());
    let emit = |event| {
        let _ = on_event.send(event);
    };
    let made = match (&change, &rel_path) {
        (Some(change), rel_path) => {
            syntax_agent::refine(
                &workspace,
                backend.as_ref(),
                &options,
                rel_path.as_deref(),
                change,
                &cancel,
                &emit,
            )
            .await
        }
        (None, Some(rel_path)) => {
            syntax_agent::generate(
                &workspace,
                backend.as_ref(),
                &options,
                rel_path,
                &cancel,
                &emit,
            )
            .await
        }
        (None, None) => Err(AppError::new(
            "syntax_failed",
            "No file was named to write a syntax for.",
        )),
    };
    state.jobs.forget(&ask_id);
    made
}

/// Writes the content of the gzip file at `rel_path` into a file of the
/// folder `.codjiva/logs` of the workspace, and answers the path of that
/// file inside the workspace (see `spool::unpack`). The interface then
/// shows that file as a log.
#[tauri::command]
pub async fn log_unpack(
    rel_path: String,
    window: WebviewWindow,
) -> Result<String> {
    off_thread(window, move |_, win| {
        spool::unpack(&*win.workspace()?, &rel_path)
    })
    .await
}

/// The name of the event the interface gets when a command whose output
/// it follows has ended.
const COMMAND_ENDED: &str = "log-command-ended";

/// What the event `COMMAND_ENDED` carries: the path of the file the
/// output was written to, and the exit code when the command has one.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct CommandEnded {
    rel_path: String,
    code: Option<i32>,
}

/// Runs `command` with the shell in the folder `dir` of the workspace,
/// and answers the path of the file its output is written to (see
/// `Commands::start`). The command gets the environment that agents get,
/// which is the one of the login shell of the user.
#[tauri::command]
pub async fn log_command_start(
    command: String,
    dir: String,
    window: WebviewWindow,
) -> Result<String> {
    let emitter = window.app_handle().clone();
    off_thread(window, move |state, win| {
        let env = state.jobs.env();
        let label = win.label.clone();
        win.commands.start(
            &*win.workspace()?,
            env.vars(),
            &command,
            &dir,
            move |rel_path, code| {
                let ended = CommandEnded { rel_path, code };
                windows::tell(&emitter, &label, COMMAND_ENDED, ended);
            },
        )
    })
    .await
}

/// What is known about the command whose output is the file at
/// `rel_path`, or nothing for any other file.
#[tauri::command]
pub fn log_command_status(
    rel_path: String,
    window: WebviewWindow,
) -> Option<CommandStatus> {
    windows::of(&window).ok()?.commands.status(&rel_path)
}

/// Stops the command whose output is the file at `rel_path`. The command
/// is stopped on a thread of its own, because on Windows another program
/// is run to stop it, and that program is waited for.
#[tauri::command]
pub async fn log_command_stop(
    rel_path: String,
    window: WebviewWindow,
) -> Result<()> {
    off_thread(window, move |_, win| {
        win.commands.stop(&rel_path);
        Ok(())
    })
    .await
}

/// Writes the entries of the logs at `rel_paths` into one new file, in
/// the order of their times, and answers the path of that file inside
/// the workspace (see `spool::merge`). Each log is read with the syntax
/// the list of associations gives it, and fails without one.
#[tauri::command]
pub async fn log_merge(
    rel_paths: Vec<String>,
    window: WebviewWindow,
) -> Result<String> {
    off_thread(window, move |state, win| {
        let workspace = win.workspace()?;
        let mut sources = Vec::new();
        for rel in rel_paths {
            let path = workspace.resolve(&rel)?;
            let id = state
                .syntaxes
                .association_of(&path, &rel, false)
                .map(|one| one.syntax)
                .filter(|id| !id.is_empty())
                .ok_or_else(|| {
                    AppError::new(
                        "no_syntax",
                        format!(
                            "{rel} has no syntax. Open it in the log view \
                             and choose a syntax for it first."
                        ),
                    )
                })?;
            sources.push((rel, state.syntaxes.get(&id)?));
        }
        spool::merge(&workspace, &sources)
    })
    .await
}

/// Runs `work` on a thread of its own, and not on the thread of the
/// interface. `work` gets the state all windows share, and the state of
/// `window`, which is the window the command was called from.
async fn off_thread<T: Send + 'static>(
    window: WebviewWindow,
    work: impl FnOnce(&AppState, &WindowState) -> Result<T> + Send + 'static,
) -> Result<T> {
    tauri::async_runtime::spawn_blocking(move || {
        let win = windows::of(&window)?;
        work(&window.state::<AppState>(), &win)
    })
    .await
    .map_err(|e| AppError::new("failed", e.to_string()))?
}

/// What the rules of the syntax `syntax` match in chunk `chunk` of a file
/// (see `Workspace::paint_chunk`).
#[tauri::command]
pub async fn file_paint(
    rel_path: String,
    chunk: u64,
    stamp: String,
    syntax: String,
    from: Option<u64>,
    carried: Option<u16>,
    window: WebviewWindow,
) -> Result<PaintedChunk> {
    off_thread(window, move |state, win| {
        let syntax: Arc<Syntax> = state.syntaxes.get(&syntax)?;
        win.workspace()?
            .paint_chunk(&rel_path, chunk, &stamp, &syntax, from, carried)
    })
    .await
}

/// Finds the lines of a file that the filter `spec` shows (see
/// `Workspace::filter_lines`). `syntax` is the id of the syntax of the
/// file, which a filter with `FilterSpec::levels` needs.
#[tauri::command]
pub async fn file_filter(
    rel_path: String,
    stamp: String,
    spec: FilterSpec,
    ticket: u64,
    syntax: Option<String>,
    window: WebviewWindow,
) -> Result<FilterSummary> {
    off_thread(window, move |state, win| {
        let syntax = match syntax {
            Some(id) => Some(state.syntaxes.get(&id)?),
            None => None,
        };
        win.workspace()?.filter_lines(
            &rel_path,
            &stamp,
            &spec,
            syntax.as_deref(),
            ticket,
        )
    })
    .await
}

/// The rows `first` to `first + count` of what `file_filter` found for
/// the same file and the same filter. With `syntax`, each row also says
/// what the rules of that syntax paint in it.
#[tauri::command]
pub async fn file_filter_rows(
    rel_path: String,
    stamp: String,
    spec: FilterSpec,
    first: u64,
    count: u64,
    syntax: Option<String>,
    window: WebviewWindow,
) -> Result<Vec<FilterRow>> {
    off_thread(window, move |state, win| {
        let syntax = match syntax {
            Some(id) => Some(state.syntaxes.get(&id)?),
            None => None,
        };
        win.workspace()?.filter_rows(
            &rel_path,
            &stamp,
            &spec,
            first,
            count,
            syntax.as_deref(),
        )
    })
    .await
}

/// The row of what `file_filter` found that shows line `line`, or the
/// first row after it (see `Workspace::filter_row_of`).
#[tauri::command]
pub async fn file_filter_row(
    rel_path: String,
    spec: FilterSpec,
    line: u64,
    window: WebviewWindow,
) -> Result<Option<u64>> {
    off_thread(window, move |_, win| {
        win.workspace()?.filter_row_of(&rel_path, &spec, line)
    })
    .await
}

/// Where in a file the lines are that the syntax `syntax` paints as
/// errors and as warnings (see `Workspace::log_marks`).
#[tauri::command]
pub async fn file_marks(
    rel_path: String,
    stamp: String,
    syntax: String,
    ticket: u64,
    window: WebviewWindow,
) -> Result<LogMarks> {
    off_thread(window, move |state, win| {
        let syntax = state.syntaxes.get(&syntax)?;
        win.workspace()?
            .log_marks(&rel_path, &stamp, &syntax, ticket)
    })
    .await
}

/// What the fields of the entries of a log hold, for the info panel of
/// the log view (see `Workspace::log_fields`). `syntax` is the id of the
/// syntax of the file.
#[tauri::command]
pub async fn log_fields(
    rel_path: String,
    stamp: String,
    syntax: String,
    ticket: u64,
    window: WebviewWindow,
) -> Result<LogFields> {
    off_thread(window, move |state, win| {
        let syntax = state.syntaxes.get(&syntax)?;
        win.workspace()?
            .log_fields(&rel_path, &stamp, &syntax, ticket)
    })
    .await
}

/// When the first and the last entry of a log were written (see
/// `Workspace::log_span`).
#[tauri::command]
pub async fn log_span(
    rel_path: String,
    stamp: String,
    syntax: String,
    window: WebviewWindow,
) -> Result<LogSpan> {
    off_thread(window, move |state, win| {
        let syntax = state.syntaxes.get(&syntax)?;
        win.workspace()?.log_span(&rel_path, &stamp, &syntax)
    })
    .await
}

/// The name of the event the interface gets when watches of log files
/// found something. Its payload is the watches of every file whose
/// watches changed (`Vec<FileWatches>`).
pub const WATCHES_CHANGED: &str = "log-watches-changed";

/// The watches of every watched file of the workspace (see
/// `log_watch.rs`).
#[tauri::command]
pub async fn watches_list(window: WebviewWindow) -> Result<Vec<FileWatches>> {
    off_thread(window, |_, win| Ok(win.workspace()?.watches_list())).await
}

/// Makes `specs` the watches of the file at `rel_path` (see
/// `Workspace::watches_set`).
#[tauri::command]
pub async fn watches_set(
    rel_path: String,
    specs: Vec<WatchSpec>,
    window: WebviewWindow,
) -> Result<FileWatches> {
    off_thread(window, move |_, win| {
        win.workspace()?.watches_set(&rel_path, specs)
    })
    .await
}

/// Says that the user has looked at the watch `id` of the file at
/// `rel_path` (see `Workspace::watch_seen`). The answer is the watches of
/// that file, or nothing when the file has no such watch.
#[tauri::command]
pub async fn watch_seen(
    rel_path: String,
    id: String,
    window: WebviewWindow,
) -> Result<Option<FileWatches>> {
    off_thread(window, move |_, win| {
        Ok(win.workspace()?.watch_seen(&rel_path, &id))
    })
    .await
}

/// Opens the table of a file with the `record` part of the syntax
/// `syntax` (see `Workspace::table_open`).
#[tauri::command]
pub async fn table_open(
    rel_path: String,
    stamp: String,
    syntax: String,
    window: WebviewWindow,
) -> Result<TableInfo> {
    off_thread(window, move |state, win| {
        let syntax = state.syntaxes.get(&syntax)?;
        win.workspace()?.table_open(&rel_path, &stamp, &syntax)
    })
    .await
}

/// The rows `first` to `first + count` of a view of the table that
/// `table_open` opened for the file (see `Workspace::table_rows`).
#[tauri::command]
pub async fn table_rows(
    rel_path: String,
    view: TableView,
    first: u64,
    count: u64,
    ticket: u64,
    window: WebviewWindow,
) -> Result<TablePage> {
    off_thread(window, move |_, win| {
        win.workspace()?
            .table_rows(&rel_path, &view, first, count, ticket)
    })
    .await
}

/// What a column holds in the rows of a view of the table (see
/// `Workspace::table_stats`).
#[tauri::command]
pub async fn table_stats(
    rel_path: String,
    view: TableView,
    column: usize,
    ticket: u64,
    window: WebviewWindow,
) -> Result<ColumnStats> {
    off_thread(window, move |_, win| {
        win.workspace()?
            .table_stats(&rel_path, &view, column, ticket)
    })
    .await
}

/// One entry of the log with all its lines (see
/// `Workspace::table_record`).
#[tauri::command]
pub async fn table_record(
    rel_path: String,
    row: u64,
    window: WebviewWindow,
) -> Result<TableRecord> {
    off_thread(window, move |_, win| {
        win.workspace()?.table_record(&rel_path, row)
    })
    .await
}
