//! The commands of the terminal panel. Each is a thin wrapper over
//! `codjiva_core::terminal`, which runs the shells (see the comment at the
//! top of that file for the threads and for what keeps a program that
//! prints without end from keeping the window busy).
//!
//! A terminal belongs to the open workspace: its shell starts in the
//! folder of the workspace. Every terminal is ended when another folder is
//! opened, when the folder is closed and when the app ends (see
//! `Terminals::close_all` in `lib.rs`).

use codjiva_core::error::{AppError, Result};
use codjiva_core::terminal::{default_shell, terminal_env, Launch, Output};
use serde::Serialize;
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::{AppHandle, State};
use tauri_plugin_clipboard_manager::ClipboardExt;

use crate::AppState;

/// What `terminal_open` answers.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalOpened {
    /// The number the other commands name the terminal by.
    id: u32,
    /// The name of the shell, such as `zsh` or `pwsh`. The interface shows
    /// it as the name of the terminal.
    shell: String,
}

/// The message `terminal_open` sends through its channel when the shell
/// has ended. `exit` is the exit code, or null when a signal ended the
/// shell.
#[derive(Serialize)]
struct Ended {
    exit: Option<u32>,
}

/// Starts the user's shell in the folder of the workspace, in a new
/// terminal of `cols` columns and `rows` rows (see `default_shell` for
/// which shell that is on each system).
///
/// What the shell prints is sent through `on_output` as raw bytes, in
/// batches. When the shell has ended, one last message is sent through the
/// same channel: the JSON object `{"exit": <code>}`. One channel carries
/// both, because a channel gives its messages to the interface in the
/// order they were sent, so the end can never arrive before the last
/// output.
///
/// The interface must call `terminal_ack` for the bytes it has drawn. A
/// terminal whose output is not acknowledged stops reading from its shell.
#[tauri::command]
pub async fn terminal_open(
    cols: u16,
    rows: u16,
    on_output: Channel<InvokeResponseBody>,
    app: AppHandle,
) -> Result<TerminalOpened> {
    crate::off_main(app, move |_, state| {
        let cwd = state.workspace()?.root().to_path_buf();
        // The environment of the user's login shell. Reading it the first
        // time starts that shell, which can take a few seconds.
        let base = state.jobs.env();
        let shell = default_shell(base.vars());
        let env = terminal_env(base.vars(), &cwd, env!("CARGO_PKG_VERSION"));
        let name = shell.name();
        let id = state.terminals.open(
            Launch {
                shell,
                cwd,
                env,
                cols,
                rows,
            },
            Box::new(move |output| {
                // A send fails when the window is gone. There is then
                // nobody to tell.
                let _ = match output {
                    Output::Data(bytes) => {
                        on_output.send(InvokeResponseBody::Raw(bytes))
                    }
                    Output::Exit(exit) => {
                        on_output.send(InvokeResponseBody::Json(
                            serde_json::to_string(&Ended { exit })
                                .expect("an exit code is valid JSON"),
                        ))
                    }
                };
            }),
        )?;
        Ok(TerminalOpened { id, shell: name })
    })
    .await
}

/// Gives `data` to the shell of terminal `id` as if the user had typed it.
///   - With `binary` false, `data` is text and is sent as UTF-8.
///   - With `binary` true, each character of `data` stands for one byte
///     with the character's number, which is how the interface passes on
///     the reports of a mouse that are not text.
///
/// A shell that does not read what it is given makes this wait, so it runs
/// on a thread of its own. The interface sends the writes of one terminal
/// one after the other, so they reach the shell in order.
#[tauri::command]
pub async fn terminal_write(
    id: u32,
    data: String,
    binary: bool,
    app: AppHandle,
) -> Result<()> {
    crate::off_main(app, move |_, state| {
        if binary {
            let bytes: Vec<u8> = data.chars().map(|c| c as u32 as u8).collect();
            state.terminals.write(id, &bytes)
        } else {
            state.terminals.write(id, data.as_bytes())
        }
    })
    .await
}

/// Tells the shell of terminal `id` the new size of the terminal.
#[tauri::command]
pub async fn terminal_resize(
    id: u32,
    cols: u16,
    rows: u16,
    app: AppHandle,
) -> Result<()> {
    crate::off_main(app, move |_, state| state.terminals.resize(id, cols, rows))
        .await
}

/// The interface has drawn `bytes` more bytes of the output of terminal
/// `id` (see `Terminals::ack`). This only changes a number, so it needs no
/// thread of its own. It is `async`, which keeps it off the thread of the
/// interface.
#[tauri::command]
pub async fn terminal_ack(
    id: u32,
    bytes: usize,
    state: State<'_, AppState>,
) -> Result<()> {
    state.terminals.ack(id, bytes);
    Ok(())
}

/// Ends terminal `id` and its shell.
#[tauri::command]
pub async fn terminal_close(id: u32, app: AppHandle) -> Result<()> {
    crate::off_main(app, move |_, state| {
        state.terminals.close(id);
        Ok(())
    })
    .await
}

/// The text on the system clipboard, for a paste into a terminal. The
/// interface asks for it here because not every webview lets a page read
/// the clipboard. Fails when the clipboard holds no text.
#[tauri::command]
pub async fn clipboard_text(app: AppHandle) -> Result<String> {
    crate::off_main(app, |app, _| {
        app.clipboard().read_text().map_err(|error| {
            AppError::new(
                "clipboard_failed",
                "Could not read text from the clipboard.",
            )
            .with_detail(error)
        })
    })
    .await
}
