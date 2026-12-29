//! Everything Codjiva does that is not user interface.
//!
//! The Tauri shell in `ui/src-tauri` is a thin layer over this crate: each
//! command it exposes calls one function here. Keeping the logic free of Tauri
//! means it can be tested without starting an app window.

pub mod address;
pub mod agents;
pub mod artifacts;
pub mod blame;
pub mod companions;
pub mod compose;
pub mod edit;
pub mod entries;
pub mod env;
pub mod error;
pub mod format;
pub mod git_branches;
pub mod git_change_search;
pub mod git_changes;
pub mod git_diff;
pub mod git_status;
pub mod guard;
pub mod jobs;
pub mod lang;
pub mod lines;
pub mod log_info;
pub mod log_kept;
pub mod log_watch;
pub mod logs;
pub mod lsp;
pub mod names;
pub mod poll;
pub mod prompts;
pub mod records;
pub mod reference;
pub mod relocate;
pub mod scope;
pub mod settings;
pub mod spool;
pub mod store;
pub mod suggest;
pub mod syntax;
pub mod syntax_agent;
pub mod table;
pub mod terminal;
pub mod threads;
pub mod timing;
pub mod util;
pub mod watch;
pub mod word_diff;
pub mod workspace;

/// Code navigation: where a name is defined and where it is used. It is a
/// crate of its own because it compiles the parsers of several languages.
pub use codjiva_nav as nav;
pub use error::{AppError, Result};
