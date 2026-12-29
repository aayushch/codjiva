//! The terminals of the app whose shells run on this machine.
//!
//! A terminal stops reading from its shell when the interface has not drawn
//! what was sent before (see `codjiva_core::terminal`). While there is no
//! connection, the interface draws nothing. A build that prints a lot would
//! then stand still until the user is back. So while the connection is gone,
//! this program takes the output itself: it confirms it in place of the
//! interface, keeps the newest [`AWAY_BYTES`] of it, and sends that when the
//! connection is there again.

use codjiva_core::terminal::HIGH_WATER;
use codjiva_session::Session;
use std::collections::HashMap;
use std::sync::{Arc, Mutex, Weak};

/// How much output of one terminal is kept while there is no connection. It
/// is some thousands of lines, which is what a user scrolls back through.
/// Older output is left out.
pub const AWAY_BYTES: usize = 1024 * 1024;

/// What the terminal shows where output was left out.
const LEFT_OUT: &[u8] = b"\r\n[Codjiva: earlier output was printed while the \
    connection was gone and is left out]\r\n";

struct Terminal {
    session: Weak<Session>,
    /// The number of the terminal in its session. `None` until the shell has
    /// started.
    id: Option<u32>,
    /// The output that was printed while there was no connection.
    away: Vec<u8>,
    left_out: bool,
}

impl Terminal {
    /// Confirms `count` bytes in place of the interface.
    fn confirm(&self, count: usize) {
        if let Some((session, id)) = self.session.upgrade().zip(self.id) {
            session.terminals.ack(id, count);
        }
    }

    fn keep(&mut self, bytes: &[u8]) {
        self.away.extend_from_slice(bytes);
        // Twice the size is allowed before the start is cut off, so that the
        // bytes are not moved for every line that is printed.
        if self.away.len() > 2 * AWAY_BYTES {
            let from = self.away.len() - AWAY_BYTES;
            self.away.drain(..from);
            self.left_out = true;
        }
    }

    /// Takes the output that was kept. When some was left out, the output
    /// starts with a new line, so that it does not start inside a line or
    /// inside a code that sets a colour.
    fn take(&mut self) -> Vec<u8> {
        let kept = std::mem::take(&mut self.away);
        if !std::mem::take(&mut self.left_out) {
            return kept;
        }
        let line = kept.iter().position(|&byte| byte == b'\n');
        let start = line.map_or(0, |at| at + 1);
        [LEFT_OUT, &kept[start..]].concat()
    }
}

#[derive(Default)]
struct State {
    connected: bool,
    /// The terminals that are open, by the stream of the call that opened
    /// each.
    open: HashMap<u64, Terminal>,
}

/// The terminals of all sessions.
#[derive(Default)]
pub struct Terminals {
    state: Mutex<State>,
}

impl Terminals {
    fn state(&self) -> std::sync::MutexGuard<'_, State> {
        self.state
            .lock()
            .expect("the terminals lock is not poisoned")
    }

    /// A terminal is about to be opened by the call with the stream
    /// `stream`.
    pub fn begin(&self, stream: u64, session: &Arc<Session>) {
        let terminal = Terminal {
            session: Arc::downgrade(session),
            id: None,
            away: Vec::new(),
            left_out: false,
        };
        self.state().open.insert(stream, terminal);
    }

    /// The shell of the terminal has started.
    pub fn started(&self, stream: u64, id: u32) {
        if let Some(terminal) = self.state().open.get_mut(&stream) {
            terminal.id = Some(id);
        }
    }

    /// The shell of the terminal has ended, or did not start.
    pub fn ended(&self, stream: u64) {
        self.state().open.remove(&stream);
    }

    /// The terminal has printed `bytes`. Returns the bytes when they can be
    /// sent now. Without a connection they are kept, and `None` is returned.
    pub fn printed(&self, stream: u64, bytes: Vec<u8>) -> Option<Vec<u8>> {
        let mut state = self.state();
        if state.connected {
            return Some(bytes);
        }
        let Some(terminal) = state.open.get_mut(&stream) else {
            return Some(bytes);
        };
        terminal.keep(&bytes);
        terminal.confirm(bytes.len());
        None
    }

    /// The connection is gone. What was sent and not confirmed by the
    /// interface is confirmed here, so that every shell goes on.
    pub fn lost(&self) {
        let mut state = self.state();
        state.connected = false;
        for terminal in state.open.values() {
            terminal.confirm(HIGH_WATER);
        }
    }

    /// The connection is there again. Returns the output that was kept, with
    /// the stream of each terminal.
    pub fn back(&self) -> Vec<(u64, Vec<u8>)> {
        let mut state = self.state();
        state.connected = true;
        state
            .open
            .iter_mut()
            .map(|(stream, terminal)| (*stream, terminal.take()))
            .filter(|(_, kept)| !kept.is_empty())
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn terminal() -> Terminal {
        Terminal {
            session: Weak::new(),
            id: None,
            away: Vec::new(),
            left_out: false,
        }
    }

    #[test]
    fn short_output_is_kept_as_it_was() {
        let mut terminal = terminal();
        terminal.keep(b"one\n");
        terminal.keep(b"two");
        assert_eq!(terminal.take(), b"one\ntwo");
        assert!(terminal.take().is_empty());
    }

    #[test]
    fn long_output_keeps_its_end_and_starts_with_a_whole_line() {
        let mut terminal = terminal();
        for number in 0..600_000 {
            terminal.keep(format!("line {number}\n").as_bytes());
            assert!(terminal.away.len() <= 2 * AWAY_BYTES);
        }
        let kept = String::from_utf8(terminal.take()).unwrap();
        let rest = kept
            .strip_prefix(std::str::from_utf8(LEFT_OUT).unwrap())
            .unwrap();
        assert!(rest.starts_with("line "));
        assert!(rest.ends_with("line 599999\n"));
        assert!(rest.len() >= AWAY_BYTES - "line 599999\n".len());
    }
}
