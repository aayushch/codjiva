//! Code navigation: where a name is defined and where it is used.
//!
//! The source view asks three questions about a name the user clicked.
//! [`lookup`] answers "what is this name and where is it defined".
//! [`references`] answers "where else is it used". [`Index::search`] answers
//! "which definitions have a name like this", for going to a symbol by name.
//!
//! [`search_text`] is apart from those three. It finds text the user typed
//! in every file of the workspace, whatever the file's language. The user
//! can narrow the search to some files with glob patterns.
//!
//! How exact the answers are. This crate reads the code's structure with
//! tree-sitter parsers and does not know the types of expressions. That gives
//! three levels, and every answer says which one it is, as its [`Basis`]:
//!
//!   - `scope`: the name is a parameter or a local variable. Its definition is
//!     found by walking outwards through the blocks around the use, which is
//!     exact.
//!   - `name`: the name is defined somewhere else. Every definition with that
//!     name in the workspace is a candidate, and the candidates are ranked by
//!     how close they are to the use. See [`Group`]. Two things the index
//!     keeps make this ranking better than a comparison of names: what each
//!     class derives from, and the type written next to a field or a
//!     variable. With them a member is found in the class of the code that
//!     uses it, in a base class of that class, and in the type of the field
//!     or variable in front of it.
//!   - `text`: the file's language has no parser here. Definitions are found
//!     with a regular expression and uses by searching for the word.
//!
//! An earlier version of a file. [`lookup_in`] and [`references_in`] answer
//! the same questions about a name in a text that is not on disk, such as
//! the version of a file that a commit has. The index knows only the files
//! on disk, so the definitions and references they find elsewhere are
//! places in the workspace as it is now.
//!
//! A fourth level, `server`, is not found by this crate. The app can ask a
//! language server of the user's, which knows the types, and [`narrowed`]
//! and [`references_at`] put its places into the answers of this crate.
//!
//! Nothing here runs code of the workspace, starts another program, writes a
//! file or uses the network.
//!
//! Positions. A line is counted from 1. A column is counted from 0 in UTF-16
//! code units, which is how a JavaScript string indexes the text of a line, so
//! the interface can use the numbers as they are.

mod grammar;
pub mod imports;
mod index;
mod lookup;
mod plain;
mod refs;
mod search;
mod server;
mod syntax;
mod text;

pub use grammar::{family_of, has_grammar};
pub use index::Parsed;
pub use index::{
    definitions_of, extents_of, Extent, Index, IndexedDef, OutlineEntry,
    SymbolHit,
};
pub use lookup::{lookup, lookup_in, Basis, Group, Lookup, Span, Target};
pub use refs::{references, references_in, Reference, RefsEvent};
pub use search::{
    file_filter, hits_in_line, search_text, text_pattern, BadGlob, FileFilter,
    TextEvent, TextHit, TextPattern, TextQuery, MAX_TEXT_HITS,
};
pub use server::{narrowed, references_at, Place};
pub use syntax::{Kind, Role};
