//! What the app and the Codjiva program on the remote machine say to each
//! other.
//!
//! The app calls the same commands it calls for a folder on its own disk (see
//! `ui/src/lib/ipc/tauri.ts`). Each call is a message of a stream of its own,
//! whose number the app chooses. Everything the remote program says about the
//! call has the same stream (see [`Part`]).
//!
//! What a session says without being asked, such as that files changed, comes
//! on the streams [`EVENTS`] and [`URGENT_EVENTS`] (see [`Told`]).

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// The stream of the events that can be large, such as the paths of the
/// files that changed.
pub const EVENTS: u64 = 1;
/// The stream of the events that are small and that the user waits for, such
/// as that a log on screen has grown.
pub const URGENT_EVENTS: u64 = 2;
/// The number of the first stream the app uses for a call.
pub const FIRST_CALL: u64 = 16;

/// What each side says when a connection is made.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Greeting {
    /// The version of Codjiva. The two sides must have the same one.
    pub version: String,
    /// A text the remote program chose when it started. The app learns from
    /// it that the program was started again. It is empty when the app
    /// greets.
    pub run: String,
    /// False when the remote machine ends every program of the user at
    /// logout, and the remote program could not be kept out of that. What
    /// runs there then ends when the connection is lost. It is true when the
    /// app greets.
    pub survives: bool,
}

/// A call of the app.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Call {
    /// The window that calls. Each window has a session of its own.
    pub window: String,
    pub command: String,
    /// The arguments by their names, as the interface gives them.
    pub args: Value,
}

/// The name of the event that says that events were left out, because there
/// was no connection to send them on. The app then asks again for everything
/// it shows that can have changed: the file tree, the changed files, the
/// watches of logs and what the language servers say.
pub const MISSED: &str = "missed";

/// An event of the session of a window.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Told {
    pub window: String,
    pub event: String,
    pub payload: Value,
}

/// One message about a call. On the wire it is one byte that says which kind
/// it is, and then the content.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Part {
    /// The answer, as JSON. It is the last message about the call, except
    /// for a command that goes on reporting, such as a job or a terminal.
    Answer(Vec<u8>),
    /// The error, as the JSON of an `AppError`.
    Failed(Vec<u8>),
    /// A report while the call goes on, as JSON.
    Json(Vec<u8>),
    /// A report of raw bytes: the output of a terminal.
    Bytes(Vec<u8>),
}

impl Part {
    pub fn encode(self) -> Vec<u8> {
        let (kind, content) = match self {
            Part::Answer(content) => (0, content),
            Part::Failed(content) => (1, content),
            Part::Json(content) => (2, content),
            Part::Bytes(content) => (3, content),
        };
        let mut bytes = Vec::with_capacity(content.len() + 1);
        bytes.push(kind);
        bytes.extend(content);
        bytes
    }

    /// Reads a message about a call. Returns `None` for a message that has
    /// none of the four kinds.
    pub fn decode(mut bytes: Vec<u8>) -> Option<Part> {
        let kind = *bytes.first()?;
        bytes.remove(0);
        match kind {
            0 => Some(Part::Answer(bytes)),
            1 => Some(Part::Failed(bytes)),
            2 => Some(Part::Json(bytes)),
            3 => Some(Part::Bytes(bytes)),
            _ => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_part_is_read_as_it_was_written() {
        for part in [
            Part::Answer(b"1".to_vec()),
            Part::Failed(b"{}".to_vec()),
            Part::Json(Vec::new()),
            Part::Bytes(vec![0, 255]),
        ] {
            assert_eq!(Part::decode(part.clone().encode()), Some(part));
        }
        assert_eq!(Part::decode(Vec::new()), None);
        assert_eq!(Part::decode(vec![9]), None);
    }
}
