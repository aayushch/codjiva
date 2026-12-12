//! The answers of a language server, turned into the answers of this crate.
//!
//! A language server is a program of the user's, such as clangd or gopls,
//! that knows the types of the code. The app asks it where a name is
//! defined and where it is used, and gets a list of places: a file and a
//! range of characters. This file has no part in running that program
//! (see `lsp` in the crate codjiva-core). It only adds to each place what
//! the interface shows with it, which a language server does not say.
//!
//!   - [`narrowed`] takes the answer of [`crate::lookup`] and the places a
//!     language server gave for the same name, and returns the answer with
//!     only those places as definitions.
//!   - [`references_at`] reports the places a language server gave as the
//!     uses of a name, in the form [`crate::references`] reports them.

use crate::index::{definitions_of, Index, Parsed};
use crate::lookup::{Basis, Group, Lookup, Target};
use crate::refs::{Reference, RefsEvent, MAX_REFERENCES};
use crate::syntax::{Kind, Role};
use crate::text::{dir_of, read_text, shared_folders, Lines};
use rayon::prelude::*;
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

/// This many files are read between two reports of references.
const FILES_PER_REPORT: usize = 256;

/// One place a language server named.
///   - `path` is the file, relative to the workspace root.
///   - `line` is counted from 1.
///   - `column` and `end_column` are counted from 0 in UTF-16 code units.
///     `end_column` is the column after the last character. It is not
///     greater than `column` when the server gave a range that ends on
///     another line.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub struct Place {
    pub path: String,
    pub line: u32,
    pub column: u32,
    pub end_column: u32,
}

/// The answer `found` with the definitions a language server gave.
///
/// `found` is what [`crate::lookup`] answered for a name of the file
/// `origin`, and `places` is where the language server says that name is
/// defined, best first. The places must be inside the workspace.
///
/// The definitions of the answer become those places, in their order. A
/// place that `found` already lists keeps what `found` says about it. For
/// every other place the file is read to find what kind of thing is
/// defined there. A place whose file cannot be read is left out.
///
/// With an empty `places`, the answer has no definition. The caller gives
/// an empty list when the language server named only places outside the
/// workspace, such as a header of the system.
pub fn narrowed(
    index: &Index,
    origin: &str,
    mut found: Lookup,
    places: &[Place],
) -> Lookup {
    let mut targets: Vec<Target> = Vec::new();
    for place in places {
        let listed = found
            .definitions
            .iter()
            .find(|one| one.path == place.path && one.line == place.line);
        let target = match listed {
            Some(target) => Some(target.clone()),
            None => target_at(index, origin, &found, place),
        };
        let Some(target) = target else { continue };
        let repeated = targets
            .iter()
            .any(|one| one.path == target.path && one.line == target.line);
        if !repeated {
            targets.push(target);
        }
    }
    found.basis = Basis::Server;
    found.likely = targets.len();
    found.certain = targets.len() == 1;
    found.definitions = targets;
    found
}

/// What is defined at `place`, as a definition of the answer `found`.
/// Returns `None` when the file of the place cannot be read.
fn target_at(
    index: &Index,
    origin: &str,
    found: &Lookup,
    place: &Place,
) -> Option<Target> {
    let parsed = index.parsed(&place.path)?;
    let text = parsed.text();
    let lines = Lines::new(text);
    let row = (place.line as usize).checked_sub(1)?;
    lines.offset_of(place.line, 0)?;
    let group = group_of(origin, &place.path);
    let preview = lines.preview(row);

    // The definition the file has on that line. When the line has several,
    // the one whose name covers the column of the place is taken.
    let on_line: Vec<_> = definitions_of(&place.path, text.to_string())
        .into_iter()
        .filter(|def| def.line == place.line)
        .collect();
    let covering = on_line.iter().find(|def| {
        def.column <= place.column && place.column < def.end_column
    });
    if let Some(def) = covering.or(on_line.first()) {
        return Some(Target {
            path: place.path.clone(),
            line: def.line,
            column: def.column,
            end_column: def.end_column,
            kind: def.kind,
            container: def.container.clone(),
            declaration: def.declaration,
            group,
            text: preview,
        });
    }

    // The file does not list a definition on that line. That is so for a
    // definition a macro makes, and for a file whose language is not
    // parsed. The kind is then taken from how the clicked name is used.
    let kind = match found.role {
        Role::Call => Kind::Function,
        Role::Type => Kind::Type,
        _ => Kind::Variable,
    };
    let end_column = if place.end_column > place.column {
        place.end_column
    } else {
        place.column + found.name.encode_utf16().count() as u32
    };
    Some(Target {
        path: place.path.clone(),
        line: place.line,
        column: place.column,
        end_column,
        kind,
        container: None,
        declaration: false,
        group,
        text: preview,
    })
}

