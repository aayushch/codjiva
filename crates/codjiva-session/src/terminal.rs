//! Opening a terminal. The other commands of the terminal panel call
//! `Session::terminals` directly.

use crate::session::Session;
use codjiva_core::error::Result;
use codjiva_core::terminal::{default_shell, terminal_env, Launch, Sink};
use serde::Serialize;

/// What [`Session::open_terminal`] answers.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalOpened {
    /// The number the other commands name the terminal by.
    pub id: u32,
    /// The name of the shell, such as `zsh` or `pwsh`. The interface shows
    /// it as the name of the terminal.
    pub shell: String,
}

impl Session {
    /// Starts the user's shell in the open folder, in a new terminal of
    /// `cols` columns and `rows` rows (see `default_shell` for which shell
    /// that is on each system). What the shell prints, and its end, are given
    /// to `sink`.
    pub fn open_terminal(
        &self,
        cols: u16,
        rows: u16,
        sink: Sink,
    ) -> Result<TerminalOpened> {
        let cwd = self.workspace()?.root().to_path_buf();
        let base = self.shared.env();
        let shell = default_shell(base.vars());
        let env = terminal_env(base.vars(), &cwd, env!("CARGO_PKG_VERSION"));
        let name = shell.name();
        let launch = Launch {
            shell,
            cwd,
            env,
            cols,
            rows,
        };
        let id = self.terminals.open(launch, sink)?;
        Ok(TerminalOpened { id, shell: name })
    }
}
