//! The commands the app can call on a remote machine.
//!
//! They have the names and the arguments of the Tauri commands in
//! `ui/src-tauri`, and call the same functions of `codjiva_session::Session`
//! and `codjiva_core`. So a folder on a remote machine behaves as a folder on
//! the user's own disk.
//!
//! A command that is about the user's own computer is not here. The app
//! answers it itself: the settings, the API keys, the clipboard, the windows,
//! the list of recent folders, and opening a file in another program.

use codjiva_core::error::{AppError, Result};
use codjiva_core::{
    artifacts, blame, git_branches, git_changes, git_diff, git_status, guard,
    relocate, scope, store, suggest, syntax_agent, threads,
};
use codjiva_session::Session;
use serde::de::DeserializeOwned;
use serde::Serialize;
use serde_json::Value;
use std::sync::Arc;

/// Where the reports of a command go that reports while it runs, each as
/// JSON.
pub type Reports = Arc<dyn Fn(Vec<u8>) + Send + Sync>;

pub fn read_args<T: DeserializeOwned>(args: Value) -> Result<T> {
    serde_json::from_value(args).map_err(|error| {
        AppError::new("bad_arguments", "The command could not be read.")
            .with_detail(error)
    })
}

pub fn to_json(value: &impl Serialize) -> Result<Vec<u8>> {
    serde_json::to_vec(value).map_err(|error| {
        AppError::new("failed", "The answer could not be written.")
            .with_detail(error)
    })
}

/// Runs `work` on a thread of its own, because it reads files or waits for
/// programs, and returns its answer as JSON.
pub async fn on_a_thread<T: Serialize + Send + 'static>(
    work: impl FnOnce() -> Result<T> + Send + 'static,
) -> Result<Vec<u8>> {
    tokio::task::spawn_blocking(move || to_json(&work()?))
        .await
        .map_err(|error| AppError::new("failed", error.to_string()))?
}

/// Sends `report` as JSON. A report that cannot be written is left out.
fn send(reports: &Reports, report: &impl Serialize) {
    if let Ok(json) = serde_json::to_vec(report) {
        reports(json);
    }
}

/// Reads the arguments a command names between the two bars, and runs its work
/// on a thread of its own. The interface writes the names in camel case.
macro_rules! run {
    ($args:ident, || $work:expr) => {
        on_a_thread(move || $work).await
    };
    ($args:ident, |$($name:ident: $type:ty),*| $work:expr) => {{
        #[derive(serde::Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Args { $($name: $type),* }
        let Args { $($name),* } = read_args($args)?;
        on_a_thread(move || $work).await
    }};
}

/// As `run!`, for work that is `async` itself.
macro_rules! wait {
    ($args:ident, |$($name:ident: $type:ty),*| $work:expr) => {{
        #[derive(serde::Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Args { $($name: $type),* }
        let Args { $($name),* } = read_args($args)?;
        to_json(&$work.await?)
    }};
}

