//! What runs for one open folder.
//!
//! `codjiva-core` has the parts: a workspace, a watcher, terminals, language
//! servers. This crate puts them together into a [`Session`]: one folder that
//! is open, with everything that runs for it, and the work of the commands
//! that need more than one of those parts.
//!
//! Two programs use it.
//!   - The app has a session for each window. The Tauri commands in
//!     `ui/src-tauri` call it directly.
//!   - The Codjiva program on a remote machine has a session for each window
//!     of the app that shows a folder of that machine.
//!
//! Nothing here knows of a window. What a session has to say by itself, such
//! as that files changed on disk, is an [`Event`], and the program that made
//! the session decides where it goes.
//!
//! The functions read files and wait for programs. They must not be called on
//! the thread of the interface.

mod agents;
mod event;
mod files;
mod jobs;
mod language;
mod logs;
mod nav;
mod session;
mod shared;
mod terminal;
mod trash;

pub use agents::ApiAgents;
pub use event::{CommandEnded, Event, FileChanged, FsChanged, Tell};
pub use files::Moved;
pub use jobs::ComposeProposal;
pub use logs::SyntaxOf;
pub use nav::Shown;
pub use session::{Opened, Session};
pub use shared::Shared;
pub use terminal::TerminalOpened;
