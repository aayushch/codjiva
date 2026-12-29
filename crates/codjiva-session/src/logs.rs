//! The commands of the log view that need more than the open folder: the
//! syntax of a file, commands whose output is a log, and joining logs.

use crate::event::{CommandEnded, Event};
use crate::session::Session;
use codjiva_core::error::{AppError, Result};
use codjiva_core::log_info::{LogFields, LogSpan};
use codjiva_core::logs::{FilterRow, FilterSpec, FilterSummary, LogMarks};
use codjiva_core::spool;
use codjiva_core::syntax::{Association, Syntax};
use codjiva_core::syntax_agent::{self, Change, Draft};
use codjiva_core::table::TableInfo;
use codjiva_core::threads::AskEvent;
use codjiva_core::workspace::PaintedChunk;
use serde::Serialize;
use std::sync::Arc;

/// What the log view needs to know about the syntax of one file.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyntaxOf {
    /// The full path of the file. A line of the list of associations with
    /// this pattern is for this file alone.
    pub path: String,
    /// The line of the list of associations that applies to the file, or
    /// null when none does (see `SyntaxStore::association_of`).
    pub association: Option<Association>,
}

impl Session {
    /// The syntax with the id `id`.
    fn syntax(&self, id: &str) -> Result<Arc<Syntax>> {
        self.shared.syntaxes.get(id)
    }

    /// Says which syntax the file at `rel_path` gets. `coloured` is true when
    /// the app colours the language of the file by itself.
    pub fn syntax_of(
        &self,
        rel_path: &str,
        coloured: bool,
    ) -> Result<SyntaxOf> {
        let path = self.workspace()?.resolve(rel_path)?;
        let association = self
            .shared
            .syntaxes
            .association_of(&path, rel_path, coloured);
        Ok(SyntaxOf {
            association,
            path: path.to_string_lossy().into_owned(),
        })
    }

    /// Lets the agent that is chosen in Settings write a syntax, or change
    /// one. Nothing is saved: the answer is the text of the syntax file, for
    /// the user to look at.
    ///   - Without `change`, a syntax is written for the file at `rel_path`
    ///     (see `syntax_agent::generate`).
    ///   - With `change`, the syntax `change.text` is changed as
    ///     `change.request` asks (see `syntax_agent::refine`). With
    ///     `rel_path`, the agent also gets a part of that file, and its
    ///     answer is tried on lines of it.
    ///
    /// What the agent does meanwhile is given to `on_event`. Passing `ask_id`
    /// to [`Session::stop_agent`] stops the agent.
    pub async fn write_syntax(
        &self,
        rel_path: Option<&str>,
        change: Option<&Change>,
        ask_id: &str,
        on_event: impl Fn(AskEvent) + Send + Sync,
    ) -> Result<Draft> {
        let workspace = self.workspace()?;
        let (backend, options) = self.shared.agent_for_question().await?;
        let cancel = self.track(ask_id);
        let made = match (change, rel_path) {
            (Some(change), rel_path) => {
                syntax_agent::refine(
                    &workspace,
                    backend.as_ref(),
                    &options,
                    rel_path,
                    change,
                    &cancel,
                    &on_event,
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
                    &on_event,
                )
                .await
            }
            (None, None) => Err(AppError::new(
                "syntax_failed",
                "No file was named to write a syntax for.",
            )),
        };
        self.forget(ask_id);
        made
    }

    /// Runs `command` with the shell in the folder `dir` of the workspace,
    /// and answers the path of the file its output is written to (see
    /// `Commands::start`). The command gets the environment that agents get.
    /// The event `CommandEnded` says that it has ended.
    pub fn start_log_command(
        &self,
        command: &str,
        dir: &str,
    ) -> Result<String> {
        let env = self.shared.env();
        let tell = Arc::clone(&self.tell);
        self.commands.start(
            &*self.workspace()?,
            env.vars(),
            command,
            dir,
            move |rel_path, code| {
                tell(&Event::CommandEnded(CommandEnded { rel_path, code }));
            },
        )
    }