/// Runs the command `command` with the arguments `args` and returns its
/// answer as JSON. What it reports meanwhile goes to `reports`.
pub async fn call(
    s: Arc<Session>,
    command: &str,
    args: Value,
    reports: Reports,
) -> Result<Vec<u8>> {
    use codjiva_core::edit::Piece;
    use codjiva_core::git_change_search::ChangeTarget;
    use codjiva_core::git_diff::Side;
    use codjiva_core::guard::Violation;
    use codjiva_core::jobs::JobRequest;
    use codjiva_core::log_watch::WatchSpec;
    use codjiva_core::logs::FilterSpec;
    use codjiva_core::lsp::Change as TextChange;
    use codjiva_core::nav::TextQuery;
    use codjiva_core::settings::Bookmark;
    use codjiva_core::store::GitignoreChoice;
    use codjiva_core::syntax_agent::Change as SyntaxChange;
    use codjiva_core::table::TableView;
    use codjiva_core::threads::AskRequest;
    use codjiva_core::workspace::Workspace;
    use codjiva_session::Shown;
    match command {
        // ---- the folder
        "workspace_open" => run!(args, |path: String| {
            let path = std::path::Path::new(&path);
            s.open_folder(Arc::new(Workspace::open(path)?))
        }),
        "workspace_close" => run!(args, || {
            s.close_folder();
            Ok(())
        }),
        "tree_children" => {
            run!(args, |rel_path: String, show_ignored: bool| s
                .workspace()?
                .children(&rel_path, show_ignored))
        }
        "watch_dirs" => {
            run!(args, |dirs: Vec<String>| s.watch_dirs(&dirs))
        }
        "files_search" => {
            run!(args, |query: String, limit: Option<usize>| {
                let limit = limit.unwrap_or(50).min(200);
                Ok(s.workspace()?.search_files(&query, limit))
            })
        }
        "files_named" => run!(args, |names: Vec<String>| Ok(s
            .workspace()?
            .files_named(&names))),
        "store_ensure" => run!(args, || store::ensure(&*s.workspace()?)),
        "gitignore_add" => {
            run!(args, || store::add_to_gitignore(&*s.workspace()?))
        }
        "gitignore_keep_tracked" => run!(args, || store::record_choice(
            &*s.workspace()?,
            GitignoreChoice::Tracked
        )),
        "gitignore_stop_asking" => run!(args, || {
            store::stop_asking_about_gitignore(&*s.workspace()?)
        }),

        // ---- files
        "file_info" => {
            run!(args, |rel_path: String| s.workspace()?.file_info(&rel_path))
        }
        "file_read" => {
            run!(args, |rel_path: String| s.workspace()?.read_text(&rel_path))
        }
        "file_save" => {
            run!(args, |rel_path: String,
                        text: String,
                        base: Option<String>| {
                s.save_file(&rel_path, &text, base.as_deref())
            })
        }
        "file_save_pieces" => {
            run!(args, |rel_path: String,
                        pieces: Vec<Piece>,
                        stamp: String,
                        bytes: u64| {
                s.save_file_pieces(&rel_path, &pieces, &stamp, bytes)
            })
        }
        "git_line_ending" => {
            run!(args, |rel_path: String| s.git_line_break(&rel_path))
        }
        "file_open" => {
            run!(args, |rel_path: String| s
                .workspace()?
                .open_lines(&rel_path))
        }
        "file_chunk" => {
            run!(args, |rel_path: String,
                        chunk: u64,
                        stamp: String,
                        from: Option<u64>| {
                s.workspace()?.read_chunk(&rel_path, chunk, &stamp, from)
            })
        }
        "file_find" => {
            run!(args, |rel_path: String,
                        query: String,
                        match_case: bool,
                        ticket: u64,
                        stamp: String| {
                s.workspace()?
                    .find_in_file(&rel_path, &query, match_case, ticket, &stamp)
            })
        }
        "file_find_chunk" => {
            run!(args, |rel_path: String,
                        query: String,
                        match_case: bool,
                        chunk: u64,
                        stamp: String| {
                s.workspace()?
                    .find_in_chunk(&rel_path, &query, match_case, chunk, &stamp)
            })
        }
        "file_anchor" => {
            run!(args, |rel_path: String, marks: Vec<Bookmark>| s
                .workspace()?
                .anchor_bookmarks(&rel_path, &marks))
        }
        "file_image" => {
            run!(args, |rel_path: String| s
                .workspace()?
                .read_image(&rel_path))
        }
        "file_create" => run!(args, |dir: String, name: String| s
            .workspace()?
            .create_file(&dir, &name)),
        "entry_move" => {
            run!(args, |rel_path: String, to_dir: String| s
                .move_entry(&rel_path, &to_dir))
        }

        "entry_trash" => run!(args, |rel_path: String| s.trash(&rel_path)),
        // The whole text of a file, which the app puts on the clipboard.
        "file_text" => run!(args, |rel_path: String| s
            .workspace()?
            .read_whole_text(&rel_path)),
        // A picture of the window that goes with the feedback for a job. The
        // answer is the path of its file inside the workspace.
        "feedback_picture" => run!(args, |png: String| {
            use base64::Engine;
            let png = base64::engine::general_purpose::STANDARD
                .decode(png)
                .map_err(|error| {
                    AppError::new("failed", "The picture is not readable.")
                        .with_detail(error)
                })?;
            s.save_feedback_picture(&png)
        }),

        // ---- logs
        "log_files_set" => run!(args, |rel_paths: Vec<String>| {
            s.workspace()?.set_log_files(rel_paths);
            Ok(())
        }),
        "file_watch" => run!(args, |rel_path: String, on: bool| s
            .follow_file(rel_path, on)),
        "file_follow" => {
            run!(args, |rel_path: String, stamp: String| s
                .workspace()?
                .follow_lines(&rel_path, &stamp))
        }
        "syntax_of" => {
            run!(args, |rel_path: String, coloured: bool| s
                .syntax_of(&rel_path, coloured))
        }
        "syntax_sample" => {
            run!(args, |rel_path: String| syntax_agent::sample(
                &*s.workspace()?,
                &rel_path
            ))
        }
        "log_unpack" => {
            run!(args, |rel_path: String| codjiva_core::spool::unpack(
                &*s.workspace()?,
                &rel_path
            ))
        }
        "log_command_start" => {
            run!(args, |command: String, dir: String| s
                .start_log_command(&command, &dir))
        }
        "log_command_status" => {
            run!(args, |rel_path: String| Ok(s.commands.status(&rel_path)))
        }
        "log_command_stop" => run!(args, |rel_path: String| {
            s.commands.stop(&rel_path);
            Ok(())
        }),
        "log_merge" => {
            run!(args, |rel_paths: Vec<String>| s.merge_logs(rel_paths))
        }
        "file_paint" => {
            run!(args, |rel_path: String,
                        chunk: u64,
                        stamp: String,
                        syntax: String,
                        from: Option<u64>,
                        carried: Option<u16>| {
                s.paint_chunk(&rel_path, chunk, &stamp, &syntax, from, carried)
            })
        }
        "file_filter" => {
            run!(args, |rel_path: String,
                        stamp: String,
                        spec: FilterSpec,
                        ticket: u64,
                        syntax: Option<String>| {
                s.filter_lines(
                    &rel_path,
                    &stamp,
                    &spec,
                    syntax.as_deref(),
                    ticket,
                )
            })
        }
        "file_filter_rows" => {
            run!(args, |rel_path: String,
                        stamp: String,
                        spec: FilterSpec,
                        first: u64,
                        count: u64,
                        syntax: Option<String>| {
                s.filter_rows(
                    &rel_path,
                    &stamp,
                    &spec,
                    first,
                    count,
                    syntax.as_deref(),
                )
            })
        }
        "file_filter_row" => {
            run!(args, |rel_path: String, spec: FilterSpec, line: u64| s
                .workspace()?
                .filter_row_of(&rel_path, &spec, line))
        }
        "file_marks" => {
            run!(args, |rel_path: String,
                        stamp: String,
                        syntax: String,
                        ticket: u64| {
                s.log_marks(&rel_path, &stamp, &syntax, ticket)
            })
        }
        "log_fields" => {
            run!(args, |rel_path: String,
                        stamp: String,
                        syntax: String,
                        ticket: u64| {
                s.log_fields(&rel_path, &stamp, &syntax, ticket)
            })
        }
        "log_span" => {
            run!(args, |rel_path: String, stamp: String, syntax: String| s
                .log_span(&rel_path, &stamp, &syntax))
        }
        "watches_list" => run!(args, || Ok(s.workspace()?.watches_list())),
        "watches_set" => {
            run!(args, |rel_path: String, specs: Vec<WatchSpec>| s
                .workspace()?
                .watches_set(&rel_path, specs))
        }
        "watch_seen" => run!(args, |rel_path: String, id: String| Ok(s
            .workspace()?
            .watch_seen(&rel_path, &id))),
        "table_open" => {
            run!(args, |rel_path: String, stamp: String, syntax: String| s
                .open_table(&rel_path, &stamp, &syntax))
        }
        "table_rows" => {
            run!(args, |rel_path: String,
                        view: TableView,
                        first: u64,
                        count: u64,
                        ticket: u64| {
                s.workspace()?
                    .table_rows(&rel_path, &view, first, count, ticket)
            })
        }
        "table_stats" => {
            run!(args, |rel_path: String,
                        view: TableView,
                        column: usize,
                        ticket: u64| {
                s.workspace()?.table_stats(&rel_path, &view, column, ticket)
            })
        }
        "table_record" => run!(args, |rel_path: String, row: u64| s
            .workspace()?
            .table_record(&rel_path, row)),

        // ---- git
        "git_status" => {
            run!(args, || Ok(git_status::of_workspace(&*s.workspace()?)))
        }
        "git_blame" => run!(args, |rel_path: String, line: u32| {
            let workspace = s.workspace()?;
            workspace.resolve(&rel_path)?;
            Ok(blame::of_line(&workspace, &rel_path, line))
        }),
        "git_file_history" => run!(args, |rel_path: String| {
            let workspace = s.workspace()?;
            workspace.resolve(&rel_path)?;
            Ok(git_diff::file_history(&workspace, &rel_path))
        }),
        "git_file_diff" => {
            run!(args, |old: Option<Side>,
                        new: Option<Side>,
                        ignore_whitespace: Option<bool>,
                        words: Option<bool>| {
                git_diff::file_diff(
                    &*s.workspace()?,
                    old.as_ref(),
                    new.as_ref(),
                    ignore_whitespace.unwrap_or(false),
                    words.unwrap_or(false),
                )
            })
        }
        "git_commit_changes" => {
            run!(args, |commit: String| git_changes::of_commit(
                &*s.workspace()?,
                &commit
            ))
        }
        "git_uncommitted_changes" => {
            run!(args, || Ok(git_changes::uncommitted(&*s.workspace()?)))
        }
        "git_change_search" => {
            run!(args, |target: ChangeTarget, text: String| s
                .search_changes(&target, &text))
        }
        "git_log" => run!(args, |skip: usize, limit: usize| Ok(
            git_changes::log(&*s.workspace()?, skip, limit)
        )),
        "git_branch" => {
            run!(args, || Ok(git_changes::branch(&*s.workspace()?)))
        }
        "git_head" => {
            run!(args, || Ok(git_changes::head(&*s.workspace()?)))
        }
        "git_branches" => {
            run!(args, || Ok(git_branches::list(&*s.workspace()?)))
        }
        "git_compare_branches" => {
            run!(args, |base: String,
                        head: String,
                        since_split: Option<bool>| {
                let since_split = since_split.unwrap_or(false);
                git_branches::compare(
                    &*s.workspace()?,
                    &base,
                    &head,
                    since_split,
                )
            })
        }
        "git_switch_branch" => {
            run!(args, |refname: String| git_branches::switch(
                &*s.workspace()?,
                &refname
            ))
        }

        // ---- code navigation and search
        "nav_lookup" => {
            run!(args, |rel_path: String,
                        line: u32,
                        column: u32,
                        declaration: Option<bool>,
                        shown: Option<Shown>| {
                let declaration = declaration.unwrap_or(false);
                s.lookup(&rel_path, line, column, declaration, shown)
            })
        }
        "nav_references" => {
            run!(args, |rel_path: String,
                        line: u32,
                        column: u32,
                        shown: Option<Shown>| {
                s.references(&rel_path, line, column, shown, |event| {
                    send(&reports, &event)
                })
            })
        }
        "nav_lookup_version" => {
            run!(args, |side: Side,
                        line: u32,
                        column: u32,
                        declaration: Option<bool>| {
                let declaration = declaration.unwrap_or(false);
                s.lookup_version(&side, line, column, declaration)
            })
        }
        "nav_references_version" => {
            run!(args, |side: Side, line: u32, column: u32| s
                .references_version(&side, line, column, |event| {
                    send(&reports, &event)
                }))
        }
        "nav_import" => {
            run!(args, |rel_path: String, specifier: String| s
                .import(&rel_path, &specifier))
        }
        "nav_cancel" => run!(args, || {
            s.stop_references();
            Ok(())
        }),
        "nav_outline" => {
            run!(args, |rel_path: String| s.outline(&rel_path))
        }
        "nav_symbols" => {
            run!(args, |query: String, limit: Option<usize>| {
                let limit = limit.unwrap_or(50).min(200);
                Ok(s.workspace()?.nav().search(&query, limit))
            })
        }
        "nav_refresh" => run!(args, || {
            s.workspace()?.start_indexing();
            Ok(())
        }),
        "text_search" => run!(args, |query: TextQuery| s
            .search_text(&query, |event| send(&reports, &event))),
        "text_search_cancel" => run!(args, || {
            s.stop_text_search();
            Ok(())
        }),

        // ---- language servers and formatters
        "lsp_status" => run!(args, || Ok(s.language_servers()?.status())),
        "lsp_open" => run!(args, |rel_path: String, text: String| {
            s.workspace()?.resolve(&rel_path)?;
            Ok(s.language_servers()?.open(&rel_path, &text))
        }),
        "lsp_change" => {
            run!(args, |rel_path: String,
                        version: i32,
                        changes: Vec<TextChange>| {
                s.language_servers()?.change(&rel_path, version, changes);
                Ok(())
            })
        }
        "lsp_save" => run!(args, |rel_path: String| {
            s.language_servers()?.save(&rel_path);
            Ok(())
        }),
        "lsp_close" => run!(args, |rel_path: String| {
            s.language_servers()?.close(&rel_path);
            Ok(())
        }),
        "lsp_hover" => {
            run!(args, |rel_path: String, line: u32, column: u32| Ok(s
                .language_servers()?
                .hover(&rel_path, line, column)))
        }
        "lsp_completion" => {
            run!(args, |rel_path: String,
                        line: u32,
                        column: u32,
                        prefix: String,
                        trigger: Option<String>| {
                Ok(s.language_servers()?.completion(
                    &rel_path,
                    line,
                    column,
                    &prefix,
                    trigger.as_deref(),
                ))
            })
        }
        "format_status" => {
            run!(args, || Ok(s.formatters()?.status(&s.shared.env())))
        }
        "format_text" => {
            run!(args, |rel_path: String,
                        text: String,
                        first_line: Option<usize>,
                        last_line: Option<usize>,
                        formatter: Option<String>| {
                s.workspace()?.resolve(&rel_path)?;
                s.formatters()?.format(
                    &s.shared.env(),
                    &rel_path,
                    &text,
                    first_line.zip(last_line),
                    formatter.as_deref(),
                )
            })
        }

        // ---- agents, jobs and discussions
        "agents_detect" => run!(args, |refresh: Option<bool>| {
            let settings = s.shared.settings();
            let refresh = refresh.unwrap_or(false);
            let found = s.shared.backends(&settings, refresh);
            Ok(found.iter().map(|b| b.info()).collect::<Vec<_>>())
        }),
        "companions_suggest" => {
            run!(args, |rel_path: String| s.suggest_companions(&rel_path))
        }
        "companions_ignore_check" => {
            run!(args, |patterns: Vec<String>, paths: Vec<String>| Ok(
                s.check_companion_ignore(&patterns, &paths)
            ))
        }
        "compose_propose" => run!(args, |artifact_ids: Vec<String>| s
            .propose_compose(&artifact_ids)),
        "folder_info" => {
            run!(args, |rel_path: String| s.folder_info(&rel_path))
        }
        "job_estimate" => {
            wait!(args, |request: JobRequest| s.estimate_job(request))
        }
        "job_start" => wait!(args, |request: JobRequest| s
            .start_job(request, move |event| send(&reports, &event))),
        "job_cancel" => run!(args, |job_id: String| {
            s.stop_agent(&job_id);
            Ok(())
        }),
        "suggest_cached" => run!(args, |rel_path: String| Ok(suggest::cached(
            &*s.workspace()?,
            &rel_path
        ))),
        "suggest_views" => {
            wait!(args, |rel_path: String| s.suggest_views(&rel_path))
        }
        "syntax_generate" => {
            wait!(args, |rel_path: String, ask_id: String| s.write_syntax(
                Some(&rel_path),
                None,
                &ask_id,
                |event| send(&reports, &event)
            ))
        }
        "syntax_refine" => {
            wait!(args, |rel_path: Option<String>,
                         change: SyntaxChange,
                         ask_id: String| s
                .write_syntax(
                    rel_path.as_deref(),
                    Some(&change),
                    &ask_id,
                    |event| send(&reports, &event)
                ))
        }
        "thread_list" => run!(args, || Ok(threads::list(&*s.workspace()?))),
        "thread_ask" => {
            wait!(args, |request: AskRequest, ask_id: String| s.ask(
                &request,
                &ask_id,
                |event| send(&reports, &event)
            ))
        }
        "thread_delete" => {
            run!(args, |id: String| threads::delete(&*s.workspace()?, &id))
        }
        "scope_for_selection" => {
            run!(args, |rel_path: String, start_line: u32, end_line: u32| {
                let ws = s.workspace()?;
                let known = threads::scopes_of_file(&ws, &rel_path);
                scope::for_selection(
                    &ws, &rel_path, start_line, end_line, &known,
                )
            })
        }

        // ---- artifacts
        "artifact_list" => {
            run!(args, || Ok(artifacts::list(&*s.workspace()?)))
        }
        "artifact_check" => {
            run!(args, |id: String| artifacts::check(&*s.workspace()?, &id))
        }
        "artifact_detail" => {
            run!(args, |id: String, version: Option<u32>| {
                artifacts::detail(&*s.workspace()?, &id, version)
            })
        }
        "artifact_set_current" => run!(args, |id: String, version: u32| {
            artifacts::set_current(&*s.workspace()?, &id, version)
        }),
        "artifact_delete" => {
            run!(args, |id: String| artifacts::delete(&*s.workspace()?, &id))
        }
        "artifact_file_candidates" => run!(args, |path: String| Ok(
            relocate::candidates(&*s.workspace()?, &path)
        )),
        "artifact_locate" => run!(args, |from: String, to: String| {
            relocate::locate(&*s.workspace()?, &from, &to)
        }),
        "artifact_rebuild" => wait!(args, |id: String, version: u32| s
            .rebuild_artifact(&id, version)),
        // The page of a version, which the app shows in its frame, exports
        // and opens in a browser.
        "artifact_page" => {
            run!(args, |id: String, version: Option<u32>| {
                let ws = s.workspace()?;
                let version = match version {
                    Some(version) => version,
                    None => {
                        let shown = artifacts::detail(&ws, &id, None)?;
                        shown.manifest.version
                    }
                };
                artifacts::read_page(&ws, &id, version)
            })
        }
        "guard_revert" => run!(args, |violations: Vec<Violation>| Ok(
            guard::revert(&*s.workspace()?, &violations)
        )),

        // ---- terminals. `terminal_open` is in `terminals.rs`.
        "terminal_write" => {
            run!(args, |id: u32, data: String, binary: bool| {
                if !binary {
                    return s.terminals.write(id, data.as_bytes());
                }
                let bytes: Vec<u8> =
                    data.chars().map(|c| c as u32 as u8).collect();
                s.terminals.write(id, &bytes)
            })
        }
        "terminal_resize" => run!(args, |id: u32, cols: u16, rows: u16| s
            .terminals
            .resize(id, cols, rows)),
        "terminal_ack" => run!(args, |id: u32, bytes: usize| {
            s.terminals.ack(id, bytes);
            Ok(())
        }),
        "terminal_close" => run!(args, |id: u32| {
            s.terminals.close(id);
            Ok(())
        }),
        other => Err(AppError::new(
            "unknown_command",
            format!("The remote machine does not know the command {other}."),
        )),
    }
}