/// How close the file `path` is to the file `origin` the name was clicked
/// in, as far as the two paths say it.
fn group_of(origin: &str, path: &str) -> Group {
    if path == origin {
        Group::File
    } else if dir_of(path) == dir_of(origin) {
        Group::Folder
    } else {
        Group::Elsewhere
    }
}

/// Reports `places` as the references to a name of the file `origin`, and
/// hands them to `report` as [`crate::references`] does. The last report
/// is always [`RefsEvent::Done`], with `server` true.
///
/// `places` is where a language server says the name is used. The places
/// must be inside the workspace. Each file they name is read, to get the
/// line of code of each place and what the name is there: a call, a type
/// or another use. A place whose file cannot be read is left out.
///
/// The places are listed file by file. The file `origin` is first, then
/// the files that share more folders with it. At most [`MAX_REFERENCES`]
/// are reported, and `truncated` is then true.
///
/// Setting `cancel` to true from another thread ends the work early.
/// `Done` is still reported.
pub fn references_at(
    index: &Index,
    origin: &str,
    mut places: Vec<Place>,
    cancel: &AtomicBool,
    report: &mut dyn FnMut(RefsEvent),
) {
    places.sort();
    places.dedup();
    let mut by_file: BTreeMap<String, Vec<Place>> = BTreeMap::new();
    for place in places {
        by_file.entry(place.path.clone()).or_default().push(place);
    }
    let mut files: Vec<(String, Vec<Place>)> = by_file.into_iter().collect();
    files.sort_by(|(a, _), (b, _)| {
        (a.as_str() != origin)
            .cmp(&(b.as_str() != origin))
            .then(shared_folders(b, origin).cmp(&shared_folders(a, origin)))
            .then(a.cmp(b))
    });

    let mut total = 0;
    let mut files_with = 0;
    let mut truncated = false;
    for batch in files.chunks(FILES_PER_REPORT) {
        if cancel.load(Ordering::SeqCst) || truncated {
            break;
        }
        let found: Vec<Vec<Reference>> = index.pool().install(|| {
            batch
                .par_iter()
                .map(|(file, places)| {
                    // The file the name was clicked in was parsed for the
                    // click, and the index keeps it.
                    let parsed = if file == origin {
                        index.parsed(file)
                    } else {
                        read_text(&index.root().join(file))
                            .map(|text| Arc::new(Parsed::new(file, text)))
                    };
                    parsed
                        .map(|parsed| in_file(file, &parsed, places))
                        .unwrap_or_default()
                })
                .collect()
        });
        let mut references = Vec::new();
        for of_file in found {
            if of_file.is_empty() {
                continue;
            }
            files_with += 1;
            references.extend(of_file);
        }
        let room = MAX_REFERENCES - total;
        truncated = references.len() > room;
        references.truncate(room);
        total += references.len();
        if !references.is_empty() {
            report(RefsEvent::Found {
                references,
                server: true,
            });
        }
    }
    report(RefsEvent::Done {
        total,
        files: files_with,
        exact: false,
        truncated,
        server: true,
    });
}

/// The places `places` of one file that has been read, as references. A
/// place on a line the file does not have is left out.
fn in_file(path: &str, parsed: &Parsed, places: &[Place]) -> Vec<Reference> {
    let lines = Lines::new(parsed.text());
    let analysed = parsed.analysed();
    places
        .iter()
        .filter_map(|place| {
            let start = lines.offset_of(place.line, place.column)?;
            let end = lines
                .offset_of(place.line, place.end_column)
                .filter(|end| *end > start);
            // What the name is at that place. It is known when the file is
            // parsed and the place is one whole name of it.
            let named = match (analysed, end) {
                (Some((syntax, analysis)), Some(end)) => syntax
                    .name_covering(start..end)
                    .map(|node| syntax.role_of(analysis, node)),
                _ => None,
            };
            let end_column = if place.end_column > place.column {
                place.end_column
            } else {
                place.column + 1
            };
            Some(Reference {
                path: path.to_string(),
                line: place.line,
                column: place.column,
                end_column,
                role: named.unwrap_or(Role::Use),
                text: lines.preview(place.line as usize - 1),
            })
        })
        .collect()
}