    /// Writes the entries of the logs at `rel_paths` into one new file, in
    /// the order of their times, and answers the path of that file inside the
    /// workspace (see `spool::merge`). Each log is read with the syntax the
    /// list of associations gives it, and fails without one.
    pub fn merge_logs(&self, rel_paths: Vec<String>) -> Result<String> {
        let workspace = self.workspace()?;
        let mut sources = Vec::new();
        for rel in rel_paths {
            let id = self
                .syntax_of(&rel, false)?
                .association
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
            sources.push((rel, self.syntax(&id)?));
        }
        spool::merge(&workspace, &sources)
    }

    /// What the rules of the syntax `syntax` match in chunk `chunk` of a file
    /// (see `Workspace::paint_chunk`).
    pub fn paint_chunk(
        &self,
        rel_path: &str,
        chunk: u64,
        stamp: &str,
        syntax: &str,
        from: Option<u64>,
        carried: Option<u16>,
    ) -> Result<PaintedChunk> {
        let syntax = self.syntax(syntax)?;
        self.workspace()?
            .paint_chunk(rel_path, chunk, stamp, &syntax, from, carried)
    }

    /// Finds the lines of a file that the filter `spec` shows (see
    /// `Workspace::filter_lines`). `syntax` is the id of the syntax of the
    /// file, which a filter with `FilterSpec::levels` needs.
    pub fn filter_lines(
        &self,
        rel_path: &str,
        stamp: &str,
        spec: &FilterSpec,
        syntax: Option<&str>,
        ticket: u64,
    ) -> Result<FilterSummary> {
        let syntax = syntax.map(|id| self.syntax(id)).transpose()?;
        self.workspace()?.filter_lines(
            rel_path,
            stamp,
            spec,
            syntax.as_deref(),
            ticket,
        )
    }

    /// The rows `first` to `first + count` of what [`Session::filter_lines`]
    /// found for the same file and the same filter. With `syntax`, each row
    /// also says what the rules of that syntax paint in it.
    pub fn filter_rows(
        &self,
        rel_path: &str,
        stamp: &str,
        spec: &FilterSpec,
        first: u64,
        count: u64,
        syntax: Option<&str>,
    ) -> Result<Vec<FilterRow>> {
        let syntax = syntax.map(|id| self.syntax(id)).transpose()?;
        self.workspace()?.filter_rows(
            rel_path,
            stamp,
            spec,
            first,
            count,
            syntax.as_deref(),
        )
    }

    /// Where in a file the lines are that the syntax `syntax` paints as
    /// errors and as warnings (see `Workspace::log_marks`).
    pub fn log_marks(
        &self,
        rel_path: &str,
        stamp: &str,
        syntax: &str,
        ticket: u64,
    ) -> Result<LogMarks> {
        let syntax = self.syntax(syntax)?;
        self.workspace()?
            .log_marks(rel_path, stamp, &syntax, ticket)
    }

    /// What the fields of the entries of a log hold, for the info panel of
    /// the log view (see `Workspace::log_fields`).
    pub fn log_fields(
        &self,
        rel_path: &str,
        stamp: &str,
        syntax: &str,
        ticket: u64,
    ) -> Result<LogFields> {
        let syntax = self.syntax(syntax)?;
        self.workspace()?
            .log_fields(rel_path, stamp, &syntax, ticket)
    }

    /// When the first and the last entry of a log were written (see
    /// `Workspace::log_span`).
    pub fn log_span(
        &self,
        rel_path: &str,
        stamp: &str,
        syntax: &str,
    ) -> Result<LogSpan> {
        let syntax = self.syntax(syntax)?;
        self.workspace()?.log_span(rel_path, stamp, &syntax)
    }

    /// Opens the table of a file with the `record` part of the syntax
    /// `syntax` (see `Workspace::table_open`).
    pub fn open_table(
        &self,
        rel_path: &str,
        stamp: &str,
        syntax: &str,
    ) -> Result<TableInfo> {
        let syntax = self.syntax(syntax)?;
        self.workspace()?.table_open(rel_path, stamp, &syntax)
    }
}
